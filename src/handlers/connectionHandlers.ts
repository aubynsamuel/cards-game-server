import { Server, Socket } from "socket.io";
import * as state from "../state";
import { Player } from "../types/GameTypes";
import { PlayerStatus, ReconnectionData } from "../types/ServerTypes";

function sendReconnectionResponse(
  socket: Socket,
  status: "success" | "failed",
  message: string
): void {
  socket.emit("reconnection_response", { status, message });
}

function clearPendingReconnection(savedId: string): void {
  const pending = state.pendingReconnectionList[savedId];
  if (!pending) return;

  clearTimeout(pending.timeOutId);
  delete state.pendingReconnectionList[savedId];
}

function savePendingReconnection(
  savedId: string,
  player: Player,
  roomId: string,
  gameRevision: number
): void {
  clearPendingReconnection(savedId);

  const pending = {
    player,
    roomId,
    timeOutId: undefined as unknown as NodeJS.Timeout,
    gameRevision,
  } satisfies ReconnectionData;
  pending.timeOutId = setTimeout(() => {
    if (state.pendingReconnectionList[savedId] === pending) {
      delete state.pendingReconnectionList[savedId];
    }
  }, state.DISCONNECT_TIMEOUT_MS);

  state.pendingReconnectionList[savedId] = pending;
}

function cleanPendingJoinRequests(socketId: string): void {
  Object.keys(state.pendingJoinRequests).forEach((requestId) => {
    if (state.pendingJoinRequests[requestId].userId === socketId) {
      clearTimeout(state.pendingJoinRequests[requestId].timeoutId);
      delete state.pendingJoinRequests[requestId];
    }
  });
}

function clearPendingReconnectionsForRoom(roomId: string): void {
  Object.entries(state.pendingReconnectionList).forEach(
    ([savedId, pending]) => {
      if (pending.roomId === roomId) clearPendingReconnection(savedId);
    }
  );
}

export function handleDisconnect(
  io: Server,
  socket: Socket,
  isIntentional: boolean = false
): void {
  const roomId = state.socketRoomMap[socket.id];
  const room = roomId ? state.rooms[roomId] : undefined;

  if (!roomId || !room) {
    delete state.socketRoomMap[socket.id];
    cleanPendingJoinRequests(socket.id);
    return;
  }

  const playerIndex = room.players.findIndex(
    (player) => player.id === socket.id
  );
  if (playerIndex === -1) {
    delete state.socketRoomMap[socket.id];
    cleanPendingJoinRequests(socket.id);
    return;
  }

  const [leavingPlayer] = room.players.splice(playerIndex, 1);
  delete state.socketRoomMap[socket.id];

  const game = state.gameInstances[roomId];
  if (game) {
    game.cancelPendingPlay(socket.id);
    const revisionBeforeDisconnect = game.getStateRevision();
    const gamePlayerIndex = game.players.findIndex(
      (player) => player.id === socket.id
    );
    const queuedPlayerIndex = game.playersToReconnect.findIndex(
      (player) => player.id === socket.id
    );
    let reconnectPlayer: Player | undefined;

    if (gamePlayerIndex !== -1) {
      reconnectPlayer = game.players[gamePlayerIndex];

      if (game.currentControl?.id === socket.id && game.players.length > 1) {
        game.currentControl =
          game.players[(gamePlayerIndex + 1) % game.players.length];
      }

      if (
        game.currentLeadCard &&
        game.currentPlays[0]?.player.id === socket.id
      ) {
        game.currentLeadCard =
          game.currentPlays.length > 1 ? game.currentPlays[1].card : null;
      }

      const cardPlayed = game.currentPlays.find(
        (play) => play.player.id === socket.id
      )?.card;
      if (cardPlayed) {
        reconnectPlayer.hands.push(cardPlayed);
        game.currentPlays = game.currentPlays.filter(
          (play) => play.player.id !== socket.id
        );
      }

      game.players.splice(gamePlayerIndex, 1);
    } else if (queuedPlayerIndex !== -1) {
      [reconnectPlayer] = game.playersToReconnect.splice(queuedPlayerIndex, 1);
    } else if (room.status === "playing" && !game.gameOver) {
      // Keep a room player recoverable if room and game membership had drifted.
      reconnectPlayer = leavingPlayer;
    }

    if (room.status === "playing" && !game.gameOver && reconnectPlayer) {
      let roundResolved = false;
      if (
        game.currentPlays.length === room.players.length &&
        game.currentPlays.length >= 2
      ) {
        game.finishRound();
        roundResolved = true;
      }

      const revision = roundResolved
        ? revisionBeforeDisconnect
        : game.markStateChanged();
      savePendingReconnection(socket.id, reconnectPlayer, roomId, revision);
    } else {
      clearPendingReconnection(socket.id);
    }

    io.to(roomId).emit("player_left", {
      userId: socket.id,
      playerName: leavingPlayer?.name || "User",
      updatedPlayers: game.players,
      isIntentional,
    });
    io.to(roomId).emit("game_state_update", game.getState());
  } else {
    clearPendingReconnection(socket.id);
    io.to(roomId).emit("player_left", {
      userId: socket.id,
      playerName: leavingPlayer?.name || "User",
      updatedPlayers: room.players,
      isIntentional,
    });
  }

  if (room.players.length === 0) {
    clearPendingReconnectionsForRoom(roomId);
    delete state.rooms[roomId];
    if (state.gameInstances[roomId]) {
      delete state.gameInstances[roomId];
    }
  } else if (room.ownerId === socket.id) {
    room.ownerId = room.players[0].id;
    const roomOwnerIndex = room.players.findIndex(
      (player) => player.id === room.ownerId
    );
    if (roomOwnerIndex !== -1) {
      room.players[roomOwnerIndex].status = PlayerStatus.READY;
    }

    io.to(roomId).emit("owner_changed", {
      newOwnerId: room.ownerId,
      updatedPlayers: room.players,
    });
  }

  state.broadcastLobbyUpdate(io);
  cleanPendingJoinRequests(socket.id);
}

export function handleReconnection(
  io: Server,
  socket: Socket,
  savedId: string
): void {
  if (typeof savedId !== "string" || savedId.length === 0) {
    sendReconnectionResponse(socket, "failed", "Invalid reconnection data");
    return;
  }

  const pending = state.pendingReconnectionList[savedId];
  if (!pending) {
    const roomId = state.socketRoomMap[socket.id];
    const room = roomId ? state.rooms[roomId] : undefined;
    const game = roomId ? state.gameInstances[roomId] : undefined;
    const alreadyInGame = game?.players.some(
      (player) => player.id === socket.id
    );
    const queuedForNextRound = game?.playersToReconnect.some(
      (player) => player.id === socket.id
    );

    if (
      room &&
      game &&
      room.players.some((player) => player.id === socket.id) &&
      (alreadyInGame || queuedForNextRound)
    ) {
      socket.join(room.id);
      io.to(room.id).emit("game_state_update", game.getState());
      sendReconnectionResponse(
        socket,
        "success",
        queuedForNextRound
          ? "Reconnected Waiting for next round"
          : "Reconnected"
      );
      return;
    }

    sendReconnectionResponse(socket, "failed", "Failed to reconnect");
    return;
  }

  if (pending.player.userId && pending.player.userId !== socket.data.userId) {
    sendReconnectionResponse(
      socket,
      "failed",
      "Authenticated account does not match the disconnected player"
    );
    return;
  }

  const room = state.rooms[pending.roomId];
  const game = state.gameInstances[pending.roomId];
  if (!room) {
    clearPendingReconnection(savedId);
    sendReconnectionResponse(socket, "failed", "Room no longer exists");
    return;
  }
  if (!game || room.status !== "playing" || game.gameOver) {
    clearPendingReconnection(savedId);
    sendReconnectionResponse(socket, "failed", "Game no longer exists");
    return;
  }

  const assignedRoomId = state.socketRoomMap[socket.id];
  if (assignedRoomId && assignedRoomId !== pending.roomId) {
    sendReconnectionResponse(socket, "failed", "Already in another room");
    return;
  }

  const alreadyInRoom = room.players.some((player) => player.id === socket.id);
  const alreadyInGame = game.players.some((player) => player.id === socket.id);
  const alreadyQueued = game.playersToReconnect.some(
    (player) => player.id === socket.id
  );

  if (alreadyInRoom || alreadyInGame || alreadyQueued) {
    if (!alreadyInRoom && room.players.length >= room.maxPlayers) {
      sendReconnectionResponse(socket, "failed", "Room is full");
      return;
    }

    const canRestoreCurrentRound =
      game.getStateRevision() === pending.gameRevision;
    const willBeQueued = alreadyInGame
      ? false
      : alreadyQueued || !canRestoreCurrentRound;
    const existingPlayer = room.players.find(
      (player) => player.id === socket.id
    ) ??
      game.players.find((player) => player.id === socket.id) ??
      game.playersToReconnect.find((player) => player.id === socket.id) ?? {
        ...pending.player,
        id: socket.id,
      };
    let membershipChanged = false;

    if (!alreadyInRoom) {
      room.players.push(existingPlayer);
      membershipChanged = true;
    }
    if (alreadyInGame && alreadyQueued) {
      game.playersToReconnect = game.playersToReconnect.filter(
        (player) => player.id !== socket.id
      );
      membershipChanged = true;
    } else if (!alreadyInGame && !alreadyQueued) {
      if (canRestoreCurrentRound) {
        game.players.push(existingPlayer);
      } else {
        game.playersToReconnect.push(existingPlayer);
      }
      membershipChanged = true;
    }

    state.socketRoomMap[socket.id] = room.id;
    socket.join(room.id);
    if (membershipChanged) game.markStateChanged();
    clearPendingReconnection(savedId);
    io.to(room.id).emit("game_state_update", game.getState());
    state.broadcastLobbyUpdate(io);
    sendReconnectionResponse(
      socket,
      "success",
      willBeQueued ? "Reconnected Waiting for next round" : "Reconnected"
    );
    return;
  }

  if (room.players.length >= room.maxPlayers) {
    sendReconnectionResponse(socket, "failed", "Room is full");
    return;
  }

  const player: Player = { ...pending.player, id: socket.id };
  const canRestoreCurrentRound =
    game.getStateRevision() === pending.gameRevision;

  room.players.push(player);
  state.socketRoomMap[socket.id] = room.id;
  socket.join(room.id);

  if (canRestoreCurrentRound) {
    game.players.push(player);
  } else {
    game.playersToReconnect.push(player);
  }
  game.markStateChanged();

  clearPendingReconnection(savedId);
  io.to(room.id).emit("game_state_update", game.getState());
  state.broadcastLobbyUpdate(io);
  sendReconnectionResponse(
    socket,
    "success",
    canRestoreCurrentRound
      ? "Reconnected"
      : "Reconnected Waiting for next round"
  );
  socket.to(room.id).emit("player_reconnected", {
    message: `${player.name} has reconnected`,
  });
}
