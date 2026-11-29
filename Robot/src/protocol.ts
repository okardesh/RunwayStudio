import { createHmac, timingSafeEqual } from 'node:crypto';

export function normalizeServerUrl(input: string): string {
  const url = new URL(input.trim());
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use an HTTPS Runway server address. HTTP is allowed only for localhost.');
  }
  return url.origin;
}

export function validateListenerUrl(input: string): string {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/api/robot/jobs') throw new Error('Invalid Robot listener URL.');
  return url.toString();
}

export class RequestError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfter = 5) { super(message); }
}

export async function postJson(server: string, route: string, payload: unknown, apiKey?: string, signal?: AbortSignal) {
  const response = await fetch(`${normalizeServerUrl(server)}${route}`, {
    method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json', 'X-Tenant-Id': 'default', ...(apiKey ? { 'X-API-Key': apiKey } : {}) },
    body: JSON.stringify(payload),
  });
  let data;
  try { data = await response.json(); } catch { throw new Error('Runway returned an invalid response.'); }
  if (!response.ok || data?.ok !== true) {
    // Never forward arbitrary response bodies to the renderer: a bad server could echo credentials.
    const messages: Record<number, string> = { 400: 'Runway rejected the device registration.', 401: 'Runway rejected this credential.', 403: 'Pairing was refused. Check approval, code expiry and Robot seats in Runway.', 404: 'This Runway server does not support pairing codes.', 409: 'This device name is already registered. Existing credentials were preserved.', 429: 'Too many requests. Please wait before trying again.' };
    const delay = Number(response.headers.get('Retry-After'));
    throw new RequestError(messages[response.status] || 'Runway is unavailable. Try again later.', response.status, Number.isFinite(delay) && delay > 0 ? Math.min(delay, 600) : 5);
  }
  return data;
}

export function constantEqual(a: string, b: string) {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function signatureVerifier(now = () => Date.now()) {
  const nonces = new Map<string, number>();
  return (key: string, body: Buffer, timestamp: string, nonce: string, signature: string) => {
    const seconds = Math.floor(now() / 1000);
    if (!/^\d{10}$/.test(timestamp) || Math.abs(Number(timestamp) - seconds) > 60 || !/^[a-f0-9]{32}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(signature)) return false;
    for (const [value, expiry] of nonces) if (expiry <= seconds) nonces.delete(value);
    if (nonces.has(nonce) || nonces.size >= 4096) return false;
    const expected = createHmac('sha256', key).update(`${timestamp}\n${nonce}\n`).update(body).digest('hex');
    if (!constantEqual(expected, signature)) return false;
    nonces.set(nonce, seconds + 120);
    return true;
  };
}

export type CallbackTrigger = { jobId: string; callbackUrl: string; callbackApiKey?: string };
export function callbackRequest(serverUrl: string, trigger: CallbackTrigger, legacyKey?: string) {
  const url = new URL(trigger.callbackUrl, serverUrl);
  if (url.origin !== normalizeServerUrl(serverUrl) || url.username || url.password || url.hash || url.pathname !== `/api/rpa/jobs/${encodeURIComponent(trigger.jobId)}/callback`) {
    throw new Error('Job callback must point to the connected Runway server.');
  }
  const token = trigger.callbackApiKey || url.searchParams.get('callbackToken');
  url.searchParams.delete('callbackToken');
  if (!token && !legacyKey) throw new Error('Job callback credential is missing.');
  return { url: url.toString(), token, headers: { 'Content-Type': 'application/json', 'X-Tenant-Id': 'default', ...(!token && legacyKey ? { 'X-API-Key': legacyKey } : {}) } };
}
