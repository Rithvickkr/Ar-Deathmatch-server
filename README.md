# D3ATHSYNC server

Real-time game server for [D3ATHSYNC](https://github.com/Rithvickkr/D3ATHSYNC), a 1v1 AR deathmatch. Node.js +
Express + Socket.IO. All state lives in memory; there is no database.

## Run

```bash
cd ar-deathmatch-backend
npm install
npm start        # http://localhost:3001
npm test         # integration tests (node:test + socket.io-client)
```

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3001` | Port to listen on |
| `SSL_KEY_FILE`, `SSL_CERT_FILE` | *(unset)* | Serve over HTTPS with this key/cert (for testing on phones over Wi-Fi). Hosts like Render terminate TLS for you, so leave unset there. |
| `ALLOWED_ORIGINS` | *(empty)* | Comma-separated extra origins allowed by CORS (`*` allows all). `https://ar-deathmatch-frontend*.vercel.app`, localhost and private LAN addresses are always allowed. |

## How it works

- **Identity:** each browser tab sends a random `playerId` in the Socket.IO handshake (`auth.playerId`). It is the
  reconnect credential: reconnecting with the same id puts you back in your seat, even mid-match. It is never broadcast;
  other players only see a random public id.
- **Rooms:** 5-character codes without look-alike characters (no 0/O, 1/I/L). Max 2 players. Quick Match pairs players in
  public rooms.
- **Match flow (server-owned):** `waiting` → both ready → `countdown` (5 s) → `playing` → `ended` → `rematch` → `waiting`.
- **Shots:** the client sends the hit zone it detected (`head` / `body` / `legs` / `null`). The server rejects shots
  outside `playing`, enforces the weapon cooldown, and computes damage from `weapons.js`. Client-sent damage is ignored.
- **Disconnects:** mid-match, a player has 20 s to reconnect before forfeiting. Outside a match, a seat is held for 60 s.
  Leaving mid-match forfeits.

## Socket API

Client → server (all accept an optional ack callback):

| Event | Payload | Ack |
|---|---|---|
| `createRoom` | `{ name, weapon }` | `{ ok, code }` |
| `joinRoom` | `{ code, name, weapon }` | `{ ok, code }` or `{ ok: false, error }` |
| `quickMatch` | `{ name, weapon }` | `{ ok, code, created }` |
| `leaveRoom` | – | `{ ok }` |
| `setReady` | `{ ready }` | – |
| `setWeapon` | `{ weapon }` | – (only outside a match) |
| `setName` | `{ name }` | – |
| `shoot` | `{ zone, far }` | `{ ok, hit, zone, damage, targetHealth }` or `{ ok: false, reason }` |
| `rematch` | – | – |

Server → client:

| Event | Payload |
|---|---|
| `room` | Full room snapshot (`code`, `phase`, `countdownMsLeft`, `players[]`, `winnerId`, `endReason`, `youId`), or `null` when not in a room |
| `hit` | `{ by, target, weapon, zone, damage, targetHealth }` |
| `shotFired` | `{ by, weapon }`: the opponent fired and missed |
| `notice` | `{ text }`: e.g. "Alice joined" |

HTTP: `GET /` (alive check) and `GET /health` (JSON counts).

Weapon balance lives in [`ar-deathmatch-backend/weapons.js`](ar-deathmatch-backend/weapons.js). Keep it in sync with
`lib/weapons.ts` in the frontend.
