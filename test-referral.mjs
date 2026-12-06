// Referral endpoint tests: register -> refer -> claim (register/refer/claim,
// once-per-new-username, self-referral rejection, unknown code).
// Starts the server on PORT 2571. Run: node test-referral.mjs
import { spawn } from "node:child_process";

const PORT = 2571;
const BASE = `http://127.0.0.1:${PORT}`;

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
async function postJSON(path, body) {
  const r = await fetch(BASE + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() };
}
async function getJSON(path) {
  const r = await fetch(BASE + path);
  return { status: r.status, json: await r.json() };
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

let passed = 0;
async function t(name, fn) { await fn(); passed++; console.log("ok -", name); }

try {
  await waitHealth();

  await t("register stores code -> username", async () => {
    const r = await postJSON("/referral/register", { username: "Mohamed", code: "MOH1234" });
    assert(r.status === 200 && r.json.ok === true, JSON.stringify(r));
  });

  await t("referral credits referrer +10 pending gems", async () => {
    const r = await postJSON("/referral", { code: "MOH1234", username: "Youssef" });
    assert(r.status === 200 && r.json.ok === true && r.json.credited === true && r.json.gems === 10, JSON.stringify(r));
  });

  await t("claim returns gems + invites and clears gems", async () => {
    const r = await getJSON("/referral/claim?username=Mohamed");
    assert(r.status === 200 && r.json.ok === true && r.json.gems === 10 && r.json.invites === 1, JSON.stringify(r));
    const r2 = await getJSON("/referral/claim?username=Mohamed");
    assert(r2.json.gems === 0 && r2.json.invites === 1, "second claim must be 0 gems, invites kept: " + JSON.stringify(r2));
  });

  await t("same new username credited only once", async () => {
    const r = await postJSON("/referral", { code: "MOH1234", username: "Youssef" });
    assert(r.status === 200 && r.json.ok === true && r.json.credited === false, JSON.stringify(r));
    const c = await getJSON("/referral/claim?username=Mohamed");
    assert(c.json.gems === 0 && c.json.invites === 1, JSON.stringify(c));
  });

  await t("second different friend credits again", async () => {
    const r = await postJSON("/referral", { code: "moh1234", username: "Salma" }); // lowercase code normalized
    assert(r.json.credited === true, JSON.stringify(r));
    const c = await getJSON("/referral/claim?username=Mohamed");
    assert(c.json.gems === 10 && c.json.invites === 2, JSON.stringify(c));
  });

  await t("self-referral rejected", async () => {
    const r = await postJSON("/referral", { code: "MOH1234", username: "Mohamed" });
    assert(r.status === 400 && r.json.ok === false, JSON.stringify(r));
  });

  await t("unknown code -> 404", async () => {
    const r = await postJSON("/referral", { code: "ZZZ9999", username: "Omar" });
    assert(r.status === 404 && r.json.ok === false, JSON.stringify(r));
  });

  await t("claim for unknown user -> 0 gems", async () => {
    const r = await getJSON("/referral/claim?username=Nobody");
    assert(r.status === 200 && r.json.gems === 0 && r.json.invites === 0, JSON.stringify(r));
  });

  console.log(`\nAll ${passed} referral tests passed.`);
} catch (e) {
  console.error("FAIL:", e.message);
  process.exitCode = 1;
} finally {
  server.kill();
}
