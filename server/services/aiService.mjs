import { rooms } from "../state.mjs";
import { broadcastGameState, broadcastRoomUpdate, broadcastRoomList } from "../utils/broadcast.mjs";
import { generateRandomUsername } from "../utils/id.mjs";
import { ensureUniqueName, PLAYER_NAME_MAX_LENGTH } from "../utils/nameValidation.mjs";
import * as StandardAIStrategy from '../core/StandardAIStrategy.mjs';
import * as LLMStrategy from '../core/LLMStrategy.mjs';
import { finishGame } from "./gameEnd.mjs";
import { armTurnTimer } from "./turnTimer.mjs";

const STANDARD_AI_DELAY_MS =
  Number.parseInt(process.env.STANDARD_AI_DELAY_MS, 10) || 1000;

/**
 * Handles the AI's turn logic with a delay for realism (standard AI only).
 */
export function processAITurn(io, room) {
  if (!room?.gameState) return;

  const game = room.gameState;
  const current = game.getCurrentPlayer();
  if (!current?.isAI) return;

  // Add delay only for standard AI (LLM already has natural delay from API call)
  const delay = current.difficulty === 'standard' ? STANDARD_AI_DELAY_MS : 0;
  
  setTimeout(async () => {
    try {
      // The game can end (someone leaves) or be replaced (play again) during the
      // delay or while the model is thinking. Never apply a stale move.
      if (room.gameState !== game) return;
      const result = await game.handleAITurn(current);
      if (!result || room.gameState !== game) return;

      // Game finished condition
      if (result.gameStatus === "finished") {
        await finishGame(io, room, result.winner);
        return;
      }

      // Regular broadcast
      broadcastGameState(io, room);

      // Re-evaluate the clock (fresh 60s for a human, cleared for an AI), then
      // continue the AI chain if the next player is also an AI.
      const next = room.gameState.getCurrentPlayer();
      armTurnTimer(io, room);
      if (next?.isAI) processAITurn(io, room);
    } catch (error) {
      console.error('Failed to process AI turn:', error);
    }
  }, delay);
}

/**
 * Adds an AI player to the specified room.
 */
export function addAIPlayer(io, socket, roomName, difficulty, suppressBroadcast = false, fixedName = null) {
  const room = rooms.get(roomName);
  if (!room) {
    socket.emit("gameError", { message: "Room not found." });
    return;
  }

  const requesterParticipantId = socket.data?.player?.participantId || socket.id;
  if (room.creatorID !== requesterParticipantId) {
    socket.emit("gameError", { message: "Only the creator can add AI players." });
    return;
  }

  if (room.status !== "waiting") {
    socket.emit("gameError", { message: "Cannot add AI after the game has started." });
    return;
  }

  if (room.players.length >= 4) {
    socket.emit("gameError", { message: "Room is full." });
    return;
  }

  const baseName = fixedName || "AI_" + generateRandomUsername();
  const aiName = ensureUniqueName(
    baseName,
    (candidate) => room.players.some((player) => player.name === candidate),
    PLAYER_NAME_MAX_LENGTH
  );

  const aiPlayer = {
    id: null,
    participantId: `ai:${roomName}:${aiName}`,
    name: aiName,
    room: roomName,
    difficulty,
    connected: true,
    isAI: true,
  };

  const addResult = room.addPlayer(aiPlayer);
  if (!addResult.success) {
    socket.emit("gameError", { message: addResult.message });
    return;
  }

  if (!suppressBroadcast) {
    broadcastRoomUpdate(io, room);
    broadcastRoomList(io, rooms);
  }

  console.log(`AI added to ${roomName}: ${aiPlayer.name}`);
}

/**
 * Calculates the AI's move based on its hand, the last played hand, and the game state.
 */
export async function calculateAIMove(aiHand, lastPlayedHand, gameState, aiType) {
  console.log(`Calculating AI move for type: ${aiType}`);

  try {
    if (aiType === 'standard') {
      return StandardAIStrategy.decideMove(aiHand, lastPlayedHand, gameState);
    } else if (aiType === 'llm') {
      return await LLMStrategy.decideMove(aiHand, lastPlayedHand, gameState);
    }

    // Default fallback to standard AI if type is unrecognized
    console.warn(`Unknown AI type: ${aiType}, falling back to standard AI`);
    return StandardAIStrategy.decideMove(aiHand, lastPlayedHand, gameState);
  } catch (error) {
    console.error('Error calculating AI move:', error);
    return StandardAIStrategy.decideMove(aiHand, lastPlayedHand, gameState);
  }
}
