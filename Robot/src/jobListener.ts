import type { IncomingMessage, ServerResponse } from 'node:http';
import { callbackRequest, constantEqual, signatureVerifier } from './protocol.js';

export type RobotConnection = { serverUrl: string; apiKey: string; deviceName: string; legacy?: boolean };
export type Trigger = { jobId: string; callbackUrl: string; callbackApiKey?: string; workflowId?: string; definition?: unknown; workflow?: unknown; inputs?: Record<string, unknown> };

export function jobHandler(getConnection: () => RobotConnection | null, enqueue: (trigger: Trigger) => boolean, now = Date.now) {
  const verify = signatureVerifier(now);
  const jobs = new Map<string, number>();
  let inFlight = 0;
  return async (request: IncomingMessage, response: ServerResponse) => {
    function send(status: number, body: unknown) {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(body));
    }
    if (request.method === 'GET' && request.url === '/health') return send(200, { ok: true, connected: !!getConnection() });
    if (request.method !== 'POST' || request.url !== '/api/robot/jobs') return send(404, { ok: false });
    const connection = getConnection();
    if (!connection) return send(401, { ok: false });
    if (Number(request.headers['content-length']) > 10 * 1024 * 1024) return send(413, { ok: false });
    if (inFlight >= 8) return send(503, { ok: false });
    inFlight++;
    request.setTimeout(10_000, () => request.destroy());
    try {
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const raw of request) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        size += chunk.length;
        if (size > 10 * 1024 * 1024) return send(413, { ok: false });
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const header = (name: string) => typeof request.headers[name] === 'string' ? request.headers[name] as string : '';
      const authorized = connection.legacy
        ? constantEqual(header('x-api-key'), connection.apiKey)
        : verify(connection.apiKey, body, header('x-runway-timestamp'), header('x-runway-nonce'), header('x-runway-signature'));
      if (!authorized) return send(401, { ok: false });
      const trigger = JSON.parse(body.toString('utf8')) as Trigger;
      if (typeof trigger.jobId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(trigger.jobId) || typeof trigger.callbackUrl !== 'string' || (!trigger.definition && !trigger.workflow)) return send(400, { ok: false });
      callbackRequest(connection.serverUrl, trigger, connection.legacy ? connection.apiKey : undefined);
      for (const [id, expiry] of jobs) if (expiry <= now()) jobs.delete(id);
      if (jobs.has(trigger.jobId)) return send(200, { ok: true, jobId: trigger.jobId, status: 'already-accepted' });
      if (jobs.size >= 10_000 || !enqueue(trigger)) return send(429, { ok: false });
      jobs.set(trigger.jobId, now() + 24 * 60 * 60 * 1000);
      return send(202, { ok: true, jobId: trigger.jobId, status: 'queued' });
    } catch {
      if (!response.headersSent && !response.destroyed) send(400, { ok: false });
    } finally { inFlight--; }
  };
}
