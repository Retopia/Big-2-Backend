import { broadcastGameEnd, broadcastRoomList, broadcastRoomUpdate } from "../utils/broadcast.mjs";
import { rooms } from "../state.mjs";
import { finishDailyAttempt } from "./dailyService.mjs";
import { recordGameResult, recordUnratedResult } from "./ratingService.mjs";
import { clearTurnTimer } from "./turnTimer.mjs";

/** Winner first, then everyone else by fewest cards left. Ties share a place. */
export function buildStandings(players, playerHands, winnerName) {
  const rows = players.map((player) => ({
    name: player.name,
    isAI: Boolean(player.isAI),
    cardsLeft: playerHands[player.name]?.length ?? 0,
    ratingBefore: null,
    ratingAfter: null,
    ratingDelta: null,
  }));

  rows.sort((a, b) => {
    if (a.name === winnerName) return -1;
    if (b.name === winnerName) return 1;
    return a.cardsLeft - b.cardsLeft;
  });

  rows.forEach((row, index) => {
    const previous = rows[index - 1];
    row.placement =
      index > 1 && previous.cardsLeft === row.cardsLeft ? previous.placement : index + 1;
  });

  return rows;
}

/**
 * Close out a finished game: free the room for another deal, record the result,
 * then tell the room how it ended.
 *
 * The room is released BEFORE the database writes. While it still said "playing",
 * anyone leaving during those writes was charged with abandoning a game that had
 * already finished.
 */
export async function finishGame(io, room, winnerName) {
  const { gameState } = room;
  const finished = {
    name: room.name,
    rated: room.rated,
    mode: room.recordMode(),
    players: [...room.players],
    gameState,
    startedAt: gameState.startedAt,
  };
  const daily = room.activeDaily;

  clearTurnTimer(room.name);
  room.status = "waiting";
  room.gameState = null;
  room.activeDaily = null;

  const standings = buildStandings(finished.players, gameState.playerHands, winnerName);

  const [ratingResult, , dailyResult] = await Promise.all([
    recordGameResult(finished, winnerName),
    recordUnratedResult(finished, standings),
    daily ? finishDailyAttempt(daily, standings, gameState) : null,
  ]);

  for (const row of standings) {
    const change = ratingResult?.changes?.get(row.name);
    if (change) Object.assign(row, change);
  }

  broadcastGameEnd(io, room, {
    winner: winnerName,
    scores: gameState.scores,
    standings,
    winningPlay: gameState.lastPlayedHand,
    rated: Boolean(finished.rated),
    mode: finished.mode,
    durationMs: Date.now() - finished.startedAt,
    daily: dailyResult,
  });

  // The room may have been closed (and its name reused) while we were writing.
  if (rooms.get(room.name) === room) broadcastRoomUpdate(io, room);
  broadcastRoomList(io, rooms);
}
