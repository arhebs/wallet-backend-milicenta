/**
 * Integration checks for the deployment infrastructure, run against a live stack.
 *
 * These are end-to-end by necessity: the properties under test are properties
 * of the deployment (two replicas behind nginx, a database-backed health
 * probe), not of a unit of code. A mocked replica pool would prove nothing
 * about whether nginx actually reaches both containers.
 *
 *   make up && npm test
 *
 * The target is BASE_URL, or http://localhost:$HTTP_PORT, defaulting to 3000 —
 * the port `docker-compose.yml` publishes. Set both if you moved the stack, e.g.
 * `HTTP_PORT=3100 npm test`.
 *
 * Written as .mjs on purpose: the application is ESM and these tests import
 * nothing from src/, so they need no compilation step.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const BASE_URL =
  process.env.BASE_URL ?? `http://localhost:${process.env.HTTP_PORT ?? 3000}`;

/** Fail with an actionable message instead of a bare fetch error. */
async function get(path, init) {
  try {
    return await fetch(`${BASE_URL}${path}`, init);
  } catch (error) {
    throw new Error(
      `${BASE_URL}${path} is unreachable (${error.message}). ` +
        'Start the stack first: make up',
    );
  }
}

test('GET /health reports ok with a reachable database', async () => {
  const response = await get('/health');
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.database.reachable, true);
  assert.equal(typeof body.database.latencyMs, 'number');
  assert.ok(body.database.latencyMs >= 0);
  assert.equal(typeof body.instance, 'string');
  assert.ok(body.instance.length > 0, 'instance id must not be empty');
});

test('every response carries the X-Instance-Id of the replica that served it', async () => {
  const response = await get('/health');
  const header = response.headers.get('x-instance-id');
  const body = await response.json();

  assert.ok(header, 'X-Instance-Id header is missing');
  // The header and the body are produced by different code paths (middleware
  // and controller); they must agree on which replica answered.
  assert.equal(header, body.instance);
});

test('the GraphQL ping query still answers pong through the proxy', async () => {
  const response = await get('/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: '{ ping }' }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { data: { ping: 'pong' } });
});

test('requests are distributed across two distinct replicas', async () => {
  const seen = new Set();
  const responses = [];

  for (let i = 0; i < 20; i += 1) {
    const response = await get('/health');
    responses.push(response.status);
    seen.add(response.headers.get('x-instance-id'));
  }

  assert.ok(
    responses.every((status) => status === 200),
    `expected 20 x 200, saw ${[...new Set(responses)].join(', ')}`,
  );
  assert.equal(
    seen.size,
    2,
    `expected 2 distinct replicas, saw ${seen.size}: ${[...seen].join(', ')}. ` +
      'This assertion needs BOTH replicas running and healthy; check ' +
      '`docker compose ps` first (and give nginx a few seconds after a ' +
      'replica starts, because it re-resolves the address set every 2s).',
  );
});

// Introspection and the landing page must agree. Serving the Sandbox while
// rejecting introspection produces a UI that opens and immediately fails, and
// that is exactly what happened while the container ran with NODE_ENV=production
// and the landing-page plugin unconditionally on. The stack sets
// GRAPHQL_INTROSPECTION=true for the local assessment environment, so both are
// expected to be available here; the assertion checks they are still coupled
// rather than asserting a hard-coded constant, so it also holds in a deployment
// that leaves the switch off.
test('introspection and the landing page are enabled or disabled together', async () => {
  const introspection = await get('/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: '{ __schema { queryType { name } } }' }),
  });
  const body = await introspection.json();
  const introspectionWorks = body.data?.__schema?.queryType?.name === 'Query';

  const landing = await get('/graphql', { headers: { Accept: 'text/html' } });
  const landingHtml = landing.headers.get('content-type')?.includes('text/html')
    ? await landing.text()
    : '';
  const landingWorks = landingHtml.includes('embeddableSandbox');

  assert.equal(
    introspectionWorks,
    landingWorks,
    `introspection=${introspectionWorks} but landingPage=${landingWorks}: ` +
      'the Sandbox loads its schema with an introspection query, so offering ' +
      'one without the other is a broken UI',
  );

  // Whichever way the switch is set, the required query must keep working.
  const required = await get('/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: '{ user(name: "Alice") { name accounts { currency } } }',
    }),
  });
  assert.equal(required.status, 200);
  const requiredBody = await required.json();
  assert.equal(requiredBody.data.user.name, 'Alice');
  assert.ok(requiredBody.data.user.accounts.length > 0);
});
