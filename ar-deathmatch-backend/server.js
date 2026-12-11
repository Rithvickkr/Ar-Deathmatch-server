"use strict";

const fs = require("fs");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const { Server } = require("socket.io");
const { WEAPONS, ZONES, DEFAULT_WEAPON } = require("./weapons");

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const DEFAULT_OPTIONS = {
  countdownMs: 5000, // "get ready" countdown once both players are ready
  reconnectGraceMs: 20000, // how long a player may drop mid-match before forfeiting
  lobbyGraceMs: 60000, // how long a disconnected player keeps their seat outside a match
  cooldownToleranceMs: 80, // network jitter allowance for weapon cooldowns
  maxHealth: 100,
  allowedOrigins: process.env.ALLOWED_ORIGINS,
};

// No 0/O, 1/I/L so codes are easy to read out loud.
const ROOM_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const ROOM_CODE_LENGTH = 5;
const PLAYER_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

const DEFAULT_ORIGIN_PATTERNS = [
  /^https:\/\/ar-deathmatch-frontend[\w-]*\.vercel\.app$/,
  /^https?:\/\/localhost(:\d+)?$/,
  /^https?:\/\/127\.0\.0\.1(:\d+)?$/,
  // Private LAN addresses, so phones on the same Wi-Fi can test a dev build.
  /^https?:\/\/(10|192\.168|172\.(1[6-9]|2\d|3[01]))(\.\d{1,3}){2,3}(:\d+)?$/,
];

function buildOriginCheck(allowedOrigins) {
  const list = (allowedOrigins || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.includes("*")) return () => true;
  return (origin) =>
    !origin || list.includes(origin) || DEFAULT_ORIGIN_PATTERNS.some((re) => re.test(origin));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function randomCode(exists) {
  let code;
  do {
    code = "";
    for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
      code += ROOM_CODE_ALPHABET[crypto.randomInt(ROOM_CODE_ALPHABET.length)];
    }
  } while (exists(code));
  return code;
}

function cleanName(name) {
  const cleaned = String(name || "")
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .trim()
    .slice(0, 16);
  return cleaned || `Player-${crypto.randomInt(1000, 10000)}`;
}

function cleanWeapon(weapon) {
  return Object.prototype.hasOwnProperty.call(WEAPONS, weapon) ? weapon : DEFAULT_WEAPON;
}

function normalizeCode(code) {
  return String(code || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function emptyStats() {
  return { shots: 0, hits: 0, headshots: 0, damage: 0 };
}

// Socket.io acks are optional for clients; never crash if one is missing.
function safeAck(ack) {
  return typeof ack === "function" ? ack : () => {};
}

// ---------------------------------------------------------------------------
// Game server
// ---------------------------------------------------------------------------

function createGameServer(userOptions = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...userOptions };
  const originAllowed = buildOriginCheck(opts.allowedOrigins);
  const corsOrigin = (origin, cb) => cb(null, originAllowed(origin));

  const app = express();
  app.use(cors({ origin: corsOrigin, methods: ["GET", "POST"] }));

  // Optional HTTPS (for testing on phones over Wi-Fi: an https page can only
  // talk to an https/wss server). Pass { https: { key, cert } } or set
  // SSL_KEY_FILE + SSL_CERT_FILE.
  const tls =
    opts.https ||
    (process.env.SSL_KEY_FILE && process.env.SSL_CERT_FILE
      ? { key: fs.readFileSync(process.env.SSL_KEY_FILE), cert: fs.readFileSync(process.env.SSL_CERT_FILE) }
      : null);
  const httpServer = tls ? https.createServer(tls, app) : http.createServer(app);
  const io = new Server(httpServer, {
    cors: { origin: corsOrigin, methods: ["GET", "POST"] },
    pingInterval: 10000,
    pingTimeout: 8000,
  });

  /** @type {Map<string, any>} roomCode -> room */
  const rooms = new Map();
  /** @type {Map<string, string>} playerId -> roomCode */
  const playerRoom = new Map();
  /** @type {Map<string, string>} playerId -> current socket id */
  const socketOfPlayer = new Map();

  app.get("/", (_req, res) => res.send("🟢 D3ATHSYNC backend is alive!"));
  app.get("/health", (_req, res) =>
    res.json({ ok: true, rooms: rooms.size, players: playerRoom.size, uptime: process.uptime() })
  );

  // ---- room helpers -------------------------------------------------------

  function roomOf(playerId) {
    const code = playerRoom.get(playerId);
    return code ? rooms.get(code) : undefined;
  }

  function opponentOf(room, playerId) {
    for (const p of room.players.values()) if (p.playerId !== playerId) return p;
    return undefined;
  }

  function socketFor(player) {
    return player && player.socketId ? io.sockets.sockets.get(player.socketId) : undefined;
  }

  function snapshot(room, viewer) {
    const now = Date.now();
    return {
      code: room.code,
      phase: room.phase,
      isPublic: room.isPublic,
      countdownMsLeft: room.phase === "countdown" ? Math.max(0, room.countdownEndsAt - now) : null,
      winnerId: room.winnerId,
      endReason: room.endReason,
      youId: viewer.publicId,
      players: [...room.players.values()].map((p) => ({
        id: p.publicId, // never expose playerId: it is the reconnect credential
        name: p.name,
        health: p.health,
        ready: p.ready,
        weapon: p.weapon,
        isHost: p.isHost,
        connected: p.connected,
        reconnectMsLeft: p.disconnectDeadline ? Math.max(0, p.disconnectDeadline - now) : null,
        stats: p.stats,
      })),
    };
  }

  function broadcast(room) {
    for (const p of room.players.values()) {
      const s = socketFor(p);
      if (s) s.emit("room", snapshot(room, p));
    }
  }

  function notify(room, exceptPlayerId, text) {
    for (const p of room.players.values()) {
      if (p.playerId === exceptPlayerId) continue;
      const s = socketFor(p);
      if (s) s.emit("notice", { text });
    }
  }

  function clearPlayerTimer(p) {
    if (p.timer) clearTimeout(p.timer);
    p.timer = null;
    p.disconnectDeadline = null;
  }

  function clearCountdown(room) {
    if (room.countdownTimer) clearTimeout(room.countdownTimer);
    room.countdownTimer = null;
    room.countdownEndsAt = null;
  }

  function createRoom(isPublic) {
    const code = randomCode((c) => rooms.has(c));
    const room = {
      code,
      isPublic,
      createdAt: Date.now(),
      phase: "waiting", // waiting -> countdown -> playing -> ended -> (rematch) waiting
      players: new Map(),
      countdownTimer: null,
      countdownEndsAt: null,
      winnerId: null,
      endReason: null,
    };
    rooms.set(code, room);
    return room;
  }

  function deleteRoom(room) {
    clearCountdown(room);
    for (const p of room.players.values()) {
      clearPlayerTimer(p);
      playerRoom.delete(p.playerId);
    }
    rooms.delete(room.code);
  }

  function addPlayer(room, socket, { name, weapon }) {
    const player = {
      playerId: socket.data.playerId,
      publicId: crypto.randomBytes(6).toString("hex"),
      socketId: socket.id,
      name: cleanName(name),
      weapon: cleanWeapon(weapon),
      health: opts.maxHealth,
      ready: false,
      isHost: room.players.size === 0,
      connected: true,
      lastShotAt: 0,
      stats: emptyStats(),
      timer: null,
      disconnectDeadline: null,
    };
    room.players.set(player.playerId, player);
    playerRoom.set(player.playerId, room.code);
    socket.join(room.code);
    return player;
  }

  function resetForNewRound(room) {
    clearCountdown(room);
    room.phase = "waiting";
    room.winnerId = null;
    room.endReason = null;
    for (const p of room.players.values()) {
      p.health = opts.maxHealth;
      p.ready = false;
      p.lastShotAt = 0;
      p.stats = emptyStats();
    }
  }

  function maybeStartCountdown(room) {
    if (room.phase !== "waiting" || room.players.size !== 2) return;
    const players = [...room.players.values()];
    if (!players.every((p) => p.ready && p.connected)) return;
    room.phase = "countdown";
    room.countdownEndsAt = Date.now() + opts.countdownMs;
    room.countdownTimer = setTimeout(() => startMatch(room), opts.countdownMs);
  }

  function cancelCountdown(room) {
    if (room.phase !== "countdown") return;
    clearCountdown(room);
    room.phase = "waiting";
  }

  function startMatch(room) {
    room.countdownTimer = null;
    room.countdownEndsAt = null;
    if (room.phase !== "countdown") return;
    room.phase = "playing";
    for (const p of room.players.values()) {
      p.health = opts.maxHealth;
      p.lastShotAt = 0;
      p.stats = emptyStats();
    }
    broadcast(room);
  }

  function endMatch(room, winnerPlayerId, reason) {
    clearCountdown(room);
    room.phase = "ended";
    const winner = room.players.get(winnerPlayerId);
    room.winnerId = winner ? winner.publicId : null;
    room.endReason = reason; // "eliminated" | "forfeit"
    for (const p of room.players.values()) p.ready = false;
  }

  function removePlayer(room, playerId) {
    const player = room.players.get(playerId);
    if (!player) return;
    const opponent = opponentOf(room, playerId);

    if (room.phase === "playing" && opponent) endMatch(room, opponent.playerId, "forfeit");
    cancelCountdown(room);

    clearPlayerTimer(player);
    room.players.delete(playerId);
    playerRoom.delete(playerId);
    const s = socketFor(player);
    if (s) s.leave(room.code);

    if (room.players.size === 0) {
      deleteRoom(room);
      return;
    }
    for (const p of room.players.values()) p.isHost = true; // the one left hosts
    notify(room, playerId, `${player.name} left the room`);
    broadcast(room);
  }

  // ---- connection handling ----------------------------------------------

  io.use((socket, next) => {
    const playerId = socket.handshake.auth && socket.handshake.auth.playerId;
    if (typeof playerId !== "string" || !PLAYER_ID_RE.test(playerId)) {
      return next(new Error("invalid_player_id"));
    }
    socket.data.playerId = playerId;
    next();
  });

  io.on("connection", (socket) => {
    const playerId = socket.data.playerId;

    // Same player connecting again (page reload, network blip, second tab):
    // the newest socket wins and the old one is dropped quietly.
    const previousSocketId = socketOfPlayer.get(playerId);
    socketOfPlayer.set(playerId, socket.id);
    if (previousSocketId && previousSocketId !== socket.id) {
      const prev = io.sockets.sockets.get(previousSocketId);
      if (prev) prev.disconnect(true);
    }

    const existingRoom = roomOf(playerId);
    if (existingRoom) {
      const p = existingRoom.players.get(playerId);
      const wasDisconnected = !p.connected;
      p.socketId = socket.id;
      p.connected = true;
      clearPlayerTimer(p);
      socket.join(existingRoom.code);
      if (wasDisconnected) notify(existingRoom, playerId, `${p.name} reconnected`);
      broadcast(existingRoom);
    } else {
      socket.emit("room", null);
    }

    function currentRoomAndPlayer() {
      const room = roomOf(playerId);
      return room ? { room, player: room.players.get(playerId) } : {};
    }

    function leaveCurrentRoom() {
      const room = roomOf(playerId);
      if (room) removePlayer(room, playerId);
    }

    socket.on("createRoom", (payload = {}, ack) => {
      ack = safeAck(ack);
      leaveCurrentRoom();
      const room = createRoom(false);
      addPlayer(room, socket, payload);
      broadcast(room);
      ack({ ok: true, code: room.code });
    });

    socket.on("joinRoom", (payload = {}, ack) => {
      ack = safeAck(ack);
      const code = normalizeCode(payload.code);
      const current = roomOf(playerId);
      if (current && current.code === code) {
        broadcast(current);
        return ack({ ok: true, code });
      }
      const room = rooms.get(code);
      if (!room) return ack({ ok: false, error: "Room not found. Double-check the code with your friend." });
      if (room.players.size >= 2) return ack({ ok: false, error: "That room is already full." });

      leaveCurrentRoom();
      const player = addPlayer(room, socket, payload);
      notify(room, playerId, `${player.name} joined`);
      broadcast(room);
      ack({ ok: true, code });
    });

    socket.on("quickMatch", (payload = {}, ack) => {
      ack = safeAck(ack);
      leaveCurrentRoom();
      let room = [...rooms.values()]
        .filter(
          (r) =>
            r.isPublic &&
            r.phase === "waiting" &&
            r.players.size === 1 &&
            [...r.players.values()].every((p) => p.connected)
        )
        .sort((a, b) => a.createdAt - b.createdAt)[0];
      const created = !room;
      if (!room) room = createRoom(true);
      const player = addPlayer(room, socket, payload);
      if (!created) notify(room, playerId, `${player.name} joined`);
      broadcast(room);
      ack({ ok: true, code: room.code, created });
    });

    socket.on("leaveRoom", (_payload, ack) => {
      leaveCurrentRoom();
      socket.emit("room", null);
      safeAck(ack)({ ok: true });
    });

    socket.on("setReady", (payload = {}) => {
      const { room, player } = currentRoomAndPlayer();
      if (!room || (room.phase !== "waiting" && room.phase !== "countdown")) return;
      player.ready = payload.ready === true;
      if (!player.ready) cancelCountdown(room);
      maybeStartCountdown(room);
      broadcast(room);
    });

    socket.on("setWeapon", (payload = {}) => {
      const { room, player } = currentRoomAndPlayer();
      if (!room || room.phase === "playing" || room.phase === "countdown") return;
      player.weapon = cleanWeapon(payload.weapon);
      broadcast(room);
    });

    socket.on("setName", (payload = {}) => {
      const { room, player } = currentRoomAndPlayer();
      if (!room) return;
      player.name = cleanName(payload.name);
      broadcast(room);
    });

    // The client decides *where* it hit (pose detection runs on the device);
    // the server decides *whether* the shot is allowed and how much it hurts.
    socket.on("shoot", (payload = {}, ack) => {
      ack = safeAck(ack);
      const { room, player } = currentRoomAndPlayer();
      if (!room || room.phase !== "playing") return ack({ ok: false, reason: "not_playing" });

      const target = opponentOf(room, playerId);
      if (!target) return ack({ ok: false, reason: "no_opponent" });
      if (!target.connected) return ack({ ok: false, reason: "opponent_offline" });

      const weapon = WEAPONS[player.weapon];
      const now = Date.now();
      if (now - player.lastShotAt < weapon.cooldownMs - opts.cooldownToleranceMs) {
        return ack({ ok: false, reason: "cooldown" });
      }
      player.lastShotAt = now;
      player.stats.shots += 1;

      const zone = ZONES.includes(payload.zone) ? payload.zone : null;
      if (!zone) {
        const ts = socketFor(target);
        if (ts) ts.emit("shotFired", { by: player.publicId, weapon: player.weapon });
        return ack({ ok: true, hit: false });
      }

      const multiplier = payload.far === true ? weapon.farMultiplier : 1;
      const damage = Math.max(1, Math.round(weapon.damage[zone] * multiplier));
      target.health = Math.max(0, target.health - damage);
      player.stats.hits += 1;
      player.stats.damage += damage;
      if (zone === "head") player.stats.headshots += 1;

      io.to(room.code).emit("hit", {
        by: player.publicId,
        target: target.publicId,
        weapon: player.weapon,
        zone,
        damage,
        targetHealth: target.health,
      });
      if (target.health <= 0) endMatch(room, playerId, "eliminated");
      broadcast(room);
      ack({ ok: true, hit: true, zone, damage, targetHealth: target.health });
    });

    socket.on("rematch", () => {
      const { room, player } = currentRoomAndPlayer();
      if (!room || room.phase !== "ended") return;
      resetForNewRound(room);
      notify(room, playerId, `${player.name} wants a rematch. Ready up!`);
      broadcast(room);
    });

    socket.on("disconnect", () => {
      // A newer socket already took over for this player: nothing to do.
      if (socketOfPlayer.get(playerId) !== socket.id) return;
      socketOfPlayer.delete(playerId);

      const room = roomOf(playerId);
      if (!room) return;
      const player = room.players.get(playerId);
      player.connected = false;
      player.socketId = null;
      clearPlayerTimer(player);

      const scheduleRemoval = () => {
        player.disconnectDeadline = Date.now() + opts.lobbyGraceMs;
        player.timer = setTimeout(() => removePlayer(room, playerId), opts.lobbyGraceMs);
      };

      if (room.phase === "playing") {
        player.disconnectDeadline = Date.now() + opts.reconnectGraceMs;
        player.timer = setTimeout(() => {
          player.timer = null;
          const opponent = opponentOf(room, playerId);
          if (opponent && room.phase === "playing") endMatch(room, opponent.playerId, "forfeit");
          scheduleRemoval();
          broadcast(room);
        }, opts.reconnectGraceMs);
        notify(room, playerId, `${player.name} lost connection. Waiting for them to come back…`);
      } else {
        if (room.phase === "countdown") cancelCountdown(room);
        player.ready = false;
        scheduleRemoval();
      }
      broadcast(room);
    });
  });

  function close() {
    for (const room of [...rooms.values()]) deleteRoom(room);
    // io.close() also closes the underlying HTTP server.
    return new Promise((resolve) => io.close(() => resolve()));
  }

  return { app, io, httpServer, rooms, close };
}

module.exports = { createGameServer, WEAPONS };

if (require.main === module) {
  const { httpServer } = createGameServer();
  const PORT = process.env.PORT || 3001;
  const scheme = httpServer instanceof https.Server ? "https" : "http";
  httpServer.listen(PORT, () => console.log(`D3ATHSYNC server running on ${scheme}://0.0.0.0:${PORT}`));
}
