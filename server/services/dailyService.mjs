/**
 * Daily challenge: one shared deal per UTC day, played against three standard AIs.
 *
 * The standard AI is deterministic, so the same deal and the same plays always
 * produce the same game. A player's first attempt of the day is the one that counts;
 * it is claimed when the cards are dealt, so quitting a bad game does not earn a
 * second try. Replays are allowed but never recorded.
 */
import crypto from "crypto";
import { hasDatabaseConfig, query } from "../db.mjs";

export const DAILY_AI_COUNT = 3;
export const DAILY_AI_NAMES = ["AI_Diamond", "AI_Club", "AI_Heart"];
const LEADERBOARD_LIMIT = 20;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function getDailyDay(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

/** Deterministic [0, 1) generator, so a day always yields the same shuffle. */
export function createDailyRandom(day) {
  let counter = 0;
  return () => {
    const digest = crypto.createHash("sha256").update(`big2-daily:${day}:${counter}`).digest();
    counter += 1;
    return digest.readUInt32BE(0) / 2 ** 32;
  };
}

/** Win: every card your opponents still hold. Loss: minus the cards you hold. */
export function scoreDaily(standings) {
  const human = standings.find((row) => !row.isAI);
  const won = human.placement === 1;
  const score = won
    ? standings.reduce((total, row) => total + (row.isAI ? row.cardsLeft : 0), 0)
    : -human.cardsLeft;
  return { won, score, cardsLeft: human.cardsLeft, name: human.name };
}

function logUnexpected(message, error) {
  if (error?.code !== "DATABASE_UNAVAILABLE") console.error(message, error);
}

/** Returns true if this attempt counts, false if it is a practice replay. */
export async function claimDailyAttempt(day, player) {
  if (!hasDatabaseConfig()) return false;
  try {
    const result = await query(
      `
        INSERT INTO daily_results (day, participant_id, user_id, display_name)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (day, participant_id) DO NOTHING
      `,
      [day, player.participantId, player.userId || null, player.name]
    );
    return result.rowCount === 1;
  } catch (error) {
    logUnexpected("Failed to claim daily attempt:", error);
    return false;
  }
}

export async function finishDailyAttempt(daily, standings, gameState) {
  const { won, score, cardsLeft, name } = scoreDaily(standings);
  const plays = gameState.moveHistory.filter((move) => move.name === name).length;
  const outcome = { day: daily.day, counted: daily.counted, won, score, cardsLeft, plays };
  if (!daily.counted) return outcome;

  try {
    await query(
      `
        UPDATE daily_results
        SET won = $3, score = $4, cards_left = $5, plays = $6, finished_at = NOW()
        WHERE day = $1 AND participant_id = $2 AND finished_at IS NULL
      `,
      [daily.day, daily.participantId, won, score, cardsLeft, plays]
    );
  } catch (error) {
    logUnexpected("Failed to record daily result:", error);
    outcome.counted = false;
  }
  return outcome;
}

/** Consecutive days played, ending today or yesterday. `days` is newest first. */
export function countDayStreak(days, today) {
  const oneDay = 24 * 60 * 60 * 1000;
  let expected = Date.parse(today);
  if (days[0] !== today) expected -= oneDay;

  let streak = 0;
  for (const day of days) {
    if (Date.parse(day) !== expected) break;
    streak += 1;
    expected -= oneDay;
  }
  return streak;
}

/**
 * Today's board as seen by one player. Participant ids are never sent: a guest's id
 * is what identifies their session, so leaking it would let others take their seat.
 */
export async function getDailyOverview(participantId, day = getDailyDay()) {
  if (!DAY_PATTERN.test(day)) throw new Error("Invalid day.");
  const resetsAt = Date.parse(day) + 24 * 60 * 60 * 1000;
  const overview = {
    day,
    resetsInMs: Math.max(0, resetsAt - Date.now()),
    available: hasDatabaseConfig(),
    played: false,
    mine: null,
    streak: 0,
    totalPlayers: 0,
    leaderboard: [],
  };
  if (!overview.available) return overview;

  const [board, attempts] = await Promise.all([
    query(
      `
        SELECT participant_id, user_id, display_name, won, score, cards_left, plays,
          RANK() OVER (ORDER BY score DESC, plays ASC) AS rank,
          COUNT(*) OVER () AS total
        FROM daily_results
        WHERE day = $1 AND finished_at IS NOT NULL
        ORDER BY rank ASC, finished_at ASC
      `,
      [day]
    ),
    query(
      `
        SELECT to_char(day, 'YYYY-MM-DD') AS day, finished_at
        FROM daily_results
        WHERE participant_id = $1
        ORDER BY daily_results.day DESC
        LIMIT 400
      `,
      [participantId]
    ),
  ]);

  const toRow = (row) => ({
    rank: Number(row.rank),
    name: row.display_name,
    hasAccount: Boolean(row.user_id),
    won: row.won,
    score: row.score,
    cardsLeft: row.cards_left,
    plays: row.plays,
    isYou: row.participant_id === participantId,
  });

  const mine = board.rows.find((row) => row.participant_id === participantId);
  overview.mine = mine ? toRow(mine) : null;
  overview.leaderboard = board.rows.slice(0, LEADERBOARD_LIMIT).map(toRow);
  overview.totalPlayers = Number(board.rows[0]?.total ?? 0);
  overview.played = attempts.rows.some((row) => row.day === day);
  overview.streak = countDayStreak(
    attempts.rows.filter((row) => row.finished_at).map((row) => row.day),
    day
  );
  return overview;
}

/**
 * Games live in memory, so a restart ends them. Give today's interrupted players
 * their attempt back instead of leaving it spent on a game they could not finish.
 */
export async function releaseInterruptedAttempts() {
  if (!hasDatabaseConfig()) return;
  try {
    await query(
      `
        DELETE FROM daily_results
        WHERE finished_at IS NULL AND started_at > NOW() - INTERVAL '1 hour'
      `
    );
  } catch (error) {
    logUnexpected("Failed to release interrupted daily attempts:", error);
  }
}
