# Runway Robot

Runway Robot is a Windows Electron tray application that executes published RPA workflow definitions on the local machine.

Studio Publish can now prepare a portable definition containing the main workflow, invoked workflows and referenced UI targets. This Robot build validates the package and resolves Invoke calls from package IDs without reading workflow files from its own disk. In/Out values are typed and copied between isolated call frames; only successful calls return outputs.

Successful callbacks include declared root `outputs`, package `id`/`version`, and a `workflowCalls` summary. Legacy single-file definitions remain supported; unbundled Invoke calls require republishing from Studio. Portable packages require the updated Robot build. See [portable package usage and verification](../tests/portable-publish/README.md).

## Run

From the Studio workspace root:

```powershell
npm.cmd --prefix .\Robot run dev
```

Robot opens a connection window until Runway validates the Robot license and returns an API key. After connection, it hides to the Windows system tray and listens on port `5050` by default. Set `RUNWAY_ROBOT_PORT` to use another port.

During registration and heartbeat, Robot sends its actual Windows hostname as both `hostname` and `deviceName`, plus its reachable `listenerUrl` (for example, `http://192.168.1.24:5050`). Runway should dispatch to this registered listener URL, never to an endpoint in the workflow definition.

Robot renews its registration automatically at one third of the server's `leaseSeconds`, at most 60 seconds apart (300-second lease when omitted). Requests have a bounded timeout and never overlap. A failed renewal marks Robot disconnected, rejects new job submissions and retries automatically; existing job status and completion reporting remain available. A successful renewal restores the connection and accepts any newly issued API key. Changing servers or quitting cancels the old renewal loop. `/health` exposes the last/next heartbeat and lease expiry timestamps without credentials.

Run `npm.cmd run test:robot-heartbeat` from the workspace root to exercise the production Robot listener against short-lived local license servers, including timeout/recovery, denial, credential rotation, server switching and shutdown.

## Runway trigger contract

Runway invokes Robot with an authenticated request:

```http
POST http://<robot-host>:5050/api/robot/jobs
Content-Type: application/json
X-API-Key: <Robot API key>
```

```json
{
  "jobId": "runway-job-id",
  "workflowId": "rpa-workflow-id",
  "workflow": {
    "definition": {
      "nodes": [],
      "edges": [],
      "variables": []
    }
  },
  "inputs": {},
  "callbackUrl": "http://<runway-host>/api/v1/robot-jobs/runway-job-id/complete"
}
```

Robot responds immediately with `202` and queues jobs sequentially:

```json
{
  "ok": true,
  "jobId": "runway-job-id",
  "status": "queued"
}
```

## Completion callback

Robot posts the execution result to `callbackUrl` with the same `X-API-Key` and `X-Tenant-Id: default` headers:

```json
{
  "jobId": "runway-job-id",
  "workflowId": "rpa-workflow-id",
  "status": "success",
  "logs": [
    {
      "timestamp": "2026-08-15T00:00:00.000Z",
      "level": "info",
      "message": "Job completed."
    }
  ],
  "completedAt": "2026-08-15T00:00:00.000Z"
}
```

Failed jobs use `"status": "failed"` and include an `error` field plus the collected job log.

## Studio Robot Jobs

Studio's **Jobs** panel can select an online Robot and an exact published portable package version, supply typed In arguments, monitor live logs and stop a queued/running job. Results, Out arguments and called workflow summaries appear in Run History. Running jobs stop cooperatively after the current native activity returns; subsequent activities do not start.

This Robot build also supports authenticated `GET /api/robot/jobs/:jobId` and `POST /api/robot/jobs/:jobId/stop`. `stopped` completion callbacks include a redacted `job` snapshot. The Maestro server requires the accompanying Python route adapter and a rebuild/restart. See [Robot Jobs integration and verification](../tests/robot-jobs/README.md).

## Windows installer

Build the unified Windows installer from the Studio workspace root:

```powershell
npm run package:win
```

The build produces `release/Runway Installer for Windows (x64).exe` and `release/Runway Installer for Windows (arm64).exe`. Each installer has a component selection page for Studio, Robot, or both applications. Windows 32-bit is not supported because the automation Canvas dependency does not provide a 32-bit native binding.

All packaging scripts generate `build/icon.ico` from the shared `public/logo.png`. Both applications use that Runway icon for their Windows executable, window and installer, and set their own Windows application identity. Keep `win.signAndEditExecutable` enabled: disabling resource editing leaves Electron's default executable icon and product metadata, even when the window icon is correct.
