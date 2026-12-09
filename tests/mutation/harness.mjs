/**
 * Harness for the mutation tests: a disposable two-replica stack.
 *
 * WHY A SEPARATE COMPOSE PROJECT
 *   The concurrency tests write ledger rows on purpose, so they must never see
 *   the seeded development database. This brings up `compose.test.yml` under a
 *   unique project name with a tmpfs database and tears the whole thing down
 *   afterwards. The working stack's volume is not mounted and cannot be
 *   reached: the project name scopes both containers and volumes.
 *
 * WHY EACH REPLICA HAS ITS OWN PORT
 *   "Send two requests and hope they landed on different replicas" is not a
 *   concurrency test. Each replica is published on its own loopback port, and
 *   every response carries X-Instance-Id, so a test can assert which process
 *   answered. Requests are still issued simultaneously through a barrier.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** Root of the repository, so the tests work from any cwd. */
export const REPO_DIR = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf8',
}).trim();

export const COMPOSE_FILE = `${REPO_DIR}/tests/mutation/compose.test.yml`;

/** Bind an ephemeral port to learn one that is free, then release it. */
export async function freePort() {
  const net = await import('node:net');
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function compose(project, args, env, options = {}) {
  return execFileSync(
    'docker',
    ['compose', '-p', project, '-f', COMPOSE_FILE, ...args],
    {
      cwd: REPO_DIR,
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: options.stdio ?? 'pipe',
    },
  );
}

async function waitForHealthy(url, attempts = 120) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
      lastError = new Error(`${url} returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${url} never became healthy: ${String(lastError)}`);
}

/**
 * Bring the stack up and return handles plus helpers.
 *
 * `label` keeps two concurrent test runs (or two test files) from colliding on
 * a Compose project name.
 *
 * CLEANUP ON FAILED SETUP
 *   Every step after `compose up` can fail: a build error, a health check that
 *   never passes, a database the driver cannot reach, two ports that turn out
 *   to be the same process. Before this was wrapped, such a failure threw
 *   before `stop()` existed, and the half-started project stayed behind with
 *   its containers, its network and (for the working stack) nothing at all —
 *   the next run then collided with it. The `catch` below tears down exactly
 *   the project this call created and nothing else: the project name is unique
 *   per run, so `down -v` can only reach containers and the tmpfs database that
 *   belong to it. The working stack is a different project and is never named
 *   here.
 */
export async function startStack(label) {
  const project = `wallet-mut-${label}-${Date.now()}-${process.pid}`;
  const portA = await freePort();
  const portB = await freePort();
  const dbPort = await freePort();
  const env = {
    APP_PORT_A: String(portA),
    APP_PORT_B: String(portB),
    DB_PORT: String(dbPort),
  };

  /** Tear down this project only; never throws. */
  const teardown = async (sql) => {
    if (sql) {
      await sql.end({ timeout: 5 }).catch(() => {});
    }
    try {
      compose(project, ['down', '-v', '--remove-orphans'], env);
    } catch {
      // best effort: a failed teardown must not mask the real failure
    }
  };

  let sql;
  try {
    compose(project, ['up', '-d', '--build'], env, { stdio: 'inherit' });

    await waitForHealthy(`http://127.0.0.1:${portA}/health`);
    await waitForHealthy(`http://127.0.0.1:${portB}/health`);

    // Reach the database through its own loopback port, published for the test
    // only. Nothing outside this project can use it.
    sql = require('postgres')(
      `postgresql://wallet:wallet@127.0.0.1:${dbPort}/wallet`,
      { max: 8 },
    );

    /** The two instance ids, proving the ports really are different processes. */
    const idA = await instanceId(portA);
    const idB = await instanceId(portB);
    if (idA === idB) {
      throw new Error(
        `both ports answered with instance ${idA}; the replicas are not distinct`,
      );
    }

    let stopped = false;
    return {
      project,
      portA,
      portB,
      composeFile: COMPOSE_FILE,
      repoDir: REPO_DIR,
      /** Restart one service, carrying the same port environment. */
      restart(service) {
        compose(project, ['restart', service], env);
      },
      idA,
      idB,
      sql,
      async stop() {
        if (stopped) {
          return;
        }
        stopped = true;
        await teardown(sql);
      },
    };
  } catch (error) {
    // Setup failed: the handle was never returned, so nothing downstream can
    // clean this up. Do it here, then rethrow the original failure.
    await teardown(sql);
    throw error;
  }
}

async function instanceId(port) {
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  const body = await response.json();
  return body.instance;
}

export { compose };
