# SM ERP Group Voice Calling

The existing Socket.IO server registers `registerVoiceCallHandlers` from `socket.routes.ts`. The handler authenticates the access token from `socket.handshake.auth.accessToken` with the same `verifyAccessToken` helper used by the main application and loads the active employee from Prisma.

## Call model
- `voice:call:start` accepts `participantUserIds: (string | number)[]`. The legacy `toUserId` payload remains supported for one-to-one clients.
- The caller becomes the host and a joined participant. Invitees receive `voice:call:incoming`.
- Each invitee independently accepts or declines. Declining one invite does not decline the other invitees.
- The host can add participants with `voice:call:invite` and `userIds`.
- The host ends the entire call. A non-host participant can leave without ending the call for others.
- `voice:call:signal` is relayed only between joined participants in the same call. Each mobile client builds one peer connection per remote participant.

## Limits and deployment
The current peer-to-peer mesh implementation is capped at 8 total participants (host included). It is appropriate as a small group-call first iteration, not a large meeting platform.

Call state is process-local memory. Keep one backend instance while using this implementation. Before multiple Render instances or horizontal scaling, move call/participant state to Redis and configure the Socket.IO Redis adapter; otherwise sockets connected to different instances will not share signaling state.

STUN is provided by default. Configure a TURN relay for reliable carrier/Wi-Fi NAT traversal:
- `TURN_SERVER_URL`: comma-separated TURN/TURNS URLs
- `TURN_SHARED_SECRET`: coturn REST shared secret
- `TURN_CREDENTIAL_TTL_SECONDS`: optional credential lifetime (default 3600)

The shared secret remains server-side; the handler returns time-limited HMAC credentials to authenticated clients.

## Event contract
`voice:register`, `voice:config`, `voice:call:start`, `voice:call:incoming`, `voice:call:accept`, `voice:call:accepted`, `voice:call:decline`, `voice:call:invite`, `voice:call:participant-joined`, `voice:call:participant-left`, `voice:call:participants-updated`, `voice:call:signal`, `voice:call:cancel-invite`, `voice:call:end`, `voice:call:ended`.

## Background delivery constraint — no third-party push provider
The requested architecture must not depend on Firebase, Expo Push, OneSignal, or another hosted push provider. This backend currently delivers invitations only through live Socket.IO user rooms; it cannot wake a disconnected mobile app. The current `voice:call:start` handler also rejects invitees without a live Socket.IO connection.

A self-hosted Android implementation would require a native foreground service in the mobile app that maintains an authenticated backend connection while the app is backgrounded, plus a native notification UI. This is best-effort and cannot survive Android force-stop reliably. iOS cannot provide reliable wake-up for a terminated app using only an app-owned socket; Apple's VoIP push infrastructure is required for that behavior.

## Validation still required
Run the backend TypeScript build and integration tests, then test Android-to-Android and Android-to-desktop full-duplex audio on real networks with TURN enabled. Verify invite acceptance/rejection races, host departure, participant departure, token expiry, socket reconnect, and server restart behavior.
