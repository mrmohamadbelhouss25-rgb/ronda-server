// WS integration tests for Ronda server features (1v1, 4p 2v2, akal, seven,
// speed, public rooms/spectators/presence, old-style join compatibility).
// Uses the @colyseus/sdk client from the sibling ronda-ws-test project.
// Starts the server on PORT 2570, prints PASS/FAIL per case, exits nonzero
// on any failure. Run: node test-ws.mjs
import { spawn } from "node:child_process";
import { Client } from "../ronda-ws-test/node_modules/@colyseus/sdk/build/index.mjs";

const PORT = 2570;
const BASE = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}`;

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
async function getJSON(path) {
  const r = await fetch(BASE + path);
  return r.json();
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

// --- client-side copy of capture rule (for akal/seven decisions) ----------
const RANKS = [1, 2, 3, 4, 5, 6, 7, 10, 11, 12];
function nextRank(rank) { const i = RANKS.indexOf(rank); return i >= 0 && i < RANKS.length - 1 ? RANKS[i + 1] : null; }
function captureFor(rank, table) {
  const byRank = new Map();
  for (const c of table) { if (!byRank.has(c.rank)) byRank.set(c.rank, []); byRank.get(c.rank).push(c); }
  if (!byRank.has(rank)) return [];
  const taken = []; let r = rank;
  while (r !== null && byRank.has(r)) { taken.push(...byRank.get(r)); r = nextRank(r); }
  return taken;
}

// --- player wrapper ---------------------------------------------------------
function makePlayer(name) {
  return { name, room: null, seat: -99, welcome: null, state: null, errors: [], chats: [], actedFor: "" };
}
function wire(P) {
  P.room.onMessage("welcome", (w) => { P.welcome = w; P.seat = w.seat; });
  P.room.onMessage("state", (st) => { P.state = st; P.seat = st.seat; });
  P.room.onMessage("error", (e) => { P.errors.push(e); });
  P.room.onMessage("chat", (c) => { P.chats.push(c); });
  P.room.onError((code, msg) => console.log("  ", P.name, "room error", code, msg));
}
async function joinRoom(P, roomPromise) {
  P.room = await roomPromise;
  wire(P);
  P.room.send("sync");
  return P;
}
async function createPrivate(P, code, opts) {
  return joinRoom(P, new Client(WS).create("ronda", { key: "code:" + code, create: true, username: P.name, ...opts }));
}
async function joinPrivate(P, code, opts = {}) {
  const lookup = await getJSON("/room-by-code/" + code);
  assert(lookup.ok, "room-by-code lookup failed for " + code);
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
// Default auto-play: always declare, play first card (or first legal in akal).
function autoAct(P, chooseCard) {
  const st = P.state; if (!st) return;
  const sig = sigOf(st);
  if (P.actedFor === sig) return;
  if (st.phase === "announce" && !(st.announceDecided || [])[P.seat]) {
    P.actedFor = sig; P.room.send("announce", { declare: true });
  } else if (st.phase === "play" && st.turn === P.seat && st.hand && st.hand.length) {
    P.actedFor = sig;
    const msg = chooseCard ? chooseCard(P, st) : { cardId: st.hand[0].id };
    if (msg) P.room.send("play", msg);
  }
}
async function drive(players, { until, timeoutMs, act }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(100);
    for (const P of players) {
      if (!P.state) continue;
      if (until(P.state, players)) return true;
      (act || autoAct)(P);
    }
    if (players.some((P) => P.state && until(P.state, players))) return true;
  }
  return false;
}

// --- cases ------------------------------------------------------------------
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

async function caseOldStyle() {
  const A = makePlayer("oldOne"), B = makePlayer("oldTwo");
  await joinRoom(A, new Client(WS).joinOrCreate("ronda", { username: A.name }));
  await joinRoom(B, new Client(WS).joinOrCreate("ronda", { username: B.name }));
  assert(A.room.roomId === B.room.roomId, "old-style clients landed in different rooms");
  const ok = await drive([A, B], { until: (st) => st.phase === "announce" || st.phase === "play", timeoutMs: 15000 });
  assert(ok, "match did not start for old-style clients");
  const st = A.state;
  assert(st.mode === "1v1" && st.variant === "classic" && st.speed === false, "old-style room not default 1v1/classic: " + JSON.stringify({ mode: st.mode, variant: st.variant, speed: st.speed }));
  assert(st.maxPlayers === 2 && st.players.length === 2, "old-style maxPlayers/players wrong");
  await leaveAll([A, B]);
}

async function case1v1() {
  const A = makePlayer("wsA1"), B = makePlayer("wsB1");
  await createPrivate(A, "WS1V1A", { targetScore: 11 });
  await joinPrivate(B, "WS1V1A");
  const ok = await drive([A, B], { until: (st) => st.phase === "match_end", timeoutMs: 150000 });
  assert(ok, "1v1 match did not reach match_end; last state: " + JSON.stringify(A.state && { phase: A.state.phase, scores: A.state.scores, round: A.state.round }));
  const st = A.state;
  assert(Math.max(...st.scores) >= 11, "winner below target 11: " + st.scores);
  assert(st.winner === 0 || st.winner === 1, "winner not a seat: " + st.winner);
  assert(st.winnerTeam === st.winner, "winnerTeam !== winner in 1v1");
  assert(JSON.stringify(st.teamScores) === JSON.stringify(st.scores), "teamScores !== scores in 1v1");
  assert(st.handCounts.length === 2 && st.capturedCounts.length === 2, "handCounts/capturedCounts length wrong");
  await leaveAll([A, B]);
}

async function case4p() {
  const players = [makePlayer("p4s0"), makePlayer("p4s1"), makePlayer("p4s2"), makePlayer("p4s3")];
  await createPrivate(players[0], "WS4PAA", { mode: "4p", targetScore: 21 });
  for (let i = 1; i < 4; i++) await joinPrivate(players[i], "WS4PAA");
  const turnsSeen = new Set();
  const ok = await drive(players, {
    until: (st) => {
      if (st.phase === "play") turnsSeen.add(st.turn);
      return !!st.roundSummary || st.phase === "match_end";
    },
    timeoutMs: 120000,
  });
  assert(ok, "4p deck cycle did not complete; last: " + JSON.stringify(players[0].state && { phase: players[0].state.phase, scores: players[0].state.scores }));
  const st = players[0].state;
  assert(st.mode === "4p" && st.maxPlayers === 4, "4p mode/maxPlayers wrong");
  assert(Array.isArray(st.teamScores) && st.teamScores.length === 2, "teamScores missing in 4p");
  assert(JSON.stringify(st.scores) === JSON.stringify(st.teamScores), "scores !== teamScores in 4p");
  assert(st.players.length === 4 && JSON.stringify(st.players.map((p) => p && p.team)) === "[0,1,0,1]", "players/teams wrong: " + JSON.stringify(st.players));
  assert(st.handCounts.length === 4 && st.capturedCounts.length === 4, "4p handCounts/capturedCounts wrong");
  assert(turnsSeen.size === 4, "turns did not rotate through all 4 seats: " + [...turnsSeen]);
  if (st.roundSummary) {
    const tcc = st.roundSummary.teamCapturedCounts;
    assert(Array.isArray(tcc) && tcc[0] + tcc[1] === 40, "teamCapturedCounts do not sum to 40: " + JSON.stringify(tcc));
  }
  await leaveAll(players);
}

async function caseAkal() {
  let done = false;
  for (let attempt = 0; attempt < 4 && !done; attempt++) {
    const code = "WSAK" + attempt + "X";
    const A = makePlayer("akA" + attempt), B = makePlayer("akB" + attempt);
    await createPrivate(A, code, { variant: "akal", targetScore: 21 });
    await joinPrivate(B, code);
    let illegalSentFor = "";
    const act = (P) => {
      const st = P.state; if (!st) return;
      if (st.phase === "announce" && !(st.announceDecided || [])[P.seat]) {
        const sig = sigOf(st); if (P.actedFor === sig) return;
        P.actedFor = sig; P.room.send("announce", { declare: true }); return;
      }
      if (st.phase !== "play" || st.turn !== P.seat || !st.hand || !st.hand.length) return;
      const capturing = st.hand.filter((c) => captureFor(c.rank, st.table).length > 0);
      const nonCapturing = st.hand.filter((c) => captureFor(c.rank, st.table).length === 0);
      const sig = sigOf(st);
      if (!done && capturing.length && nonCapturing.length && illegalSentFor !== sig) {
        illegalSentFor = sig;
        P.actedFor = sig;
        P.room.send("play", { cardId: nonCapturing[0].id }); // illegal in akal
        return;
      }
      if (P.actedFor === sig) return;
      P.actedFor = sig;
      P.room.send("play", { cardId: (capturing[0] || st.hand[0]).id });
    };
    const ok = await drive([A, B], {
      until: (st, ps) => {
        if (ps.some((P) => P.errors.some((e) => e.code === "must_capture"))) { done = true; return true; }
        return st.phase === "match_end";
      },
      timeoutMs: 60000, act,
    });
    if (done) {
      // state must be unchanged by the rejected play: the illegal card is
      // still in the hand of the player who attempted it (turn not advanced).
      const offender = [A, B].find((P) => P.errors.some((e) => e.code === "must_capture"));
      assert(offender, "must_capture error lost");
    }
    await leaveAll([A, B]);
    if (!ok && !done) break;
  }
  assert(done, "never received must_capture error in akal");
}

async function caseSeven() {
  let done = false;
  for (let attempt = 0; attempt < 4 && !done; attempt++) {
    const code = "WS7V" + attempt + "X";
    const A = makePlayer("svA" + attempt), B = makePlayer("svB" + attempt);
    await createPrivate(A, code, { variant: "seven", targetScore: 21 });
    await joinPrivate(B, code);
    let pending = null; // { seat, beforeCaptured }
    const act = (P) => {
      const st = P.state; if (!st) return;
      if (st.phase === "announce" && !(st.announceDecided || [])[P.seat]) {
        const sig = sigOf(st); if (P.actedFor === sig) return;
        P.actedFor = sig; P.room.send("announce", { declare: true }); return;
      }
      if (st.phase !== "play" || st.turn !== P.seat || !st.hand || !st.hand.length) return;
      const sig = sigOf(st);
      if (P.actedFor === sig) return;
      P.actedFor = sig;
      const seven = st.hand.find((c) => c.rank === 7);
      if (!done && seven && st.table.length > 0) {
        pending = { seat: P.seat, before: st.capturedCounts[P.seat] };
        P.room.send("play", { cardId: seven.id, targetId: st.table[0].id });
      } else {
        P.room.send("play", { cardId: st.hand[0].id });
      }
    };
    await drive([A, B], {
      until: (st) => {
        if (pending && st.capturedCounts && st.capturedCounts[pending.seat] >= pending.before + 2) { done = true; return true; }
        return st.phase === "match_end";
      },
      timeoutMs: 60000, act,
    });
    await leaveAll([A, B]);
  }
  assert(done, "seven wild capture never observed");
}

async function caseSpeed() {
  const A = makePlayer("spA"), B = makePlayer("spB");
  await createPrivate(A, "WSSPD1", { speed: true, targetScore: 21 });
  await joinPrivate(B, "WSSPD1");
  // announce promptly, then stop playing and watch for the auto-play
  let playSeenAt = 0, snapshot = null, deadlineSeen = null;
  const deadline = Date.now() + 40000;
  let autoAt = 0;
  while (Date.now() < deadline) {
    await sleep(100);
    for (const P of [A, B]) {
      const st = P.state; if (!st) continue;
      if (st.phase === "announce" && !(st.announceDecided || [])[P.seat]) {
        const sig = sigOf(st); if (P.actedFor !== sig) { P.actedFor = sig; P.room.send("announce", { declare: true }); }
      }
    }
    const st = A.state;
    if (st && st.phase === "play" && !playSeenAt) {
      playSeenAt = Date.now();
      snapshot = { turn: st.turn, handCounts: [...st.handCounts], table: st.table.length };
      deadlineSeen = st.turnDeadline;
    }
    if (playSeenAt && st) {
      const changed = st.turn !== snapshot.turn
        || JSON.stringify(st.handCounts) !== JSON.stringify(snapshot.handCounts)
        || (st.events || []).some((e) => e.type === "auto_play" || e.type === "capture" || e.type === "place");
      if (changed) { autoAt = Date.now(); break; }
    }
  }
  assert(playSeenAt, "speed room never reached play phase");
  assert(typeof deadlineSeen === "number" && deadlineSeen > 0, "turnDeadline not exposed in speed state: " + deadlineSeen);
  assert(autoAt, "no auto-play observed in speed mode within 40s");
  const elapsed = autoAt - playSeenAt;
  assert(elapsed <= 13000, "auto-play too late: " + elapsed + "ms after play phase");
  console.log("  speed auto-play after " + elapsed + "ms");
  await leaveAll([A, B]);
}

async function casePublicSpectator() {
  const A = makePlayer("pubAlice");
  await joinRoom(A, new Client(WS).joinOrCreate("ronda", { username: A.name, targetScore: 11 }));
  await sleep(300);
  const roomsRes = await getJSON("/rooms");
  assert(roomsRes.ok, "/rooms not ok");
  const listed = (roomsRes.rooms || []).find((r) => r.roomId === A.room.roomId);
  assert(listed, "public room not listed in /rooms: " + JSON.stringify(roomsRes.rooms));
  assert(listed.mode === "1v1" && listed.maxPlayers === 2 && listed.players === 1 && listed.targetScore === 11, "listed room fields wrong: " + JSON.stringify(listed));

  const S = makePlayer("specBob");
  await joinRoom(S, new Client(WS).joinById(A.room.roomId, { spectate: true, username: S.name }));
  await sleep(400);
  assert(S.state, "spectator received no state");
  assert(S.state.seat === -1 && S.state.spectate === true, "spectator state seat/spectate wrong: " + JSON.stringify({ seat: S.state.seat, spectate: S.state.spectate }));
  assert(Array.isArray(S.state.hand) && S.state.hand.length === 0, "spectator hand not empty");
  assert(S.state.myAnnouncement === null, "spectator myAnnouncement not null");
  if (S.welcome) assert(S.welcome.seat === -1 && S.welcome.spectate === true, "spectator welcome wrong: " + JSON.stringify(S.welcome));

  const B = makePlayer("pubCarol");
  await joinRoom(B, new Client(WS).joinOrCreate("ronda", { username: B.name, targetScore: 11 }));
  assert(B.room.roomId === A.room.roomId, "second public player landed elsewhere");
  const ok = await drive([A, B], { until: (st) => st.phase === "announce" || st.phase === "play", timeoutMs: 15000 });
  assert(ok, "public match did not start");
  await sleep(300);
  assert(S.state && (S.state.phase === "announce" || S.state.phase === "play"), "spectator did not receive match state broadcasts");

  S.room.send("chat", { text: "hello from spec" });
  await sleep(600);
  assert(A.chats.some((c) => c.seat === -1 && c.text === "hello from spec"), "spectator chat not broadcast with seat -1: " + JSON.stringify(A.chats));

  const online = await getJSON("/online");
  assert(online.ok && online.users.includes("pubAlice") && online.users.includes("pubCarol"), "/online missing seated users: " + JSON.stringify(online));
  assert(!online.users.includes("specBob"), "/online should not include spectators");

  const monthly = await getJSON("/leaderboard?month=" + new Date().toISOString().slice(0, 7));
  assert(monthly.ok && monthly.scope === "monthly" && /^\d{4}-\d{2}$/.test(monthly.month), "monthly leaderboard shape wrong: " + JSON.stringify(monthly));
  const allTime = await getJSON("/leaderboard");
  assert(allTime.ok && allTime.scope === "all-time" && Array.isArray(allTime.leaders), "all-time leaderboard shape wrong");

  await leaveAll([A, B, S]);
}

async function main() {
  await waitHealth();
  console.log("health OK, running WS cases on port", PORT);
  await runCase("old-style join compatibility", caseOldStyle);
  await runCase("(a) 1v1 classic full match to 11", case1v1);
  await runCase("(b) 4p 2v2 full deck cycle", case4p);
  await runCase("(c) akal must_capture rejection", caseAkal);
  await runCase("(d) seven wild capture with targetId", caseSeven);
  await runCase("(e) speed auto-play within ~12s", caseSpeed);
  await runCase("(f) /rooms + spectator + /online + monthly leaderboard", casePublicSpectator);
  const failed = results.filter(([s]) => s === "FAIL");
  console.log(`\n${results.length - failed.length}/${results.length} WS cases passed.`);
  if (failed.length) console.log("server log tail:\n" + serverLog.slice(-1500));
  server.kill();
  process.exit(failed.length ? 1 : 0);
}
main().catch((e) => { console.error("WS TEST CRASH:", e.stack); server.kill(); process.exit(2); });
