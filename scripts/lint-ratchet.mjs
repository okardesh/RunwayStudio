import { ESLint } from 'eslint';
const lint = new ESLint();
const results = await lint.lintFiles(['Robot/src/pairing.ts', 'Robot/src/protocol.ts', 'Robot/src/credentialStore.ts', 'Robot/src/jobListener.ts', 'electron/robotLauncher.ts', 'src/components/RobotPairingButton.tsx', 'Robot/public/connect.js', 'scripts/compile-tests.mjs', 'scripts/lint-ratchet.mjs', 'tests/*.cjs']);
const count = results.reduce((sum, result) => sum + result.errorCount + result.warningCount, 0);
console.log(`Pairing ESLint: ${count} problems (baseline 0).`);
if (count) {
  console.log(await (await lint.loadFormatter('stylish')).format(results));
  process.exitCode = 1;
}
