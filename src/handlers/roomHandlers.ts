import { Server, Socket } from "socket.io";
import * as state from "../state";
import {
  CreateRoomPayload,
  JoinRoomPayload,
  LeaveRoomPayload,
  Message,
  PlayerStatus,
  Room,
} from "../types/ServerTypes";
import { Player } from "../types/GameTypes";
import { handleDisconnect } from "./connectionHandlers";

const MAX_MESSAGE_LENGTH = 500;
const MAX_ROOM_NAME_LENGTH = 40;
const MAX_PLAYER_NAME_LENGTH = 24;

function isRoomMember(socket: Socket, room: Room): boolean {
  return (
    state.socketRoomMap[socket.id] === room.id &&
    room.players.some((player) => player.id === socket.id)
  );
}

export function updatePlayerStatus(
  io: Server,
  socket: Socket,
  roomId: string,
  playerId: string,
  newStatus: PlayerStatus,
  forceUpdate: boolean = false
): boolean {
  const room = state.rooms[roomId];
  if (!room) {
    socket.emit("status_error", { message: "Room not found." });
    return false;
  }

  const playerIndex = room.players.findIndex((p) => p.id === playerId);
  if (playerIndex === -1) {
    socket.emit("status_error", { message: "Player not found in room." });
    return false;
  }

  // Check if room owner is trying to change status away from READY
  if (
    playerId === room.ownerId &&
    newStatus !== PlayerStatus.READY &&
    newStatus !== PlayerStatus.IN_GAME &&
    !forceUpdate
  ) {
    socket.emit("status_error", { message: "Room owner is always ready." });
    return false;
  }

  room.players[playerIndex].status = newStatus;

  // Notify all players in the room about status change
  io.to(roomId).emit("player_status_changed", {
    userId: playerId,
    playerName: room.players[playerIndex].name,
    newStatus,
    updatedPlayers: room.players,
  });

  return true;
}

export function createRoom(
  io: Server,
  socket: Socket,
  { playerName, roomName }: CreateRoomPayload
) {
  if (
    typeof playerName !== "string" ||
    playerName.trim().length === 0 ||
    playerName.trim().length > MAX_PLAYER_NAME_LENGTH ||
    (roomName !== undefined &&
      (typeof roomName !== "string" ||
        roomName.trim().length === 0 ||
        roomName.trim().length > MAX_ROOM_NAME_LENGTH))
  ) {
    socket.emit("create_error", { message: "Invalid room or player name." });
    return;
  }

  const safePlayerName = playerName.trim();
  const safeRoomName = roomName?.trim();

  if (state.socketRoomMap[socket.id]) {
    socket.emit("create_error", { message: "You are already in a room." });
    return;
  }

  const roomId = `room_${Date.now()}_${Math.random()
    .toString(36)
    .substring(2, 7)}`;

  const newPlayer: Player = {
    id: socket.id,
    userId: socket.data.userId,
    name: safePlayerName || `Player_${socket.id.substring(0, 4)}`,
    hands: [],
    score: 0,
    status: PlayerStatus.READY, // Owner is automatically ready
  };

  const newRoom: Room = {
    id: roomId,
    name: safeRoomName || `${safePlayerName}'s Game`,
    players: [newPlayer],
    maxPlayers: 4,
    status: "waiting",
    ownerId: socket.id,
    messages: [],
  };

  state.rooms[roomId] = newRoom;
  socket.join(roomId);
  state.socketRoomMap[socket.id] = roomId;

  socket.emit("room_created", { roomId: roomId, room: state.rooms[roomId] });
  state.broadcastLobbyUpdate(io);
}

export function sendMessage(
  io: Server,
  socket: Socket,
  { roomId, message }: { roomId: string; message: Pick<Message, "text"> }
) {
  const room = typeof roomId === "string" ? state.rooms[roomId] : undefined;
  const player = room?.players.find((candidate) => candidate.id === socket.id);
  if (!room || !player || !isRoomMember(socket, room)) {
    socket.emit("message_error", { message: "You are not in this room." });
    return;
  }

  if (
    !message ||
    typeof message.text !== "string" ||
    message.text.trim().length === 0 ||
    message.text.length > MAX_MESSAGE_LENGTH
  ) {
    socket.emit("message_error", { message: "Invalid message." });
    return;
  }

  const safeMessage: Message = {
    text: message.text.trim(),
    senderName: player.name,
    senderId: player.id,
    timestamp: new Date().toISOString(),
  };
  room.messages.push(safeMessage);
  if (room.messages.length > 100)
    room.messages.splice(0, room.messages.length - 100);
  io.to(roomId).emit("message_received", { message: safeMessage });
}

export function requestJoinRoom(
  io: Server,
  socket: Socket,
  { roomId, playerName }: JoinRoomPayload
) {
  if (
    typeof roomId !== "string" ||
    typeof playerName !== "string" ||
    playerName.trim().length === 0 ||
    playerName.trim().length > MAX_PLAYER_NAME_LENGTH
  ) {
    socket.emit("join_error", { message: "Invalid room or player name." });
    return;
  }

  if (state.socketRoomMap[socket.id]) {
    socket.emit("join_error", { message: "You are already in a room." });
    return;
  }

  const room = state.rooms[roomId];
  if (!room) {
    socket.emit("join_error", { message: "Room not found" });
    return;
  }

  if (room.status !== "waiting" || room.players.length >= room.maxPlayers) {
    socket.emit("join_error", { message: "Room not available or full" });
    return;
  }

  const requestId = `req_${Date.now()}_${Math.random()
    .toString(36)
    .substring(2, 7)}`;

  io.to(room.ownerId).emit("join_request", {
    requestId,
    userId: socket.id,
    playerName: playerName.trim() || `Player_${socket.id.substring(0, 4)}`,
  });

  const timeoutId = setTimeout(() => {
    if (state.pendingJoinRequests[requestId]) {
      socket.emit("join_request_response", {
        accepted: false,
        requestId,
        message: `Request to join ${room.name} timed out`,
      });
      delete state.pendingJoinRequests[requestId];
    }
  }, 5000);

  state.pendingJoinRequests[requestId] = {
    requestId,
    playerName: playerName.trim() || `Player_${socket.id.substring(0, 4)}`,
    roomId,
    userId: socket.id,
    requesterSocketId: socket.id,
    authenticatedUserId: socket.data.userId,
    timeoutId,
  };
}

export function respondToJoinRequest(
  io: Server,
  socket: Socket,
  { requestId, accepted }: { requestId: string; accepted: boolean }
) {
  const request = state.pendingJoinRequests[requestId];

  if (!request) {
    socket.emit("response_error", {
      message: "Join request not found or expired",
    });
    return;
  }

  const room = state.rooms[request.roomId];

  if (room && room.ownerId === socket.id && isRoomMember(socket, room)) {
    clearTimeout(request.timeoutId);

    if (typeof accepted !== "boolean") {
      socket.emit("response_error", { message: "Invalid join response." });
      delete state.pendingJoinRequests[requestId];
      return;
    }

    const userSocket = io.sockets.sockets.get(request.requesterSocketId);
    if (!userSocket) {
      socket.emit("response_error", {
        message: "Requesting user disconnected",
      });
      delete state.pendingJoinRequests[requestId];
      return;
    }

    if (accepted) {
      const joinFailure =
        room.status !== "waiting"
          ? "Room is no longer accepting players"
          : room.players.length >= room.maxPlayers
          ? "Room is full"
          : state.socketRoomMap[request.requesterSocketId]
          ? "Player is already in a room"
          : undefined;

      if (joinFailure) {
        userSocket.emit("join_request_response", {
          accepted: false,
          requestId,
          message: joinFailure,
        });
        delete state.pendingJoinRequests[requestId];
        return;
      }

      const joiningPlayer: Player = {
        id: request.requesterSocketId,
        userId: request.authenticatedUserId,
        name: request.playerName,
        hands: [],
        score: 0,
        status: PlayerStatus.NOT_READY,
      };

      room.players.push(joiningPlayer);
      userSocket.join(request.roomId);
      state.socketRoomMap[request.requesterSocketId] = request.roomId;

      userSocket.emit("room_created", {
        roomId: request.roomId,
        room: room,
      });

      io.to(request.roomId).emit("player_joined", {
        userId: request.userId,
        playerName: joiningPlayer.name,
        updatedPlayers: room.players,
      });

      userSocket.emit("join_request_response", {
        accepted: true,
        requestId,
        message: "Request accepted",
        roomId: request.roomId,
        roomData: room,
      });

      state.broadcastLobbyUpdate(io);
    } else {
      userSocket.emit("join_request_response", {
        accepted: false,
        requestId,
        message: `Request to join ${room.name} declined`,
      });
    }

    delete state.pendingJoinRequests[requestId];
  } else {
    socket.emit("response_error", {
      message: "Only the room owner can accept or reject join requests",
    });
  }
}

export function kickPlayer(
  io: Server,
  socket: Socket,
  { playerToKickId }: { playerToKickId: string }
) {
  const playerToKickSocket = io.sockets.sockets.get(playerToKickId);
  const roomId = state.socketRoomMap[socket.id];
  const room = state.rooms[roomId];

  if (
    !playerToKickSocket ||
    !room ||
    room.ownerId !== socket.id ||
    !isRoomMember(socket, room) ||
    state.socketRoomMap[playerToKickId] !== roomId ||
    !room.players.some((player) => player.id === playerToKickId) ||
    playerToKickId === socket.id
  ) {
    socket.emit("kick_error", { message: "You cannot kick that player." });
    return;
  }

  handleDisconnect(io, playerToKickSocket, true);
  io.to(playerToKickId).emit("player_kicked", {
    message: `You have been kicked from the room`,
  });
}

export function leaveRoom(
  io: Server,
  socket: Socket,
  { roomId }: LeaveRoomPayload
) {
  if (state.socketRoomMap[socket.id] === roomId && state.rooms[roomId]) {
    handleDisconnect(io, socket, true);
  } else {
    socket.emit("leave_error", { message: "Not in the specified room." });
  }
}

export function updatePlayerStatusHandler(
  io: Server,
  socket: Socket,
  { roomId, status }: { roomId: string; status: PlayerStatus }
) {
  if (state.socketRoomMap[socket.id] !== roomId) {
    socket.emit("status_error", { message: "Not in the specified room." });
    return;
  }
  const room = state.rooms[roomId];
  if (
    !room ||
    !isRoomMember(socket, room) ||
    room.status !== "waiting" ||
    (status !== PlayerStatus.READY && status !== PlayerStatus.NOT_READY)
  ) {
    socket.emit("status_error", {
      message: "Status can only be changed to ready or not ready in the lobby.",
    });
    return;
  }
  updatePlayerStatus(io, socket, roomId, socket.id, status);
}

export function getRoom(
  io: Server,
  socket: Socket,
  { roomId }: { roomId: string }
) {
  const room = typeof roomId === "string" ? state.rooms[roomId] : undefined;
  socket.emit("get_room_response", {
    room: room && isRoomMember(socket, room) ? room : null,
  });
}
