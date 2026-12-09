/**
 * The runtime image must not ship the build toolchain.
 *
 * This is a deployment property that no application test can see: the app runs
 * perfectly well while carrying 90 MB of compiler and Prisma CLI. It regressed
 * once already, because @prisma/client declares `prisma` and `typescript` as
 * OPTIONAL PEER dependencies and `npm ci --omit=dev` installs optional peers.
 *
 * Skipped (not failed) when the image has not been built, so `npm test` stays
 * usable before `make up` has ever run.
 *
 *   docker build --target runtime -t wallet-backend-app:local .
 *   npm test
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

const IMAGE = process.env.APP_IMAGE ?? 'wallet-backend-app:local';

function imageExists() {
  try {
    execFileSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function inspect(script) {
  return execFileSync(
    'docker',
    ['run', '--rm', '--entrypoint', 'sh', IMAGE, '-c', script],
    { encoding: 'utf8' },
  ).trim();
}

const available = imageExists();

test(
  'the runtime image contains no Prisma CLI and no TypeScript compiler',
  { skip: available ? false : `${IMAGE} is not built; run make up first` },
  () => {
    const report = inspect(
      [
        'echo "prisma=$(test -d /app/node_modules/prisma && echo yes || echo no)"',
        'echo "typescript=$(test -d /app/node_modules/typescript && echo yes || echo no)"',
        'echo "dist=$(test -d /app/dist && echo yes || echo no)"',
        'echo "src=$(test -d /app/src && echo yes || echo no)"',
        'echo "git=$(test -e /app/.git && echo yes || echo no)"',
        'echo "client=$(test -d /app/node_modules/@prisma/client && echo yes || echo no)"',
        'echo "uid=$(id -u)"',
      ].join('; '),
    );

    const fields = Object.fromEntries(
      report.split('\n').map((line) => line.split('=')),
    );

    assert.equal(fields.prisma, 'no', 'the Prisma CLI is a build tool');
    assert.equal(fields.typescript, 'no', 'the compiler is a build tool');
    assert.equal(fields.src, 'no', 'only compiled output belongs in the image');
    assert.equal(fields.git, 'no', 'repository metadata must not ship');
    assert.equal(fields.dist, 'yes', 'the compiled application is required');
    assert.equal(
      fields.client,
      'yes',
      'the generated Prisma client runtime is required',
    );
    assert.equal(fields.uid, '1000', 'the container must not run as root');
  },
);
