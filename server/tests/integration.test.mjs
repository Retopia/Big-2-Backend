/**
 * Plays real games over sockets against a running server.
 * Needs a disposable Postgres: TEST_DATABASE_URL=postgres://... npm run test:integration
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { io } from "socket.io-client";
import { decideMove } from "../core/StandardAIStrategy.mjs";

const databaseUrl = process.env.TEST_DATABASE_URL;
const port = 3900 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;
const options = { skip: !databaseUrl && "TEST_DATABASE_URL is not set", concurrency: true };
const uid = () => randomBytes(5).toString("hex");
let server;
const sockets = [];

function once(socket, event, ms = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), ms);
    socket.once(event, (data) => { clearTimeout(timer); resolve(data); });
  });
}

async function connect(auth = {}) {
  const socket = io(base, { auth: { guestSessionId: `guest_${uid()}`, ...auth }, forceNew: true });
  sockets.push(socket);
  socket.seen = [];
  socket.onAny((event, data) => socket.seen.push([event, data]));
  await once(socket, "connect");
  socket.emit("joinOrReconnect", { username: `P${uid()}` });
  socket.name = (await once(socket, "assignUsername")).username;
  socket.on("assignUsername", (d) => { socket.name = d.username; });
  return socket;
}

/** Let a socket play its own turns using the standard strategy. */
function autoplay(socket) {
  socket.on("gameStateUpdate", (state) => {
    if (state.currentPlayer !== socket.name || !state.hand.length) return;
    const lead = state.lastPlayedHand.length === 0;
    const info = {
      players: state.players.map((p) => ({ name: p.name, handSize: p.cardCount })),
      currentPlayerName: socket.name, round: state.round,
      moveHistory: [{ name: "x", handPlayed: [] }], lowestCardValue: null,
    };
    let cards = decideMove(state.hand, state.lastPlayedHand, info).cards || [];
    // The opening play must contain the lowest card; that card alone is always legal.
    if (lead && state.round === 1) {
      const order = ["3","4","5","6","7","8","9","10","J","Q","K","A","2"], suits = "♦♣♥♠";
      cards = [[...state.hand].sort((a, b) =>
        order.indexOf(a.value) - order.indexOf(b.value) || suits.indexOf(a.suit) - suits.indexOf(b.suit))[0]];
    }
    socket.emit("processMove", { cards });
  });
}

async function register() {
  const id = uid();
  const res = await fetch(`${base}/api/auth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: `${id}@example.test`, username: `U${id}`, password: `pw-${id}-long` }),
  });
  const body = await res.json();
  assert.ok(res.ok, JSON.stringify(body));
  return body;
}
const profile = async (id) => (await fetch(`${base}/api/users/${id}/profile`)).json();

before(async () => {
  if (!databaseUrl) return;
  server = spawn("node", ["server/index.mjs"], {
    env: { ...process.env, DATABASE_URL: databaseUrl, PORT: port, STANDARD_AI_DELAY_MS: 5, OPENROUTER_API_KEY: "" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
});
after(() => { sockets.forEach((s) => s.disconnect()); server?.kill(); });

test("AI game ends with full standings, is saved, and can be replayed", options, async () => {
  const account = await register();
  const s = await connect({ token: account.token });
  autoplay(s);
  s.emit("startAIGame", { roomName: `AI-${uid()}`, playerName: s.name, aiCount: 3 });
  const end = await once(s, "gameEnded");
  assert.equal(end.standings.length, 4);
  assert.equal(end.standings[0].name, end.winner);
  assert.equal(end.standings[0].cardsLeft, 0);
  assert.ok(end.standings.slice(1).every((r) => r.cardsLeft > 0));
  assert.ok(end.winningPlay.length > 0);
  assert.equal(end.mode, "ai");

  const saved = await profile(account.user.id);
  assert.equal(saved.stats.modes.ai.played, 1);
  assert.equal(saved.user.gamesPlayed, 0, "ranked totals must not move");
  assert.equal(saved.recentMatches[0].mode, "ai");

  s.emit("startGame", {}); // immediately, with no settling delay
  await once(s, "gameStarted");
});

test("refreshing mid-game brings the table back", options, async () => {
  const guestSessionId = `guest_${uid()}`;
  const s = await connect({ guestSessionId });
  const roomName = `AI-Game-${uid()}`;
  const dealt = once(s, "gameStateUpdate");
  s.emit("startAIGame", { roomName, playerName: s.name, aiCount: 3 });
  await dealt;
  s.disconnect();

  const back = io(base, { auth: { guestSessionId }, forceNew: true });
  sockets.push(back);
  const started = once(back, "gameStarted"), state = once(back, "gameStateUpdate");
  back.emit("joinOrReconnect", { username: s.name });
  await started;
  assert.ok((await state).hand.length > 0);
  const again = once(back, "gameStarted");
  back.emit("joinRoom", { roomName, playerName: s.name, mustExist: true });
  await again;
});

test("ranked game reports Elo changes that sum to zero", options, async () => {
  const accounts = await Promise.all([register(), register()]);
  const [a, b] = await Promise.all(accounts.map((x) => connect({ token: x.token })));
  autoplay(a); autoplay(b);
  const roomName = `R-${uid()}`;
  a.emit("joinRoom", { roomName, playerName: a.name, rated: true });
  await once(a, "roomUpdate");
  b.emit("joinRoom", { roomName, playerName: b.name, mustExist: true });
  await once(b, "roomUpdate");
  const ended = once(b, "gameEnded");
  a.emit("startGame", {});
  const end = await ended;
  assert.equal(end.standings.reduce((t, r) => t + r.ratingDelta, 0), 0);
  assert.ok(end.standings[0].ratingDelta > 0);
  for (const account of accounts) assert.equal((await profile(account.user.id)).user.gamesPlayed, 1);
});

test("a link to a finished game says so; the room can be reopened on purpose", options, async () => {
  const s = await connect();
  const roomName = `Gone-${uid()}`;
  s.emit("joinRoom", { roomName, playerName: s.name, mustExist: true });
  assert.equal((await once(s, "joinError")).code, "ROOM_NOT_FOUND");
  s.emit("joinRoom", { roomName, playerName: s.name });
  assert.deepEqual((await once(s, "roomUpdate")).players, [s.name]);
});

test("daily: same deal for all, first try counts, replay does not, room is private", options, async () => {
  const [a, b] = await Promise.all([connect(), connect()]);
  const start = async (s) => {
    const state = once(s, "gameStateUpdate"), started = once(s, "dailyStarted");
    s.emit("startDaily", { playerName: s.name });
    return [await started, await state];
  };
  const [[startA, stateA], [startB, stateB]] = await Promise.all([start(a), start(b)]);
  assert.ok(startA.counted && startB.counted);
  assert.deepEqual(stateA.hand, stateB.hand);

  b.emit("requestRoomList");
  assert.ok(!(await once(b, "roomList")).rooms.some((r) => r.name === startA.roomName));
  const stranger = await connect();
  stranger.emit("joinRoom", { roomName: startA.roomName, playerName: stranger.name });
  assert.equal((await once(stranger, "joinError")).code, "ROOM_NOT_FOUND");

  autoplay(a);
  const firstEnd = once(a, "gameEnded");
  a.emit("joinOrReconnect", {}); // re-sends state so autoplay picks up the current turn
  const first = await firstEnd;
  assert.equal(first.mode, "daily");
  assert.equal(first.daily.counted, true);

  const secondEnd = once(a, "gameEnded");
  a.emit("startGame", {});
  assert.equal((await secondEnd).daily.counted, false);

  a.emit("requestDaily");
  const overview = await once(a, "dailyOverview");
  assert.equal(overview.mine.score, first.daily.score);
  assert.equal(overview.streak, 1);
  assert.ok(overview.leaderboard.some((r) => r.isYou));
  assert.ok(!JSON.stringify(overview).includes("guest:"), "guest ids must not leak");

  // Wandering off and starting again returns to the game that counts, not a new one.
  b.emit("requestDaily");
  assert.equal((await once(b, "dailyOverview")).inProgress, true);
  const resumed = once(b, "dailyStarted"), resumedState = once(b, "gameStateUpdate");
  b.emit("startDaily", { playerName: b.name });
  assert.deepEqual(await resumed, { ...startB, resumed: true });
  assert.deepEqual((await resumedState).hand, stateB.hand);

  // Quitting spends the attempt.
  b.emit("leaveRoom");
  b.emit("requestDaily");
  assert.equal((await once(b, "dailyOverview")).inProgress, false);
  const again = once(b, "dailyStarted");
  b.emit("startDaily", { playerName: b.name });
  assert.equal((await again).counted, false);
});

test("a client that reconnects after its room vanished is told so", options, async () => {
  const s = await connect();
  s.emit("joinOrReconnect", {});
  assert.equal((await once(s, "sessionAssigned")).roomName, null);
});
