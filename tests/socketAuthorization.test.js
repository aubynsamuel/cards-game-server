/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const state = require("../dist/state");
const { PlayerStatus } = require("../dist/types/ServerTypes");
const roomHandlers = require("../dist/handlers/roomHandlers");
const recordServicePath = require.resolve("../dist/services/gameRecordService");
require.cache[recordServicePath] = {
  id: recordServicePath,
  filename: recordServicePath,
  loaded: true,
  exports: {
    createMultiplayerGameRecord: (gameId, gameState) =>
      gameState.gameOverData?.winner?.score >= gameState.gameTo
        ? { gameId }
        : null,
    saveMultiplayerGameRecord: async () => {},
    saveSinglePlayerGameRecord: async () => {},
  },
  children: [],
  paths: [],
};
const gameHandlers = require("../dist/handlers/gameHandlers");

function fixture() {
  const owner = {
    id: "owner-socket",
    name: "Owner",
    hands: [],
    score: 0,
    status: PlayerStatus.READY,
  };
  const guest = {
    id: "guest-socket",
    name: "Guest",
    hands: [],
    score: 0,
    status: PlayerStatus.READY,
  };
  const room = {
    id: "room-auth",
    name: "Auth room",
    players: [owner, guest],
    maxPlayers: 4,
    status: "waiting",
    ownerId: owner.id,
    messages: [],
  };
  const events = [];
  const io = {
    emit: (event, payload) => events.push({ target: "all", event, payload }),
    to: (target) => ({
      emit: (event, payload) => events.push({ target, event, payload }),
    }),
    sockets: { sockets: new Map() },
  };
  const makeSocket = (id, userId) => ({
    id,
    data: { userId },
    join: () => {},
    emit: (event, payload) => events.push({ target: id, event, payload }),
    to: (target) => ({
      emit: (event, payload) => events.push({ target, event, payload }),
    }),
  });

  state.rooms[room.id] = room;
  state.socketRoomMap[owner.id] = room.id;
  state.socketRoomMap[guest.id] = room.id;

  return { room, owner, guest, events, io, makeSocket };
}

function cleanup() {
  for (const map of [
    state.rooms,
    state.gameInstances,
    state.socketRoomMap,
    state.pendingJoinRequests,
  ]) {
    for (const key of Object.keys(map)) {
      const value = map[key];
      if (value?.timeoutId) clearTimeout(value.timeoutId);
      delete map[key];
    }
  }
}

test("send_message requires room membership and uses server-owned sender data", (t) => {
  t.after(cleanup);
  const { room, owner, events, io, makeSocket } = fixture();

  roomHandlers.sendMessage(io, makeSocket("outsider"), {
    roomId: room.id,
    message: { text: "intrusion", senderId: owner.id, senderName: owner.name },
  });
  assert.equal(
    events.some((event) => event.event === "message_received"),
    false
  );

  roomHandlers.sendMessage(io, makeSocket(owner.id), {
    roomId: room.id,
    message: {
      text: "hello",
      senderId: "forged-id",
      senderName: "forged-name",
      timestamp: "forged-time",
    },
  });

  assert.equal(room.messages.length, 1);
  assert.equal(room.messages[0].senderId, owner.id);
  assert.equal(room.messages[0].senderName, owner.name);
  assert.equal(room.messages[0].text, "hello");
  assert.equal(typeof room.messages[0].timestamp, "string");
  assert.equal(Number.isNaN(Date.parse(room.messages[0].timestamp)), false);
});

test("get_room does not expose a room to a non-member", (t) => {
  t.after(cleanup);
  const { room, events, io, makeSocket } = fixture();

  roomHandlers.getRoom(io, makeSocket("outsider"), { roomId: room.id });

  assert.equal(events.at(-1).event, "get_room_response");
  assert.equal(events.at(-1).payload.room, null);
});

test("kick_player cannot target a socket in another room", (t) => {
  t.after(cleanup);
  const { room, owner, io, makeSocket } = fixture();
  const otherRoomPlayer = {
    id: "other-room-player",
    name: "Other",
    hands: [],
    score: 0,
  };
  state.rooms["other-room"] = {
    ...room,
    id: "other-room",
    ownerId: "different-owner",
    players: [otherRoomPlayer],
  };
  state.socketRoomMap[otherRoomPlayer.id] = "other-room";
  io.sockets.sockets.set(otherRoomPlayer.id, makeSocket(otherRoomPlayer.id));

  roomHandlers.kickPlayer(io, makeSocket(owner.id), {
    playerToKickId: otherRoomPlayer.id,
  });

  assert.equal(state.socketRoomMap[otherRoomPlayer.id], "other-room");
  assert.equal(state.rooms["other-room"].players.length, 1);
});

test("join request acceptance rechecks room capacity", (t) => {
  t.after(cleanup);
  const { room, owner, events, io, makeSocket } = fixture();
  room.maxPlayers = room.players.length;
  const requester = makeSocket("requester");
  io.sockets.sockets.set(requester.id, requester);
  state.pendingJoinRequests.request1 = {
    requestId: "request1",
    playerName: "New player",
    roomId: room.id,
    userId: requester.id,
    requesterSocketId: requester.id,
    timeoutId: setTimeout(() => {}, 100_000),
  };

  roomHandlers.respondToJoinRequest(io, makeSocket(owner.id), {
    requestId: "request1",
    accepted: true,
  });

  assert.equal(room.players.length, 2);
  assert.equal(state.socketRoomMap[requester.id], undefined);
  assert.equal(state.pendingJoinRequests.request1, undefined);
  assert.equal(
    events.find((event) => event.event === "join_request_response")?.payload
      .accepted,
    false
  );
});

test("players cannot set arbitrary readiness states or change status during a game", (t) => {
  t.after(cleanup);
  const { room, guest, events, io, makeSocket } = fixture();

  roomHandlers.updatePlayerStatusHandler(io, makeSocket(guest.id), {
    roomId: room.id,
    status: PlayerStatus.IN_GAME,
  });
  assert.equal(guest.status, PlayerStatus.READY);

  room.status = "playing";
  roomHandlers.updatePlayerStatusHandler(io, makeSocket(guest.id), {
    roomId: room.id,
    status: PlayerStatus.NOT_READY,
  });
  assert.equal(guest.status, PlayerStatus.READY);
  assert.equal(
    events.some((event) => event.event === "status_error"),
    true
  );
});

test("game_ended requires a room member and a server-marked completed match", (t) => {
  t.after(cleanup);
  const { room, owner, io, makeSocket } = fixture();

  gameHandlers.gameEnded(io, makeSocket("outsider"), { roomId: room.id });
  assert.equal(room.status, "waiting");

  room.status = "playing";
  gameHandlers.gameEnded(io, makeSocket(owner.id), { roomId: room.id });
  assert.equal(room.status, "playing");

  room.status = "finished";
  gameHandlers.gameEnded(io, makeSocket(owner.id), { roomId: room.id });
  assert.equal(room.status, "waiting");
});

test("winning match state marks the room finished before the client resets it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(cleanup);
  const { room, owner, io, makeSocket } = fixture();

  gameHandlers.startGame(io, makeSocket(owner.id), {
    roomId: room.id,
    gameTo: 10,
  });
  const game = state.gameInstances[room.id];
  game.callbacks.onStateChange({
    players: [{ ...owner, score: 10 }],
    gameOverData: { winner: { ...owner, score: 10 } },
    gameTo: 10,
  });

  assert.equal(room.status, "finished");
  gameHandlers.gameEnded(io, makeSocket(owner.id), { roomId: room.id });
  assert.equal(room.status, "waiting");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.gameInstances[room.id], undefined);
});

test("start_game rejects a socket that is not the room owner", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(cleanup);
  const { room, guest, events, io, makeSocket } = fixture();

  gameHandlers.startGame(io, makeSocket(guest.id), {
    roomId: room.id,
    gameTo: 20,
  });

  assert.equal(room.status, "waiting");
  assert.equal(state.gameInstances[room.id], undefined);
  assert.equal(
    events.some((event) => event.event === "start_error"),
    true
  );
});
