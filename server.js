// Ronda Online — standalone private Colyseus 0.17 server (authoritative, 1v1).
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
// === LOGIC END ===

const TARGET_SCORE = 21;


const codeRegistry = new Map(); // "code:XXXXXX" -> roomId (private-room lookup)

class RondaRoom extends Room {
  maxClients = 2;

  onCreate(options = {}) {
    this.key = typeof options.key === "string" ? options.key : null;
    if (this.key) {
      // Private room (code): only the creator may create it.
      if (options.create !== true) throw new Error("room_not_found");
      this.setPrivate(true);
      codeRegistry.set(this.key, this.roomId);
    }
    this.seats = [null, null]; // { client, userId, username }
    this.match = null;
    this.rematchVotes = new Set();
    this.onMessage("sync", (client) => this.sendState(client, "sync"));
    this.onMessage("play", (client, msg) => this.handlePlay(client, msg));
    this.onMessage("announce", (client, msg) => this.handleAnnounce(client, msg));
    this.onMessage("rematch", (client) => this.handleRematch(client));
    this.onMessage("chat", (client, msg) => {
      const seat = this.seatOf(client);
      if (seat === -1) return;
      const text = String((msg && msg.text) || "").replace(/[<>&"'`]/g, "").trim().slice(0, 80);
      if (!text) return;
      const now = Date.now();
      if (client._lastChat && now - client._lastChat < 800) return;
      client._lastChat = now;
      this.broadcast("chat", { seat, text });
    });
  }

  seatOf(client) { return this.seats.findIndex((s) => s && s.sessionId === client.sessionId); }

  onJoin(client, options = {}) {
    const seat = this.seats.findIndex((s) => !s);
    if (seat === -1) throw new Error("room_full");
    const clean = String(options.username || "لاعب").replace(/[<>&"'`]/g, "").trim().slice(0, 24) || "لاعب";
    this.seats[seat] = { client, sessionId: client.sessionId, username: clean };
    client.send("welcome", { seat, roomCode: this.key, maxPlayers: 2 });
    if (this.seats.every(Boolean)) this.startMatch();
    else this.broadcastState("waiting");
  }

  onDrop(client) {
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
    if (this.key && codeRegistry.get(this.key) === this.roomId) codeRegistry.delete(this.key);
  }

  onLeave(client) {
    const seat = this.seatOf(client);
    if (seat >= 0) this.seats[seat] = null;
    this.rematchVotes.clear();
    if (this.match && this.match.phase !== "match_end") this.broadcastState("opponent_left");
  }

  startMatch() {
    this.match = {
      scores: [0, 0], dealer: 0, round: 0, phase: "announce",
      deck: [], table: [], hands: [[], []], captured: [[], []],
      turn: 1, lastPlayed: null, lastCapturer: -1,
      announceDecided: [false, false], announcements: [null, null],
      events: [], winner: -1, roundSummary: null,
    };
    this.startDeckCycle();
  }

  startDeckCycle() {
    const m = this.match;
    m.round += 1;
    m.deck = shuffle(makeDeck());
    m.captured = [[], []];
    m.lastCapturer = -1;
    m.lastPlayed = null;
    m.roundSummary = null;
    m.hands = [m.deck.splice(0, 3), m.deck.splice(0, 3)];
    m.table = dealTable(m.deck);
    m.turn = 1 - m.dealer;
    this.beginAnnouncePhase();
    this.broadcastState("round_start");
  }

  beginAnnouncePhase() {
    const m = this.match;
    m.phase = "announce";
    m.announceDecided = [false, false];
    m.announcements = [null, null];
  }

  dealNextHands() {
    const m = this.match;
    m.hands = [m.deck.splice(0, 3), m.deck.splice(0, 3)];
    this.beginAnnouncePhase();
  }

  handleAnnounce(client, msg) {
    const m = this.match; if (!m || m.phase !== "announce") return;
    const seat = this.seatOf(client); if (seat < 0 || m.announceDecided[seat]) return;
    m.announceDecided[seat] = true;
    m.announcements[seat] = msg && msg.declare ? announcementFor(m.hands[seat]) : null;
    if (m.announceDecided.every(Boolean)) {
      const [pa, pb] = resolveAnnouncements(m.announcements[0], m.announcements[1]);
      m.scores[0] += pa; m.scores[1] += pb;
      if (pa || pb) m.events.push({ type: "announce", seat: pa ? 0 : 1, points: pa || pb, kind: (pa ? m.announcements[0] : m.announcements[1]).kind });
      m.phase = "play";
      if (this.checkMatchEnd()) return;
    }
    this.broadcastState("announce");
  }

  handlePlay(client, msg) {
    const m = this.match; if (!m || m.phase !== "play") return;
    const seat = this.seatOf(client); if (seat < 0 || seat !== m.turn) return;
    const hand = m.hands[seat];
    const idx = hand.findIndex((c) => c.id === (msg && msg.cardId));
    if (idx === -1) { client.send("error", { code: "card_not_in_hand" }); return; }
    const [card] = hand.splice(idx, 1);
    const taken = captureFor(card.rank, m.table);
    let gained = 0;
    if (taken.length) {
      const takenIds = new Set(taken.map((c) => c.id));
      const derba = m.lastPlayed && m.lastPlayed.seat !== seat && takenIds.has(m.lastPlayed.card.id);
      m.table = m.table.filter((c) => !takenIds.has(c.id));
      m.captured[seat].push(card, ...taken);
      m.lastCapturer = seat;
      if (derba) { gained += 1; m.events.push({ type: "derba", seat, points: 1 }); }
      if (m.table.length === 0) { gained += 1; m.events.push({ type: "missa", seat, points: 1 }); }
      m.scores[seat] += gained;
      m.events.push({ type: "capture", seat, count: taken.length + 1, cardId: card.id });
    } else {
      m.table.push(card);
      m.events.push({ type: "place", seat, cardId: card.id });
    }
    m.lastPlayed = { seat, card };
    if (this.checkMatchEnd()) return;
    if (m.hands[0].length === 0 && m.hands[1].length === 0) {
      if (m.deck.length >= 6) { this.dealNextHands(); this.broadcastState("deal"); return; }
      this.endDeckCycle(); return;
    }
    m.turn = 1 - seat;
    this.broadcastState("play");
  }

  endDeckCycle() {
    const m = this.match;
    if (m.table.length && m.lastCapturer >= 0) m.captured[m.lastCapturer].push(...m.table);
    m.table = [];
    const counts = m.captured.map((p) => p.length);
    const pts = cardPoints(counts);
    m.scores[0] += pts[0]; m.scores[1] += pts[1];
    m.roundSummary = { capturedCounts: counts, cardPoints: pts, scores: [...m.scores] };
    m.events.push({ type: "round_end", capturedCounts: counts, cardPoints: pts });
    m.dealer = 1 - m.dealer;
    if (this.checkMatchEnd()) return;
    m.phase = "round_end";
    this.broadcastState("round_end");
    // Brief pause so clients can show the summary, then deal the next deck.
    this.clock.setTimeout(() => { if (this.match && this.match.phase === "round_end") this.startDeckCycle(); }, 4000);
  }

  checkMatchEnd() {
    const m = this.match;
    if (m.scores[0] >= TARGET_SCORE || m.scores[1] >= TARGET_SCORE) {
      m.winner = m.scores[0] === m.scores[1] ? (m.scores[0] >= TARGET_SCORE ? 0 : 1) : (m.scores[0] > m.scores[1] ? 0 : 1);
      m.phase = "match_end";
      m.events.push({ type: "match_end", winner: m.winner, scores: [...m.scores] });
      this.broadcastState("match_end");
      return true;
    }
    return false;
  }

  handleRematch(client) {
    const seat = this.seatOf(client); if (seat < 0) return;
    this.rematchVotes.add(seat);
    if (this.rematchVotes.size >= 2 && this.seats.every(Boolean)) { this.rematchVotes.clear(); this.startMatch(); }
    else this.broadcastState("rematch_waiting");
  }

  publicStateFor(seat, note) {
    const m = this.match;
    const base = {
      note, seat, roomCode: this.key, targetScore: TARGET_SCORE,
      players: this.seats.map((s) => (s ? { username: s.username, connected: true } : null)),
      rematchVotes: [...this.rematchVotes],
    };
    if (!m) return { ...base, phase: "waiting" };
    return {
      ...base,
      phase: m.phase, round: m.round, dealer: m.dealer, turn: m.turn,
      hand: m.hands[seat], // only this player's cards, ever
      opponentHandCount: m.hands[1 - seat].length,
      table: m.table, deckCount: m.deck.length,
      scores: m.scores, capturedCounts: m.captured.map((p) => p.length),
      lastPlayed: m.lastPlayed ? { seat: m.lastPlayed.seat, card: m.lastPlayed.card } : null,
      announceDecided: m.announceDecided,
      myAnnouncement: m.announcements[seat] ? m.announcements[seat].kind : null,
      events: m.events.slice(-6), winner: m.winner, roundSummary: m.roundSummary,
    };
  }

  sendState(client, note) {
    const seat = this.seatOf(client);
    if (seat >= 0) client.send("state", this.publicStateFor(seat, note));
  }

  broadcastState(note) {
    this.seats.forEach((s) => { if (s) s.client.send("state", this.publicStateFor(this.seatOf(s.client), note)); });
  }
}


const PORT = Number(process.env.PORT || 2567);
const httpServer = createServer();
const gameServer = new Server({
  transport: new WebSocketTransport({ server: httpServer }),
  express: (app) => {
    app.get("/", (req, res) => res.json({ ok: true, game: "ronda-online", room: "ronda" }));
    app.get("/health", (req, res) => res.json({ ok: true }));
    app.get("/room-by-code/:code", (req, res) => {
      const code = String(req.params.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
      const roomId = codeRegistry.get("code:" + code);
      if (!roomId) return res.status(404).json({ ok: false, error: "room_not_found" });
      res.json({ ok: true, roomId });
    });
  },
});
gameServer.define("ronda", RondaRoom).filterBy(["key"]);
gameServer.listen(PORT, "0.0.0.0").then(() => console.log("Ronda server listening on 0.0.0.0:" + PORT));
