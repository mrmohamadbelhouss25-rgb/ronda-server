// Self-play harness: NEW hard bot (extracted verbatim from the APK client
// index.html) vs OLD medium bot (previous botPick logic) over 20 solo
// matches (target 21, classic variant), seats alternated per match.
// Run: node test-bot.mjs
import { readFileSync } from "node:fs";

// --- pure rules from server.js LOGIC block (same extraction as test-logic) --
const serverSrc = readFileSync(new URL("./server.js", import.meta.url), "utf8");
const logicBlock = serverSrc.split("// === LOGIC START ===")[1].split("// === LOGIC END ===")[0];
const L = new Function(logicBlock + "\nreturn { makeDeck, shuffle, nextRank, captureFor, announcementFor, resolveAnnouncements, dealTable, cardPoints, RANKS };")();
const { makeDeck, shuffle, captureFor, announcementFor, resolveAnnouncements, dealTable, RANKS } = L;

// --- extract functions verbatim from the client index.html ------------------
const clientSrc = readFileSync(new URL("../ronda-apk-manual/assets/www/index.html", import.meta.url), "utf8");
function extractFn(src, name) {
  const start = src.indexOf("function " + name + "(");
  if (start < 0) throw new Error("function not found in client: " + name);
  let i = src.indexOf("{", start), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error("unbalanced braces for " + name);
}
const botCode = ["botUnseenCounts", "botHoldProb", "botOppBestCapture", "bestSevenTarget", "botPick"]
  .map((n) => extractFn(clientSrc, n)).join("\n");
// botPick reads globals: solo, botLearn, RANKS, captureFor, nextRank.
const makeBot = new Function("RANKS", "captureFor", "nextRank", "getSolo", "botLearn",
  "let solo;\n" + botCode + "\nreturn function(hand, table, diff, view){ solo = view; return botPick(hand, table, diff); };");
const newBotPick = makeBot(RANKS, captureFor, L.nextRank, null, { discard: {}, captureWith: {} });

// --- OLD medium bot (previous botPick logic, verbatim scoring) --------------
function oldBotPick(hand, table, view) {
  let best = hand[0], bestScore = -1e9;
  for (const c of hand) {
    const taken = captureFor(c.rank, table);
    let sc = taken.length * 10;
    if (taken.length) {
      const ids = new Set(taken.map((x) => x.id));
      if (view.lastPlayed && view.lastPlayed.seat === 0 && ids.has(view.lastPlayed.card.id)) sc += 15;
      if (table.length === taken.length) sc += 15;
    }
    sc -= c.rank / 100;
    if (sc > bestScore) { bestScore = sc; best = c; }
  }
  return { card: best, targetId: null };
}

// botPick is written from seat-1 perspective (opponent = seat 0). Build a
// seat-swapped view when the bot sits at seat 0.
function viewFor(m, seat) {
  if (seat === 1) return m;
  return {
    ...m,
    hands: [m.hands[1], m.hands[0]],
    captured: [m.captured[1], m.captured[0]],
    scores: [m.scores[1], m.scores[0]],
    lastPlayed: m.lastPlayed ? { seat: 1 - m.lastPlayed.seat, card: m.lastPlayed.card } : null,
  };
}

// --- match engine mirroring the client solo rules ---------------------------
function playMatch(pick0, pick1) {
  const pickers = [pick0, pick1];
  const m = { scores: [0, 0], dealer: 0, deck: [], table: [], hands: [[], []], captured: [[], []], turn: 1, lastPlayed: null, lastCapturer: -1, winner: -1, variant: "classic" };
  const checkEnd = () => {
    if (m.scores[0] >= 21 || m.scores[1] >= 21) { m.winner = m.scores[0] > m.scores[1] ? 0 : 1; return true; }
    return false;
  };
  const announce = () => {
    const anns = [announcementFor(m.hands[0]), announcementFor(m.hands[1])];
    const [pa, pb] = resolveAnnouncements(anns[0], anns[1]);
    m.scores[0] += pa; m.scores[1] += pb;
    return checkEnd();
  };
  while (m.winner < 0) {
    // new cycle
    m.deck = shuffle(makeDeck());
    m.captured = [[], []]; m.lastCapturer = -1; m.lastPlayed = null;
    m.hands = [m.deck.splice(0, 3), m.deck.splice(0, 3)];
    m.table = dealTable(m.deck);
    m.turn = 1 - m.dealer;
    if (announce()) break;
    // play until deck exhausted
    let cycleDone = false;
    while (!cycleDone && m.winner < 0) {
      const seat = m.turn;
      const hand = m.hands[seat];
      const pick = pickers[seat](hand, m.table, viewFor(m, seat));
      const idx = hand.findIndex((c) => c.id === pick.card.id);
      if (idx < 0) throw new Error("bot picked a card not in hand");
      const [card] = hand.splice(idx, 1);
      const taken = captureFor(card.rank, m.table);
      if (taken.length) {
        const ids = new Set(taken.map((c) => c.id));
        const derba = m.lastPlayed && m.lastPlayed.seat !== seat && ids.has(m.lastPlayed.card.id);
        m.table = m.table.filter((c) => !ids.has(c.id));
        m.captured[seat].push(card, ...taken);
        m.lastCapturer = seat;
        if (derba) m.scores[seat] += 1;
        if (!m.table.length) m.scores[seat] += 1; // missa
      } else {
        m.table.push(card);
      }
      m.lastPlayed = { seat, card };
      if (checkEnd()) break;
      if (!m.hands[0].length && !m.hands[1].length) {
        if (m.deck.length >= 6) {
          m.hands = [m.deck.splice(0, 3), m.deck.splice(0, 3)];
          if (announce()) break;
          continue;
        }
        // end of cycle: leftovers to last capturer + card points
        if (m.table.length && m.lastCapturer >= 0) m.captured[m.lastCapturer].push(...m.table);
        m.table = [];
        const counts = m.captured.map((p) => p.length);
        m.scores[0] += Math.max(0, counts[0] - 20);
        m.scores[1] += Math.max(0, counts[1] - 20);
        m.dealer = 1 - m.dealer;
        if (checkEnd()) break;
        cycleDone = true;
        continue;
      }
      m.turn = 1 - seat;
    }
  }
  return m.winner;
}

const MATCHES = 20;
let newWins = 0, oldWins = 0;
for (let i = 0; i < MATCHES; i++) {
  const newIsSeat1 = i % 2 === 0;
  const pickNew = (hand, table, view) => newBotPick(hand, table, "hard", view);
  const pickOld = (hand, table, view) => oldBotPick(hand, table, view);
  const winner = newIsSeat1 ? playMatch(pickOld, pickNew) : playMatch(pickNew, pickOld);
  const newSeat = newIsSeat1 ? 1 : 0;
  if (winner === newSeat) newWins++; else oldWins++;
  console.log(`match ${i + 1}: new-hard as seat ${newSeat} -> ${winner === newSeat ? "NEW wins" : "old wins"}`);
}
console.log(`\nNew hard bot: ${newWins}/${MATCHES} wins (${Math.round(newWins / MATCHES * 100)}%) vs old medium: ${oldWins}/${MATCHES}`);
if (newWins / MATCHES <= 0.6) { console.error("FAIL: new hard bot win rate <= 60%"); process.exitCode = 1; }
else console.log("PASS: new hard bot clearly stronger (>60%)");
