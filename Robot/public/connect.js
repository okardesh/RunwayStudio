const input = document.querySelector('#serverUrl');
const message = document.querySelector('#message');
const button = document.querySelector('#connect');
const section = document.querySelector('#pairing');
const code = document.querySelector('#code');
const expiry = document.querySelector('#expiry');
let expiresAt = 0;
let busy = false;
function render(status) {
  if (status.serverUrl && !busy) input.value = status.serverUrl;
  const waiting = status.state === 'waiting';
  expiresAt = status.expiresAt || 0;
  section.hidden = !waiting;
  code.textContent = waiting ? status.code || '' : '';
  document.querySelector('#device').textContent = status.deviceName || '';
  document.querySelector('#listener').textContent = status.listenerUrl || '';
  input.disabled = waiting || status.state === 'connected';
  button.disabled = busy || waiting || status.state === 'connected' || status.state === 'saving';
  button.textContent = status.state === 'connected' ? 'Robot connected' : waiting ? 'Waiting for admin approval…' : 'Get pairing code';
  message.dataset.error = String(status.state === 'error');
  message.textContent = status.message || (status.state === 'connected' ? 'Connected. Robot is ready to receive jobs. You can close this window.' : '');
  updateExpiry();
}
function updateExpiry() {
  const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  expiry.textContent = remaining ? `Code expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}` : 'Code expired. Request a new code.';
}
window.robotAPI.onStatus(render);
window.robotAPI.status().then(render).catch(() => { message.textContent = 'Could not read Robot status.'; });
setInterval(updateExpiry, 1000);
document.querySelector('#connection-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy) return;
  busy = true;
  input.disabled = true;
  button.disabled = true;
  message.textContent = 'Connecting…';
  try {
    const result = await window.robotAPI.connect(input.value);
    busy = false;
    render(await window.robotAPI.status());
    if (!result.ok) { message.textContent = result.message || 'Could not connect Robot.'; message.dataset.error = 'true'; }
  } catch {
    busy = false;
    input.disabled = false;
    button.disabled = false;
    message.textContent = 'Could not connect Robot. Try again.';
  }
});
