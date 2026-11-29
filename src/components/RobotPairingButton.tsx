import { useState } from 'react';

export function RobotPairingButton({ serverUrl, disabled = false }: { serverUrl: string; disabled?: boolean }) {
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function openRobot() {
    setBusy(true);
    try {
      const api = (window as unknown as { electronAPI?: { openRobotPairing?: (url: string) => Promise<{ ok: boolean; message?: string }> } }).electronAPI;
      if (!api?.openRobotPairing) throw new Error('Open the installed Runway Robot app to show its pairing code.');
      const result = await api.openRobotPairing(serverUrl);
      setMessage(result.ok ? 'Robot opened. Give its code to a Runway administrator under RPA processes → Robots.' : result.message || 'Could not open Robot.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not open Robot.'); }
    finally { setBusy(false); }
  }
  return <div>
    <button type="button" disabled={disabled || busy || !serverUrl.trim()} onClick={() => void openRobot()}>Pair a robot</button>
    {message && <p role="status" style={{ fontSize: 12, maxWidth: 360 }}>{message}</p>}
  </div>;
}
