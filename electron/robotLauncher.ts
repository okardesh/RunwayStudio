import path from 'node:path';
import fs from 'node:fs';
import { normalizeServerUrl } from '../Robot/src/protocol.js';

export function robotLaunchCommand(server: string, packaged: boolean, executable: string, appRoot: string, platform = process.platform) {
  const serverUrl = normalizeServerUrl(server);
  if (packaged) {
    if (platform !== 'win32') throw new Error('Start Robot separately on this platform.');
    const robot = path.resolve(path.dirname(executable), '..', 'Robot', 'Runway Robot.exe');
    if (!fs.existsSync(robot)) throw new Error('Install the Robot component alongside Studio, or start Robot separately.');
    return { executable: robot, args: [`--pair-server=${serverUrl}`] };
  }
  const robot = path.resolve(appRoot, 'Robot');
  if (!fs.existsSync(path.join(robot, 'dist-electron', 'main.js'))) throw new Error('Build Robot first: npm --prefix Robot run build.');
  return { executable, args: [robot, `--pair-server=${serverUrl}`] };
}
