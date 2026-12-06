// Rare-features tests: king of the table, sudden death (unit + decision),
// golden card, daily challenge endpoints, friend challenge flow, ELO,
// level matchmaking, clans, stickers.
// Starts the server on PORT 2572. Run: node test-rare.mjs
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import assert from "node:assert";
import { Client } from "../ronda-ws-test/node_modules/@colyseus/sdk/build/index.mjs";

const PORT = 2572;
const BASE = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}`;

// --- unit: sudden-death decision (extracted from LOGIC block) --------------
const src = readFileSync(new URL("./server.js", import.meta.url), "utf8");
const block = src.split("// === LOGIC START ===")[1].split("// === LOGIC END ===")[0];
const { matchEndDecision } = new Function(block + "\nreturn { matchEndDecision };")();

const server = spawn("node", ["server.js"], {
  cwd: new URL("./", import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT) },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return; } catch {}
    await sleep(400);
  }
  throw new Error("server did not start: " + serverLog.slice(-800));
}
async function getJSON(path) { const r = await fetch(BASE + path); return r.json(); }
async function postJSON(path, body) {
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}
function assert2(cond, msg) { if (!cond) throw new Error(msg); }

function makePlayer(name) {
  return { name, room: null, seat: -99, welcome: null, state: null, errors: [], stickers: [], kingEliminated: null, actedFor: "", allEvents: [] };
}
function wire(P) {
  P.room.onMessage("welcome", (w) => { P.welcome = w; P.seat = w.seat; });
  P.room.onMessage("state", (st) => {
    P.state = st; P.seat = st.seat;
    for (const e of st.events || []) P.allEvents.push(e);
  });
  P.room.onMessage("error", (e) => { P.errors.push(e); });
  P.room.onMessage("sticker", (s) => { P.stickers.push(s); });
  P.room.onMessage("king_eliminated", (k) => { P.kingEliminated = k; });
  P.room.onError((code, msg) => console.log("  ", P.name, "room error", code, msg));
}
async function joinRoom(P, roomPromise) { P.room = await roomPromise; wire(P); P.room.send("sync"); return P; }
async function createPrivate(P, code, opts) {
  return joinRoom(P, new Client(WS).create("ronda", { key: "code:" + code, create: true, username: P.name, ...opts }));
}
async function joinPrivate(P, code, opts = {}) {
  const lookup = await getJSON("/room-by-code/" + code);
  assert2(lookup.ok, "room-by-code lookup failed for " + code);
  return joinRoom(P, new Client(WS).joinById(lookup.roomId, { username: P.name, ...opts }));
}
async function leaveAll(players) {
  for (const P of players) { try { if (P.room) await P.room.leave(); } catch {} }
  await sleep(600);
}
function sigOf(st) {
  return [st.phase, st.round, st.turn, (st.hand || []).map((c) => c.id).join(","),
    (st.table || []).map((c) => c.id).join(","), st.deckCount,
    (st.announceDecided || []).join(""), (st.scores || []).join("-")].join("|");
}
function autoAct(P) {
  const st = P.state; if (!st) return;
  const sig = sigOf(st);
  if (P.actedFor === sig) return;
  if (st.phase === "announce" && !(st.announceDecided || [])[P.seat]) {
    P.actedFor = sig; P.room.send("announce", { declare: true });
  } else if (st.phase === "play" && st.turn === P.seat && st.hand && st.hand.length) {
    P.actedFor = sig; P.room.send("play", { cardId: st.hand[0].id });
  }
}
async function drive(players, { until, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(100);
    for (const P of players) {
      if (!P.state) continue;
      if (until(P.state, players)) return true;
      autoAct(P);
    }
    if (players.some((P) => P.state && until(P.state, players))) return true;
  }
  return false;
}

const results = [];
async function runCase(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push(["PASS", name]);
    console.log(`PASS ${name} (${Math.round((Date.now() - t0) / 1000)}s)`);
  } catch (e) {
    results.push(["FAIL", name]);
    console.log(`FAIL ${name}: ${e.message}`);
  }
}

await waitHealth();

await runCase("sudden death decision (unit)", async () => {
  assert.equal(matchEndDecision([10, 9], 11, false, false), "continue");
  assert.equal(matchEndDecision([11, 9], 11, false, false), "end");
  assert.equal(matchEndDecision([11, 11], 11, false, false), "sudden");
  assert.equal(matchEndDecision([12, 12], 11, false, true), "sudden");
  assert.equal(matchEndDecision([13, 12], 11, true, false), "continue"); // mid-round: keep playing
  assert.equal(matchEndDecision([13, 12], 11, true, true), "end");       // deck end with leader
  assert.equal(matchEndDecision([12, 12], 11, true, true), "continue");  // still tied: another cycle
});

await runCase("daily challenge endpoints (best score kept, sorted)", async () => {
  const date = "2026-12-06";
  let r = await postJSON("/daily", { username: "DailyA", score: 7, date });
  assert2(r.json.ok && r.json.best === 7, "first score not stored");
  r = await postJSON("/daily", { username: "DailyA", score: 3, date });
  assert2(r.json.best === 7, "lower score overwrote best");
  r = await postJSON("/daily", { username: "DailyB", score: 12, date });
  assert2(r.json.ok, "second user score failed");
  const g = await getJSON("/daily?date=" + date);
  assert2(g.ok && g.leaders.length >= 2, "daily leaders missing");
  assert2(g.leaders[0].username === "DailyB" && g.leaders[0].score === 12, "daily not sorted desc");
  const bad = await postJSON("/daily", { username: "DailyA", score: 99999, date });
  assert2(bad.status === 400, "oversized score accepted");
});

await runCase("friend challenge flow (post, consume once)", async () => {
  let r = await postJSON("/challenge", { from: "ChalA", to: "ChalB", code: "ABC123" });
  assert2(r.json.ok, "challenge post failed");
  let g = await getJSON("/challenge?username=ChalB");
  assert2(g.challenge && g.challenge.from === "ChalA" && g.challenge.code === "ABC123", "challenge not delivered");
  g = await getJSON("/challenge?username=ChalB");
  assert2(g.challenge === null, "challenge not consumed");
  r = await postJSON("/challenge", { from: "ChalA", to: "ChalA", code: "ABC123" });
  assert2(r.status === 400, "self-challenge accepted");
});

await runCase("clans (register + ranking)", async () => {
  let r = await postJSON("/clan", { username: "ClanU1", clan: "أسود الأطلس" });
  assert2(r.json.ok, "clan register failed");
  await postJSON("/clan", { username: "ClanU2", clan: "أسود الأطلس" });
  const g = await getJSON("/clans?username=ClanU1");
  assert2(g.ok && g.myClan === "أسود الأطلس", "myClan missing");
  const mine = g.clans.find((c) => c.clan === "أسود الأطلس");
  assert2(mine && mine.members === 2, "clan members != 2");
});

await runCase("stickers (whitelist + broadcast)", async () => {
  const A = makePlayer("StkA"), B = makePlayer("StkB");
  await createPrivate(A, "STK001", { targetScore: 11 });
  await joinPrivate(B, "STK001");
  await sleep(500);
  A.room.send("sticker", { id: "crown" });
  A.room.send("sticker", { id: "evil<script>" });
  await sleep(600);
  assert2(B.stickers.length === 1 && B.stickers[0].id === "crown", "valid sticker not broadcast / invalid leaked: " + JSON.stringify(B.stickers));
  await leaveAll([A, B]);
});

await runCase("level matchmaking (prefers host within ±3)", async () => {
  const H1 = makePlayer("MMHost10"), H2 = makePlayer("MMHost50");
  await joinRoom(H1, new Client(WS).create("ronda", { username: H1.name, level: 10 }));
  await joinRoom(H2, new Client(WS).create("ronda", { username: H2.name, level: 50 }));
  await sleep(400);
  const g = await getJSON("/matchmake?level=12");
  assert2(g.ok && g.roomId === H1.room.roomId, "matchmake did not prefer level-10 host: " + JSON.stringify(g));
  const g2 = await getJSON("/matchmake?level=48");
  assert2(g2.roomId === H2.room.roomId, "matchmake did not prefer level-50 host");
  await leaveAll([H1, H2]);
});

await runCase("golden card present + bonus event fires", async () => {
  let sawGoldenEvent = false;
  for (let attempt = 0; attempt < 4 && !sawGoldenEvent; attempt++) {
    const A = makePlayer("GoldA" + attempt), B = makePlayer("GoldB" + attempt);
    await createPrivate(A, "GLD00" + attempt, { targetScore: 11 });
    await joinPrivate(B, "GLD00" + attempt);
    const done = await drive([A, B], { until: (st) => st.phase === "match_end", timeoutMs: 90000 });
    assert2(done, "golden test match did not finish");
    assert2(A.state.goldenCard && typeof A.state.goldenCard === "string", "goldenCard missing from state");
    const ev = [...A.allEvents, ...B.allEvents].find((e) => e.type === "golden");
    if (ev) { assert2(ev.points === 1, "golden event points != 1"); sawGoldenEvent = true; }
    await leaveAll([A, B]);
  }
  assert2(sawGoldenEvent, "no golden capture event in 4 matches");
});

await runCase("elo updates after online match", async () => {
  const A = makePlayer("EloA"), B = makePlayer("EloB");
  await createPrivate(A, "ELO001", { targetScore: 11 });
  await joinPrivate(B, "ELO001");
  const done = await drive([A, B], { until: (st) => st.phase === "match_end", timeoutMs: 90000 });
  assert2(done, "elo match did not finish");
  const winnerName = A.state.winner === A.seat ? "EloA" : "EloB";
  const loserName = winnerName === "EloA" ? "EloB" : "EloA";
  const ew = await getJSON("/elo?username=" + winnerName);
  const el = await getJSON("/elo?username=" + loserName);
  assert2(ew.rating > 1200 && ew.games === 1, "winner elo not raised: " + JSON.stringify(ew));
  assert2(el.rating < 1200 && el.games === 1, "loser elo not lowered: " + JSON.stringify(el));
  const lb = await getJSON("/leaderboard");
  const entry = lb.leaders.find((l) => l.username === winnerName);
  assert2(entry && typeof entry.elo === "number", "leaderboard missing elo");
  await leaveAll([A, B]);
});

await runCase("king of the table (loser replaced, streak tracked)", async () => {
  const A = makePlayer("KingA"), B = makePlayer("KingB");
  await createPrivate(A, "KNG001", { targetScore: 11, king: true });
  await joinPrivate(B, "KNG001");
  const done = await drive([A, B], { until: (st) => st.phase === "match_end", timeoutMs: 90000 });
  assert2(done, "king match did not finish");
  await sleep(800);
  const winner = A.state.winner === A.seat ? A : B;
  const loser = winner === A ? B : A;
  assert2(loser.kingEliminated, "loser did not receive king_eliminated");
  assert2(loser.state.seat === -1, "loser not moved to spectator seat -1");
  assert2(winner.state.kingStreak === 1, "king streak != 1: " + winner.state.kingStreak);
  assert2(winner.state.kingSeat === winner.seat, "kingSeat mismatch");
  // New challenger takes the freed seat -> next match starts vs the king.
  const C = makePlayer("KingC");
  await joinPrivate(C, "KNG001");
  const started = await drive([winner, C], {
    until: (st) => st.phase === "announce" || st.phase === "play",
    timeoutMs: 15000,
  });
  assert2(started, "challenger match did not start");
  assert2(winner.state.kingStreak === 1, "king streak lost on new match");
  await leaveAll([A, B, C]);
});

const failed = results.filter((r) => r[0] === "FAIL");
console.log(`\n${results.length - failed.length}/${results.length} rare-feature tests passed.`);
server.kill("SIGTERM");
process.exit(failed.length ? 1 : 0);
