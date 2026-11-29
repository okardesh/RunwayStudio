import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const result = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc'), '--target', 'ES2022', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--skipLibCheck', '--jsx', 'react-jsx', '--esModuleInterop', '--outDir', '.test-build', 'Robot/src/pairing.ts', 'Robot/src/protocol.ts', 'Robot/src/jobListener.ts', 'Robot/src/credentialStore.ts', 'electron/robotLauncher.ts', 'src/components/RobotPairingButton.tsx'], { stdio: 'inherit' });
process.exit(result.status ?? 1);
