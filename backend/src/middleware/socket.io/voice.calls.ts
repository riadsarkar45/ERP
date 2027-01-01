import { createHmac, randomUUID } from "crypto";
import type { Server, Socket } from "socket.io";
import prisma from "../../database/prismaClient/prisma";
import { verifyAccessToken } from "../../utils/auth/token.util";

type VoiceUser = { id: string; name: string; designation: string };
type Participant = {
  user: VoiceUser;
  status: "invited" | "joined" | "declined" | "left";
  socketId?: string;
  invitedAt: number;
  joinedAt?: number;
};
type VoiceCall = {
  id: string;
  hostId: string;
  participants: Map<string, Participant>;
  createdAt: number;
  timer: ReturnType<typeof setTimeout>;
};
type VoiceSocket = Socket & {
  data: { voiceUserId?: string; voiceUser?: VoiceUser; [key: string]: unknown };
};

const calls = new Map<string, VoiceCall>();
const activeCallByUser = new Map<string, string>();
const startingCallByUser = new Set<string>();
const userRoom = (id: string) => `voice:user:${id}`;
const MAX_PARTICIPANTS = 8; // Includes the host. Mesh WebRTC is intentionally capped.

function respond(callback: unknown, value: Record<string, unknown>) {
  if (typeof callback === "function") (callback as (v: Record<string, unknown>) => void)(value);
}
function snapshot(call: VoiceCall) {
  return {
    callId: call.id,
    hostId: call.hostId,
    createdAt: call.createdAt,
    participants: [...call.participants.values()].map((p) => ({
      ...p.user, status: p.status, joinedAt: p.joinedAt,
    })),
  };
}
async function authenticate(socket: VoiceSocket): Promise<VoiceUser | null> {
  if (socket.data.voiceUserId && socket.data.voiceUser) return socket.data.voiceUser;
  const token = socket.handshake.auth?.accessToken;
  if (typeof token !== "string" || !token) return null;
  try {
    const payload = verifyAccessToken(token);
    const id = String(payload.userId ?? "");
    if (!/^\d+$/.test(id)) return null;
    const user = await prisma.user.findUnique({
      where: { id: Number(id) },
      select: { id: true, name: true, designation: true, isActive: true },
    });
    if (!user || !user.isActive) return null;
    const identity = { id: String(user.id), name: user.name, designation: user.designation || "Employee" };
    socket.data.voiceUserId = identity.id;
    socket.data.voiceUser = identity;
    await socket.join(userRoom(identity.id));
    return identity;
  } catch {
    return null;
  }
}
function iceServers(userId: string) {
  const result: Array<Record<string, unknown>> = [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  ];
  const urls = process.env.TURN_SERVER_URL;
  const secret = process.env.TURN_SHARED_SECRET;
  if (urls && secret) {
    const ttl = Math.max(300, Number(process.env.TURN_CREDENTIAL_TTL_SECONDS) || 3600);
    const username = `${Math.floor(Date.now() / 1000) + ttl}:${userId}`;
    const credential = createHmac("sha1", secret).update(username).digest("base64");
    result.push({ urls: urls.split(",").map((v) => v.trim()).filter(Boolean), username, credential });
  }
  return result;
}
function notifyCall(io: Server, call: VoiceCall, event: string, payload: Record<string, unknown>) {
  for (const id of call.participants.keys()) io.to(userRoom(id)).emit(event, payload);
}
function scheduleInviteTimeout(io: Server, call: VoiceCall) {
  clearTimeout(call.timer);
  const pending = [...call.participants.values()].some((p) => p.status === "invited");
  if (!pending) return;
  call.timer = setTimeout(() => {
    for (const [id, participant] of call.participants) {
      if (participant.status !== "invited") continue;
      participant.status = "left";
      if (activeCallByUser.get(id) === call.id) activeCallByUser.delete(id);
      io.to(userRoom(id)).emit("voice:call:ended", { callId: call.id, reason: "invite-timeout" });
    }
    const joined = [...call.participants.values()].filter((p) => p.status === "joined");
    if (joined.length < 2) endCall(io, call, "invite-timeout");
    else notifyCall(io, call, "voice:call:participants-updated", snapshot(call));
  }, 60_000);
}

function endCall(io: Server, call: VoiceCall, reason: string) {
  clearTimeout(call.timer);
  calls.delete(call.id);
  for (const id of call.participants.keys()) {
    if (activeCallByUser.get(id) === call.id) activeCallByUser.delete(id);
    io.to(userRoom(id)).emit("voice:call:ended", { callId: call.id, reason });
  }
}
function removeParticipant(io: Server, call: VoiceCall, userId: string, reason: "declined" | "left") {
  const participant = call.participants.get(userId);
  if (!participant || participant.status === "left" || participant.status === "declined") return;
  participant.status = reason;
  participant.socketId = undefined;
  if (activeCallByUser.get(userId) === call.id) activeCallByUser.delete(userId);
  notifyCall(io, call, "voice:call:participant-left", {
    callId: call.id, userId, status: reason,
  });
  const joined = [...call.participants.values()].filter((p) => p.status === "joined");
  const pending = [...call.participants.values()].some((p) => p.status === "invited");
  if (joined.length === 0 || (!pending && joined.length === 1 && joined[0].user.id === call.hostId)) {
    endCall(io, call, reason === "declined" ? "all-declined" : "empty");
  }
}
async function findUsers(ids: string[]) {
  const unique = [...new Set(ids.map(String))].filter((id) => /^\d+$/.test(id));
  if (!unique.length || unique.length !== ids.length) return null;
  const users = await prisma.user.findMany({
    where: { id: { in: unique.map(Number) }, isActive: true },
    select: { id: true, name: true, designation: true },
  });
  if (users.length !== unique.length) return null;
  return users.map((u) => ({ id: String(u.id), name: u.name, designation: u.designation || "Employee" }));
}

export function registerVoiceCallHandlers(socket: VoiceSocket, io: Server) {
  let identityPromise: Promise<VoiceUser | null> | undefined;
  const currentUser = () => (identityPromise ??= authenticate(socket));

  socket.on("voice:register", async (callback: unknown) => {
    const user = await currentUser();
    respond(callback, user ? { success: true, user } : { success: false, message: "Authentication required" });
  });
  socket.on("voice:config", async (callback: unknown) => {
    const user = await currentUser();
    respond(callback, user ? { success: true, iceServers: iceServers(user.id) } : { success: false, message: "Authentication required" });
  });

  // Starts a one-to-one or group call. The old toUserId payload remains supported.
  socket.on("voice:call:start", async (payload: { toUserId?: string | number; participantUserIds?: Array<string | number> }, callback: unknown) => {
    const host = await currentUser();
    if (!host) return respond(callback, { success: false, message: "Authentication required" });
    const ids = payload?.participantUserIds ?? (payload?.toUserId != null ? [payload.toUserId] : []);
    const targetIds = [...new Set(ids.map(String))].filter((id) => id !== host.id);
    if (!targetIds.length || targetIds.length + 1 > MAX_PARTICIPANTS) {
      return respond(callback, { success: false, message: `Choose 1 to ${MAX_PARTICIPANTS - 1} other employees` });
    }
    if (activeCallByUser.has(host.id) || startingCallByUser.has(host.id) ||
      targetIds.some((id) => activeCallByUser.has(id) || startingCallByUser.has(id))) {
      return respond(callback, { success: false, message: "One or more employees are already in a call" });
    }
    for (const id of [host.id, ...targetIds]) startingCallByUser.add(id);
    try {
      const users = await findUsers(targetIds);
      if (!users) return respond(callback, { success: false, message: "One or more employees are unavailable" });
      const offline = [];
      for (const user of users) {
        if ((await io.in(userRoom(user.id)).fetchSockets()).length === 0) offline.push(user.name);
      }
      if (offline.length) return respond(callback, { success: false, message: `Offline: ${offline.join(", ")}` });
      const now = Date.now();
      const participants = new Map<string, Participant>();
      participants.set(host.id, { user: host, status: "joined", socketId: socket.id, invitedAt: now, joinedAt: now });
      for (const user of users) participants.set(user.id, { user, status: "invited", invitedAt: now });
      const call: VoiceCall = {
        id: randomUUID(), hostId: host.id, participants, createdAt: now,
        timer: setTimeout(() => undefined, 60_000),
      };
      calls.set(call.id, call);
      scheduleInviteTimeout(io, call);
      for (const id of participants.keys()) activeCallByUser.set(id, call.id);
      for (const user of users) {
        io.to(userRoom(user.id)).emit("voice:call:incoming", {
          callId: call.id, caller: host, host, createdAt: now, participants: snapshot(call).participants,
        });
      }
      respond(callback, { success: true, ...snapshot(call) });
    } catch (error) {
      console.error("[Voice] start call failed:", error);
      respond(callback, { success: false, message: "Could not start call" });
    } finally {
      for (const id of [host.id, ...targetIds]) startingCallByUser.delete(id);
    }
  });

  socket.on("voice:call:accept", async (payload: { callId?: string }, callback: unknown) => {
    const user = await currentUser();
    const call = calls.get(String(payload?.callId ?? ""));
    const participant = call?.participants.get(user?.id ?? "");
    if (!user || !call || !participant || participant.status !== "invited") {
      return respond(callback, { success: false, message: "Invitation is no longer available" });
    }
    participant.status = "joined";
    participant.socketId = socket.id;
    participant.joinedAt = Date.now();
    scheduleInviteTimeout(io, call);
    notifyCall(io, call, "voice:call:accepted", { callId: call.id, participant: user, participants: snapshot(call).participants });
    notifyCall(io, call, "voice:call:participant-joined", { callId: call.id, participant: user, participants: snapshot(call).participants });
    respond(callback, { success: true, ...snapshot(call) });
  });

  socket.on("voice:call:decline", async (payload: { callId?: string }, callback: unknown) => {
    const user = await currentUser();
    const call = calls.get(String(payload?.callId ?? ""));
    const participant = call?.participants.get(user?.id ?? "");
    if (!user || !call || !participant || participant.status !== "invited") {
      return respond(callback, { success: false, message: "Invitation not found" });
    }
    removeParticipant(io, call, user.id, "declined");
    if (calls.has(call.id)) scheduleInviteTimeout(io, call);
    respond(callback, { success: true });
  });

  socket.on("voice:call:invite", async (payload: { callId?: string; userIds?: Array<string | number> }, callback: unknown) => {
    const user = await currentUser();
    const call = calls.get(String(payload?.callId ?? ""));
    if (!user || !call || call.hostId !== user.id) return respond(callback, { success: false, message: "Only the call host can invite employees" });
    const ids = [...new Set((payload?.userIds ?? []).map(String))].filter((id) => {
      const existing = call.participants.get(id);
      return !existing || existing.status === "left" || existing.status === "declined";
    });
    const activeCount = [...call.participants.values()].filter((p) => p.status === "joined" || p.status === "invited").length;
    if (!ids.length || activeCount + ids.length > MAX_PARTICIPANTS) {
      return respond(callback, { success: false, message: `A call supports up to ${MAX_PARTICIPANTS} participants` });
    }
    if (ids.some((id) => activeCallByUser.has(id) || startingCallByUser.has(id))) {
      return respond(callback, { success: false, message: "One or more employees are already in a call" });
    }
    ids.forEach((id) => startingCallByUser.add(id));
    try {
      const users = await findUsers(ids);
      if (!users) return respond(callback, { success: false, message: "One or more employees are unavailable" });
      for (const target of users) {
        if ((await io.in(userRoom(target.id)).fetchSockets()).length === 0) {
          return respond(callback, { success: false, message: `${target.name} is offline` });
        }
      }
      for (const target of users) {
        const participant: Participant = { user: target, status: "invited", invitedAt: Date.now() };
        call.participants.set(target.id, participant);
        activeCallByUser.set(target.id, call.id);
        io.to(userRoom(target.id)).emit("voice:call:incoming", {
          callId: call.id, caller: call.participants.get(call.hostId)?.user, host: call.participants.get(call.hostId)?.user,
          createdAt: call.createdAt, participants: snapshot(call).participants,
        });
      }
      scheduleInviteTimeout(io, call);
      notifyCall(io, call, "voice:call:participants-updated", snapshot(call));
      respond(callback, { success: true, ...snapshot(call) });
    } catch (error) {
      console.error("[Voice] invite failed:", error);
      respond(callback, { success: false, message: "Could not invite employees" });
    } finally {
      ids.forEach((id) => startingCallByUser.delete(id));
    }
  });

  socket.on("voice:call:signal", async (payload: { callId?: string; toUserId?: string | number; signal?: unknown }, callback: unknown) => {
    const user = await currentUser();
    const call = calls.get(String(payload?.callId ?? ""));
    const toId = String(payload?.toUserId ?? "");
    const from = call?.participants.get(user?.id ?? "");
    const target = call?.participants.get(toId);
    if (!user || !call || !from || from.status !== "joined" || from.socketId !== socket.id ||
      !target || target.status !== "joined" || !payload.signal ||
      JSON.stringify(payload.signal).length > 65_536) {
      return respond(callback, { success: false, message: "Invalid call signal" });
    }
    io.to(target.socketId!).emit("voice:call:signal", { callId: call.id, fromUserId: user.id, signal: payload.signal });
    respond(callback, { success: true });
  });

  socket.on("voice:call:cancel-invite", async (payload: { callId?: string; userId?: string | number }, callback: unknown) => {
    const user = await currentUser();
    const call = calls.get(String(payload?.callId ?? ""));
    const id = String(payload?.userId ?? "");
    if (!user || !call || call.hostId !== user.id || call.participants.get(id)?.status !== "invited") {
      return respond(callback, { success: false, message: "Pending invitation not found" });
    }
    call.participants.get(id)!.status = "left";
    activeCallByUser.delete(id);
    io.to(userRoom(id)).emit("voice:call:ended", { callId: call.id, reason: "invite-cancelled" });
    const joined = [...call.participants.values()].filter((p) => p.status === "joined");
    const pending = [...call.participants.values()].some((p) => p.status === "invited");
    if (joined.length < 2 && !pending) endCall(io, call, "invite-cancelled");
    else {
      scheduleInviteTimeout(io, call);
      notifyCall(io, call, "voice:call:participants-updated", snapshot(call));
    }
    respond(callback, { success: true });
  });

  socket.on("voice:call:end", async (payload: { callId?: string }, callback: unknown) => {
    const user = await currentUser();
    const call = calls.get(String(payload?.callId ?? ""));
    if (!user || !call || !call.participants.has(user.id)) return respond(callback, { success: false, message: "Call not found" });
    if (call.hostId === user.id) endCall(io, call, "host-ended");
    else removeParticipant(io, call, user.id, "left");
    respond(callback, { success: true });
  });

  socket.on("disconnect", () => {
    const userId = socket.data.voiceUserId;
    if (!userId) return;
    const callId = activeCallByUser.get(userId);
    const call = callId ? calls.get(callId) : undefined;
    const participant = call?.participants.get(userId);
    if (call && participant?.socketId === socket.id) {
      if (call.hostId === userId) endCall(io, call, "host-disconnected");
      else removeParticipant(io, call, userId, "left");
    }
  });
}
