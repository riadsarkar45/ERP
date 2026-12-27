# SM ERP Desktop Voice Calling

## Current implementation

- Windows desktop to Windows desktop audio calls.
- Existing Socket.IO connection is reused for signaling.
- WebRTC carries the audio stream directly between the two desktop clients.
- Voice signaling has its own JWT-authenticated identity and private `voice:user:<id>` rooms. Existing legacy Socket.IO chat/notification registration remains unchanged.
- Incoming call, accept, decline, mute, end, ringing timeout and disconnect cleanup are implemented.
- Only active ERP users can start or receive calls.
- No audio is stored by the backend.

## Environment

The backend can run with public STUN servers for basic connectivity. For reliable connections across corporate firewalls and restrictive NAT, deploy Coturn and configure:

- `TURN_SERVER_URL`: comma-separated TURN URLs, for example UDP and TCP endpoints.
- `TURN_SHARED_SECRET`: same secret as Coturn's `static-auth-secret`.
- `TURN_CREDENTIAL_TTL_SECONDS`: temporary credential lifetime (default 3600 seconds).

Example Coturn configuration (adapt ports, public IP and firewall rules to the host):

```ini
listening-port=3478
fingerprint
use-auth-secret
static-auth-secret=REPLACE_WITH_TURN_SHARED_SECRET
realm=voice.example.com
total-quota=100
bps-capacity=0
no-multicast-peers
```

Open UDP/TCP 3478 and the configured relay UDP port range on the TURN host. Configure the public IP when Coturn is behind NAT. Do not commit the real shared secret to Git.

The backend generates time-limited TURN REST credentials per authenticated user. Clients receive these only through the authenticated `voice:config` event.

## Desktop microphone

The desktop UI requests microphone permission only after the user starts or accepts a call. Users must allow microphone access in the Windows/WebView2 permission prompt and Windows Privacy & security > Microphone settings. A physical microphone and an available audio output device are required.

## Manual two-PC test

1. Deploy the backend branch to a staging backend with the TURN environment variables configured.
2. Build and install the desktop feature branch on two Windows PCs.
3. Sign in to SM ERP with two different active users.
4. Confirm both desktop clients are connected to the same staging backend.
5. On PC A, open the green phone button and call PC B.
6. On PC B, accept the incoming call and allow microphone access.
7. Speak in both directions; test mute, end call, no-answer timeout, decline and disconnect.
8. Repeat on separate networks (for example, office Wi-Fi and a mobile hotspot) to verify TURN relay.
9. Check that a user with an expired/invalid JWT cannot register for voice or send call signaling.

## Deployment notes and current scope

This branch implements authenticated one-to-one calls. Department/group calling is not enabled yet: the current ERP user model does not expose an authoritative department membership relation, so mapping `workingStation` to a department would be unsafe. Add group calling only after the ERP's department membership and call permissions are defined. A TURN host is also an infrastructure requirement for dependable production connectivity; STUN-only calls are best-effort.

The feature is not deployed or released by this branch. Merge and production rollout should happen only after the two-PC test passes.
