// Security/robustness tests for Ronda server: move validation, spectator
// restrictions, chat flood/sanitization, username hygiene, room-code
// hijack/format, full-room joins, speed-mode trigger resistance, referral
// abuse (code steal, self-referral, daily cap, double claim), oversized
// HTTP bodies, and the total-rooms cap.
// Starts servers on PORT 2572 (main, REFERRAL_DAILY_CAP=3) and 2573
// (MAX_ROOMS=2). Run: node test-security.mjs
import { spawn } from "node:child_process";
import { Client } from "../ronda-ws-test/node_modules/@colyseus/sdk/build/index.mjs";

const PORT = 2572;
const BASE = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}`;
const CAP_PORT = 2573;

function startServer(port, env) {
  const proc = spawn("node", ["server.js"], {
    cwd: new URL("./", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  return { proc, log: () => log };
}
const main = startServer(PORT, {
  REFERRAL_DAILY_CAP: "3",
  MAX_CREATES_PER_MIN: "1000",
  MAX_JOINS_PER_MIN: "10000",
  REFERRAL_HTTP_PER_MIN: "1000",
});
const cap = startServer(CAP_PORT, { MAX_ROOMS: "2", MAX_CREATES_PER_MIN: "1000" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitHealth(base, srv) {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${base}/health`); if (r.ok) return; } catch {}
    await sleep(400);
  }
  throw new Error("server did not start: " + srv.log().slice(-800));
}
async function getJSON(path, base = BASE) {
  const r = await fetch(base + path);
  return { status: r.status, json: await r.json() };
}
async function postJSON(path, body, base = BASE) {
  const r = await fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
async function waitFor(fn, timeoutMs, what) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (fn()) return; await sleep(100); }
  throw new Error("timeout waiting for " + what);
}

function makePlayer(name) {
  return { name, room: null, seat: -99, welcome: null, state: null, errors: [], chats: [] };
}
function wire(P) {
  P.room.onMessage("welcome", (w) => { P.welcome = w; P.seat = w.seat; });
  P.room.onMessage("state", (st) => { P.state = st; P.seat = st.seat; });
  P.room.onMessage("error", (e) => { P.errors.push(e); });
  P.room.onMessage("chat", (c) => { P.chats.push(c); });
  P.room.onError(() => {});
}
async function joinRoom(P, roomPromise) {
  P.room = await roomPromise;
  wire(P);
  P.room.send("sync");
  return P;
}
function createPrivate(P, code, opts = {}, ws = WS) {
  return joinRoom(P, new Client(ws).create("ronda", { key: "code:" + code, create: true, username: P.name, ...opts }));
}
async function joinPrivate(P, code, opts = {}) {
  const lookup = await getJSON("/room-by-code/" + code);
  assert(lookup.json.ok, "room-by-code lookup failed for " + code);
  return joinRoom(P, new Client(WS).joinById(lookup.json.roomId, { username: P.name, ...opts }));
}
async function leaveAll(players) {
  // Race against a timeout: leave() on an already-dead connection (e.g. the
  // ws layer killed it for an oversized message) may never resolve.
  for (const P of players) { try { if (P.room) await Promise.race([P.room.leave(), sleep(1500)]); } catch {} }
  await sleep(700);
}
function sigOf(st) {
  return [st.phase, st.round, st.turn, (st.hand || []).map((c) => c.id).join(","),
    (st.table || []).map((c) => c.id).join(","), st.deckCount,
    (st.announceDecided || []).join(""), (st.scores || []).join("-"),
    (st.rematchVotes || []).join(",")].join("|");
}
async function startMatch1v1(code, opts = {}) {
  const A = makePlayer("Alpha" + code), B = makePlayer("Beta" + code);
  await createPrivate(A, code, opts);
  await joinPrivate(B, code);
  await waitFor(() => A.state && A.state.phase === "announce", 5000, "announce phase");
  A.room.send("announce", { declare: false });
  B.room.send("announce", { declare: false });
  await waitFor(() => A.state && A.state.phase === "play", 5000, "play phase");
  return { A, B };
}
function turnPlayer(A, B) { return A.state.turn === A.seat ? A : B; }
function otherPlayer(A, B) { return A.state.turn === A.seat ? B : A; }

let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log("ok -", name); }

try {
  await waitHealth(BASE, main);
  await waitHealth(`http://127.0.0.1:${CAP_PORT}`, cap);

  await t("play with card not in hand -> card_not_in_hand, state unchanged", async () => {
    const { A, B } = await startMatch1v1("SEC101");
    const P = turnPlayer(A, B);
    const before = sigOf(P.state);
    P.errors.length = 0;
    P.room.send("play", { cardId: "coins-99" });
    await waitFor(() => P.errors.some((e) => e.code === "card_not_in_hand"), 3000, "card_not_in_hand error");
    await sleep(300);
    assert(sigOf(P.state) === before, "state changed after illegal play");
    await leaveAll([A, B]);
  });

  await t("out-of-turn play is ignored", async () => {
    const { A, B } = await startMatch1v1("SEC102");
    const P = otherPlayer(A, B);
    const before = sigOf(A.state);
    P.room.send("play", { cardId: P.state.hand[0].id });
    await sleep(600);
    assert(sigOf(A.state) === before, "state changed after out-of-turn play");
    await leaveAll([A, B]);
  });

  await t("play during announce phase is ignored", async () => {
    const A = makePlayer("AnnA"), B = makePlayer("AnnB");
    await createPrivate(A, "SEC103");
    await joinPrivate(B, "SEC103");
    await waitFor(() => A.state && A.state.phase === "announce", 5000, "announce phase");
    const before = sigOf(A.state);
    A.room.send("play", { cardId: A.state.hand[0].id });
    await sleep(600);
    assert(sigOf(A.state) === before, "state changed after play in announce phase");
    await leaveAll([A, B]);
  });

  await t("malformed play payloads -> bad_message, state unchanged, valid play still works", async () => {
    const { A, B } = await startMatch1v1("SEC104");
    const P = turnPlayer(A, B);
    const before = sigOf(P.state);
    P.errors.length = 0;
    P.room.send("play", "hello");
    P.room.send("play", 42);
    P.room.send("play", { cardId: 123 });
    P.room.send("play", { cardId: P.state.hand[0].id, targetId: 42 });
    P.room.send("play", null);
    P.room.send("play", [1, 2, 3]);
    P.room.send("play", true);
    await waitFor(() => P.errors.filter((e) => e.code === "bad_message").length >= 6, 4000, "6 bad_message errors");
    await sleep(300);
    assert(sigOf(P.state) === before, "state changed after malformed payloads");
    P.room.send("play", { cardId: P.state.hand[0].id });
    await waitFor(() => sigOf(P.state) !== before, 3000, "valid play after malformed barrage");
    await leaveAll([A, B]);
  });

  await t("oversized WS message: sender disconnected by ws layer, server + opponent unaffected", async () => {
    const { A, B } = await startMatch1v1("SEC114");
    const P = turnPlayer(A, B);
    const Q = otherPlayer(A, B);
    let pLeft = false;
    P.room.onLeave(() => { pLeft = true; });
    P.room.send("play", { cardId: "x".repeat(5000) });
    await waitFor(() => pLeft || (Q.state && Q.state.note === "opponent_disconnected"), 4000, "sender dropped");
    const h = await getJSON("/health");
    assert(h.json.ok === true, "server unhealthy after oversized WS message");
    assert(Q.state && Q.state.phase === "play", "opponent state lost");
    await leaveAll([A, B]);
  });

  await t("spectator cannot play/announce/rematch but can chat", async () => {
    const { A, B } = await startMatch1v1("SEC105");
    const S = makePlayer("Watcher");
    await joinPrivate(S, "SEC105", { spectate: true });
    await waitFor(() => S.state && S.seat === -1, 3000, "spectator seat -1");
    const before = sigOf(A.state);
    const tableCard = S.state.table[0] && S.state.table[0].id;
    if (tableCard) S.room.send("play", { cardId: tableCard });
    S.room.send("announce", { declare: true });
    S.room.send("rematch");
    await sleep(700);
    assert(sigOf(A.state) === before, "spectator action changed match state");
    A.chats.length = 0;
    S.room.send("chat", { text: "hello from spectator" });
    await waitFor(() => A.chats.some((c) => c.seat === -1 && c.text === "hello from spectator"), 3000, "spectator chat delivered");
    await leaveAll([A, B, S]);
  });

  await t("chat flood: 10 rapid messages -> at most 2 delivered", async () => {
    const { A, B } = await startMatch1v1("SEC106");
    B.chats.length = 0;
    for (let i = 0; i < 10; i++) A.room.send("chat", { text: "flood" + i });
    await sleep(1500);
    assert(B.chats.length >= 1 && B.chats.length <= 2, "expected 1-2 delivered, got " + B.chats.length);
    await leaveAll([A, B]);
  });

  await t("chat sanitization: HTML stripped, 80-char cap", async () => {
    const { A, B } = await startMatch1v1("SEC107");
    B.chats.length = 0;
    A.room.send("chat", { text: "<script>alert(1)</script>" + "y".repeat(200) });
    await waitFor(() => B.chats.length >= 1, 3000, "sanitized chat");
    const txt = B.chats[0].text;
    assert(txt.length <= 80, "chat longer than 80: " + txt.length);
    assert(!/[<>&"'`]/.test(txt), "chat contains HTML chars: " + txt);
    await leaveAll([A, B]);
  });

  await t("username cleaned server-side (HTML/control stripped, <=20 chars)", async () => {
    const A = makePlayer("  <b>Ev</b>il\u0000NameVeryLongUsername12345  ");
    await createPrivate(A, "SEC108");
    await waitFor(() => A.state && A.state.players[A.seat], 3000, "state with player");
    const uname = A.state.players[A.seat].username;
    assert(uname.length <= 20, "username too long: " + JSON.stringify(uname));
    assert(!/[<>&"'`\u0000-\u001F\u007F]/.test(uname), "username has bad chars: " + JSON.stringify(uname));
    // HTML chars are stripped (not tag-parsed): "<b>Ev</b>il..." -> "bEv/bil..."
    assert(uname === "bEv/bilNameVeryLongU", "unexpected cleaned username: " + JSON.stringify(uname));
    await leaveAll([A]);
  });

  await t("duplicate username in same room gets numeric suffix", async () => {
    const A = makePlayer("SameName"), B = makePlayer("SameName");
    await createPrivate(A, "SEC109");
    await joinPrivate(B, "SEC109");
    await waitFor(() => B.state && B.state.players[B.seat], 3000, "B state");
    const names = B.state.players.map((p) => p && p.username);
    assert(names[0] === "SameName" && names[1] === "SameName 2", "names: " + JSON.stringify(names));
    await leaveAll([A, B]);
  });

  await t("rematch votes mid-match are ignored", async () => {
    const { A, B } = await startMatch1v1("SEC110");
    const before = sigOf(A.state);
    A.room.send("rematch");
    B.room.send("rematch");
    await sleep(700);
    assert(sigOf(A.state) === before, "mid-match rematch changed state");
    assert((A.state.rematchVotes || []).length === 0, "rematch votes recorded mid-match");
    await leaveAll([A, B]);
  });

  await t("room-code hijack rejected (code_taken) and bad code format rejected", async () => {
    const A = makePlayer("OwnerA");
    await createPrivate(A, "SEC111");
    const first = await getJSON("/room-by-code/SEC111");
    assert(first.json.ok && first.json.roomId === A.room.roomId, "lookup mismatch");
    let hijackErr = null;
    try {
      const evil = new Client(WS);
      await evil.create("ronda", { key: "code:SEC111", create: true, username: "Evil" });
    } catch (e) { hijackErr = e; }
    assert(hijackErr, "second create with same code was NOT rejected");
    const after = await getJSON("/room-by-code/SEC111");
    assert(after.json.roomId === A.room.roomId, "code mapping was hijacked");
    let badErr = null;
    try {
      const c2 = new Client(WS);
      await c2.create("ronda", { key: "code:bad code!", create: true, username: "Evil2" });
    } catch (e) { badErr = e; }
    assert(badErr, "malformed room code was NOT rejected");
    let hugeErr = null;
    try {
      const c3 = new Client(WS);
      await c3.create("ronda", { key: "code:" + "A".repeat(500), create: true, username: "Evil3" });
    } catch (e) { hugeErr = e; }
    assert(hugeErr, "oversized room code was NOT rejected");
    await leaveAll([A]);
  });

  await t("full room: seated join rejected, spectator join ok", async () => {
    const { A, B } = await startMatch1v1("SEC112");
    let fullErr = null;
    try {
      const C = makePlayer("Third");
      await joinPrivate(C, "SEC112");
      await leaveAll([C]);
    } catch (e) { fullErr = e; }
    assert(fullErr, "third seated join into full room was NOT rejected");
    const S = makePlayer("LateWatcher");
    await joinPrivate(S, "SEC112", { spectate: true });
    await waitFor(() => S.seat === -1, 3000, "spectator seat");
    await leaveAll([A, B, S]);
  });

  await t("speed mode: bogus messages cannot trigger early auto-play", async () => {
    const { A, B } = await startMatch1v1("SEC113", { speed: true });
    const P = turnPlayer(A, B);
    const before = sigOf(P.state);
    const deadline = P.state.turnDeadline;
    assert(deadline && deadline > Date.now() + 4000 && deadline < Date.now() + 11000,
      "turnDeadline not ~10s out: " + deadline);
    P.room.send("autoplay");
    P.room.send("auto_play", { seat: P.seat });
    P.room.send("play", { cardId: "not-a-card" });
    P.room.send("sync"); P.room.send("sync"); P.room.send("sync");
    await sleep(1800);
    assert(sigOf(P.state) === before, "speed auto-play triggered early or state changed");
    await leaveAll([A, B]);
  });

  await t("referral abuse: code steal 409, self-referral 400, daily cap, double claim", async () => {
    let r = await postJSON("/referral/register", { username: "RefOwner", code: "REF7777" });
    assert(r.status === 200 && r.json.ok, "register: " + JSON.stringify(r));
    r = await postJSON("/referral/register", { username: "Thief", code: "REF7777" });
    assert(r.status === 409 && r.json.ok === false, "code steal not rejected: " + JSON.stringify(r));
    r = await postJSON("/referral", { code: "REF7777", username: "RefOwner" });
    assert(r.status === 400 && r.json.ok === false, "self-referral not rejected: " + JSON.stringify(r));
    for (const friend of ["Friend1", "Friend2", "Friend3"]) {
      r = await postJSON("/referral", { code: "REF7777", username: friend });
      assert(r.json.credited === true, friend + " not credited: " + JSON.stringify(r));
    }
    r = await postJSON("/referral", { code: "REF7777", username: "Friend4" });
    assert(r.json.ok === true && r.json.credited === false && r.json.reason === "daily_cap",
      "4th credit should hit daily cap (3): " + JSON.stringify(r));
    r = await getJSON("/referral/claim?username=RefOwner");
    assert(r.json.gems === 30 && r.json.invites === 3, "claim: " + JSON.stringify(r));
    r = await getJSON("/referral/claim?username=RefOwner");
    assert(r.json.gems === 0 && r.json.invites === 3, "double claim: " + JSON.stringify(r));
    // credits went to RefOwner, not the thief
    r = await getJSON("/referral/claim?username=Thief");
    assert(r.json.gems === 0 && r.json.invites === 0, "thief got gems: " + JSON.stringify(r));
  });

  await t("oversized HTTP body rejected, server stays alive", async () => {
    const big = JSON.stringify({ username: "BigBody", code: "BIG1234", pad: "z".repeat(20000) });
    const r = await postJSON("/referral/register", big);
    assert(r.status === 400 && r.json.ok === false, "oversized body not rejected: " + r.status);
    const h = await getJSON("/health");
    assert(h.json.ok === true, "server unhealthy after oversized body");
  });

  await t("total rooms cap (MAX_ROOMS=2 on second server)", async () => {
    const ws = `ws://127.0.0.1:${CAP_PORT}`;
    const A = makePlayer("CapA"), B = makePlayer("CapB");
    await createPrivate(A, "CAP001", {}, ws);
    await createPrivate(B, "CAP002", {}, ws);
    let capErr = null;
    try {
      const C = makePlayer("CapC");
      await createPrivate(C, "CAP003", {}, ws);
      await leaveAll([C]);
    } catch (e) { capErr = e; }
    assert(capErr, "third room creation beyond cap was NOT rejected");
    await leaveAll([A, B]);
  });

  const h = await getJSON("/health");
  assert(h.json.ok === true, "main server unhealthy at end");
  console.log(`\nAll ${passed} security tests passed.`);
} catch (e) {
  console.error("FAIL:", e.message);
  console.error("main server log tail:", main.log().slice(-600));
  process.exitCode = 1;
} finally {
  main.proc.kill();
  cap.proc.kill();
}
