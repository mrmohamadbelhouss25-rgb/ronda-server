// Admin-system tests: auth (disabled/wrong/right/rate-limit), notifications,
// MOTD, events, maintenance blocking joins, tournaments, voucher codes
// (redeem/double/expiry), VIP, grants/claims, gift-all, bans, stats, room
// close, happy hour. Starts servers on PORT 2574 (ADMIN_KEY set) and 2575
// (ADMIN_KEY unset). Run: node test-admin.mjs
import { spawn } from "node:child_process";
import { Client } from "../ronda-ws-test/node_modules/@colyseus/sdk/build/index.mjs";

const PORT = 2574;
const BASE = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}`;
const NOKEY_PORT = 2575;
const KEY = "test-admin-key-123";

function startServer(port, env) {
  const proc = spawn("node", ["server.js"], {
    cwd: new URL("./", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), MAX_CREATES_PER_MIN: "1000", MAX_JOINS_PER_MIN: "10000", REFERRAL_HTTP_PER_MIN: "1000", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  return { proc, log: () => log };
}
const main = startServer(PORT, { ADMIN_KEY: KEY });
const nokey = startServer(NOKEY_PORT, { ADMIN_KEY: "" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitHealth(base, srv) {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${base}/health`); if (r.ok) return; } catch {}
    await sleep(400);
  }
  throw new Error("server did not start: " + srv.log().slice(-800));
}
async function req(path, { method = "GET", body, key, base = BASE } = {}) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (key !== undefined) headers["x-admin-key"] = key;
  const r = await fetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
const admin = (path, opts = {}) => req(path, { ...opts, key: KEY });
function assert(cond, msg) { if (!cond) throw new Error(msg); }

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

await waitHealth(BASE, main);
await waitHealth(`http://127.0.0.1:${NOKEY_PORT}`, nokey);

await runCase("auth: disabled without ADMIN_KEY (503)", async () => {
  const r = await req("/admin/stats", { base: `http://127.0.0.1:${NOKEY_PORT}`, key: "anything" });
  assert(r.status === 503 && r.json.error === "admin_disabled", "expected 503 admin_disabled, got " + r.status + " " + JSON.stringify(r.json));
  const page = await fetch(`http://127.0.0.1:${NOKEY_PORT}/admin`);
  assert(page.status === 200, "panel page should still serve");
});

await runCase("auth: missing/wrong key rejected, right key accepted", async () => {
  let r = await req("/admin/stats");
  assert(r.status === 401, "no key should be 401, got " + r.status);
  r = await req("/admin/stats", { key: "wrong-key" });
  assert(r.status === 401, "wrong key should be 401, got " + r.status);
  r = await req("/admin/stats", { key: KEY });
  assert(r.status === 200 && r.json.ok, "right key should be 200");
  r = await req("/admin/notify", { method: "POST", body: { title: "x", body: "y" } });
  assert(r.status === 401, "POST without key should be 401");
});

await runCase("auth: failure rate limit (5/min -> 429)", async () => {
  // Previous case already used 3 failed attempts (no key, wrong key, POST no key)
  // plus 1 success (successes also consume the bucket by design).
  let saw429 = false;
  for (let i = 0; i < 6; i++) {
    const r = await req("/admin/stats", { key: "bad" + i });
    if (r.status === 429) { saw429 = true; break; }
  }
  assert(saw429, "no 429 after repeated bad keys");
  await sleep(61000); // let the 1-minute window drain for later cases
  const r = await req("/admin/stats", { key: KEY });
  assert(r.status === 200, "auth still blocked after window");
});

await runCase("panel page serves Arabic RTL HTML with no key", async () => {
  const r = await fetch(BASE + "/admin");
  const html = await r.text();
  assert(r.status === 200 && html.includes('dir="rtl"') && html.includes("لوحة أدمن"), "panel html missing");
  assert(!html.includes(KEY), "panel must not contain the admin key");
});

await runCase("notifications: broadcast + targeted + since filter", async () => {
  let r = await admin("/admin/notify", { method: "POST", body: { title: "حدث جديد", body: "بطولة يوم الجمعة" } });
  assert(r.status === 200 && r.json.notification.id >= 1, "broadcast notify failed");
  r = await admin("/admin/notify", { method: "POST", body: { title: "خاص", body: "هدية لك", target: "NotifUser" } });
  assert(r.status === 200, "targeted notify failed");
  const all = await req("/notifications?username=SomeoneElse");
  assert(all.json.notifications.some((n) => n.title === "حدث جديد"), "broadcast not visible to all");
  assert(!all.json.notifications.some((n) => n.title === "خاص"), "targeted leaked to others");
  const mine = await req("/notifications?username=NotifUser");
  assert(mine.json.notifications.some((n) => n.title === "خاص"), "targeted not delivered");
  const since = await req("/notifications?username=NotifUser&since=" + (Date.now() + 10000));
  assert(since.json.notifications.length === 0, "since filter failed");
  const bad = await admin("/admin/notify", { method: "POST", body: { title: "", body: "" } });
  assert(bad.status === 400, "empty notify accepted");
});

await runCase("motd set + get", async () => {
  let r = await admin("/admin/motd", { method: "POST", body: { text: "مرحباً بالجميع في روندا!" } });
  assert(r.status === 200 && r.json.motd.includes("مرحباً"), "motd set failed");
  r = await req("/motd");
  assert(r.json.motd.includes("مرحباً"), "motd get failed");
  const st = await req("/status");
  assert(st.json.motd.includes("مرحباً"), "status missing motd");
});

await runCase("events: create, active-only listing, delete", async () => {
  const now = Date.now();
  let r = await admin("/admin/events", { method: "POST", body: { name: "حدث اختبار", start: now - 1000, end: now + 3600000, xpMultiplier: 3, tableId: "t6" } });
  assert(r.status === 200 && r.json.event.id, "event create failed");
  const evId = r.json.event.id;
  r = await admin("/admin/events", { method: "POST", body: { name: "حدث مستقبلي", start: now + 86400000, end: now + 90000000, xpMultiplier: 2 } });
  assert(r.status === 200, "future event create failed");
  let g = await req("/events");
  assert(g.json.events.some((e) => e.name === "حدث اختبار" && e.xpMultiplier === 3), "active event missing");
  assert(!g.json.events.some((e) => e.name === "حدث مستقبلي"), "future event listed as active");
  const bad = await admin("/admin/events", { method: "POST", body: { name: "x", start: 10, end: 5 } });
  assert(bad.status === 400, "end<=start accepted");
  r = await admin("/admin/events/" + evId, { method: "DELETE" });
  assert(r.status === 200, "event delete failed");
  g = await req("/events");
  assert(!g.json.events.some((e) => e.name === "حدث اختبار"), "deleted event still listed");
  r = await admin("/admin/events/" + evId, { method: "DELETE" });
  assert(r.status === 404, "double delete should 404");
});

await runCase("maintenance blocks new rooms/joins, existing match continues", async () => {
  const c1 = new Client(WS);
  const room = await c1.create("ronda", { username: "MaintA" });
  let r = await admin("/admin/maintenance", { method: "POST", body: { on: true, message: "صيانة قصيرة" } });
  assert(r.status === 200 && r.json.maintenance.on, "maintenance on failed");
  const st = await req("/status");
  assert(st.json.maintenance.on && st.json.maintenance.message === "صيانة قصيرة", "status maintenance mismatch");
  let joinErr = "";
  try { await new Client(WS).joinById(room.roomId, { username: "MaintB" }); } catch (e) { joinErr = String(e.message || e); }
  assert(/maintenance/.test(joinErr), "join not blocked by maintenance: " + joinErr);
  let createErr = "";
  try { await new Client(WS).create("ronda", { username: "MaintC" }); } catch (e) { createErr = String(e.message || e); }
  assert(/maintenance/.test(createErr), "create not blocked by maintenance: " + createErr);
  // existing room still usable: state sync works
  let gotState = false;
  room.onMessage("state", () => { gotState = true; });
  room.send("sync");
  await sleep(600);
  assert(gotState, "existing room broken during maintenance");
  r = await admin("/admin/maintenance", { method: "POST", body: { on: false, message: "" } });
  assert(r.status === 200, "maintenance off failed");
  const room2 = await new Client(WS).joinById(room.roomId, { username: "MaintB" });
  await room2.leave();
  await room.leave();
});

await runCase("tournaments: create (auto + custom code), join, full -> ready", async () => {
  let r = await admin("/admin/tournaments", { method: "POST", body: { name: "بطولة الأبطال", size: 4, prizeCoins: 5000, prizeGems: 25 } });
  assert(r.status === 200 && r.json.tournament.code.length === 6, "auto code missing: " + JSON.stringify(r.json));
  const code = r.json.tournament.code;
  r = await admin("/admin/tournaments", { method: "POST", body: { name: "بطولة VIP", size: 8, code: "VIP2026" } });
  assert(r.status === 200 && r.json.tournament.code === "VIP2026", "custom code failed");
  r = await admin("/admin/tournaments", { method: "POST", body: { name: "مكررة", size: 8, code: "VIP2026" } });
  assert(r.status === 409, "duplicate code accepted");
  r = await admin("/admin/tournaments", { method: "POST", body: { name: "حجم خاطئ", size: 5 } });
  assert(r.status === 400, "size 5 accepted");
  let g = await req("/tournaments");
  assert(g.json.tournaments.some((t) => t.code === code && t.status === "open"), "tournament not listed");
  for (const u of ["Tourn1", "Tourn2", "Tourn3"]) {
    const j = await req("/tournaments/join", { method: "POST", body: { code, username: u } });
    assert(j.json.ok && j.json.joined, "join failed for " + u);
  }
  const dup = await req("/tournaments/join", { method: "POST", body: { code, username: "Tourn1" } });
  assert(dup.json.ok && dup.json.joined === false, "duplicate join not idempotent");
  const last = await req("/tournaments/join", { method: "POST", body: { code, username: "Tourn4" } });
  assert(last.json.status === "ready", "full tournament not ready: " + JSON.stringify(last.json));
  const over = await req("/tournaments/join", { method: "POST", body: { code, username: "Tourn5" } });
  assert(over.status === 409, "join beyond size accepted");
  g = await req("/tournaments/" + code);
  assert(g.json.tournament.entrants.length === 4 && g.json.tournament.prizeCoins === 5000, "entrants/prize mismatch");
  g = await req("/tournaments/NOPE99");
  assert(g.status === 404, "unknown tournament should 404");
});

await runCase("voucher codes: generate, redeem, double-redeem rejected, claim", async () => {
  let r = await admin("/admin/codes", { method: "POST", body: { type: "coins", amount: 777, count: 3 } });
  assert(r.status === 200 && r.json.codes.length === 3, "code gen failed");
  assert(/^RONDA-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(r.json.codes[0]), "code format wrong: " + r.json.codes[0]);
  const code = r.json.codes[0];
  r = await req("/redeem", { method: "POST", body: { code, username: "RedeemUser" } });
  assert(r.json.ok && r.json.type === "coins" && r.json.amount === 777, "redeem failed: " + JSON.stringify(r.json));
  r = await req("/redeem", { method: "POST", body: { code, username: "RedeemUser" } });
  assert(r.status === 409 && r.json.error === "already_redeemed", "double redeem accepted");
  r = await req("/redeem", { method: "POST", body: { code, username: "OtherUser" } });
  assert(r.json.ok, "second user redeem failed");
  let claim = await req("/claim?username=RedeemUser");
  assert(claim.json.coins === 777 && claim.json.gems === 0, "claim mismatch: " + JSON.stringify(claim.json));
  claim = await req("/claim?username=RedeemUser");
  assert(claim.json.coins === 0, "claim not cleared");
  r = await req("/redeem", { method: "POST", body: { code: "RONDA-ZZZZ-ZZZZ", username: "RedeemUser" } });
  assert(r.status === 404, "unknown code accepted");
  const badType = await admin("/admin/codes", { method: "POST", body: { type: "gold", amount: 5, count: 1 } });
  assert(badType.status === 400, "bad type accepted");
});

await runCase("voucher codes: expiry enforced", async () => {
  let r = await admin("/admin/codes", { method: "POST", body: { type: "gems", amount: 5, count: 1, expiresAt: Date.now() - 1000 } });
  assert(r.status === 200, "expired code gen failed");
  const code = r.json.codes[0];
  r = await req("/redeem", { method: "POST", body: { code, username: "ExpiryUser" } });
  assert(r.status === 410 && r.json.error === "code_expired", "expired code redeemable: " + r.status);
  r = await admin("/admin/codes", { method: "POST", body: { type: "gems", amount: 5, count: 1, expiresAt: Date.now() + 3600000 } });
  const okCode = r.json.codes[0];
  r = await req("/redeem", { method: "POST", body: { code: okCode, username: "ExpiryUser" } });
  assert(r.json.ok && r.json.type === "gems", "valid code rejected");
  const claim = await req("/claim?username=ExpiryUser");
  assert(claim.json.gems === 5, "gems claim mismatch");
});

await runCase("vip codes: grant 30 days, /vip reports active", async () => {
  let r = await admin("/admin/codes", { method: "POST", body: { type: "vip", count: 1 } });
  assert(r.status === 200, "vip code gen failed");
  const code = r.json.codes[0];
  let v = await req("/vip?username=VipUser");
  assert(v.json.vip === false, "vip active before redeem");
  r = await req("/redeem", { method: "POST", body: { code, username: "VipUser" } });
  assert(r.json.ok && r.json.type === "vip" && r.json.vipUntil > Date.now() + 29 * 86400000, "vip redeem wrong: " + JSON.stringify(r.json));
  v = await req("/vip?username=VipUser");
  assert(v.json.vip === true && v.json.until === r.json.vipUntil, "vip check mismatch");
  const claim = await req("/claim?username=VipUser");
  assert(claim.json.vipUntil === r.json.vipUntil, "vip claim mismatch");
  const players = await admin("/admin/players");
  const me = players.json.players.find((p) => p.username === "VipUser");
  assert(me && me.vip === true, "players list missing vip flag");
});

await runCase("grant + gift-all + players list", async () => {
  let r = await admin("/admin/grant", { method: "POST", body: { username: "GrantUser", coins: 250, gems: 3 } });
  assert(r.status === 200, "grant failed");
  let claim = await req("/claim?username=GrantUser");
  assert(claim.json.coins === 250 && claim.json.gems === 3, "grant claim mismatch");
  r = await admin("/admin/gift-all", { method: "POST", body: { coins: 100 } });
  assert(r.status === 200 && r.json.recipients >= 3, "gift-all recipients too few: " + JSON.stringify(r.json));
  claim = await req("/claim?username=RedeemUser");
  assert(claim.json.coins === 100, "gift-all not received by known user");
  const bad = await admin("/admin/grant", { method: "POST", body: { username: "GrantUser" } });
  assert(bad.status === 400, "empty grant accepted");
});

await runCase("ban blocks room join + referral/daily/redeem, unban restores", async () => {
  let r = await admin("/admin/ban", { method: "POST", body: { username: "BadUser", banned: true } });
  assert(r.status === 200 && r.json.banned, "ban failed");
  let joinErr = "";
  try { await new Client(WS).create("ronda", { username: "BadUser" }); } catch (e) { joinErr = String(e.message || e); }
  assert(/banned/.test(joinErr), "banned user created room: " + joinErr);
  r = await req("/daily", { method: "POST", body: { username: "BadUser", score: 5 } });
  assert(r.status === 403, "banned daily accepted");
  r = await req("/referral/register", { method: "POST", body: { username: "BadUser", code: "BAD1234" } });
  assert(r.status === 403, "banned referral register accepted");
  r = await admin("/admin/codes", { method: "POST", body: { type: "coins", amount: 10, count: 1 } });
  const code = r.json.codes[0];
  r = await req("/redeem", { method: "POST", body: { code, username: "BadUser" } });
  assert(r.status === 403, "banned redeem accepted");
  r = await admin("/admin/ban", { method: "POST", body: { username: "BadUser", banned: false } });
  assert(r.status === 200 && !r.json.banned, "unban failed");
  const room = await new Client(WS).create("ronda", { username: "BadUser" });
  await room.leave();
  r = await req("/redeem", { method: "POST", body: { code, username: "BadUser" } });
  assert(r.json.ok, "redeem after unban failed");
});

await runCase("stats shape + audit tail + happy hour status", async () => {
  let r = await admin("/admin/happyhour", { method: "POST", body: { minutes: 30, gemMultiplier: 3 } });
  assert(r.status === 200 && r.json.happyHour.active && r.json.happyHour.gemMultiplier === 3, "happy hour failed");
  const st = await req("/status");
  assert(st.json.happyHour.active && st.json.happyHour.gemMultiplier === 3, "status happy hour mismatch");
  r = await admin("/admin/stats");
  const s = r.json;
  for (const k of ["online", "rooms", "matchesToday", "totalMatches", "topPlayers", "codesActive", "knownUsers", "auditTail"]) {
    assert(k in s, "stats missing " + k);
  }
  assert(s.codesActive >= 1, "codesActive should count live codes");
  assert(s.auditTail.some((a) => a.action === "happy_hour"), "audit missing happy_hour");
  assert(s.auditTail.some((a) => a.action === "ban"), "audit missing ban");
  assert(!JSON.stringify(s.auditTail).includes(KEY), "audit must never contain the key");
  const bad = await admin("/admin/happyhour", { method: "POST", body: { minutes: 0 } });
  assert(bad.status === 400, "zero minutes accepted");
});

await runCase("close room disconnects players", async () => {
  const room = await new Client(WS).create("ronda", { username: "CloseA" });
  const roomId = room.roomId;
  let left = false;
  room.onLeave(() => { left = true; });
  const r = await admin("/admin/rooms/close", { method: "POST", body: { roomId } });
  assert(r.status === 200, "close failed");
  await sleep(800);
  assert(left, "player not disconnected on room close");
  const g = await req("/rooms");
  assert(!g.json.rooms.some((x) => x.roomId === roomId), "closed room still listed");
  const bad = await admin("/admin/rooms/close", { method: "POST", body: { roomId: "nope" } });
  assert(bad.status === 404, "closing unknown room should 404");
});

const failed = results.filter((r) => r[0] === "FAIL");
console.log(`\n${results.length - failed.length}/${results.length} admin tests passed.`);
main.proc.kill("SIGTERM");
nokey.proc.kill("SIGTERM");
process.exit(failed.length ? 1 : 0);
