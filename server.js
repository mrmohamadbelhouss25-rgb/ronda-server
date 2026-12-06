// Ronda Online — standalone private Colyseus 0.17 server (authoritative).
// Modes: 1v1 (default, backward compatible) and 4p (2v2 teams).
// Variants: classic (default), akal (must capture when possible),
// seven (rank 7 is wild and may target a table card).
// Speed mode: 10s turn timer with auto-play / auto-skip announce.
// Spectators, public room listing, presence, monthly leaderboard.
// No PlayDrop auth: players join with { username, key, create } options.
import { Room, Server, WebSocketTransport } from "colyseus";
import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";

// === LOGIC START ===
// Pure Ronda rules (also unit-tested by test-logic.mjs by extracting this block).
const SUITS = ["coins", "cups", "swords", "clubs"];
const RANKS = [1, 2, 3, 4, 5, 6, 7, 10, 11, 12]; // no 8/9; 7 is adjacent to 10

function makeDeck() {
  const deck = [];
  for (const suit of SUITS) for (const rank of RANKS) deck.push({ id: suit + "-" + rank, suit, rank });
  return deck;
}
function shuffle(a, rnd = Math.random) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function nextRank(rank) {
  const i = RANKS.indexOf(rank);
  return i >= 0 && i < RANKS.length - 1 ? RANKS[i + 1] : null;
}
// Cards captured from `table` when playing `rank`: the matching card(s) of that
// rank plus the unbroken ascending sequence above it. If several table cards
// share a rank in the run, all of them are taken. Returns [] when no match.
function captureFor(rank, table) {
  const byRank = new Map();
  for (const c of table) { if (!byRank.has(c.rank)) byRank.set(c.rank, []); byRank.get(c.rank).push(c); }
  if (!byRank.has(rank)) return [];
  const taken = [];
  let r = rank;
  while (r !== null && byRank.has(r)) { taken.push(...byRank.get(r)); r = nextRank(r); }
  return taken;
}
// Seven-variant capture: a played 7 may target a table card (by rank) and
// captures that card plus the ascending run from its rank. Without a target
// rank, a 7 captures like a normal 7 (matching 7s + run). Non-7 ranks ignore
// the target. Equivalent to captureFor(targetRank ?? playedRank, table) for 7s.
function captureForWild(playedRank, targetRank, table) {
  if (playedRank === 7 && targetRank !== null && targetRank !== undefined) return captureFor(targetRank, table);
  return captureFor(playedRank, table);
}
// Resolve the capture for a played card under a variant. Returns the taken
// table cards, or null when a seven-variant targetId does not name a table
// card (caller rejects the play). Seven without targetId: normal captureFor(7)
// — if no 7 is on the table that yields [], i.e. the 7 is simply placed.
function resolveCapture(card, targetId, table, variant) {
  if (variant === "seven" && card.rank === 7 && targetId) {
    const target = table.find((c) => c.id === targetId);
    if (!target) return null;
    return captureForWild(7, target.rank, table);
  }
  return captureFor(card.rank, table);
}
// Akal variant: does any card in hand capture something on the table?
function hasCapturingCard(hand, table) {
  return hand.some((c) => captureFor(c.rank, table).length > 0);
}
// Cards from `hand` that may legally be played. In akal, if any card captures,
// only capturing cards are legal; otherwise every card is legal.
function legalCards(hand, table, variant) {
  if (variant !== "akal") return [...hand];
  const capturing = hand.filter((c) => captureFor(c.rank, table).length > 0);
  return capturing.length ? capturing : [...hand];
}
function isLegalPlay(hand, card, table, variant) {
  if (variant !== "akal") return true;
  if (!hasCapturingCard(hand, table)) return true;
  return captureFor(card.rank, table).length > 0;
}
// Best announcement in a 3-card hand: tringa (triple, 5) beats ronda (pair, 1).
function announcementFor(hand) {
  const counts = new Map();
  for (const c of hand) counts.set(c.rank, (counts.get(c.rank) || 0) + 1);
  let best = null;
  for (const [rank, n] of counts) {
    if (n === 3) best = { kind: "tringa", rank, points: 5 };
    else if (n === 2 && (!best || best.kind !== "tringa")) best = { kind: "ronda", rank, points: 1 };
  }
  return best;
}
// Simplified announcement scoring (documented in-game): only the stronger
// announcement scores. Tringa beats ronda; between equal kinds the higher
// rank wins its points; equal kind + equal rank scores nothing.
function resolveAnnouncements(a, b) {
  if (!a && !b) return [0, 0];
  if (a && !b) return [a.points, 0];
  if (!a && b) return [0, b.points];
  const strength = (x) => (x.kind === "tringa" ? 2 : 1);
  if (strength(a) !== strength(b)) return strength(a) > strength(b) ? [a.points, 0] : [0, b.points];
  if (a.rank !== b.rank) return a.rank > b.rank ? [a.points, 0] : [0, b.points];
  return [0, 0];
}
// Strongest announcement among a list (nulls ignored): tringa beats ronda,
// then higher rank wins. Returns null when the list has no announcement.
function strongestAnnouncement(list) {
  let best = null;
  for (const a of list) {
    if (!a) continue;
    if (!best) { best = a; continue; }
    const s = (x) => (x.kind === "tringa" ? 2 : 1);
    if (s(a) > s(best) || (s(a) === s(best) && a.rank > best.rank)) best = a;
  }
  return best;
}
// 4-player (2v2) announcement interpretation: each TEAM is represented by its
// strongest announcement (of its two partners), and the two team
// representatives are compared with the same rules as 1v1
// (resolveAnnouncements). Only the winning team scores, once.
function resolveTeamAnnouncements(teamA, teamB) {
  return resolveAnnouncements(strongestAnnouncement(teamA), strongestAnnouncement(teamB));
}
// Team of a seat: 1v1 -> the seat itself; 4p -> seats 0+2 = team 0, 1+3 = team 1.
function teamOfSeat(seat, maxPlayers) {
  return maxPlayers === 4 ? seat % 2 : seat;
}
function isFourSequence(cards) {
  if (cards.length !== 4) return false;
  const idx = cards.map((c) => RANKS.indexOf(c.rank)).sort((x, y) => x - y);
  return idx[3] - idx[0] === 3 && new Set(idx).size === 4;
}
// Deal the 4 opening table cards: no duplicate ranks, no 4-card sequence.
// Offenders go back into the deck and are replaced.
function dealTable(deck, rnd = Math.random) {
  const table = [];
  let guard = 0;
  while (table.length < 4 && guard++ < 500) {
    const card = deck.pop();
    if (!card) break;
    if (table.some((c) => c.rank === card.rank)) { deck.unshift(card); shuffle(deck, rnd); continue; }
    table.push(card);
    if (table.length === 4 && isFourSequence(table)) { deck.unshift(table.pop()); shuffle(deck, rnd); }
  }
  return table;
}
// End-of-deck card points: +1 per captured card over 20 (2-player game).
function cardPoints(capturedCounts) {
  return capturedCounts.map((n) => Math.max(0, n - 20));
}
// Captured-card totals per team. 1v1: per seat. 4p: partners combined.
function teamCapturedCounts(capturedCounts, maxPlayers) {
  if (maxPlayers === 4) return [capturedCounts[0] + capturedCounts[2], capturedCounts[1] + capturedCounts[3]];
  return [...capturedCounts];
}
// End-of-deck card points per team (+1 per team card over 20).
function teamCardPoints(capturedCounts, maxPlayers) {
  return cardPoints(teamCapturedCounts(capturedCounts, maxPlayers));
}
// Sudden-death match-end decision. Returns:
//   "end"      -> match is over (leader wins)
//   "sudden"   -> tie at/above target: enter sudden death (no announcements)
//   "continue" -> keep playing
// In sudden death the match only ends at a deck-cycle end (fromDeckEnd)
// with a leader; still tied at a cycle end means another cycle.
function matchEndDecision(scores, target, suddenDeath, fromDeckEnd) {
  const tied = scores[0] === scores[1];
  const reached = scores[0] >= target || scores[1] >= target;
  if (suddenDeath) return (fromDeckEnd && !tied) ? "end" : "continue";
  if (!reached) return "continue";
  return tied ? "sudden" : "end";
}
// === LOGIC END ===

const TARGET_SCORE = 21;
const SPEED_TURN_MS = 10000;
const SPECTATOR_SLOTS = 10;

// In-memory leaderboard: username -> { wins, matches }. Resets on server restart.
const leaderboard = new Map();
// Monthly buckets: "YYYY-MM" -> Map username -> { wins, matches }.
const leaderboardMonthly = new Map();

// In-memory referral store (resets on server restart).
// referralCodes: invite code (client friendCodeFor format, e.g. "MOH1234") -> referrer username.
// referralPending: username -> { gems, invites } (gems cleared on claim, invites cumulative).
// referralCredited: "referrer|newUser" pairs already credited (once per new username).
const referralCodes = new Map();
const referralPending = new Map();
const referralCredited = new Set();
const referralDaily = new Map(); // "referrer|YYYY-MM-DD" -> credits granted that day
const REFERRAL_GEMS = 10;
function readJsonBody(req) {
  // Colyseus's express stack may pre-parse JSON (its own limit is ~100 KB);
  // enforce our stricter 4 KB cap on the parsed object too.
  if (req.body && typeof req.body === "object" && Object.keys(req.body).length) {
    try { if (JSON.stringify(req.body).length > 4096) return Promise.resolve({}); } catch { return Promise.resolve({}); }
    return Promise.resolve(req.body);
  }
  return new Promise((resolve) => {
    let data = "", total = 0, done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const timer = setTimeout(() => finish({}), 1500);
    // Over the 4 KB cap: discard buffered data (bounded memory) but keep
    // draining so the handler can answer with a clean 400 instead of a reset.
    req.on("data", (c) => { total += c.length; if (total <= 4096) data += c; else data = ""; });
    req.on("end", () => { clearTimeout(timer); try { finish(JSON.parse(data || "{}")); } catch { finish({}); } });
    req.on("error", () => { clearTimeout(timer); finish({}); });
  });
}
// Username hygiene (server is authoritative): strip control + HTML chars,
// collapse whitespace, 1-20 chars. Used for seats, leaderboard and referrals.
function cleanUsername(u) {
  return String(u || "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/[<>&"'`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 20);
}
function cleanRefCode(c) { return String(c || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12); }
function validCardId(v) { return typeof v === "string" && v.length >= 1 && v.length <= 32; }

// --- abuse limits (env-tunable for tests; production defaults) -------------
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 200);
const MAX_CREATES_PER_MIN = Number(process.env.MAX_CREATES_PER_MIN || 60);
const MAX_JOINS_PER_MIN = Number(process.env.MAX_JOINS_PER_MIN || 240);
const REFERRAL_DAILY_CAP = Number(process.env.REFERRAL_DAILY_CAP || 20);
const REFERRAL_HTTP_PER_MIN = Number(process.env.REFERRAL_HTTP_PER_MIN || 60);
const createTimes = [];
const joinTimes = [];
function rateOk(times, maxPerMin) {
  const now = Date.now();
  while (times.length && now - times[0] > 60000) times.shift();
  if (times.length >= maxPerMin) return false;
  times.push(now);
  return true;
}
const httpRate = new Map(); // ip -> [timestamps]
function httpRateOk(req, maxPerMin) {
  const ip = (req.socket && req.socket.remoteAddress) || "unknown";
  const arr = httpRate.get(ip) || [];
  const ok = rateOk(arr, maxPerMin);
  httpRate.set(ip, arr);
  if (httpRate.size > 10000) httpRate.clear();
  return ok;
}

const codeRegistry = new Map(); // "code:XXXXXX" -> roomId (private-room lookup)
const roomsRegistry = new Map(); // roomId -> RondaRoom (public listing / presence)

function monthKeyOf(date = new Date()) {
  return date.getUTCFullYear() + "-" + String(date.getUTCMonth() + 1).padStart(2, "0");
}
function recordLeaderboard(username, won) {
  noteKnownUser(username);
  // Bound memory: prune the least-active entries if the table grows huge.
  if (leaderboard.size > 5000) {
    const sorted = [...leaderboard.entries()].sort((a, b) => a[1].matches - b[1].matches);
    for (let i = 0; i < 1000 && i < sorted.length; i++) leaderboard.delete(sorted[i][0]);
  }
  const entry = leaderboard.get(username) || { wins: 0, matches: 0 };
  entry.matches += 1;
  if (won) entry.wins += 1;
  leaderboard.set(username, entry);
  const mk = monthKeyOf();
  if (!leaderboardMonthly.has(mk)) leaderboardMonthly.set(mk, new Map());
  const bucket = leaderboardMonthly.get(mk);
  const mEntry = bucket.get(username) || { wins: 0, matches: 0 };
  mEntry.matches += 1;
  if (won) mEntry.wins += 1;
  bucket.set(username, mEntry);
}
function leadersFrom(map) {
  return [...map.entries()]
    .map(([username, v]) => ({ username, wins: v.wins, matches: v.matches, elo: eloOf(username) }))
    .sort((a, b) => b.wins - a.wins || b.matches - a.matches)
    .slice(0, 20);
}
function normalizeOptions(options = {}) {
  return {
    mode: options.mode === "4p" ? "4p" : "1v1",
    variant: ["classic", "akal", "seven"].includes(options.variant) ? options.variant : "classic",
    speed: options.speed === true,
    king: options.king === true,
    dark: options.dark === true,
  };
}

// --- rare-features stores (all in-memory; reset on restart) -----------------
// Daily challenge: date "YYYY-MM-DD" -> Map username -> best score (margin).
const dailyScores = new Map();
// Clans: username -> clan name.
const clanMembers = new Map();
// Friend challenges: target username -> { from, code, ts } (60s expiry).
const challenges = new Map();
// ELO ratings: username -> { rating, games }. Start 1200, K=32.
const eloMap = new Map();
const ELO_START = 1200, ELO_K = 32;
function eloOf(username) {
  const e = eloMap.get(username);
  return e ? e.rating : ELO_START;
}
function eloTier(rating) {
  if (rating >= 1600) return "diamond";
  if (rating >= 1400) return "gold";
  if (rating >= 1250) return "silver";
  return "bronze";
}
function recordElo(username, opponentAvg, won) {
  const e = eloMap.get(username) || { rating: ELO_START, games: 0 };
  const expected = 1 / (1 + Math.pow(10, (opponentAvg - e.rating) / 400));
  e.rating = Math.round(e.rating + ELO_K * ((won ? 1 : 0) - expected));
  e.games += 1;
  eloMap.set(username, e);
  if (eloMap.size > 20000) eloMap.clear();
}
function cleanClanName(c) {
  return String(c || "").replace(/[\u0000-\u001F\u007F]/g, "").replace(/[<>&"'`]/g, "").replace(/\s+/g, " ").trim().slice(0, 24);
}
function validDateStr(s) { return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s); }
const STICKER_IDS = ["oros", "copas", "espadas", "bastos", "crown", "star"];

class RondaRoom extends Room {
  onCreate(options = {}) {
    // Maintenance mode: no new rooms (matches already running continue).
    if (adminState.maintenance.on) throw new Error("maintenance");
    // Abuse caps: total live rooms + creation rate (memory exhaustion guard).
    if (roomsRegistry.size >= MAX_ROOMS) throw new Error("server_full");
    if (!rateOk(createTimes, MAX_CREATES_PER_MIN)) throw new Error("rate_limited");
    const ts = Number(options.targetScore);
    this.targetScore = (ts === 11 || ts === 21) ? ts : 21;
    const norm = normalizeOptions(options);
    this.mode = norm.mode;
    this.variant = norm.variant;
    this.speed = norm.speed;
    // King of the Table is a 1v1 mode (winner stays, loser is replaced).
    this.king = norm.king && this.mode === "1v1";
    this.dark = norm.dark;
    this.kingSeat = -1;   // seat of the reigning king (-1 = none yet)
    this.kingStreak = 0;  // consecutive match wins by the current king
    const lvl = Number(options.level);
    this.hostLevel = Number.isFinite(lvl) && lvl >= 1 && lvl <= 100 ? Math.round(lvl) : null;
    this.maxPlayers = this.mode === "4p" ? 4 : 2;
    // Colyseus maxClients counts every client (seats + spectators). Reserve
    // spectator slots on top of the seats; seat assignment stays manual.
    // Note: quick-match (joinOrCreate) may therefore match a room whose seats
    // are all taken but which still has spectator slots; onJoin then rejects
    // the seated join with "room_full" (acceptable, documented).
    this.maxClients = this.maxPlayers + SPECTATOR_SLOTS;
    this.leaderboardRecorded = false;
    // Private-room key must be exactly "code:" + 4-8 uppercase alphanumerics
    // (clients generate 6 from an unambiguous charset). Anything else is a
    // malformed/abusive create attempt.
    this.key = null;
    if (options.key != null) {
      if (typeof options.key !== "string" || !/^code:[A-Z0-9]{4,8}$/.test(options.key)) throw new Error("bad_room_code");
      this.key = options.key;
    }
    if (this.key) {
      // Private room (code): only the creator may create it.
      if (options.create !== true) throw new Error("room_not_found");
      // A live room already owns this code: refuse instead of hijacking the
      // code -> roomId mapping (creator retries with a fresh code).
      if (codeRegistry.has(this.key)) throw new Error("code_taken");
      this.setPrivate(true);
      codeRegistry.set(this.key, this.roomId);
    }
    // Normalized metadata so matchmaker filterBy(["key","mode","variant","speed","king","dark"])
    // also matches rooms created by old clients that sent no mode/variant/speed.
    this.setMetadata({ key: this.key, mode: this.mode, variant: this.variant, speed: this.speed, king: this.king, dark: this.dark });
    this.seats = new Array(this.maxPlayers).fill(null); // { client, sessionId, username }
    this.spectators = new Map(); // sessionId -> { client, username }
    this.match = null;
    this.rematchVotes = new Set();
    this.turnTimer = null;
    this.turnDeadline = null;
    roomsRegistry.set(this.roomId, this);
    this.onMessage("sync", (client) => {
      const now = Date.now();
      if (client._lastSync && now - client._lastSync < 500) return;
      client._lastSync = now;
      this.sendState(client, "sync");
    });
    this.onMessage("play", (client, msg) => this.handlePlay(client, msg));
    this.onMessage("announce", (client, msg) => this.handleAnnounce(client, msg));
    this.onMessage("rematch", (client) => this.handleRematch(client));
    this.onMessage("chat", (client, msg) => {
      const seat = this.seatOf(client);
      // Seated players chat with their seat; spectators chat with seat -1.
      if (seat === -1 && !this.isSpectator(client)) return;
      // Only string payloads; truncate before sanitizing so a huge string
      // cannot make the server chew on megabytes of regex work.
      const raw = (msg && typeof msg === "object" && typeof msg.text === "string") ? msg.text.slice(0, 500) : "";
      const text = raw.replace(/[<>&"'`]/g, "").trim().slice(0, 80);
      if (!text) return;
      const now = Date.now();
      if (client._lastChat && now - client._lastChat < 800) return;
      client._lastChat = now;
      this.broadcast("chat", { seat, text });
    });
    // Graphic quick reactions: sticker id from a fixed whitelist (no free
    // text), same 800ms rate limit as chat. Spectators may react too.
    this.onMessage("sticker", (client, msg) => {
      const seat = this.seatOf(client);
      if (seat === -1 && !this.isSpectator(client)) return;
      const id = (msg && typeof msg === "object" && typeof msg.id === "string") ? msg.id : "";
      if (!STICKER_IDS.includes(id)) return;
      const now = Date.now();
      if (client._lastSticker && now - client._lastSticker < 800) return;
      client._lastSticker = now;
      this.broadcast("sticker", { seat, id });
    });
  }

  seatOf(client) { return this.seats.findIndex((s) => s && s.sessionId === client.sessionId); }
  isSpectator(client) { return this.spectators.has(client.sessionId); }
  teamOf(seat) { return teamOfSeat(seat, this.maxPlayers); }

  onJoin(client, options = {}) {
    if (!rateOk(joinTimes, MAX_JOINS_PER_MIN)) throw new Error("rate_limited");
    let clean = cleanUsername(options.username) || "لاعب";
    // Banned players cannot join; maintenance blocks new joins (spectators
    // included) while matches already running continue untouched.
    if (isBanned(clean)) throw new Error("banned");
    if (adminState.maintenance.on) throw new Error("maintenance");
    noteKnownUser(clean);
    if (options.spectate === true) {
      this.spectators.set(client.sessionId, { client, username: clean });
      client.send("welcome", { seat: -1, spectate: true, roomCode: this.key, maxPlayers: this.maxPlayers, mode: this.mode, variant: this.variant, speed: this.speed });
      this.sendState(client, "spectate_join");
      return;
    }
    // Public quick-match guard: reject joins whose (normalized) options do not
    // match this room. Old clients send no mode/variant/speed, which normalize
    // to 1v1/classic/false, so they still join default rooms. Private rooms
    // (joined intentionally by code via joinById) skip this check.
    if (!this.key) {
      const want = normalizeOptions(options);
      if (want.mode !== this.mode || want.variant !== this.variant || want.speed !== this.speed ||
          want.king !== this.king || want.dark !== this.dark) {
        throw new Error("room_options_mismatch");
      }
    }
    // Remember the host's level for level-based matchmaking (/matchmake).
    if (this.hostLevel == null) {
      const lvl = Number(options.level);
      if (Number.isFinite(lvl) && lvl >= 1 && lvl <= 100) this.hostLevel = Math.round(lvl);
    }
    const seat = this.seats.findIndex((s) => !s);
    if (seat === -1) throw new Error("room_full");
    // No two seated players share a display name in one room (suffix 2, 3...).
    if (this.seats.some((s) => s && s.username === clean)) {
      let n = 2;
      while (this.seats.some((s) => s && s.username === clean + " " + n)) n++;
      const suffix = " " + n;
      clean = clean.slice(0, 20 - suffix.length) + suffix;
    }
    this.seats[seat] = { client, sessionId: client.sessionId, username: clean };
    client.send("welcome", { seat, roomCode: this.key, maxPlayers: this.maxPlayers, mode: this.mode, variant: this.variant, speed: this.speed, king: this.king, dark: this.dark });
    // King mode: a fresh challenger taking the freed seat starts the next
    // match against the reigning king immediately.
    if (this.seats.every(Boolean) && (!this.match || (this.king && this.match.phase === "match_end"))) this.startMatch();
    else this.broadcastState("waiting");
  }

  onDrop(client) {
    if (this.isSpectator(client)) { this.spectators.delete(client.sessionId); return; }
    // Keep the seat briefly so the player can reconnect after a reload.
    try { this.allowReconnection(client, 60); } catch (e) { /* seat freed on leave */ }
    const seat = this.seatOf(client);
    if (seat >= 0) this.broadcastState("opponent_disconnected");
  }

  onReconnect(client) {
    const seat = this.seatOf(client);
    if (seat >= 0) { this.seats[seat].client = client; this.sendState(client, "reconnected"); this.broadcastState("opponent_reconnected"); }
  }

  onDispose() {
    this.clearTurnTimer();
    roomsRegistry.delete(this.roomId);
    if (this.key && codeRegistry.get(this.key) === this.roomId) codeRegistry.delete(this.key);
  }

  onLeave(client) {
    if (this.isSpectator(client)) { this.spectators.delete(client.sessionId); return; }
    const seat = this.seatOf(client);
    if (seat >= 0) this.seats[seat] = null;
    this.rematchVotes.clear();
    this.clearTurnTimer();
    if (this.match && this.match.phase !== "match_end") this.broadcastState("opponent_left");
  }

  // ---- speed-mode timers -------------------------------------------------
  clearTurnTimer() {
    if (this.turnTimer) { try { this.turnTimer.clear(); } catch (e) { /* already fired */ } this.turnTimer = null; }
    this.turnDeadline = null;
  }

  scheduleTurnTimer() {
    this.clearTurnTimer();
    if (!this.speed || !this.match) return;
    const m = this.match;
    if (m.phase === "play") {
      this.turnDeadline = Date.now() + SPEED_TURN_MS;
      this.turnTimer = this.clock.setTimeout(() => this.autoPlay(), SPEED_TURN_MS);
    } else if (m.phase === "announce") {
      // Speed mode also auto-skips the announce phase after 10s (declare:false
      // for everyone who has not decided) so a silent player cannot stall it.
      this.turnDeadline = Date.now() + SPEED_TURN_MS;
      this.turnTimer = this.clock.setTimeout(() => this.autoSkipAnnounce(), SPEED_TURN_MS);
    }
  }

  autoPlay() {
    const m = this.match;
    if (!m || m.phase !== "play") return;
    const seat = m.turn;
    const hand = m.hands[seat];
    if (!hand || hand.length === 0) return;
    // Random LEGAL card (in akal: a capturing card when one exists). In the
    // seven variant the auto-played 7 carries no targetId (normal 7 capture).
    const legal = legalCards(hand, m.table, this.variant);
    const card = legal[Math.floor(Math.random() * legal.length)];
    m.events.push({ type: "auto_play", seat, cardId: card.id });
    this.executePlay(seat, card.id, null, null);
  }

  autoSkipAnnounce() {
    const m = this.match;
    if (!m || m.phase !== "announce") return;
    for (let seat = 0; seat < this.maxPlayers; seat++) {
      if (!m.announceDecided[seat]) { m.announceDecided[seat] = true; m.announcements[seat] = null; }
    }
    this.resolveAnnouncePhase();
    this.broadcastState("announce_timeout");
  }

  // ---- match flow --------------------------------------------------------
  startMatch() {
    this.leaderboardRecorded = false;
    // Golden Card: one random card per match; capturing it scores +1.
    const allCards = makeDeck();
    const goldenCard = allCards[Math.floor(Math.random() * allCards.length)].id;
    this.match = {
      scores: [0, 0], dealer: 0, round: 0, phase: "announce",
      deck: [], table: [],
      hands: Array.from({ length: this.maxPlayers }, () => []),
      captured: Array.from({ length: this.maxPlayers }, () => []),
      turn: 1 % this.maxPlayers, lastPlayed: null, lastCapturer: -1,
      announceDecided: new Array(this.maxPlayers).fill(false),
      announcements: new Array(this.maxPlayers).fill(null),
      events: [], winner: -1, winnerTeam: -1, roundSummary: null,
      goldenCard, goldenTaken: false, suddenDeath: false,
    };
    this.startDeckCycle();
  }

  startDeckCycle() {
    const m = this.match;
    m.round += 1;
    m.deck = shuffle(makeDeck());
    m.captured = Array.from({ length: this.maxPlayers }, () => []);
    m.lastCapturer = -1;
    m.lastPlayed = null;
    m.roundSummary = null;
    m.hands = Array.from({ length: this.maxPlayers }, () => m.deck.splice(0, 3));
    m.table = dealTable(m.deck);
    m.turn = (m.dealer + 1) % this.maxPlayers;
    this.beginAnnouncePhase();
    this.scheduleTurnTimer();
    this.broadcastState("round_start");
  }

  beginAnnouncePhase() {
    const m = this.match;
    m.phase = "announce";
    m.announceDecided = new Array(this.maxPlayers).fill(false);
    m.announcements = new Array(this.maxPlayers).fill(null);
    // Sudden death: announcements are disabled — auto-resolve with no points.
    if (m.suddenDeath) {
      m.announceDecided = new Array(this.maxPlayers).fill(true);
      this.resolveAnnouncePhase();
    }
  }

  dealNextHands() {
    const m = this.match;
    m.hands = Array.from({ length: this.maxPlayers }, () => m.deck.splice(0, 3));
    this.beginAnnouncePhase();
    this.scheduleTurnTimer();
  }

  handleAnnounce(client, msg) {
    const m = this.match; if (!m || m.phase !== "announce") return;
    if (msg != null && (typeof msg !== "object" || Array.isArray(msg))) return;
    const seat = this.seatOf(client); if (seat < 0 || m.announceDecided[seat]) return;
    m.announceDecided[seat] = true;
    m.announcements[seat] = msg && msg.declare ? announcementFor(m.hands[seat]) : null;
    if (m.announceDecided.every(Boolean)) this.resolveAnnouncePhase();
    this.broadcastState("announce");
  }

  resolveAnnouncePhase() {
    const m = this.match;
    let pa = 0, pb = 0, winSeat = -1, winKind = null;
    if (this.maxPlayers === 4) {
      // 2v2: compare each team's strongest announcement (see LOGIC comment).
      const teamA = [m.announcements[0], m.announcements[2]];
      const teamB = [m.announcements[1], m.announcements[3]];
      [pa, pb] = resolveTeamAnnouncements(teamA, teamB);
      const winTeam = pa ? 0 : (pb ? 1 : -1);
      if (winTeam >= 0) {
        const best = strongestAnnouncement(winTeam === 0 ? teamA : teamB);
        winKind = best ? best.kind : null;
        winSeat = (winTeam === 0 ? [0, 2] : [1, 3]).find((s) => m.announcements[s] === best);
        if (winSeat === undefined) winSeat = winTeam;
      }
    } else {
      [pa, pb] = resolveAnnouncements(m.announcements[0], m.announcements[1]);
      if (pa || pb) { winSeat = pa ? 0 : 1; winKind = (pa ? m.announcements[0] : m.announcements[1]).kind; }
    }
    m.scores[0] += pa; m.scores[1] += pb;
    if (pa || pb) m.events.push({ type: "announce", seat: winSeat, team: pa ? 0 : 1, points: pa || pb, kind: winKind });
    m.phase = "play";
    this.scheduleTurnTimer();
    this.checkMatchEnd();
  }

  handlePlay(client, msg) {
    const m = this.match; if (!m || m.phase !== "play") return;
    const seat = this.seatOf(client); if (seat < 0 || seat !== m.turn) return;
    // Payload shape: plain object, cardId a short string, targetId absent or
    // a short string. Card-in-hand / akal / target-on-table checks happen in
    // executePlay. Malformed payloads never touch match state.
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || !validCardId(msg.cardId) ||
        (msg.targetId != null && !validCardId(msg.targetId))) {
      client.send("error", { code: "bad_message" });
      return;
    }
    this.executePlay(seat, msg.cardId, msg.targetId, client);
  }

  executePlay(seat, cardId, targetId, client) {
    const m = this.match;
    const hand = m.hands[seat];
    const idx = hand.findIndex((c) => c.id === cardId);
    if (idx === -1) { if (client) client.send("error", { code: "card_not_in_hand" }); return; }
    const card = hand[idx];
    // Akal: when any hand card can capture, a non-capturing play is rejected
    // and the state is left unchanged.
    if (!isLegalPlay(hand, card, m.table, this.variant)) {
      if (client) client.send("error", { code: "must_capture" });
      return;
    }
    const taken = resolveCapture(card, targetId, m.table, this.variant);
    if (taken === null) { if (client) client.send("error", { code: "invalid_target" }); return; }
    hand.splice(idx, 1);
    let gained = 0;
    if (taken.length) {
      const takenIds = new Set(taken.map((c) => c.id));
      const derba = m.lastPlayed && m.lastPlayed.seat !== seat && takenIds.has(m.lastPlayed.card.id);
      m.table = m.table.filter((c) => !takenIds.has(c.id));
      m.captured[seat].push(card, ...taken);
      m.lastCapturer = seat;
      if (derba) { gained += 1; m.events.push({ type: "derba", seat, team: this.teamOf(seat), points: 1 }); }
      if (m.table.length === 0) { gained += 1; m.events.push({ type: "missa", seat, team: this.teamOf(seat), points: 1 }); }
      // Golden Card bonus: +1 when the golden card is captured (played or taken).
      if (!m.goldenTaken && (card.id === m.goldenCard || takenIds.has(m.goldenCard))) {
        m.goldenTaken = true;
        gained += 1;
        m.events.push({ type: "golden", seat, team: this.teamOf(seat), points: 1, cardId: m.goldenCard });
      }
      m.scores[this.teamOf(seat)] += gained;
      m.events.push({ type: "capture", seat, team: this.teamOf(seat), count: taken.length + 1, cardId: card.id });
    } else {
      m.table.push(card);
      m.events.push({ type: "place", seat, team: this.teamOf(seat), cardId: card.id });
    }
    m.lastPlayed = { seat, card };
    if (this.checkMatchEnd()) return;
    if (m.hands.every((h) => h.length === 0)) {
      if (m.deck.length >= this.maxPlayers * 3) { this.dealNextHands(); this.broadcastState("deal"); return; }
      this.endDeckCycle(); return;
    }
    m.turn = (seat + 1) % this.maxPlayers;
    this.scheduleTurnTimer();
    this.broadcastState("play");
  }

  endDeckCycle() {
    const m = this.match;
    this.clearTurnTimer();
    if (m.table.length && m.lastCapturer >= 0) m.captured[m.lastCapturer].push(...m.table);
    m.table = [];
    const counts = m.captured.map((p) => p.length);
    const tCounts = teamCapturedCounts(counts, this.maxPlayers);
    const pts = teamCardPoints(counts, this.maxPlayers);
    m.scores[0] += pts[0]; m.scores[1] += pts[1];
    m.roundSummary = { capturedCounts: counts, teamCapturedCounts: tCounts, cardPoints: pts, scores: [...m.scores] };
    m.events.push({ type: "round_end", capturedCounts: counts, teamCapturedCounts: tCounts, cardPoints: pts });
    m.dealer = (m.dealer + 1) % this.maxPlayers;
    if (this.checkMatchEnd(true)) return;
    m.phase = "round_end";
    this.broadcastState("round_end");
    // Brief pause so clients can show the summary, then deal the next deck.
    this.clock.setTimeout(() => { if (this.match && this.match.phase === "round_end") this.startDeckCycle(); }, 4000);
  }

  // fromDeckEnd=true only when called from endDeckCycle (a full round just
  // finished). Sudden death: a tie at/above the target does not end the
  // match; play continues (announcements disabled) and the first team to
  // lead at the end of a deck cycle wins. Still tied -> another cycle.
  checkMatchEnd(fromDeckEnd = false) {
    const m = this.match;
    const decision = matchEndDecision(m.scores, this.targetScore, m.suddenDeath, fromDeckEnd);
    if (decision === "continue") return false;
    if (decision === "sudden") {
      m.suddenDeath = true;
      m.events.push({ type: "sudden_death", scores: [...m.scores] });
      return false;
    }
    m.winnerTeam = m.scores[0] > m.scores[1] ? 0 : 1;
    m.winner = m.winnerTeam; // 1v1: winning seat; 4p: winning team index
    m.phase = "match_end";
    this.clearTurnTimer();
    m.events.push({ type: "match_end", winner: m.winner, winnerTeam: m.winnerTeam, scores: [...m.scores], suddenDeath: m.suddenDeath });
    if (!this.leaderboardRecorded) {
      this.leaderboardRecorded = true;
      const today = new Date().toISOString().slice(0, 10);
      if (adminState.matchesDay !== today) { adminState.matchesDay = today; adminState.matchesToday = 0; }
      adminState.matchesToday += 1;
      adminState.totalMatches += 1;
      // ELO: snapshot ratings first, then update everyone vs the opposing
      // team's average rating (1v1: the single opponent).
      const ratings = [];
      for (let seat = 0; seat < this.maxPlayers; seat++) {
        ratings[seat] = this.seats[seat] ? eloOf(this.seats[seat].username) : ELO_START;
      }
      for (let seat = 0; seat < this.maxPlayers; seat++) {
        const uname = this.seats[seat] ? this.seats[seat].username : null;
        if (!uname) continue;
        const won = this.teamOf(seat) === m.winnerTeam;
        recordLeaderboard(uname, won);
        const opp = [];
        for (let s = 0; s < this.maxPlayers; s++) if (this.teamOf(s) !== this.teamOf(seat)) opp.push(ratings[s]);
        const oppAvg = opp.length ? opp.reduce((a, b) => a + b, 0) / opp.length : ELO_START;
        recordElo(uname, oppAvg, won);
      }
    }
    this.broadcastState("match_end");
    if (this.king) this.applyKingResult();
    return true;
  }

  // King of the Table (1v1): the winner keeps the throne (streak++ when the
  // reigning king wins again, else the winner becomes the new king with
  // streak 1). The loser is moved to spectators and their seat is freed so
  // the next challenger can join; the room stays open.
  applyKingResult() {
    const m = this.match;
    const winnerSeat = m.winnerTeam; // 1v1: team index == seat
    const loserSeat = 1 - winnerSeat;
    if (this.kingSeat === winnerSeat) this.kingStreak += 1;
    else { this.kingSeat = winnerSeat; this.kingStreak = 1; }
    const loser = this.seats[loserSeat];
    if (loser) {
      this.seats[loserSeat] = null;
      this.spectators.set(loser.sessionId, { client: loser.client, username: loser.username });
      try { loser.client.send("king_eliminated", { kingSeat: this.kingSeat, kingStreak: this.kingStreak }); } catch (e) { /* gone */ }
    }
    this.rematchVotes.clear();
    this.broadcastState("king_next");
  }

  handleRematch(client) {
    const seat = this.seatOf(client); if (seat < 0) return;
    // King mode has no rematch votes: the loser is replaced by a challenger.
    if (this.king) return;
    // Rematch votes only count after a match has ended; mid-match votes are
    // ignored so a match can never be restarted under the players.
    if (this.match && this.match.phase !== "match_end") return;
    this.rematchVotes.add(seat);
    if (this.rematchVotes.size >= this.maxPlayers && this.seats.every(Boolean)) { this.rematchVotes.clear(); this.startMatch(); }
    else this.broadcastState("rematch_waiting");
  }

  publicStateFor(seat, note) {
    const m = this.match;
    const spectate = seat === -1;
    const base = {
      note, seat, spectate, roomCode: this.key, targetScore: this.targetScore,
      mode: this.mode, variant: this.variant, speed: this.speed,
      king: this.king, dark: this.dark,
      kingSeat: this.kingSeat, kingStreak: this.kingStreak,
      goldenCard: m ? m.goldenCard : null, suddenDeath: m ? m.suddenDeath : false,
      turnDeadline: this.turnDeadline, maxPlayers: this.maxPlayers,
      players: this.seats.map((s, i) => (s ? {
        username: s.username, connected: true, team: this.teamOf(i),
        handCount: m ? m.hands[i].length : 0,
        capturedCount: m ? m.captured[i].length : 0,
        elo: eloOf(s.username),
      } : null)),
      rematchVotes: [...this.rematchVotes],
    };
    if (!m) {
      return {
        ...base, phase: "waiting", round: 0, dealer: 0, turn: 0,
        hand: [], opponentHandCount: 0, table: [], deckCount: 0,
        scores: [0, 0], teamScores: [0, 0],
        handCounts: new Array(this.maxPlayers).fill(0),
        capturedCounts: new Array(this.maxPlayers).fill(0),
        lastPlayed: null, announceDecided: new Array(this.maxPlayers).fill(false),
        myAnnouncement: null, events: [], winner: -1, winnerTeam: -1, roundSummary: null,
      };
    }
    // 1v1 compat: the opponent's hand count. 4p: the next seat's (an opponent,
    // since teams alternate seats). Spectators: 0.
    const opponentHandCount = spectate ? 0
      : this.maxPlayers === 2 ? m.hands[1 - seat].length
      : m.hands[(seat + 1) % this.maxPlayers].length;
    return {
      ...base,
      phase: m.phase, round: m.round, dealer: m.dealer, turn: m.turn,
      hand: spectate ? [] : m.hands[seat], // only this player's cards, ever
      opponentHandCount,
      handCounts: m.hands.map((h) => h.length),
      table: m.table, deckCount: m.deck.length,
      scores: [...m.scores], teamScores: [...m.scores],
      capturedCounts: m.captured.map((p) => p.length),
      lastPlayed: m.lastPlayed ? { seat: m.lastPlayed.seat, card: m.lastPlayed.card } : null,
      announceDecided: [...m.announceDecided],
      myAnnouncement: !spectate && m.announcements[seat] ? m.announcements[seat].kind : null,
      events: m.events.slice(-6), winner: m.winner, winnerTeam: m.winnerTeam, roundSummary: m.roundSummary,
    };
  }

  sendState(client, note) {
    const seat = this.seatOf(client);
    if (seat >= 0) client.send("state", this.publicStateFor(seat, note));
    else if (this.isSpectator(client)) client.send("state", this.publicStateFor(-1, note));
  }

  broadcastState(note) {
    // Keep only the recent event tail in memory (clients see the last 6).
    if (this.match && this.match.events.length > 100) this.match.events.splice(0, this.match.events.length - 100);
    this.seats.forEach((s, i) => { if (s) s.client.send("state", this.publicStateFor(i, note)); });
    this.spectators.forEach((sp) => { sp.client.send("state", this.publicStateFor(-1, note)); });
  }
}


// --- admin system (v128; all in-memory; resets on restart) ------------------
// Every /admin/* endpoint requires header x-admin-key equal to env ADMIN_KEY
// (compared via SHA-256 + crypto.timingSafeEqual). If ADMIN_KEY is unset the
// whole admin API answers 503 {error:"admin_disabled"}. The key is never
// logged. The panel page itself (GET /admin) carries no secret.
const adminState = {
  notifications: [],       // {id, title, body, target, ts}
  notifSeq: 0,
  motd: "",
  events: [],              // {id, name, start, end, xpMultiplier, tableId}
  eventSeq: 0,
  maintenance: { on: false, message: "" },
  tournaments: new Map(),  // code -> {code, name, size, prizeCoins, prizeGems, startAt, status, entrants:[]}
  codes: new Map(),        // code -> {code, type, amount, maxUsesPerUser, expiresAt, uses, usedBy:Set}
  pendingClaims: new Map(),// username -> {coins, gems, vipUntil}
  vipUsers: new Map(),     // username -> vipUntil (ms epoch)
  bannedUsers: new Set(),
  knownUsers: new Set(),
  happyHour: { until: 0, gemMultiplier: 1 },
  audit: [],               // {ts, action, details} capped at 200
  matchesToday: 0,
  matchesDay: new Date().toISOString().slice(0, 10),
  totalMatches: 0,
};
const ADMIN_KEY_HASH = process.env.ADMIN_KEY
  ? createHash("sha256").update(String(process.env.ADMIN_KEY)).digest()
  : null;
const ADMIN_AUTH_FAIL_PER_MIN = Number(process.env.ADMIN_AUTH_FAIL_PER_MIN || 5);
const adminAuthFails = new Map(); // ip -> [timestamps of FAILED auth attempts]
// Only failures count toward the limit; successful admin calls are unlimited.
function adminAuthFailRateOk(req) {
  const ip = (req.socket && req.socket.remoteAddress) || "unknown";
  const arr = adminAuthFails.get(ip) || [];
  const now = Date.now();
  while (arr.length && now - arr[0] > 60000) arr.shift();
  adminAuthFails.set(ip, arr);
  if (adminAuthFails.size > 10000) adminAuthFails.clear();
  return arr.length < ADMIN_AUTH_FAIL_PER_MIN;
}
function adminAuthFailRecord(req) {
  const ip = (req.socket && req.socket.remoteAddress) || "unknown";
  const arr = adminAuthFails.get(ip) || [];
  arr.push(Date.now());
  adminAuthFails.set(ip, arr);
}
function adminKeyOk(req) {
  if (!ADMIN_KEY_HASH) return false;
  const given = req.headers && req.headers["x-admin-key"];
  if (typeof given !== "string" || !given || given.length > 512) return false;
  const h = createHash("sha256").update(given).digest();
  return timingSafeEqual(h, ADMIN_KEY_HASH);
}
// Express middleware for /admin/* API routes (not the panel page itself).
function adminGate(req, res, next) {
  if (!ADMIN_KEY_HASH) return res.status(503).json({ ok: false, error: "admin_disabled" });
  if (!adminAuthFailRateOk(req)) return res.status(429).json({ ok: false, error: "rate_limited" });
  if (!adminKeyOk(req)) { adminAuthFailRecord(req); return res.status(401).json({ ok: false, error: "unauthorized" }); }
  next();
}
function auditLog(action, details) {
  adminState.audit.push({ ts: Date.now(), action, details: details || {} });
  if (adminState.audit.length > 200) adminState.audit.splice(0, adminState.audit.length - 200);
}
function noteKnownUser(username) {
  if (username) adminState.knownUsers.add(username);
  if (adminState.knownUsers.size > 20000) adminState.knownUsers.clear();
}
function isBanned(username) { return !!username && adminState.bannedUsers.has(username); }
function grantPending(username, coins, gems, vipUntil) {
  const p = adminState.pendingClaims.get(username) || { coins: 0, gems: 0, vipUntil: 0 };
  p.coins += coins || 0;
  p.gems += gems || 0;
  if (vipUntil) p.vipUntil = Math.max(p.vipUntil, vipUntil);
  adminState.pendingClaims.set(username, p);
  if (adminState.pendingClaims.size > 20000) adminState.pendingClaims.clear();
}
function vipActive(username) {
  const until = adminState.vipUsers.get(username) || 0;
  return until > Date.now() ? until : 0;
}
function happyHourActive() {
  return adminState.happyHour.until > Date.now()
    ? { active: true, until: adminState.happyHour.until, gemMultiplier: adminState.happyHour.gemMultiplier }
    : { active: false, until: 0, gemMultiplier: 1 };
}
function activeAdminEvents(now = Date.now()) {
  return adminState.events.filter((e) => e.start <= now && now <= e.end);
}
function cleanAdminText(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001F\u007F]/g, "").replace(/[<>&"'`]/g, "").trim().slice(0, max);
}
function clampInt(v, min, max, dflt) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
}
// Unambiguous charset (no 0/O/1/I) for tournament codes and vouchers.
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function genAdminCode(len) {
  let s = "";
  for (let i = 0; i < len; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return s;
}
function genVoucherCode() { return "RONDA-" + genAdminCode(4) + "-" + genAdminCode(4); }
function cleanVoucherCode(c) { return String(c || "").trim().toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 20); }
function countOnlineUsers() {
  const users = new Set();
  for (const room of roomsRegistry.values()) for (const s of room.seats) if (s) users.add(s.username);
  return users.size;
}
function countActiveCodes() {
  const now = Date.now();
  let n = 0;
  for (const c of adminState.codes.values()) if ((!c.expiresAt || c.expiresAt > now) && c.uses < c.maxUsesTotal) n++;
  return n;
}
// Admin panel page (GET /admin). No secret inside: the key is typed by the
// admin and kept only in sessionStorage; all data comes from /admin/* APIs.
const ADMIN_PANEL_HTML = `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>لوحة أدمن — Ronda World Online</title>
<style>
body{margin:0;font-family:Cairo,'Segoe UI',Tahoma,sans-serif;background:#12122b;color:#f2f2fb}
.wrap{max-width:860px;margin:0 auto;padding:16px}
h1{font-size:22px;margin:6px 0 2px}.sub{color:#9a9ac4;font-size:13px;margin:0 0 14px}
.card{background:#23234a;border:1px solid #34346a;border-radius:16px;padding:14px;margin-bottom:14px}
.card h2{font-size:16px;margin:0 0 10px;color:#ffd93d}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px}
.stat{background:#2b2b57;border:1px solid #34346a;border-radius:12px;padding:10px;text-align:center}
.stat b{display:block;font-size:22px;color:#ffd93d}.stat small{color:#9a9ac4}
label{display:block;font-size:12.5px;color:#9a9ac4;margin:8px 0 3px}
input,select,textarea{width:100%;box-sizing:border-box;padding:9px;border-radius:10px;border:1px solid #34346a;background:#1b1b3a;color:#f2f2fb;font-family:inherit;font-size:14px}
button{background:linear-gradient(180deg,#8b76ff,#6c5ce7);color:#fff;border:0;border-radius:10px;padding:10px 18px;font-weight:800;cursor:pointer;font-family:inherit;margin-top:10px}
button.ghost{background:#2b2b57;border:1px solid #34346a}
.row{display:flex;gap:8px;flex-wrap:wrap}.row>*{flex:1;min-width:140px}
pre{background:#0d0d24;border:1px solid #34346a;border-radius:10px;padding:10px;white-space:pre-wrap;word-break:break-all;font-size:12px;max-height:240px;overflow:auto}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{border-bottom:1px solid #34346a;padding:6px 4px;text-align:right}
.hidden{display:none!important}.msg{font-size:13px;margin-top:8px;color:#2ec4b6}.err{color:#ff5d73}
</style></head><body><div class="wrap">
<h1>لوحة أدمن — Ronda World Online</h1>
<p class="sub">لوحة سرية. المفتاح يُحفظ في جلسة المتصفح فقط ولا يُرسل إلا مع طلبات الأدمن.</p>
<div id="loginCard" class="card"><h2>تسجيل الدخول</h2>
<label>مفتاح الأدمن</label><input id="keyInput" type="password" autocomplete="off" placeholder="ADMIN_KEY">
<button id="loginBtn">دخول</button><div id="loginMsg" class="msg"></div></div>
<div id="dash" class="hidden">
<div class="card"><h2>الإحصائيات</h2><div class="grid" id="statsGrid"></div>
<button id="refreshStats" class="ghost">تحديث</button><div id="statsMsg" class="msg"></div>
<h3 style="margin:12px 0 4px;font-size:14px">أفضل اللاعبين</h3><div id="topPlayers"></div>
<h3 style="margin:12px 0 4px;font-size:14px">سجل العمليات</h3><pre id="auditPre"></pre></div>
<div class="card"><h2>نشر إشعار</h2>
<label>العنوان</label><input id="nTitle" maxlength="60">
<label>النص</label><textarea id="nBody" rows="2" maxlength="200"></textarea>
<label>المستهدف (اتركه فارغاً للكل)</label><input id="nTarget" maxlength="20">
<button id="notifyBtn">نشر الإشعار</button><div id="notifyMsg" class="msg"></div></div>
<div class="card"><h2>رسالة اليوم والصيانة وساعة الحظ</h2>
<label>رسالة اليوم (MOTD)</label><input id="motdText" maxlength="120"><button id="motdBtn">حفظ الرسالة</button>
<div class="row"><div><label>الصيانة</label><select id="maintOn"><option value="false">موقوفة</option><option value="true">مفعّلة</option></select></div>
<div><label>رسالة الصيانة</label><input id="maintMsg" maxlength="120"></div></div><button id="maintBtn">حفظ الصيانة</button>
<div class="row"><div><label>ساعة الحظ: دقائق</label><input id="hhMinutes" type="number" value="60" min="1" max="1440"></div>
<div><label>مضاعف الجواهر</label><input id="hhMult" type="number" value="2" min="1" max="10"></div></div><button id="hhBtn">تفعيل ساعة الحظ</button>
<div id="sysMsg" class="msg"></div></div>
<div class="card"><h2>إنشاء حدث</h2>
<label>اسم الحدث</label><input id="evName" maxlength="40">
<div class="row"><div><label>البداية</label><input id="evStart" type="datetime-local"></div>
<div><label>النهاية</label><input id="evEnd" type="datetime-local"></div></div>
<div class="row"><div><label>مضاعف الخبرة</label><input id="evXp" type="number" value="2" min="1" max="10"></div>
<div><label>طاولة الحدث (اختياري)</label><input id="evTable" maxlength="8" placeholder="t6"></div></div>
<button id="eventBtn">إنشاء الحدث</button><button id="eventsListBtn" class="ghost">عرض الأحداث النشطة</button>
<div id="eventMsg" class="msg"></div><pre id="eventsPre" class="hidden"></pre></div>
<div class="card"><h2>إنشاء بطولة</h2>
<label>اسم البطولة</label><input id="tName" maxlength="40">
<div class="row"><div><label>عدد اللاعبين</label><select id="tSize"><option>4</option><option selected>8</option><option>16</option></select></div>
<div><label>كود (اختياري)</label><input id="tCode" maxlength="8" style="text-transform:uppercase"></div></div>
<div class="row"><div><label>جائزة عملات</label><input id="tCoins" type="number" value="1000" min="0"></div>
<div><label>جائزة جواهر</label><input id="tGems" type="number" value="10" min="0"></div></div>
<button id="tournBtn">إنشاء البطولة</button><div id="tournMsg" class="msg"></div></div>
<div class="card"><h2>أكواد القسائم والنقود وVIP</h2>
<div class="row"><div><label>النوع</label><select id="cType"><option value="coins">عملات</option><option value="gems">جواهر</option><option value="vip">VIP ‏(30 يوماً)</option></select></div>
<div><label>المبلغ (للعملات/الجواهر)</label><input id="cAmount" type="number" value="500" min="1"></div></div>
<div class="row"><div><label>عدد الأكواد</label><input id="cCount" type="number" value="5" min="1" max="100"></div>
<div><label>أقصى استعمال لكل لاعب</label><input id="cMaxUses" type="number" value="1" min="1" max="100"></div></div>
<label>تاريخ الانتهاء (اختياري)</label><input id="cExpires" type="datetime-local">
<button id="codesBtn">توليد الأكواد</button><div id="codesMsg" class="msg"></div><pre id="codesPre" class="hidden"></pre></div>
<div class="card"><h2>إدارة اللاعبين</h2>
<button id="playersBtn" class="ghost">عرض اللاعبين</button><div id="playersBox"></div>
<label>اسم اللاعب</label><input id="pName" maxlength="20">
<div class="row"><div><label>عملات</label><input id="pCoins" type="number" value="0" min="0"></div>
<div><label>جواهر</label><input id="pGems" type="number" value="0" min="0"></div></div>
<button id="grantBtn">منح للاعب</button>
<div class="row"><button id="giftAllBtn" class="ghost">هدية للكل (نفس المبالغ)</button>
<button id="banBtn" class="ghost">حظر اللاعب</button><button id="unbanBtn" class="ghost">إلغاء الحظر</button></div>
<div id="playerMsg" class="msg"></div></div>
<div class="card"><h2>إغلاق غرفة</h2>
<label>معرّف الغرفة (roomId)</label><input id="roomIdInput">
<button id="closeRoomBtn">إغلاق الغرفة</button><div id="roomMsg" class="msg"></div></div>
<button id="logoutBtn" class="ghost">تسجيل الخروج</button>
</div></div>
<script>
var KEY = sessionStorage.getItem("ronda_admin_key") || "";
function $(id){return document.getElementById(id);}
function msg(id,text,err){var e=$(id);e.textContent=text;e.className="msg"+(err?" err":"");}
function api(path,opts){
  opts=opts||{};opts.headers=Object.assign({"x-admin-key":KEY},opts.headers||{});
  if(opts.body){opts.headers["Content-Type"]="application/json";opts.body=JSON.stringify(opts.body);opts.method=opts.method||"POST";}
  return fetch(path,opts).then(function(r){return r.json().then(function(j){return{status:r.status,j:j};});});
}
function showDash(on){$("loginCard").classList.toggle("hidden",on);$("dash").classList.toggle("hidden",!on);}
function loadStats(){
  api("/admin/stats").then(function(r){
    if(r.status!==200){msg("statsMsg","خطأ: "+(r.j.error||r.status),true);return;}
    var s=r.j;
    var cells=[["متصلون الآن",s.online],["غرف مفتوحة",s.rooms],["مباريات اليوم",s.matchesToday],["مباريات الكل",s.totalMatches],["أكواد نشطة",s.codesActive],["لاعبون معروفون",s.knownUsers]];
    $("statsGrid").innerHTML=cells.map(function(c){return '<div class="stat"><b>'+c[1]+'</b><small>'+c[0]+'</small></div>';}).join("");
    var tp=(s.topPlayers||[]).map(function(p){return "<tr><td>"+p.username+"</td><td>"+p.wins+" فوز</td><td>"+p.matches+" مباراة</td><td>ELO "+p.elo+"</td></tr>";}).join("");
    $("topPlayers").innerHTML=tp?"<table>"+tp+"</table>":"لا بيانات بعد";
    $("auditPre").textContent=(s.auditTail||[]).map(function(a){return new Date(a.ts).toLocaleString()+" · "+a.action+" · "+JSON.stringify(a.details);}).join("\\n")||"لا عمليات بعد";
    msg("statsMsg","تم التحديث");
  }).catch(function(){msg("statsMsg","تعذّر الاتصال",true);});
}
$("loginBtn").onclick=function(){
  KEY=$("keyInput").value.trim();
  if(!KEY){msg("loginMsg","أدخل المفتاح",true);return;}
  api("/admin/stats").then(function(r){
    if(r.status===200){sessionStorage.setItem("ronda_admin_key",KEY);showDash(true);loadStats();}
    else if(r.status===503)msg("loginMsg","الأدمن معطّل: لم يُضبط ADMIN_KEY على الخادم",true);
    else if(r.status===429)msg("loginMsg","محاولات كثيرة — انتظر دقيقة",true);
    else msg("loginMsg","مفتاح غير صحيح",true);
  }).catch(function(){msg("loginMsg","تعذّر الاتصال بالخادم",true);});
};
$("logoutBtn").onclick=function(){KEY="";sessionStorage.removeItem("ronda_admin_key");showDash(false);};
$("refreshStats").onclick=loadStats;
$("notifyBtn").onclick=function(){
  var body={title:$("nTitle").value.trim(),body:$("nBody").value.trim()};
  var t=$("nTarget").value.trim();if(t)body.target=t;
  api("/admin/notify",{body:body}).then(function(r){msg("notifyMsg",r.status===200?"نُشر الإشعار بنجاح":"خطأ: "+(r.j.error||r.status),r.status!==200);loadStats();});
};
$("motdBtn").onclick=function(){api("/admin/motd",{body:{text:$("motdText").value}}).then(function(r){msg("sysMsg",r.status===200?"حُفظت رسالة اليوم":"خطأ",r.status!==200);});};
$("maintBtn").onclick=function(){api("/admin/maintenance",{body:{on:$("maintOn").value==="true",message:$("maintMsg").value}}).then(function(r){msg("sysMsg",r.status===200?"حُفظت حالة الصيانة":"خطأ",r.status!==200);});};
$("hhBtn").onclick=function(){api("/admin/happyhour",{body:{minutes:Number($("hhMinutes").value),gemMultiplier:Number($("hhMult").value)}}).then(function(r){msg("sysMsg",r.status===200?"فُعّلت ساعة الحظ":"خطأ",r.status!==200);});};
$("eventBtn").onclick=function(){
  var body={name:$("evName").value.trim(),start:new Date($("evStart").value).getTime(),end:new Date($("evEnd").value).getTime(),xpMultiplier:Number($("evXp").value),tableId:$("evTable").value.trim()||undefined};
  api("/admin/events",{body:body}).then(function(r){msg("eventMsg",r.status===200?"أُنشئ الحدث":"خطأ: "+(r.j.error||r.status),r.status!==200);});
};
$("eventsListBtn").onclick=function(){fetch("/events").then(function(r){return r.json();}).then(function(j){$("eventsPre").classList.remove("hidden");$("eventsPre").textContent=JSON.stringify(j.events,null,1);});};
$("tournBtn").onclick=function(){
  var body={name:$("tName").value.trim(),size:Number($("tSize").value),prizeCoins:Number($("tCoins").value),prizeGems:Number($("tGems").value)};
  var c=$("tCode").value.trim().toUpperCase();if(c)body.code=c;
  api("/admin/tournaments",{body:body}).then(function(r){msg("tournMsg",r.status===200?("أُنشئت البطولة — الكود: "+r.j.tournament.code):"خطأ: "+(r.j.error||r.status),r.status!==200);});
};
$("codesBtn").onclick=function(){
  var body={type:$("cType").value,amount:Number($("cAmount").value),count:Number($("cCount").value),maxUsesPerUser:Number($("cMaxUses").value)};
  if($("cExpires").value)body.expiresAt=new Date($("cExpires").value).getTime();
  api("/admin/codes",{body:body}).then(function(r){
    if(r.status===200){$("codesPre").classList.remove("hidden");$("codesPre").textContent=r.j.codes.join("\\n");msg("codesMsg","وُلّدت "+r.j.codes.length+" أكواد — انسخها ووزّعها");}
    else msg("codesMsg","خطأ: "+(r.j.error||r.status),true);
  });
};
$("playersBtn").onclick=function(){
  api("/admin/players").then(function(r){
    if(r.status!==200){msg("playerMsg","خطأ",true);return;}
    var rows=(r.j.players||[]).map(function(p){return "<tr><td>"+p.username+"</td><td>ELO "+p.elo+"</td><td>"+(p.vip?"VIP":"-")+"</td><td>"+(p.banned?"محظور":"نشط")+"</td></tr>";}).join("");
    $("playersBox").innerHTML=rows?"<table>"+rows+"</table>":"لا لاعبون معروفون بعد";
  });
};
$("grantBtn").onclick=function(){api("/admin/grant",{body:{username:$("pName").value.trim(),coins:Number($("pCoins").value),gems:Number($("pGems").value)}}).then(function(r){msg("playerMsg",r.status===200?"تم المنح — سيستلمها اللاعب عند فتح اللعبة":"خطأ: "+(r.j.error||r.status),r.status!==200);});};
$("giftAllBtn").onclick=function(){api("/admin/gift-all",{body:{coins:Number($("pCoins").value),gems:Number($("pGems").value)}}).then(function(r){msg("playerMsg",r.status===200?("أُرسلت الهدية إلى "+r.j.recipients+" لاعب"):"خطأ",r.status!==200);});};
$("banBtn").onclick=function(){api("/admin/ban",{body:{username:$("pName").value.trim(),banned:true}}).then(function(r){msg("playerMsg",r.status===200?"حُظر اللاعب":"خطأ",r.status!==200);});};
$("unbanBtn").onclick=function(){api("/admin/ban",{body:{username:$("pName").value.trim(),banned:false}}).then(function(r){msg("playerMsg",r.status===200?"أُلغي الحظر":"خطأ",r.status!==200);});};
$("closeRoomBtn").onclick=function(){api("/admin/rooms/close",{body:{roomId:$("roomIdInput").value.trim()}}).then(function(r){msg("roomMsg",r.status===200?"أُغلقت الغرفة":"خطأ: "+(r.j.error||r.status),r.status!==200);loadStats();});};
if(KEY){api("/admin/stats").then(function(r){if(r.status===200){showDash(true);loadStats();}}).catch(function(){});}
</script></body></html>`;

const PORT = Number(process.env.PORT || 2567);
const httpServer = createServer();
const gameServer = new Server({
  transport: new WebSocketTransport({ server: httpServer }),
  express: (app) => {
    app.get("/", (req, res) => res.json({ ok: true, game: "ronda-online", room: "ronda" }));
    app.get("/health", (req, res) => res.json({ ok: true }));
    // In-memory leaderboard (resets on restart). Plain /leaderboard is
    // all-time; /leaderboard?month=YYYY-MM returns that month's bucket
    // (an empty/invalid month value falls back to the current month).
    app.get("/leaderboard", (req, res) => {
      if (req.query && Object.prototype.hasOwnProperty.call(req.query, "month")) {
        const raw = String(req.query.month || "");
        const mk = /^\d{4}-\d{2}$/.test(raw) ? raw : monthKeyOf();
        const bucket = leaderboardMonthly.get(mk) || new Map();
        return res.json({ ok: true, leaders: leadersFrom(bucket), month: mk, scope: "monthly" });
      }
      res.json({ ok: true, leaders: leadersFrom(leaderboard), month: null, scope: "all-time" });
    });
    app.get("/room-by-code/:code", (req, res) => {
      const code = String(req.params.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
      const roomId = codeRegistry.get("code:" + code);
      if (!roomId) return res.status(404).json({ ok: false, error: "room_not_found" });
      res.json({ ok: true, roomId });
    });
    // Public (non-private) rooms currently alive.
    app.get("/rooms", (req, res) => {
      const rooms = [];
      for (const room of roomsRegistry.values()) {
        if (room.key) continue; // private code rooms are not listed
        rooms.push({
          roomId: room.roomId, mode: room.mode, variant: room.variant, speed: room.speed,
          players: room.seats.filter(Boolean).length, maxPlayers: room.maxPlayers,
          phase: room.match ? room.match.phase : "waiting", targetScore: room.targetScore,
        });
      }
      res.json({ ok: true, rooms });
    });
    // Presence: usernames currently seated in any room (spectators excluded).
    app.get("/online", (req, res) => {
      const users = [];
      for (const room of roomsRegistry.values()) {
        for (const s of room.seats) if (s && !users.includes(s.username)) users.push(s.username);
      }
      res.json({ ok: true, users });
    });
    // Referrals (in-memory; resets on restart). Clients register their own
    // invite code on home load; when a new player enters that code, the
    // referrer is credited +10 pending gems (once per new username) which
    // they collect via /referral/claim.
    app.post("/referral/register", async (req, res) => {
      if (!httpRateOk(req, REFERRAL_HTTP_PER_MIN)) return res.status(429).json({ ok: false, error: "rate_limited" });
      const body = await readJsonBody(req);
      const username = cleanUsername(body.username);
      const code = cleanRefCode(body.code);
      if (!username || code.length < 4) return res.status(400).json({ ok: false, error: "bad_request" });
      if (isBanned(username)) return res.status(403).json({ ok: false, error: "banned" });
      noteKnownUser(username);
      // First registration wins: another username cannot steal the code.
      const existing = referralCodes.get(code);
      if (existing && existing !== username) return res.status(409).json({ ok: false, error: "code_taken" });
      referralCodes.set(code, username);
      res.json({ ok: true });
    });
    app.post("/referral", async (req, res) => {
      if (!httpRateOk(req, REFERRAL_HTTP_PER_MIN)) return res.status(429).json({ ok: false, error: "rate_limited" });
      const body = await readJsonBody(req);
      const username = cleanUsername(body.username);
      const code = cleanRefCode(body.code);
      if (!username || !code) return res.status(400).json({ ok: false, error: "bad_request" });
      if (isBanned(username)) return res.status(403).json({ ok: false, error: "banned" });
      noteKnownUser(username);
      const referrer = referralCodes.get(code);
      if (!referrer) return res.status(404).json({ ok: false, error: "code_not_found" });
      if (referrer === username) return res.status(400).json({ ok: false, error: "self_referral" });
      const pair = referrer + "|" + username;
      if (referralCredited.has(pair)) return res.json({ ok: true, credited: false });
      // Per-referrer daily cap (checked before marking the pair credited, so
      // a capped friend can still credit the referrer on a later day).
      const dayKey = referrer + "|" + new Date().toISOString().slice(0, 10);
      const dayCount = referralDaily.get(dayKey) || 0;
      if (dayCount >= REFERRAL_DAILY_CAP) return res.json({ ok: true, credited: false, reason: "daily_cap" });
      referralDaily.set(dayKey, dayCount + 1);
      if (referralDaily.size > 10000) referralDaily.clear();
      if (referralCredited.size > 100000) referralCredited.clear();
      referralCredited.add(pair);
      const p = referralPending.get(referrer) || { gems: 0, invites: 0 };
      p.gems += REFERRAL_GEMS; p.invites += 1;
      referralPending.set(referrer, p);
      res.json({ ok: true, credited: true, gems: REFERRAL_GEMS });
    });
    app.get("/referral/claim", (req, res) => {
      const username = cleanUsername(req.query && req.query.username);
      if (!username) return res.status(400).json({ ok: false, error: "bad_request" });
      const p = referralPending.get(username) || { gems: 0, invites: 0 };
      const gems = p.gems;
      p.gems = 0;
      referralPending.set(username, p);
      res.json({ ok: true, gems, invites: p.invites });
    });
    // Daily challenge (in-memory): deterministic client-side deck per date;
    // server only stores best margin score per user per day.
    app.post("/daily", async (req, res) => {
      if (!httpRateOk(req, REFERRAL_HTTP_PER_MIN)) return res.status(429).json({ ok: false, error: "rate_limited" });
      const body = await readJsonBody(req);
      const username = cleanUsername(body.username);
      const score = Number(body.score);
      const date = validDateStr(body.date) ? body.date : new Date().toISOString().slice(0, 10);
      if (!username || !Number.isFinite(score) || score < -1000 || score > 1000) return res.status(400).json({ ok: false, error: "bad_request" });
      if (isBanned(username)) return res.status(403).json({ ok: false, error: "banned" });
      noteKnownUser(username);
      if (!dailyScores.has(date)) dailyScores.set(date, new Map());
      const day = dailyScores.get(date);
      const prev = day.get(username);
      if (prev === undefined || score > prev) day.set(username, Math.round(score));
      if (dailyScores.size > 60) { const oldest = [...dailyScores.keys()].sort()[0]; dailyScores.delete(oldest); }
      res.json({ ok: true, best: day.get(username) });
    });
    app.get("/daily", (req, res) => {
      const date = validDateStr(req.query && req.query.date) ? req.query.date : new Date().toISOString().slice(0, 10);
      const day = dailyScores.get(date) || new Map();
      const leaders = [...day.entries()].map(([username, score]) => ({ username, score }))
        .sort((a, b) => b.score - a.score).slice(0, 20);
      res.json({ ok: true, date, leaders });
    });
    // Clans (in-memory): membership by name; ranking = summed member wins
    // from the all-time leaderboard.
    app.post("/clan", async (req, res) => {
      if (!httpRateOk(req, REFERRAL_HTTP_PER_MIN)) return res.status(429).json({ ok: false, error: "rate_limited" });
      const body = await readJsonBody(req);
      const username = cleanUsername(body.username);
      const clan = cleanClanName(body.clan);
      if (!username || !clan) return res.status(400).json({ ok: false, error: "bad_request" });
      clanMembers.set(username, clan);
      res.json({ ok: true, clan });
    });
    app.get("/clans", (req, res) => {
      const byClan = new Map();
      for (const [username, clan] of clanMembers) {
        const agg = byClan.get(clan) || { clan, members: 0, wins: 0, matches: 0 };
        agg.members += 1;
        const lb = leaderboard.get(username);
        if (lb) { agg.wins += lb.wins; agg.matches += lb.matches; }
        byClan.set(clan, agg);
      }
      const clans = [...byClan.values()].sort((a, b) => b.wins - a.wins || b.matches - a.matches).slice(0, 20);
      const username = cleanUsername(req.query && req.query.username);
      res.json({ ok: true, clans, myClan: username ? (clanMembers.get(username) || null) : null });
    });
    // Direct friend challenge (in-memory, 60s expiry, consumed on read).
    app.post("/challenge", async (req, res) => {
      if (!httpRateOk(req, REFERRAL_HTTP_PER_MIN)) return res.status(429).json({ ok: false, error: "rate_limited" });
      const body = await readJsonBody(req);
      const from = cleanUsername(body.from);
      const to = cleanUsername(body.to);
      const code = String(body.code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
      if (!from || !to || from === to || code.length < 4) return res.status(400).json({ ok: false, error: "bad_request" });
      challenges.set(to, { from, code, ts: Date.now() });
      if (challenges.size > 10000) challenges.clear();
      res.json({ ok: true });
    });
    app.get("/challenge", (req, res) => {
      const username = cleanUsername(req.query && req.query.username);
      if (!username) return res.status(400).json({ ok: false, error: "bad_request" });
      const ch = challenges.get(username);
      if (!ch) return res.json({ ok: true, challenge: null });
      challenges.delete(username);
      if (Date.now() - ch.ts > 60000) return res.json({ ok: true, challenge: null });
      res.json({ ok: true, challenge: { from: ch.from, code: ch.code } });
    });
    // ELO rating for one player.
    app.get("/elo", (req, res) => {
      const username = cleanUsername(req.query && req.query.username);
      if (!username) return res.status(400).json({ ok: false, error: "bad_request" });
      const e = eloMap.get(username) || { rating: ELO_START, games: 0 };
      res.json({ ok: true, username, rating: e.rating, games: e.games, tier: eloTier(e.rating) });
    });
    // Level matchmaking: best public room with a free seat whose host level
    // is within +/-3 of the requested level (falls back to any free room).
    app.get("/matchmake", (req, res) => {
      const q = req.query || {};
      const want = normalizeOptions({
        mode: q.mode, variant: q.variant,
        speed: q.speed === "true" || q.speed === true,
        king: q.king === "true" || q.king === true,
        dark: q.dark === "true" || q.dark === true,
      });
      const level = Number(req.query && req.query.level);
      const hasLevel = Number.isFinite(level) && level >= 1 && level <= 100;
      let best = null, fallback = null;
      for (const room of roomsRegistry.values()) {
        if (room.key) continue;
        if (room.mode !== want.mode || room.variant !== want.variant || room.speed !== want.speed ||
            room.king !== want.king || room.dark !== want.dark) continue;
        if (!room.seats.some((s) => !s)) continue;
        if (!fallback) fallback = room;
        if (hasLevel && room.hostLevel != null && Math.abs(room.hostLevel - level) <= 3) { best = room; break; }
      }
      const chosen = best || fallback;
      res.json({ ok: true, roomId: chosen ? chosen.roomId : null });
    });
    // ---- admin system (v128) ------------------------------------------------
    // Panel page (no secret inside; the key is checked on the APIs below).
    app.get("/admin", (req, res) => { res.type("html").send(ADMIN_PANEL_HTML); });
    app.use("/admin", adminGate);
    app.post("/admin/notify", async (req, res) => {
      const body = await readJsonBody(req);
      const title = cleanAdminText(body.title, 60);
      const text = cleanAdminText(body.body, 200);
      if (!title || !text) return res.status(400).json({ ok: false, error: "bad_request" });
      let target = "all";
      if (body.target != null && String(body.target).trim() && String(body.target).trim().toLowerCase() !== "all") {
        target = cleanUsername(body.target);
        if (!target) return res.status(400).json({ ok: false, error: "bad_request" });
      }
      const n = { id: ++adminState.notifSeq, title, body: text, target, ts: Date.now() };
      adminState.notifications.push(n);
      if (adminState.notifications.length > 100) adminState.notifications.splice(0, adminState.notifications.length - 100);
      auditLog("notify", { title, target });
      res.json({ ok: true, notification: n });
    });
    app.post("/admin/motd", async (req, res) => {
      const body = await readJsonBody(req);
      adminState.motd = cleanAdminText(body.text, 120);
      auditLog("motd", { text: adminState.motd });
      res.json({ ok: true, motd: adminState.motd });
    });
    app.post("/admin/events", async (req, res) => {
      const body = await readJsonBody(req);
      const name = cleanAdminText(body.name, 40);
      const start = Number(body.start), end = Number(body.end);
      if (!name || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return res.status(400).json({ ok: false, error: "bad_request" });
      const ev = {
        id: ++adminState.eventSeq, name, start, end,
        xpMultiplier: clampInt(body.xpMultiplier, 1, 10, 2),
        tableId: body.tableId ? String(body.tableId).replace(/[^a-zA-Z0-9-]/g, "").slice(0, 8) : null,
      };
      adminState.events.push(ev);
      if (adminState.events.length > 50) adminState.events.splice(0, adminState.events.length - 50);
      auditLog("event_create", { name, start, end });
      res.json({ ok: true, event: ev });
    });
    app.delete("/admin/events/:id", (req, res) => {
      const id = Number(req.params.id);
      const before = adminState.events.length;
      adminState.events = adminState.events.filter((e) => e.id !== id);
      if (adminState.events.length === before) return res.status(404).json({ ok: false, error: "event_not_found" });
      auditLog("event_delete", { id });
      res.json({ ok: true });
    });
    app.post("/admin/maintenance", async (req, res) => {
      const body = await readJsonBody(req);
      adminState.maintenance = { on: body.on === true, message: cleanAdminText(body.message, 120) };
      auditLog("maintenance", { on: adminState.maintenance.on });
      res.json({ ok: true, maintenance: adminState.maintenance });
    });
    app.post("/admin/tournaments", async (req, res) => {
      const body = await readJsonBody(req);
      const name = cleanAdminText(body.name, 40);
      const size = [4, 8, 16].includes(Number(body.size)) ? Number(body.size) : 0;
      if (!name || !size) return res.status(400).json({ ok: false, error: "bad_request" });
      let code = body.code != null ? String(body.code).trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8) : "";
      if (code && code.length < 4) return res.status(400).json({ ok: false, error: "bad_code" });
      if (code && adminState.tournaments.has(code)) return res.status(409).json({ ok: false, error: "code_taken" });
      if (!code) { do { code = genAdminCode(6); } while (adminState.tournaments.has(code)); }
      const t = {
        code, name, size,
        prizeCoins: clampInt(body.prizeCoins, 0, 1000000, 0),
        prizeGems: clampInt(body.prizeGems, 0, 10000, 0),
        startAt: Number.isFinite(Number(body.startAt)) ? Number(body.startAt) : null,
        status: "open", entrants: [], createdAt: Date.now(),
      };
      adminState.tournaments.set(code, t);
      if (adminState.tournaments.size > 200) { const oldest = adminState.tournaments.keys().next().value; adminState.tournaments.delete(oldest); }
      auditLog("tournament_create", { name, code, size });
      res.json({ ok: true, tournament: { ...t, entrantsCount: 0 } });
    });
    app.post("/admin/codes", async (req, res) => {
      const body = await readJsonBody(req);
      const type = ["coins", "gems", "vip"].includes(body.type) ? body.type : null;
      const count = clampInt(body.count, 1, 100, 0);
      if (!type || !count) return res.status(400).json({ ok: false, error: "bad_request" });
      const amount = type === "vip" ? 30 : clampInt(body.amount, 1, 1000000, 0);
      if (type !== "vip" && !amount) return res.status(400).json({ ok: false, error: "bad_request" });
      const maxUsesPerUser = clampInt(body.maxUsesPerUser, 1, 100, 1);
      const maxUsesTotal = clampInt(body.maxUsesTotal, 1, 100000, 100000);
      const expiresAt = Number.isFinite(Number(body.expiresAt)) && Number(body.expiresAt) > 0 ? Number(body.expiresAt) : null;
      const codes = [];
      for (let i = 0; i < count; i++) {
        let code; do { code = genVoucherCode(); } while (adminState.codes.has(code));
        adminState.codes.set(code, { code, type, amount, maxUsesPerUser, maxUsesTotal, expiresAt, uses: 0, usedBy: new Map() });
        codes.push(code);
      }
      if (adminState.codes.size > 20000) adminState.codes.clear();
      auditLog("codes_generate", { type, amount, count });
      res.json({ ok: true, codes });
    });
    app.post("/admin/grant", async (req, res) => {
      const body = await readJsonBody(req);
      const username = cleanUsername(body.username);
      const coins = clampInt(body.coins, 0, 1000000, 0);
      const gems = clampInt(body.gems, 0, 10000, 0);
      if (!username || (!coins && !gems)) return res.status(400).json({ ok: false, error: "bad_request" });
      grantPending(username, coins, gems, 0);
      noteKnownUser(username);
      auditLog("grant", { username, coins, gems });
      res.json({ ok: true });
    });
    app.post("/admin/gift-all", async (req, res) => {
      const body = await readJsonBody(req);
      const coins = clampInt(body.coins, 0, 1000000, 0);
      const gems = clampInt(body.gems, 0, 10000, 0);
      if (!coins && !gems) return res.status(400).json({ ok: false, error: "bad_request" });
      let recipients = 0;
      for (const u of adminState.knownUsers) { grantPending(u, coins, gems, 0); recipients++; }
      auditLog("gift_all", { coins, gems, recipients });
      res.json({ ok: true, recipients });
    });
    app.post("/admin/ban", async (req, res) => {
      const body = await readJsonBody(req);
      const username = cleanUsername(body.username);
      if (!username) return res.status(400).json({ ok: false, error: "bad_request" });
      if (body.banned === true) adminState.bannedUsers.add(username); else adminState.bannedUsers.delete(username);
      noteKnownUser(username);
      auditLog(body.banned === true ? "ban" : "unban", { username });
      res.json({ ok: true, banned: adminState.bannedUsers.has(username) });
    });
    app.get("/admin/players", (req, res) => {
      const players = [...adminState.knownUsers].map((username) => ({
        username, elo: eloOf(username),
        vip: vipActive(username) > 0,
        banned: adminState.bannedUsers.has(username),
      })).sort((a, b) => b.elo - a.elo).slice(0, 200);
      res.json({ ok: true, players });
    });
    app.get("/admin/stats", (req, res) => {
      res.json({
        ok: true,
        online: countOnlineUsers(),
        rooms: roomsRegistry.size,
        matchesToday: adminState.matchesToday,
        totalMatches: adminState.totalMatches,
        topPlayers: leadersFrom(leaderboard),
        codesActive: countActiveCodes(),
        knownUsers: adminState.knownUsers.size,
        auditTail: adminState.audit.slice(-20),
      });
    });
    app.post("/admin/rooms/close", async (req, res) => {
      const body = await readJsonBody(req);
      const roomId = String(body.roomId || "").slice(0, 64);
      const room = roomsRegistry.get(roomId);
      if (!room) return res.status(404).json({ ok: false, error: "room_not_found" });
      auditLog("room_close", { roomId });
      try { room.disconnect(); } catch (e) { /* already gone */ }
      res.json({ ok: true });
    });
    app.post("/admin/happyhour", async (req, res) => {
      const body = await readJsonBody(req);
      const rawMin = Number(body.minutes);
      if (!Number.isFinite(rawMin) || rawMin < 1) return res.status(400).json({ ok: false, error: "bad_request" });
      const minutes = clampInt(rawMin, 1, 1440, 0);
      adminState.happyHour = { until: Date.now() + minutes * 60000, gemMultiplier: clampInt(body.gemMultiplier, 1, 10, 2) };
      auditLog("happy_hour", { minutes, gemMultiplier: adminState.happyHour.gemMultiplier });
      res.json({ ok: true, happyHour: happyHourActive() });
    });
    // Public admin-system endpoints (no key; rate-limited like referrals).
    app.get("/notifications", (req, res) => {
      const username = cleanUsername(req.query && req.query.username);
      const since = Number(req.query && req.query.since) || 0;
      const list = adminState.notifications
        .filter((n) => n.ts > since && (n.target === "all" || (username && n.target === username)))
        .slice(-30);
      res.json({ ok: true, notifications: list });
    });
    app.get("/motd", (req, res) => res.json({ ok: true, motd: adminState.motd }));
    app.get("/events", (req, res) => res.json({ ok: true, events: activeAdminEvents() }));
    app.get("/status", (req, res) => res.json({
      ok: true,
      maintenance: adminState.maintenance,
      happyHour: happyHourActive(),
      motd: adminState.motd,
    }));
    app.get("/tournaments", (req, res) => {
      const list = [...adminState.tournaments.values()]
        .filter((t) => t.status === "open" || t.status === "ready")
        .map((t) => ({ code: t.code, name: t.name, size: t.size, prizeCoins: t.prizeCoins, prizeGems: t.prizeGems, startAt: t.startAt, status: t.status, entrantsCount: t.entrants.length }));
      res.json({ ok: true, tournaments: list });
    });
    app.get("/tournaments/:code", (req, res) => {
      const code = String(req.params.code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
      const t = adminState.tournaments.get(code);
      if (!t) return res.status(404).json({ ok: false, error: "tournament_not_found" });
      res.json({ ok: true, tournament: { code: t.code, name: t.name, size: t.size, prizeCoins: t.prizeCoins, prizeGems: t.prizeGems, startAt: t.startAt, status: t.status, entrants: [...t.entrants] } });
    });
    app.post("/tournaments/join", async (req, res) => {
      if (!httpRateOk(req, REFERRAL_HTTP_PER_MIN)) return res.status(429).json({ ok: false, error: "rate_limited" });
      const body = await readJsonBody(req);
      const username = cleanUsername(body.username);
      const code = String(body.code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
      if (!username || !code) return res.status(400).json({ ok: false, error: "bad_request" });
      if (isBanned(username)) return res.status(403).json({ ok: false, error: "banned" });
      const t = adminState.tournaments.get(code);
      if (!t) return res.status(404).json({ ok: false, error: "tournament_not_found" });
      if (t.entrants.includes(username)) return res.json({ ok: true, joined: false, status: t.status, entrantsCount: t.entrants.length });
      if (t.status !== "open" || t.entrants.length >= t.size) return res.status(409).json({ ok: false, error: "tournament_full" });
      t.entrants.push(username);
      noteKnownUser(username);
      if (t.entrants.length >= t.size) t.status = "ready";
      res.json({ ok: true, joined: true, status: t.status, entrantsCount: t.entrants.length });
    });
    app.post("/redeem", async (req, res) => {
      if (!httpRateOk(req, REFERRAL_HTTP_PER_MIN)) return res.status(429).json({ ok: false, error: "rate_limited" });
      const body = await readJsonBody(req);
      const username = cleanUsername(body.username);
      const code = cleanVoucherCode(body.code);
      if (!username || !code) return res.status(400).json({ ok: false, error: "bad_request" });
      if (isBanned(username)) return res.status(403).json({ ok: false, error: "banned" });
      const c = adminState.codes.get(code);
      if (!c) return res.status(404).json({ ok: false, error: "code_not_found" });
      if (c.expiresAt && c.expiresAt <= Date.now()) return res.status(410).json({ ok: false, error: "code_expired" });
      if (c.uses >= c.maxUsesTotal) return res.status(409).json({ ok: false, error: "code_exhausted" });
      const userUses = c.usedBy.get(username) || 0;
      if (userUses >= c.maxUsesPerUser) return res.status(409).json({ ok: false, error: "already_redeemed" });
      c.usedBy.set(username, userUses + 1);
      c.uses += 1;
      noteKnownUser(username);
      if (c.type === "vip") {
        const until = Math.max(Date.now(), adminState.vipUsers.get(username) || 0) + 30 * 24 * 3600 * 1000;
        adminState.vipUsers.set(username, until);
        grantPending(username, 0, 0, until);
        auditLog("redeem", { username, type: "vip" });
        return res.json({ ok: true, type: "vip", vipUntil: until });
      }
      grantPending(username, c.type === "coins" ? c.amount : 0, c.type === "gems" ? c.amount : 0, 0);
      auditLog("redeem", { username, type: c.type, amount: c.amount });
      res.json({ ok: true, type: c.type, amount: c.amount });
    });
    app.get("/claim", (req, res) => {
      const username = cleanUsername(req.query && req.query.username);
      if (!username) return res.status(400).json({ ok: false, error: "bad_request" });
      const p = adminState.pendingClaims.get(username) || { coins: 0, gems: 0, vipUntil: 0 };
      adminState.pendingClaims.delete(username);
      res.json({ ok: true, coins: p.coins, gems: p.gems, vipUntil: p.vipUntil });
    });
    app.get("/vip", (req, res) => {
      const username = cleanUsername(req.query && req.query.username);
      if (!username) return res.status(400).json({ ok: false, error: "bad_request" });
      const until = vipActive(username);
      res.json({ ok: true, vip: until > 0, until });
    });

  },
});
gameServer.define("ronda", RondaRoom).filterBy(["key", "mode", "variant", "speed", "king", "dark"]);
gameServer.listen(PORT, "0.0.0.0").then(() => console.log("Ronda server listening on 0.0.0.0:" + PORT));
