import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const files = ['Robot/src/{pairing,protocol,credentialStore,jobListener}.ts', 'electron/robotLauncher.ts', 'src/components/RobotPairingButton.tsx', 'Robot/public/connect.js', 'scripts/{compile-tests,lint-ratchet}.mjs', 'tests/*.cjs'];
export default [
  { ignores: ['node_modules/**', 'Robot/node_modules/**', '.test-build/**', '**/dist/**', '**/dist-electron/**'] },
  { ...js.configs.recommended, files, languageOptions: { globals: { ...globals.node, ...globals.browser } } },
  ...tseslint.configs.recommended.map(config => ({ ...config, files: files.filter(file => /tsx?$/.test(file)) })),
];
