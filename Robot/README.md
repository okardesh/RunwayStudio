# Runway Robot pairing

Requires the Runway server changes in [Maestro PR #31](https://github.com/okardesh/Maestro/pull/31).
Studio publishing access remains separate from the Robot's credential.

1. In Studio, enter your Runway address and select **Pair a robot** (also available
   in the design window). Studio opens the installed Robot component; it can also
   be started directly from the Runway menu. The unified Windows installer places
   Studio and Robot side by side. If only Studio is installed, install Robot too.
2. In Robot, enter your HTTPS Runway address and select **Get pairing code**.
   HTTP is permitted only for localhost development. URL credentials, paths,
   queries and redirects are refused. A running listener is required before the
   code is requested, so approval cannot issue a key to an unusable listener.
3. Give the displayed code to an administrator. In Runway, they open **RPA
   processes → Robots → Pair a robot**, enter the code, review the device name and
   listener address, and approve. Codes expire after ten minutes.
4. Robot collects its own key, stores it with OS credential encryption and renews
   its seat every minute. Close the connection window to leave Robot in the tray.
   The key is never displayed or sent to Studio. No master key needs to be pasted.

The short code is public; a separate private claim token stays in Robot's trusted
process and encrypted OS store. Pending claims survive restart. Network/storage
failures retry that same claim; a lost response never silently requests another
key. The issued key is saved before Robot accepts jobs. Reconnection reuses the
stored credential and device identity. Existing legacy credential files are
preserved and existing legacy connections can resume using their previous key.
New paired identities include an installation UUID, so they cannot overwrite an
existing hostname registration. Changing the Runway server while connected or
with queued jobs requires quitting first. Credential replacement/revocation is
not part of this feature.

## Listener and callbacks

`RUNWAY_ROBOT_PORT` defaults to `5050`. If Runway also runs on the same machine
and port, set Robot to another free port before launching it, for example:

```powershell
$env:RUNWAY_ROBOT_PORT = '5051'
npm --prefix Robot run start
```

The advertised endpoint is `http://<machine-ip>:<port>/api/robot/jobs`.
Firewalls must allow the Runway server to reach it. Use a TLS proxy/listener
address for networks that need encrypted job contents: set
`RUNWAY_ROBOT_LISTENER_URL=https://robot.example.com/api/robot/jobs` to advertise
the proxy endpoint. The built-in listener
speaks HTTP. `RUNWAY_REQUIRE_TLS_ROBOTS=1` on Runway refuses HTTP listeners.
Pairing/key collection and lease renewal always require HTTPS for remote Runway.

Paired jobs authenticate with PR #31's HMAC-SHA256 signature over the exact raw
request bytes, timestamp and nonce. The robot rejects tampering, requests older
than 60 seconds, replayed nonces, reused job IDs and full queues. Keep the clocks
synchronized. The listener caps queued jobs at 100, in-flight uploads at 8 and
payloads at 10 MB. Legacy header authentication is accepted only for an existing
legacy connection, never for a newly paired identity.

Callbacks must point to the connected Runway origin and that job's callback path.
They use the job-scoped token, not the reusable robot key, and never follow
redirects. Configure Runway's `RUNWAY_PUBLIC_URL` to the same HTTPS origin used by
Robot. A forwarded or mismatched callback is rejected before job execution.

## Development and checks

```sh
npm ci
npm --prefix Robot ci
npm run build
npm --prefix Robot run build
npm test
RUNWAY_SERVER_REPO=/path/to/Maestro python3 -m pytest -q
node --test tests/*.test.cjs
npm run lint:ratchet
```

The Python integration test uses fresh temporary users, licenses, robot keys and
workflow records. It drives real admin approval, private collection, a signed
job, result callback and reconnect without rotating a key or consuming another
seat. Without `RUNWAY_SERVER_REPO`, pytest reports an explicit skip.

CI tests Studio/Robot builds and client behavior on Linux and Windows, including
a real Electron/Windows credential-encryption smoke test. The integration job
runs in Maestro PR #31 and pins this public Studio companion: Studio CI cannot
read the private Maestro repository with its default token, and no additional
credentials are needed in the opposite direction. The lint ratchet covers the new pairing
modules, entry button, UI script and tests at a zero-problem baseline; it does not
claim to lint the rest of this repository. The actual Windows installer and
interactive automation still need a live-machine acceptance pass.
