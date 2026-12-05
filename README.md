# Ronda Online — private game server

Standalone Colyseus 0.17 server for the Ronda Online APK (1v1, first to 21).
The server is authoritative: it deals the cards and only ever sends each
player their own hand.

## Run locally

```bash
npm install
npm start          # listens on 0.0.0.0:2567 (PORT env to change)
npm test           # rule logic tests
```

Health check: `GET /` or `GET /health` → `{"ok":true}`.

## Deploy (any Node host: Render, Railway, Fly.io, a VPS…)

- Build command: `npm install`
- Start command: `npm start`
- Environment: the host usually injects `PORT` automatically; the server
  reads it (default 2567). No other env vars, no credentials.
- The host must support WebSockets and give you a public HTTPS URL.
  Your game URL for the app is the same host with `wss://`, e.g.
  `wss://your-service.onrender.com`.
- Dockerfile included for Docker-based hosts.

## How clients connect

- Quick match: Colyseus `joinOrCreate("ronda", { username })`
- Private room: creator `create("ronda", { key: "code:ABC123", create: true, username })`;
  friend first calls `GET /room-by-code/ABC123` → `{ roomId }`, then
  `joinById(roomId, { username })`.
- Messages: client sends `announce {declare}`, `play {cardId}`, `rematch`,
  `sync`; server sends `welcome`, `state`, `error`.

## Versions

- Server: `colyseus@0.17.11` (pinned), Node ≥ 20.
- Verified client: `@colyseus/sdk@0.17.43`.
  (`colyseus.js@0.16.x` does NOT work against this server.)
