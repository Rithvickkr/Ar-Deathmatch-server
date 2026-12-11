"use strict";

const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { io: connect } = require("socket.io-client");
const { createGameServer, WEAPONS } = require("../server");

let game;
let url;
const clients = [];

beforeEach(async () => {
  game = createGameServer({ countdownMs: 50, reconnectGraceMs: 150, lobbyGraceMs: 150, cooldownToleranceMs: 0 });
  await new Promise((resolve) => game.httpServer.listen(0, resolve));
  url = `http://localhost:${game.httpServer.address().port}`;
});

afterEach(async () => {
  while (clients.length) clients.pop().disconnect();
  await game.close();
});

const newPlayerId = () => crypto.randomUUID();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function client(playerId = newPlayerId()) {
  const socket = connect(url, { auth: { playerId }, transports: ["websocket"], reconnection: false });
  clients.push(socket);
  socket.latest = undefined;
  socket.on("room", (r) => (socket.latest = r));
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("connect_error", reject);
  });
  socket.playerId = playerId;
  return socket;
}

const call = (socket, event, payload) => new Promise((resolve) => socket.emit(event, payload, resolve));

async function until(socket, predicate, timeoutMs = 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (socket.latest !== undefined && predicate(socket.latest)) return socket.latest;
    await wait(5);
  }
  throw new Error(`timed out; last state: ${JSON.stringify(socket.latest)}`);
}

async function startedMatch(weaponA = "pistol", weaponB = "pistol") {
  const a = await client();
  const b = await client();
  const { code } = await call(a, "createRoom", { name: "Alice", weapon: weaponA });
  const joined = await call(b, "joinRoom", { code: code.toLowerCase(), name: "Bob", weapon: weaponB });
  assert.equal(joined.ok, true);
  a.emit("setReady", { ready: true });
  b.emit("setReady", { ready: true });
  await until(a, (r) => r && r.phase === "playing");
  await until(b, (r) => r && r.phase === "playing");
  return { a, b, code };
}

test("rejects connections without a valid player id", async () => {
  const socket = connect(url, { auth: { playerId: "x" }, transports: ["websocket"], reconnection: false });
  clients.push(socket);
  const err = await new Promise((resolve) => socket.once("connect_error", resolve));
  assert.equal(err.message, "invalid_player_id");
});

test("create, join, ready → countdown → playing", async () => {
  const { a, b } = await startedMatch();
  const state = a.latest;
  assert.equal(state.players.length, 2);
  assert.ok(state.players.every((p) => p.health === 100));
  assert.notEqual(a.latest.youId, b.latest.youId);
  // The reconnect credential must never be broadcast.
  assert.ok(!JSON.stringify(state).includes(b.playerId));
});

test("room codes avoid look-alike characters", async () => {
  const a = await client();
  const { code } = await call(a, "createRoom", {});
  assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{5}$/);
});

test("join errors: missing room and full room", async () => {
  const a = await client();
  const b = await client();
  const c = await client();
  assert.equal((await call(a, "joinRoom", { code: "ZZZZZ" })).ok, false);
  const { code } = await call(a, "createRoom", {});
  assert.equal((await call(b, "joinRoom", { code })).ok, true);
  const full = await call(c, "joinRoom", { code });
  assert.equal(full.ok, false);
  assert.match(full.error, /full/);
});

test("server computes damage from weapon + zone and ignores client damage", async () => {
  const { a, b } = await startedMatch("sniper", "pistol");
  const res = await call(a, "shoot", { zone: "head", damage: 9999 });
  assert.deepEqual(
    { hit: res.hit, damage: res.damage, targetHealth: res.targetHealth },
    { hit: true, damage: WEAPONS.sniper.damage.head, targetHealth: 100 - WEAPONS.sniper.damage.head }
  );
  const bState = await until(b, (r) => r.players.find((p) => p.id === r.youId).health < 100);
  assert.equal(bState.players.find((p) => p.id === bState.youId).health, 40);
});

test("cooldown is enforced server-side", async () => {
  const { a } = await startedMatch("sniper");
  assert.equal((await call(a, "shoot", { zone: "body" })).ok, true);
  const second = await call(a, "shoot", { zone: "body" });
  assert.deepEqual(second, { ok: false, reason: "cooldown" });
});

test("shotgun far-range multiplier and miss handling", async () => {
  const { a, b } = await startedMatch("shotgun");
  const missSeen = new Promise((resolve) => b.once("shotFired", resolve));
  assert.deepEqual(await call(a, "shoot", { zone: null }), { ok: true, hit: false });
  await missSeen;
  await wait(WEAPONS.shotgun.cooldownMs);
  const far = await call(a, "shoot", { zone: "body", far: true });
  assert.equal(far.damage, Math.round(WEAPONS.shotgun.damage.body * WEAPONS.shotgun.farMultiplier));
});

test("shots are rejected outside a match", async () => {
  const a = await client();
  await call(a, "createRoom", {});
  assert.deepEqual(await call(a, "shoot", { zone: "head" }), { ok: false, reason: "not_playing" });
});

test("eliminating the opponent ends the match; rematch resets", async () => {
  const { a, b } = await startedMatch("pistol");
  for (let i = 0; i < 5; i++) {
    await call(a, "shoot", { zone: "head" });
    await wait(WEAPONS.pistol.cooldownMs);
  }
  const ended = await until(a, (r) => r.phase === "ended");
  assert.equal(ended.winnerId, ended.youId);
  assert.equal(ended.endReason, "eliminated");
  const stats = ended.players.find((p) => p.id === ended.youId).stats;
  assert.deepEqual(stats, { shots: 5, hits: 5, headshots: 5, damage: 100 });

  b.emit("rematch");
  const reset = await until(a, (r) => r.phase === "waiting");
  assert.ok(reset.players.every((p) => p.health === 100 && !p.ready));
});

test("a stranger connecting cannot take over a disconnected player's seat", async () => {
  const { a, b, code } = await startedMatch();
  b.disconnect();
  await until(a, (r) => r.players.some((p) => !p.connected));
  const stranger = await client();
  await wait(20);
  assert.equal(stranger.latest, null); // not placed in any room
  assert.equal((await call(stranger, "joinRoom", { code })).ok, false);
});

test("reconnecting with the same player id restores the seat mid-match", async () => {
  const { a, b } = await startedMatch();
  await call(a, "shoot", { zone: "body" });
  b.disconnect();
  await until(a, (r) => r.players.some((p) => !p.connected));
  const b2 = await client(b.playerId);
  const state = await until(b2, (r) => r && r.phase === "playing");
  assert.equal(state.players.find((p) => p.id === state.youId).health, 100 - WEAPONS.pistol.damage.body);
  await until(a, (r) => r.players.every((p) => p.connected));
});

test("dropping out mid-match for too long forfeits", async () => {
  const { a, b } = await startedMatch();
  b.disconnect();
  const ended = await until(a, (r) => r.phase === "ended", 2000);
  assert.equal(ended.winnerId, ended.youId);
  assert.equal(ended.endReason, "forfeit");
});

test("leaving mid-match forfeits and the other player becomes host", async () => {
  const { a, b } = await startedMatch();
  await call(a, "leaveRoom");
  const state = await until(b, (r) => r.players.length === 1);
  assert.equal(state.phase, "ended");
  assert.equal(state.winnerId, state.youId);
  assert.equal(state.players[0].isHost, true);
});

test("quick match pairs two players into the same public room", async () => {
  const a = await client();
  const b = await client();
  const first = await call(a, "quickMatch", { name: "A" });
  const second = await call(b, "quickMatch", { name: "B" });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(first.code, second.code);
  const state = await until(a, (r) => r.players.length === 2);
  assert.equal(state.isPublic, true);
});

test("unready during countdown cancels it", async () => {
  await game.close();
  game = createGameServer({ countdownMs: 300 });
  await new Promise((resolve) => game.httpServer.listen(0, resolve));
  url = `http://localhost:${game.httpServer.address().port}`;
  const a = await client();
  const b = await client();
  const { code } = await call(a, "createRoom", {});
  await call(b, "joinRoom", { code });
  a.emit("setReady", { ready: true });
  b.emit("setReady", { ready: true });
  await until(a, (r) => r.phase === "countdown");
  b.emit("setReady", { ready: false });
  await until(a, (r) => r.phase === "waiting");
  await wait(350);
  assert.equal(a.latest.phase, "waiting");
});
