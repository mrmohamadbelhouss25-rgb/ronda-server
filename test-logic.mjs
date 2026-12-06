// Unit tests for the pure Ronda logic inside server.js (extracted verbatim).
import { readFileSync } from "node:fs";
import assert from "node:assert";

const src = readFileSync(new URL("./server.js", import.meta.url), "utf8");
const block = src.split("// === LOGIC START ===")[1].split("// === LOGIC END ===")[0];
const api = new Function(block + "\nreturn { makeDeck, shuffle, nextRank, captureFor, captureForWild, resolveCapture, hasCapturingCard, legalCards, isLegalPlay, announcementFor, resolveAnnouncements, strongestAnnouncement, resolveTeamAnnouncements, teamOfSeat, isFourSequence, dealTable, cardPoints, teamCapturedCounts, teamCardPoints, RANKS };")();
const { makeDeck, captureFor, captureForWild, resolveCapture, hasCapturingCard, legalCards, isLegalPlay, announcementFor, resolveAnnouncements, strongestAnnouncement, resolveTeamAnnouncements, teamOfSeat, isFourSequence, dealTable, cardPoints, teamCapturedCounts, teamCardPoints, nextRank } = api;
const C = (suit, rank) => ({ id: suit + "-" + rank, suit, rank });
let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log("ok -", name); };

t("deck has 40 unique cards, ranks 1-7,10,11,12", () => {
  const d = makeDeck(); assert.equal(d.length, 40); assert.equal(new Set(d.map(c => c.id)).size, 40);
  assert.ok(!d.some(c => c.rank === 8 || c.rank === 9));
});
t("7 is adjacent to 10", () => assert.equal(nextRank(7), 10));
t("capture takes match plus unbroken ascending run", () => {
  const table = [C("coins", 3), C("cups", 4), C("swords", 5), C("clubs", 7), C("coins", 12)];
  const taken = captureFor(3, table).map(c => c.rank).sort((a, b) => a - b);
  assert.deepEqual(taken, [3, 4, 5]); // 6 missing breaks the run
});
t("capture crosses 7 -> 10 -> 11 -> 12", () => {
  const table = [C("coins", 7), C("cups", 10), C("swords", 11), C("clubs", 12)];
  assert.equal(captureFor(7, table).length, 4);
});
t("no match captures nothing", () => assert.deepEqual(captureFor(2, [C("coins", 5)]), []));
t("duplicate ranks in run are all taken", () => {
  const table = [C("coins", 6), C("cups", 6), C("swords", 7)];
  assert.equal(captureFor(6, table).length, 3);
});
t("ronda = pair +1, tringa = triple +5", () => {
  assert.deepEqual(announcementFor([C("coins", 4), C("cups", 4), C("swords", 9 - 2)]), { kind: "ronda", rank: 4, points: 1 });
  assert.deepEqual(announcementFor([C("coins", 12), C("cups", 12), C("swords", 12)]), { kind: "tringa", rank: 12, points: 5 });
  assert.equal(announcementFor([C("coins", 1), C("cups", 2), C("swords", 3)]), null);
});
t("announcement resolution: tringa beats ronda, higher rank wins, equal scores none", () => {
  assert.deepEqual(resolveAnnouncements({ kind: "tringa", rank: 2, points: 5 }, { kind: "ronda", rank: 12, points: 1 }), [5, 0]);
  assert.deepEqual(resolveAnnouncements({ kind: "ronda", rank: 5, points: 1 }, { kind: "ronda", rank: 9, points: 1 }), [0, 1]);
  assert.deepEqual(resolveAnnouncements({ kind: "ronda", rank: 7, points: 1 }, { kind: "ronda", rank: 7, points: 1 }), [0, 0]);
  assert.deepEqual(resolveAnnouncements(null, { kind: "ronda", rank: 3, points: 1 }), [0, 1]);
});
t("four-sequence detection incl. 6-7-10-11", () => {
  assert.ok(isFourSequence([C("coins", 6), C("cups", 7), C("swords", 10), C("clubs", 11)]));
  assert.ok(!isFourSequence([C("coins", 6), C("cups", 7), C("swords", 10), C("clubs", 12)]));
});
t("dealTable: 4 cards, no dup ranks, no 4-sequence (200 deals)", () => {
  for (let i = 0; i < 200; i++) {
    const deck = makeDeck();
    // deterministic-ish shuffle via Math.random is fine for invariants
    for (let j = deck.length - 1; j > 0; j--) { const k = Math.floor(Math.random() * (j + 1)); [deck[j], deck[k]] = [deck[k], deck[j]]; }
    const table = dealTable(deck);
    assert.equal(table.length, 4);
    assert.equal(new Set(table.map(c => c.rank)).size, 4);
    assert.ok(!isFourSequence(table));
    assert.equal(deck.length, 36);
  }
});
t("card points: +1 per card over 20", () => {
  assert.deepEqual(cardPoints([24, 16]), [4, 0]);
  assert.deepEqual(cardPoints([20, 20]), [0, 0]);
});

t("akal: must capture when a capturing card exists", () => {
  const table = [C("coins", 3), C("cups", 5)];
  const hand = [C("swords", 3), C("clubs", 12), C("coins", 1)];
  assert.ok(hasCapturingCard(hand, table));
  assert.deepEqual(legalCards(hand, table, "akal").map(c => c.id), ["swords-3"]);
  assert.ok(isLegalPlay(hand, C("swords", 3), table, "akal"));
  assert.ok(!isLegalPlay(hand, C("clubs", 12), table, "akal"));
  // no capture available -> every card legal; classic/seven always legal
  const hand2 = [C("clubs", 12), C("coins", 1)];
  assert.ok(!hasCapturingCard(hand2, table));
  assert.equal(legalCards(hand2, table, "akal").length, 2);
  assert.ok(isLegalPlay(hand2, C("clubs", 12), table, "akal"));
  assert.ok(isLegalPlay(hand, C("clubs", 12), table, "classic"));
  assert.ok(isLegalPlay(hand, C("clubs", 12), table, "seven"));
});
t("seven wild: 7 targets a table card and takes its ascending run", () => {
  const table = [C("coins", 4), C("cups", 5), C("swords", 6), C("clubs", 12)];
  const taken = resolveCapture(C("coins", 7), "coins-4", table, "seven").map(c => c.rank).sort((a, b) => a - b);
  assert.deepEqual(taken, [4, 5, 6]);
  assert.deepEqual(captureForWild(7, 4, table).map(c => c.rank).sort((a, b) => a - b), [4, 5, 6]);
  // 7 without target: normal 7 capture; no 7 on table -> captures nothing (placed)
  assert.deepEqual(resolveCapture(C("coins", 7), null, table, "seven"), []);
  const table7 = [C("coins", 7), C("cups", 10), C("clubs", 12)];
  assert.equal(resolveCapture(C("swords", 7), null, table7, "seven").length, 2); // 7+10, 11 missing breaks run
  // non-7 ignores targetId; classic ignores targetId too
  assert.deepEqual(resolveCapture(C("coins", 4), "clubs-12", table, "seven").map(c => c.rank).sort((a, b) => a - b), [4, 5, 6]);
  assert.deepEqual(resolveCapture(C("coins", 7), "coins-4", table, "classic"), []);
  // invalid targetId -> null (caller rejects)
  assert.equal(resolveCapture(C("coins", 7), "swords-9", table, "seven"), null);
});
t("4p teams: seats 0+2 vs 1+3, card points on combined team piles", () => {
  assert.deepEqual([0, 1, 2, 3].map(s => teamOfSeat(s, 4)), [0, 1, 0, 1]);
  assert.deepEqual([0, 1].map(s => teamOfSeat(s, 2)), [0, 1]);
  assert.deepEqual(teamCapturedCounts([10, 5, 12, 13], 4), [22, 18]);
  assert.deepEqual(teamCardPoints([10, 5, 12, 13], 4), [2, 0]);
  assert.deepEqual(teamCardPoints([24, 16], 2), [4, 0]); // 1v1 unchanged
  assert.deepEqual(teamCardPoints([0, 0, 0, 0], 4), [0, 0]);
});
t("4p announcement: strongest per team, then 1v1 resolution", () => {
  const ronda = (rank) => ({ kind: "ronda", rank, points: 1 });
  const tringa = (rank) => ({ kind: "tringa", rank, points: 5 });
  assert.deepEqual(strongestAnnouncement([ronda(12), tringa(2)]), tringa(2));
  assert.deepEqual(strongestAnnouncement([ronda(5), ronda(9)]), ronda(9));
  assert.equal(strongestAnnouncement([null, null]), null);
  // team A best ronda-12 vs team B tringa-2 -> B scores 5
  assert.deepEqual(resolveTeamAnnouncements([ronda(12), null], [null, tringa(2)]), [0, 5]);
  // equal bests -> nobody scores
  assert.deepEqual(resolveTeamAnnouncements([ronda(7), ronda(3)], [ronda(7), null]), [0, 0]);
  // only one team announced -> that team scores once
  assert.deepEqual(resolveTeamAnnouncements([null, ronda(4)], [null, null]), [1, 0]);
});

console.log(`\nAll ${passed} logic tests passed.`);
