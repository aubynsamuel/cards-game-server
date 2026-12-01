/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const state = require("../dist/state");
const MultiplayerCardsGame =
  require("../dist/game/MultiplayerGameClass").default;
const {
  handleDisconnect,
  handleReconnection,
} = require("../dist/handlers/connectionHandlers");
const { DISCONNECT_TIMEOUT_MS } = require("../dist/state");

test("disconnected players have a 45-second reconnect window", () => {
  assert.equal(DISCONNECT_TIMEOUT_MS, 45_000);
});

function createFixture() {
  const oldPlayer = {
    id: "old-socket",
    name: "Ari",
    hands: [{ suit: "diamond", rank: "6", value: 6 }],
    score: 0,
  };
  const otherPlayer = {
    id: "other-socket",
    name: "Bo",
    hands: [{ suit: "spade", rank: "7", value: 7 }],
    score: 0,
  };
  const room = {
    id: "room-1",
    name: "Test room",
    players: [oldPlayer, otherPlayer],
    maxPlayers: 4,
    status: "playing",
    ownerId: oldPlayer.id,
    messages: [],
  };
  const game = new MultiplayerCardsGame([oldPlayer, otherPlayer], 20);
  const events = [];
  const io = {
    emit: (event, payload) => events.push({ target: "all", event, payload }),
    to: (roomId) => ({
      emit: (event, payload) => events.push({ target: roomId, event, payload }),
    }),
  };
  const makeSocket = (id) => ({
    id,
    data: {},
    join: () => {},
    emit: (event, payload) => events.push({ target: id, event, payload }),
    to: (roomId) => ({
      emit: (event, payload) => events.push({ target: roomId, event, payload }),
    }),
  });

  state.rooms[room.id] = room;
  state.gameInstances[room.id] = game;
  state.socketRoomMap[oldPlayer.id] = room.id;
  state.socketRoomMap[otherPlayer.id] = room.id;

  return { game, room, events, io, makeSocket, oldPlayer, otherPlayer };
}

function clearFixture() {
  for (const map of [
    state.rooms,
    state.gameInstances,
    state.socketRoomMap,
    state.pendingReconnectionList,
    state.pendingJoinRequests,
  ]) {
    for (const key of Object.keys(map)) {
      const value = map[key];
      if (value?.timeOutId) clearTimeout(value.timeOutId);
      delete map[key];
    }
  }
}

test("reconnect restores the player to the current round when game state has not advanced", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { game, room, io, makeSocket, oldPlayer } = createFixture();

  oldPlayer.hands = [
    { suit: "diamond", rank: "6", value: 6 },
    { suit: "club", rank: "8", value: 8 },
    { suit: "love", rank: "9", value: 9 },
  ];
  game.players[0].hands = oldPlayer.hands;

  handleDisconnect(io, makeSocket(oldPlayer.id));
  assert.deepEqual(
    room.players.map((player) => player.id),
    ["other-socket"]
  );
  assert.deepEqual(
    game.players.map((player) => player.id),
    ["other-socket"]
  );

  handleReconnection(io, makeSocket("new-socket"), oldPlayer.id);

  assert.deepEqual(
    room.players.map((player) => player.id),
    ["other-socket", "new-socket"]
  );
  assert.deepEqual(
    game.players.map((player) => player.id),
    ["other-socket", "new-socket"]
  );
  assert.equal(
    game.playersToReconnect.some((player) => player.id === "new-socket"),
    false
  );
});

test("reconnect queues for the next round after game state advanced and returned to the same values", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { game, room, io, makeSocket, oldPlayer } = createFixture();

  oldPlayer.hands = [
    { suit: "diamond", rank: "6", value: 6 },
    { suit: "club", rank: "8", value: 8 },
    { suit: "love", rank: "9", value: 9 },
  ];
  game.players[0].hands = oldPlayer.hands;

  handleDisconnect(io, makeSocket(oldPlayer.id));
  game.updateState({ message: "A round transition occurred" });
  game.updateState({ message: "" });
  handleReconnection(io, makeSocket("new-socket"), oldPlayer.id);

  assert.deepEqual(
    room.players.map((player) => player.id),
    ["other-socket", "new-socket"]
  );
  assert.deepEqual(
    game.players.map((player) => player.id),
    ["other-socket"]
  );
  assert.deepEqual(
    game.playersToReconnect.map((player) => player.id),
    ["new-socket"]
  );
});

test("repeated disconnect and reconnect events do not duplicate or discard the player", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { game, room, events, io, makeSocket, oldPlayer } = createFixture();

  const oldSocket = makeSocket(oldPlayer.id);
  handleDisconnect(io, oldSocket);
  const pendingBeforeDuplicateDisconnect =
    state.pendingReconnectionList[oldPlayer.id];
  handleDisconnect(io, oldSocket);
  assert.equal(
    state.pendingReconnectionList[oldPlayer.id],
    pendingBeforeDuplicateDisconnect
  );

  const newSocket = makeSocket("new-socket");
  handleReconnection(io, newSocket, oldPlayer.id);
  handleReconnection(io, newSocket, oldPlayer.id);

  assert.equal(
    room.players.filter((player) => player.id === newSocket.id).length,
    1
  );
  assert.equal(
    game.players.filter((player) => player.id === newSocket.id).length,
    1
  );
  assert.equal(
    game.playersToReconnect.filter((player) => player.id === newSocket.id)
      .length,
    0
  );
  assert.equal(state.pendingReconnectionList[oldPlayer.id], undefined);
  assert.equal(
    events.filter(
      (event) =>
        event.target === newSocket.id &&
        event.event === "reconnection_response" &&
        event.payload.status === "success"
    ).length,
    2
  );
});

test("reconnect repairs partial room membership without duplicating the player", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { game, room, io, makeSocket, oldPlayer } = createFixture();

  handleDisconnect(io, makeSocket(oldPlayer.id));
  room.players.push({ ...oldPlayer, id: "new-socket" });

  handleReconnection(io, makeSocket("new-socket"), oldPlayer.id);

  assert.equal(
    room.players.filter((player) => player.id === "new-socket").length,
    1
  );
  assert.equal(
    game.players.filter((player) => player.id === "new-socket").length,
    1
  );
  assert.equal(state.socketRoomMap["new-socket"], room.id);
  assert.equal(state.pendingReconnectionList[oldPlayer.id], undefined);
});

test("disconnecting a player queued for the next round removes them from the queue", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { game, room, io, makeSocket, oldPlayer } = createFixture();

  handleDisconnect(io, makeSocket(oldPlayer.id));
  game.updateState({ message: "A round transition occurred" });
  handleReconnection(io, makeSocket("new-socket"), oldPlayer.id);
  assert.deepEqual(
    game.playersToReconnect.map((player) => player.id),
    ["new-socket"]
  );

  handleDisconnect(io, makeSocket("new-socket"));

  assert.equal(
    room.players.some((player) => player.id === "new-socket"),
    false
  );
  assert.equal(
    game.playersToReconnect.some((player) => player.id === "new-socket"),
    false
  );
  assert.equal(
    state.pendingReconnectionList["new-socket"]?.player.id,
    "new-socket"
  );
});

test("disconnecting a player who played a card restores it when enough players remain", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { game, room, io, makeSocket, oldPlayer } = createFixture();
  const thirdPlayer = {
    id: "third-socket",
    name: "Dee",
    hands: [{ suit: "club", rank: "10", value: 10 }],
    score: 0,
  };
  const playedCard = { suit: "diamond", rank: "6", value: 6 };
  room.players.push(thirdPlayer);
  game.players.push(thirdPlayer);
  oldPlayer.hands = [];
  game.players[0].hands = oldPlayer.hands;
  game.currentPlays = [{ player: game.players[0], card: playedCard }];
  game.currentLeadCard = playedCard;

  handleDisconnect(io, makeSocket(oldPlayer.id));

  assert.deepEqual(game.currentPlays, []);
  assert.equal(game.currentLeadCard, null);
  assert.deepEqual(state.pendingReconnectionList[oldPlayer.id].player.hands, [
    playedCard,
  ]);
});

test("disconnecting a player who played restores a coherent round in a two-player room", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { game, io, makeSocket, oldPlayer } = createFixture();
  const playedCard = { suit: "diamond", rank: "6", value: 6 };
  oldPlayer.hands = [];
  game.players[0].hands = [];
  game.currentPlays = [{ player: game.players[0], card: playedCard }];
  game.currentLeadCard = playedCard;

  handleDisconnect(io, makeSocket(oldPlayer.id));

  assert.deepEqual(game.currentPlays, []);
  assert.equal(game.currentLeadCard, null);
  assert.deepEqual(state.pendingReconnectionList[oldPlayer.id].player.hands, [
    playedCard,
  ]);
});

test("disconnect during the delayed play animation cancels the play and restores the card", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { game, io, makeSocket, oldPlayer } = createFixture();
  const card = { suit: "diamond", rank: "6", value: 6 };
  oldPlayer.hands = [card];
  game.players[0].hands = [card];

  const result = game.playerPlayCard(oldPlayer.id, card, 0);
  assert.equal(result.error, "");
  handleDisconnect(io, makeSocket(oldPlayer.id));

  t.mock.timers.tick(300);

  assert.deepEqual(game.currentPlays, []);
  assert.deepEqual(state.pendingReconnectionList[oldPlayer.id].player.hands, [
    card,
  ]);
});

test("a queued reconnect is restored at the start of the next round", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { game, io, makeSocket, oldPlayer, otherPlayer } = createFixture();
  const thirdPlayer = { id: "third-socket", name: "Dee", hands: [], score: 0 };
  state.rooms["room-1"].players.push(thirdPlayer);
  game.players.push(thirdPlayer);
  handleDisconnect(io, makeSocket(oldPlayer.id));
  game.updateState({ message: "Round advanced" });
  handleReconnection(io, makeSocket("new-socket"), oldPlayer.id);
  assert.deepEqual(
    game.playersToReconnect.map((player) => player.id),
    ["new-socket"]
  );

  game.currentPlays = [
    { player: game.players[0], card: { suit: "spade", rank: "7", value: 7 } },
    { player: game.players[1], card: { suit: "spade", rank: "8", value: 8 } },
  ];
  game.currentLeadCard = game.currentPlays[0].card;
  game.finishRound();
  t.mock.timers.tick(1500);

  assert.deepEqual(
    game.players.map((player) => player.id),
    [otherPlayer.id, thirdPlayer.id, "new-socket"]
  );
  assert.deepEqual(game.playersToReconnect, []);
});

test("reconnect during a disconnect-triggered round resolution waits for next round", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { game, room, io, makeSocket, oldPlayer, otherPlayer } =
    createFixture();
  const thirdPlayer = { id: "third-socket", name: "Dee", hands: [], score: 0 };
  room.players.push(thirdPlayer);
  game.players.push(thirdPlayer);
  game.currentPlays = [
    { player: game.players[0], card: { suit: "spade", rank: "7", value: 7 } },
    { player: game.players[1], card: { suit: "spade", rank: "8", value: 8 } },
    { player: game.players[2], card: { suit: "spade", rank: "9", value: 9 } },
  ];
  game.currentLeadCard = game.currentPlays[0].card;

  handleDisconnect(io, makeSocket(oldPlayer.id));
  handleReconnection(io, makeSocket("new-socket"), oldPlayer.id);

  assert.deepEqual(
    game.players.map((player) => player.id),
    [otherPlayer.id, thirdPlayer.id]
  );
  assert.deepEqual(
    game.playersToReconnect.map((player) => player.id),
    ["new-socket"]
  );
});

test("deleting an empty room clears every reconnect timer for that room", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { room, io, makeSocket, oldPlayer, otherPlayer } = createFixture();
  handleDisconnect(io, makeSocket(oldPlayer.id));
  handleDisconnect(io, makeSocket(otherPlayer.id));

  assert.equal(state.rooms[room.id], undefined);
  assert.equal(state.gameInstances[room.id], undefined);
  assert.equal(state.pendingReconnectionList[oldPlayer.id], undefined);
  assert.equal(state.pendingReconnectionList[otherPlayer.id], undefined);
});

test("reconnect rejects a socket already assigned to another room without consuming pending data", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { room, io, events, makeSocket, oldPlayer } = createFixture();
  handleDisconnect(io, makeSocket(oldPlayer.id));
  state.rooms["room-2"] = {
    id: "room-2",
    name: "Other room",
    players: [],
    maxPlayers: 4,
    status: "playing",
    ownerId: "owner",
    messages: [],
  };
  const socket = makeSocket("already-elsewhere");
  state.socketRoomMap[socket.id] = "room-2";

  handleReconnection(io, socket, oldPlayer.id);

  assert.equal(state.socketRoomMap[socket.id], "room-2");
  assert.equal(
    room.players.some((player) => player.id === socket.id),
    false
  );
  assert.ok(state.pendingReconnectionList[oldPlayer.id]);
  assert.equal(events.at(-1).payload.status, "failed");
});

test("server rejects a client card that is not in the player's hand", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { game, oldPlayer } = createFixture();
  const forgedCard = { suit: "heart", rank: "K", value: 13 };
  const result = game.playerPlayCard(oldPlayer.id, forgedCard, 0);

  assert.notEqual(result.error, "");
  assert.deepEqual(game.currentPlays, []);
  t.mock.timers.tick(300);
  assert.deepEqual(game.currentPlays, []);
});

test("reconnection data expires after 45 seconds", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { io, makeSocket, oldPlayer } = createFixture();

  handleDisconnect(io, makeSocket(oldPlayer.id));
  assert.ok(state.pendingReconnectionList[oldPlayer.id]);

  t.mock.timers.tick(44_999);
  assert.ok(state.pendingReconnectionList[oldPlayer.id]);

  t.mock.timers.tick(1);
  assert.equal(state.pendingReconnectionList[oldPlayer.id], undefined);
});

test("missing room clears stale reconnect data without throwing", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { room, io, events, makeSocket, oldPlayer } = createFixture();

  handleDisconnect(io, makeSocket(oldPlayer.id));
  delete state.rooms[room.id];

  assert.doesNotThrow(() =>
    handleReconnection(io, makeSocket("new-socket"), oldPlayer.id)
  );
  assert.equal(state.pendingReconnectionList[oldPlayer.id], undefined);
  assert.equal(events.at(-1).payload.message, "Room no longer exists");
});

test("missing game clears stale reconnect data without throwing", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { room, io, events, makeSocket, oldPlayer } = createFixture();

  handleDisconnect(io, makeSocket(oldPlayer.id));
  delete state.gameInstances[room.id];

  assert.doesNotThrow(() =>
    handleReconnection(io, makeSocket("new-socket"), oldPlayer.id)
  );
  assert.equal(state.pendingReconnectionList[oldPlayer.id], undefined);
  assert.equal(events.at(-1).payload.message, "Game no longer exists");
});

test("full room rejects reconnect without losing the pending retry window", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { room, io, events, makeSocket, oldPlayer } = createFixture();
  room.maxPlayers = 2;

  handleDisconnect(io, makeSocket(oldPlayer.id));
  room.players.push({
    id: "replacement-socket",
    name: "Cy",
    hands: [],
    score: 0,
  });

  assert.doesNotThrow(() =>
    handleReconnection(io, makeSocket("new-socket"), oldPlayer.id)
  );
  assert.ok(state.pendingReconnectionList[oldPlayer.id]);
  assert.equal(
    room.players.some((player) => player.id === "new-socket"),
    false
  );
  assert.equal(events.at(-1).payload.message, "Room is full");
});

test("authenticated reconnect requires the same Firebase account", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(clearFixture);
  const { room, io, events, makeSocket, oldPlayer } = createFixture();
  oldPlayer.userId = "account-1";
  handleDisconnect(io, makeSocket(oldPlayer.id));
  const reconnectingSocket = makeSocket("new-socket");
  reconnectingSocket.data.userId = "account-2";

  handleReconnection(io, reconnectingSocket, oldPlayer.id);

  assert.equal(
    room.players.some((player) => player.id === "new-socket"),
    false
  );
  assert.ok(state.pendingReconnectionList[oldPlayer.id]);
  assert.equal(events.at(-1).payload.status, "failed");
});
