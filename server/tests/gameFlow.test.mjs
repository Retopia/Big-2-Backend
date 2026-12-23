import assert from "node:assert/strict";
import { test } from "node:test";
import { GameState } from "../core/GameState.mjs";
import { parseModelResponse } from "../core/LLMStrategy.mjs";
import { summarizeHistory } from "../profileRoutes.mjs";
import { countDayStreak, createDailyRandom, scoreDaily } from "../services/dailyService.mjs";
import { buildStandings } from "../services/gameEnd.mjs";

const players = ["You", "A", "B", "C"].map((name, i) => ({ name, isAI: i > 0 }));
const deal = (day) => new GameState(players, { random: createDailyRandom(day) }).playerHands;
const hand = (n) => Array.from({ length: n }, () => ({}));

test("a day always deals the same cards, and different days differ", () => {
  assert.deepEqual(deal("2026-12-22"), deal("2026-12-22"));
  assert.notDeepEqual(deal("2026-12-22"), deal("2026-12-23"));
  const cards = Object.values(deal("2026-12-22")).flat().map((c) => c.value + c.suit);
  assert.equal(new Set(cards).size, 52);
});

test("standings put the winner first and share places on ties", () => {
  const rows = buildStandings(players, { You: hand(4), A: hand(9), B: [], C: hand(4) }, "B");
  assert.deepEqual(rows.map((r) => [r.name, r.placement]), [["B", 1], ["You", 2], ["C", 2], ["A", 4]]);
});

test("daily score is opponents' cards on a win, minus your own on a loss", () => {
  const score = (hands, winner) => scoreDaily(buildStandings(players, hands, winner));
  assert.equal(score({ You: [], A: hand(3), B: hand(5), C: hand(1) }, "You").score, 9);
  assert.equal(score({ You: hand(6), A: [], B: hand(5), C: hand(1) }, "A").score, -6);
});

test("day streak survives until a full day is missed", () => {
  assert.equal(countDayStreak(["2026-12-22", "2026-12-21", "2026-12-19"], "2026-12-22"), 2);
  assert.equal(countDayStreak(["2026-12-21", "2026-12-20"], "2026-12-22"), 2);
  assert.equal(countDayStreak(["2026-12-20"], "2026-12-22"), 0);
  assert.equal(countDayStreak(["2027-01-01", "2026-12-31"], "2027-01-01"), 2);
  assert.equal(countDayStreak([], "2026-12-22"), 0);
});

test("history totals and win streaks", () => {
  const rows = ["1", "1", "3", "1", "1", "1", "2"].map((placement, i) => ({
    placement, mode: i % 2 ? "ai" : "daily",
  }));
  const stats = summarizeHistory(rows);
  assert.equal(stats.currentStreak, 2);
  assert.equal(stats.bestStreak, 3);
  assert.deepEqual(stats.modes, { daily: { played: 4, wins: 2 }, ai: { played: 3, wins: 3 } });
});

test("LLM parser takes the corrected answer when the model replies twice", () => {
  // Shape of a real Haiku reply that used to be thrown away.
  const reply =
    '{"action":"pass","explanation":"10♣ is lower than 9♥? No."}\n\nCorrection:\n\n' +
    '{"action":"play","cards":["10♣"],"explanation":"beats 9♥"}';
  assert.deepEqual(parseModelResponse(reply).cards, ["10♣"]);
});

test("LLM parser handles fences, braces in strings, trailing junk and garbage", () => {
  assert.equal(parseModelResponse('```json\n{"action":"pass"}\n```').action, "pass");
  assert.equal(parseModelResponse('{"action":"pass","explanation":"a } or \\" {"}').action, "pass");
  assert.equal(parseModelResponse('{"action":"pass"} then {"action":"play","cards":[').action, "pass");
  assert.equal(parseModelResponse("I pass"), null);
  assert.equal(parseModelResponse('{"foo":1}'), null);
  assert.equal(parseModelResponse(undefined), null);
});

test("LLM parser accepts cards the model forgot to quote", () => {
  // Real Haiku reply from staging, shortened.
  const reply = '{"action":"play","cards":[5♣, 6♥, 7♠, 3♦, 10♥],"explanation":"leaves A♦A♠, K♠,J♣"}';
  const move = parseModelResponse(reply);
  assert.deepEqual(move.cards, ["5♣", "6♥", "7♠", "3♦", "10♥"]);
  assert.equal(move.explanation, "leaves A♦A♠, K♠,J♣");
});
