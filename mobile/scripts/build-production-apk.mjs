import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const easCliPath = require.resolve('eas-cli/bin/run');
const args = [
  'build',
  '--profile',
  'production-apk',
  '--platform',
  'android',
  '--non-interactive',
  ...process.argv.slice(2),
];

console.warn(
  'Starting a remote EAS build. Project files not excluded by mobile/.easignore will be uploaded to EAS.',
);

const result = spawnSync(process.execPath, [easCliPath, ...args], {
  cwd: projectRoot,
  env: {
    ...process.env,
    EAS_NO_VCS: '1',
    EAS_PROJECT_ROOT: projectRoot,
  },
  stdio: 'inherit',
});

if (result.error) {
  console.error(`Could not start EAS CLI: ${result.error.message}`);
  process.exitCode = 1;
} else if (result.status === null) {
  console.error('EAS CLI exited without returning a status code.');
  process.exitCode = 1;
} else {
  process.exitCode = result.status;
}
