#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const testFiles = [
  join(root, 'tests', 'integration.test.mjs'),
  join(root, 'daemon', 'server.test.mjs'),
  join(root, 'native-host', 'host.test.mjs'),
  join(root, 'tests', 'contract.test.mjs')
];

if (!process.env.NODE_TEST_CONTEXT) {
  const result = spawnSync(process.execPath, ['--test', ...testFiles], {
    cwd: root,
    stdio: 'inherit'
  });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
