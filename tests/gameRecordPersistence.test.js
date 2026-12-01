/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const state = require("../dist/state");
const { PlayerStatus } = require("../dist/types/ServerTypes");
const gameRecordService = {
  createMultiplayerGameRecord: (gameId, gameState) => {
    const winner = gameState.gameOverData.winner;
    if (!winner || winner.score < gameState.gameTo) return null;
    return {
      gameId,
      dateString: new Date().toUTCString(),
      targetScore: gameState.gameTo,
      playerCount: gameState.players.length,
      mode: "multiplayer",
      winnerId: winner.userId ?? winner.id,
      winnerName: winner.name,
      players: gameState.players.map((player, index) => ({
        id: player.userId ?? player.id,
        name: player.name,
        finalScore: player.score,
        position: index + 1,
      })),
    };
  },
  saveMultiplayerGameRecord: async () => {},
};
const servicePath = require.resolve("../dist/services/gameRecordService");
require.cache[servicePath] = {
  id: servicePath,
  filename: servicePath,
  loaded: true,
  exports: gameRecordService,
  children: [],
  paths: [],
};
const { startGame } = require("../dist/handlers/gameHandlers");

function createStartGameFixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const players = [
    {
      id: "socket-1",
      userId: "user-1",
      name: "Ari",
      hands: [],
      score: 0,
      status: PlayerStatus.READY,
    },
    {
      id: "socket-2",
      userId: "user-2",
      name: "Bo",
      hands: [],
      score: 0,
      status: PlayerStatus.READY,
    },
  ];
  const room = {
    id: "record-room",
    name: "Record test",
    players,
    maxPlayers: 4,
    status: "waiting",
    ownerId: players[0].id,
    messages: [],
  };
  const events = [];
  const io = {
    emit: (event, payload) => events.push({ event, payload }),
    to: () => ({ emit: (event, payload) => events.push({ event, payload }) }),
  };
  const socket = {
    id: players[0].id,
    data: { userId: players[0].userId },
    emit: (event, payload) => events.push({ event, payload }),
  };

  state.rooms[room.id] = room;
  state.socketRoomMap[players[0].id] = room.id;
  state.socketRoomMap[players[1].id] = room.id;
  t.after(() => {
    delete state.gameInstances[room.id];
    delete state.rooms[room.id];
    delete state.socketRoomMap[players[0].id];
    delete state.socketRoomMap[players[1].id];
  });
  startGame(io, socket, { roomId: room.id, gameTo: 10 });

  const game = state.gameInstances[room.id];
  const completedState = {
    players: [
      { ...players[0], score: 10 },
      { ...players[1], score: 4 },
    ],
    gameOverData: { winner: { ...players[0], score: 10 } },
    gameTo: 10,
  };
  return { events, game, room, completedState };
}

test("completed multiplayer game is removed from memory only after its record saves", async (t) => {
  const { events, game, room, completedState } = createStartGameFixture(t);
  t.mock.method(gameRecordService, "saveMultiplayerGameRecord", async () => {});

  game.callbacks.onStateChange(completedState);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(state.gameInstances[room.id], undefined);
  assert.ok(state.rooms[room.id]);
  assert.equal(
    events.find((event) => event.event === "game_record_saved")?.payload.saved,
    true
  );
});

test("failed multiplayer persistence keeps the completed game in memory", async (t) => {
  const { events, game, room, completedState } = createStartGameFixture(t);
  t.mock.method(gameRecordService, "saveMultiplayerGameRecord", async () => {
    throw new Error("Firestore retries exhausted");
  });
  t.mock.method(console, "error", () => {});

  game.callbacks.onStateChange(completedState);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(state.gameInstances[room.id], game);
  assert.equal(
    events.find((event) => event.event === "game_record_saved")?.payload.saved,
    false
  );
});
