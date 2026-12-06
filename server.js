// Ronda Online — standalone private Colyseus 0.17 server (authoritative).
// Modes: 1v1 (default, backward compatible) and 4p (2v2 teams).
// Variants: classic (default), akal (must capture when possible),
// seven (rank 7 is wild and may target a table card).
// Speed mode: 10s turn timer with auto-play / auto-skip announce.
// Spectators, public room listing, presence, monthly leaderboard.
// No PlayDrop auth: players join with { username, key, create } options.
import { Room, Server, WebSocketTransport } from "colyseus";
import { createServer } from "node:http";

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
// === LOGIC END ===

const TARGET_SCORE = 21;
const SPEED_TURN_MS = 10000;
const SPECTATOR_SLOTS = 10;

// In-memory leaderboard: username -> { wins, matches }. Resets on server restart.
const leaderboard = new Map();
// Monthly buckets: "YYYY-MM" -> Map username -> { wins, matches }.
const leaderboardMonthly = new Map();

const codeRegistry = new Map(); // "code:XXXXXX" -> roomId (private-room lookup)
const roomsRegistry = new Map(); // roomId -> RondaRoom (public listing / presence)

function monthKeyOf(date = new Date()) {
  return date.getUTCFullYear() + "-" + String(date.getUTCMonth() + 1).padStart(2, "0");
}
function recordLeaderboard(username, won) {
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
    .map(([username, v]) => ({ username, wins: v.wins, matches: v.matches }))
    .sort((a, b) => b.wins - a.wins || b.matches - a.matches)
    .slice(0, 20);
}
function normalizeOptions(options = {}) {
  return {
    mode: options.mode === "4p" ? "4p" : "1v1",
    variant: ["classic", "akal", "seven"].includes(options.variant) ? options.variant : "classic",
    speed: options.speed === true,
  };
}

class RondaRoom extends Room {
  onCreate(options = {}) {
    const ts = Number(options.targetScore);
    this.targetScore = (ts === 11 || ts === 21) ? ts : 21;
    const norm = normalizeOptions(options);
    this.mode = norm.mode;
    this.variant = norm.variant;
    this.speed = norm.speed;
    this.maxPlayers = this.mode === "4p" ? 4 : 2;
    // Colyseus maxClients counts every client (seats + spectators). Reserve
    // spectator slots on top of the seats; seat assignment stays manual.
    // Note: quick-match (joinOrCreate) may therefore match a room whose seats
    // are all taken but which still has spectator slots; onJoin then rejects
    // the seated join with "room_full" (acceptable, documented).
    this.maxClients = this.maxPlayers + SPECTATOR_SLOTS;
    this.leaderboardRecorded = false;
    this.key = typeof options.key === "string" ? options.key : null;
    if (this.key) {
      // Private room (code): only the creator may create it.
      if (options.create !== true) throw new Error("room_not_found");
      this.setPrivate(true);
      codeRegistry.set(this.key, this.roomId);
    }
    // Normalized metadata so matchmaker filterBy(["key","mode","variant","speed"])
    // also matches rooms created by old clients that sent no mode/variant/speed.
    this.setMetadata({ key: this.key, mode: this.mode, variant: this.variant, speed: this.speed });
    this.seats = new Array(this.maxPlayers).fill(null); // { client, sessionId, username }
    this.spectators = new Map(); // sessionId -> { client, username }
    this.match = null;
    this.rematchVotes = new Set();
    this.turnTimer = null;
    this.turnDeadline = null;
    roomsRegistry.set(this.roomId, this);
    this.onMessage("sync", (client) => this.sendState(client, "sync"));
    this.onMessage("play", (client, msg) => this.handlePlay(client, msg));
    this.onMessage("announce", (client, msg) => this.handleAnnounce(client, msg));
    this.onMessage("rematch", (client) => this.handleRematch(client));
    this.onMessage("chat", (client, msg) => {
      const seat = this.seatOf(client);
      // Seated players chat with their seat; spectators chat with seat -1.
      if (seat === -1 && !this.isSpectator(client)) return;
      const text = String((msg && msg.text) || "").replace(/[<>&"'`]/g, "").trim().slice(0, 80);
      if (!text) return;
      const now = Date.now();
      if (client._lastChat && now - client._lastChat < 800) return;
      client._lastChat = now;
      this.broadcast("chat", { seat, text });
    });
  }

  seatOf(client) { return this.seats.findIndex((s) => s && s.sessionId === client.sessionId); }
  isSpectator(client) { return this.spectators.has(client.sessionId); }
  teamOf(seat) { return teamOfSeat(seat, this.maxPlayers); }

  onJoin(client, options = {}) {
    const clean = String(options.username || "لاعب").replace(/[<>&"'`]/g, "").trim().slice(0, 24) || "لاعب";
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
      if (want.mode !== this.mode || want.variant !== this.variant || want.speed !== this.speed) {
        throw new Error("room_options_mismatch");
      }
    }
    const seat = this.seats.findIndex((s) => !s);
    if (seat === -1) throw new Error("room_full");
    this.seats[seat] = { client, sessionId: client.sessionId, username: clean };
    client.send("welcome", { seat, roomCode: this.key, maxPlayers: this.maxPlayers, mode: this.mode, variant: this.variant, speed: this.speed });
    if (this.seats.every(Boolean) && !this.match) this.startMatch();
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
    this.match = {
      scores: [0, 0], dealer: 0, round: 0, phase: "announce",
      deck: [], table: [],
      hands: Array.from({ length: this.maxPlayers }, () => []),
      captured: Array.from({ length: this.maxPlayers }, () => []),
      turn: 1 % this.maxPlayers, lastPlayed: null, lastCapturer: -1,
      announceDecided: new Array(this.maxPlayers).fill(false),
      announcements: new Array(this.maxPlayers).fill(null),
      events: [], winner: -1, winnerTeam: -1, roundSummary: null,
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
  }

  dealNextHands() {
    const m = this.match;
    m.hands = Array.from({ length: this.maxPlayers }, () => m.deck.splice(0, 3));
    this.beginAnnouncePhase();
    this.scheduleTurnTimer();
  }

  handleAnnounce(client, msg) {
    const m = this.match; if (!m || m.phase !== "announce") return;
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
    this.executePlay(seat, msg && msg.cardId, msg && msg.targetId, client);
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
    if (this.checkMatchEnd()) return;
    m.phase = "round_end";
    this.broadcastState("round_end");
    // Brief pause so clients can show the summary, then deal the next deck.
    this.clock.setTimeout(() => { if (this.match && this.match.phase === "round_end") this.startDeckCycle(); }, 4000);
  }

  checkMatchEnd() {
    const m = this.match;
    if (m.scores[0] >= this.targetScore || m.scores[1] >= this.targetScore) {
      m.winnerTeam = m.scores[0] === m.scores[1] ? 0 : (m.scores[0] > m.scores[1] ? 0 : 1);
      m.winner = m.winnerTeam; // 1v1: winning seat; 4p: winning team index
      m.phase = "match_end";
      this.clearTurnTimer();
      m.events.push({ type: "match_end", winner: m.winner, winnerTeam: m.winnerTeam, scores: [...m.scores] });
      if (!this.leaderboardRecorded) {
        this.leaderboardRecorded = true;
        for (let seat = 0; seat < this.maxPlayers; seat++) {
          const uname = this.seats[seat] ? this.seats[seat].username : null;
          if (!uname) continue;
          recordLeaderboard(uname, this.teamOf(seat) === m.winnerTeam);
        }
      }
      this.broadcastState("match_end");
      return true;
    }
    return false;
  }

  handleRematch(client) {
    const seat = this.seatOf(client); if (seat < 0) return;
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
      turnDeadline: this.turnDeadline, maxPlayers: this.maxPlayers,
      players: this.seats.map((s, i) => (s ? {
        username: s.username, connected: true, team: this.teamOf(i),
        handCount: m ? m.hands[i].length : 0,
        capturedCount: m ? m.captured[i].length : 0,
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
    this.seats.forEach((s, i) => { if (s) s.client.send("state", this.publicStateFor(i, note)); });
    this.spectators.forEach((sp) => { sp.client.send("state", this.publicStateFor(-1, note)); });
  }
}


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
  },
});
gameServer.define("ronda", RondaRoom).filterBy(["key", "mode", "variant", "speed"]);
gameServer.listen(PORT, "0.0.0.0").then(() => console.log("Ronda server listening on 0.0.0.0:" + PORT));
