import { createHmac, randomUUID } from "crypto";
import type { Server, Socket } from "socket.io";
import prisma from "../../database/prismaClient/prisma";
import { verifyAccessToken } from "../../utils/auth/token.util";

type VoiceUser = {
  id: string;
  name: string;
  designation: string;
};

type VoiceCall = {
  id: string;
  callerId: string;
  recipientId: string;
  callerSocketId: string;
  recipientSocketId?: string;
  caller: VoiceUser;
  recipient: VoiceUser;
  timer: ReturnType<typeof setTimeout>;
  createdAt: number;
};

type VoiceSocket = Socket & {
  data: {
    voiceUserId?: string;
    voiceUser?: VoiceUser;
    [key: string]: unknown;
  };
};

const calls = new Map<string, VoiceCall>();
const activeCallByUser = new Map<string, string>();
const startingCallByUser = new Set<string>();

const userRoom = (userId: string) => `voice:user:${userId}`;

function ack(callback: unknown, payload: Record<string, unknown>) {
  if (typeof callback === "function") {
    (callback as (value: Record<string, unknown>) => void)(payload);
  }
}

async function getAuthenticatedUser(socket: VoiceSocket): Promise<VoiceUser | null> {
  if (socket.data.voiceUserId && socket.data.voiceUser) return socket.data.voiceUser;

  const token = socket.handshake.auth?.accessToken;
  if (typeof token !== "string" || !token) return null;

  try {
    const payload = verifyAccessToken(token);
    const id = String(payload.userId);
    if (!/^\d+$/.test(id)) return null;

    const user = await prisma.user.findUnique({
      where: { id: Number(id) },
      select: { id: true, name: true, designation: true, isActive: true },
    });

    if (!user || !user.isActive) return null;

    const identity: VoiceUser = {
      id: String(user.id),
      name: user.name,
      designation: user.designation || "Employee",
    };

    socket.data.voiceUserId = identity.id;
    socket.data.voiceUser = identity;
    await socket.join(userRoom(identity.id));
    return identity;
  } catch {
    return null;
  }
}

function getIceServers(userId: string) {
  const servers: Array<Record<string, unknown>> = [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  ];

  const turnUrl = process.env.TURN_SERVER_URL;
  const turnSecret = process.env.TURN_SHARED_SECRET;

  if (turnUrl && turnSecret) {
    const ttl = Math.max(300, Number(process.env.TURN_CREDENTIAL_TTL_SECONDS) || 3600);
    const username = `${Math.floor(Date.now() / 1000) + ttl}:${userId}`;
    const credential = createHmac("sha1", turnSecret)
      .update(username)
      .digest("base64");

    servers.push({
      urls: turnUrl.split(",").map((url) => url.trim()).filter(Boolean),
      username,
      credential,
    });
  }

  return servers;
}

function finishCall(io: Server, callId: string, reason: string, notify = true) {
  const call = calls.get(callId);
  if (!call) return;

  clearTimeout(call.timer);
  calls.delete(callId);
  activeCallByUser.delete(call.callerId);
  activeCallByUser.delete(call.recipientId);

  if (notify) {
    io.to(userRoom(call.callerId)).emit("voice:call:ended", { callId, reason });
    io.to(userRoom(call.recipientId)).emit("voice:call:ended", { callId, reason });
  }
}

export function registerVoiceCallHandlers(socket: VoiceSocket, io: Server) {
  let identityPromise: Promise<VoiceUser | null> | null = null;
  const identity = () => {
    identityPromise ??= getAuthenticatedUser(socket);
    return identityPromise;
  };

  socket.on("voice:register", async (callback: unknown) => {
    const user = await identity();
    ack(callback, user ? { success: true, user } : { success: false, message: "Authentication required" });
  });

  socket.on("voice:config", async (callback: unknown) => {
    const user = await identity();
    if (!user) return ack(callback, { success: false, message: "Authentication required" });
    ack(callback, { success: true, iceServers: getIceServers(user.id) });
  });

  socket.on("voice:call:start", async (payload: { toUserId?: string | number }, callback: unknown) => {
    const caller = await identity();
    if (!caller) return ack(callback, { success: false, message: "Authentication required" });

    const recipientId = String(payload?.toUserId ?? "");
    if (!/^\d+$/.test(recipientId) || recipientId === caller.id) {
      return ack(callback, { success: false, message: "Invalid recipient" });
    }

    if (
      activeCallByUser.has(caller.id) ||
      activeCallByUser.has(recipientId) ||
      startingCallByUser.has(caller.id) ||
      startingCallByUser.has(recipientId)
    ) {
      return ack(callback, { success: false, message: "You or this employee are already starting or in a call" });
    }

    // Reserve both identities while database and presence checks are in flight.
    startingCallByUser.add(caller.id);
    startingCallByUser.add(recipientId);

    try {
      const recipient = await prisma.user.findUnique({
        where: { id: Number(recipientId) },
        select: { id: true, name: true, designation: true, isActive: true },
      });

      if (!recipient || !recipient.isActive) {
        return ack(callback, { success: false, message: "Employee is unavailable" });
      }

      const recipientSockets = await io.in(userRoom(recipientId)).fetchSockets();
      if (recipientSockets.length === 0) {
        return ack(callback, { success: false, message: "Employee is offline" });
      }

      const callId = randomUUID();
      const recipientIdentity: VoiceUser = {
        id: String(recipient.id),
        name: recipient.name,
        designation: recipient.designation || "Employee",
      };

      const timer = setTimeout(() => finishCall(io, callId, "no-answer"), 30_000);
      const call: VoiceCall = {
        id: callId,
        callerId: caller.id,
        recipientId,
        callerSocketId: socket.id,
        caller,
        recipient: recipientIdentity,
        timer,
        createdAt: Date.now(),
      };

      calls.set(callId, call);
      activeCallByUser.set(caller.id, callId);
      activeCallByUser.set(recipientId, callId);

      io.to(userRoom(recipientId)).emit("voice:call:incoming", {
        callId,
        caller,
        createdAt: call.createdAt,
      });

      ack(callback, { success: true, callId, recipient: recipientIdentity });
    } catch (error) {
      console.error("[Voice] Could not start call:", error);
      ack(callback, { success: false, message: "Could not start the call" });
    } finally {
      startingCallByUser.delete(caller.id);
      startingCallByUser.delete(recipientId);
    }
  });

  socket.on("voice:call:accept", async (payload: { callId?: string }, callback: unknown) => {
    const user = await identity();
    if (!user) return ack(callback, { success: false, message: "Authentication required" });

    const call = calls.get(String(payload?.callId ?? ""));
    if (!call || call.recipientId !== user.id) {
      return ack(callback, { success: false, message: "Call is no longer available" });
    }

    if (call.recipientSocketId && call.recipientSocketId !== socket.id) {
      return ack(callback, { success: false, message: "This call was already answered on another device" });
    }
    call.recipientSocketId = socket.id;
    clearTimeout(call.timer);
    io.to(userRoom(call.callerId)).emit("voice:call:accepted", {
      callId: call.id,
      participant: user,
    });
    ack(callback, { success: true });
  });

  socket.on("voice:call:decline", async (payload: { callId?: string }, callback: unknown) => {
    const user = await identity();
    if (!user) return ack(callback, { success: false, message: "Authentication required" });

    const call = calls.get(String(payload?.callId ?? ""));
    if (!call || (call.callerId !== user.id && call.recipientId !== user.id)) {
      return ack(callback, { success: false, message: "Call not found" });
    }

    io.to(userRoom(call.callerId)).emit("voice:call:declined", {
      callId: call.id,
      byUserId: user.id,
    });
    finishCall(io, call.id, "declined", false);
    ack(callback, { success: true });
  });

  socket.on("voice:call:signal", async (payload: {
    callId?: string;
    toUserId?: string | number;
    signal?: { type?: string; sdp?: string; candidate?: unknown };
  }, callback: unknown) => {
    const user = await identity();
    if (!user) return ack(callback, { success: false, message: "Authentication required" });

    const call = calls.get(String(payload?.callId ?? ""));
    const toUserId = String(payload?.toUserId ?? "");
    if (
      !call ||
      (call.callerId !== user.id && call.recipientId !== user.id) ||
      (user.id === call.callerId && socket.id !== call.callerSocketId) ||
      (user.id === call.recipientId && call.recipientSocketId !== socket.id) ||
      (toUserId !== call.callerId && toUserId !== call.recipientId) ||
      toUserId === user.id ||
      !payload?.signal ||
      JSON.stringify(payload.signal).length > 65_536
    ) {
      return ack(callback, { success: false, message: "Invalid call signal" });
    }

    io.to(userRoom(toUserId)).emit("voice:call:signal", {
      callId: call.id,
      fromUserId: user.id,
      signal: payload.signal,
    });
    ack(callback, { success: true });
  });

  socket.on("voice:call:end", async (payload: { callId?: string }, callback: unknown) => {
    const user = await identity();
    if (!user) return ack(callback, { success: false, message: "Authentication required" });

    const call = calls.get(String(payload?.callId ?? ""));
    if (!call || (call.callerId !== user.id && call.recipientId !== user.id)) {
      return ack(callback, { success: false, message: "Call not found" });
    }

    finishCall(io, call.id, "ended");
    ack(callback, { success: true });
  });

  socket.on("disconnect", () => {
    // Do not perform a database lookup for sockets that never enabled voice calling.
    const userId = socket.data.voiceUserId;
    if (!userId) return;

    const callId = activeCallByUser.get(userId);
    if (!callId) return;
    const call = calls.get(callId);
    if (call && (call.callerSocketId === socket.id || call.recipientSocketId === socket.id)) {
      finishCall(io, callId, "disconnected");
    }
  });
}
