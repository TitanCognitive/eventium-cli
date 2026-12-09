/**
 * A stub answering the three lane-boundary paths with statuses I choose, so
 * `verify-lane-boundary.mjs` is EXERCISED before it is ever used to MEASURE.
 *
 * Phase 7's rule applied to my own harness: a first use and a first
 * measurement must not be the same event.
 *
 * ## Why this version fails loudly
 *
 * The first version just called `listen()`. Port 8791 was already occupied by
 * something else on this machine, so the stub died with EADDRINUSE while the
 * runner carried on and probed THE STRANGER — producing five confident
 * scenario results that all measured one foreign server returning 401/404/404.
 *
 * So: a bind failure exits non-zero and says so, and every response carries a
 * NONCE the runner verifies before trusting anything. A stub that is not mine
 * must be detectable, not merely unlikely.
 */
import { createServer } from 'node:http';

const SCENARIOS = {
  holds: { a: 200, b: 403, control: 404 },
  'lane-a-refused': { a: 403, b: 403, control: 404 },
  widened: { a: 200, b: 200, control: 404 },
  'control-not-404': { a: 200, b: 403, control: 200 },
  dependency: { a: 503, b: 403, control: 404 },
  'lane-b-wrong-gate': { a: 200, b: 401, control: 404 },
};

const name = process.env.SCENARIO ?? 'holds';
const scenario = SCENARIOS[name];
// 0 means "let the OS pick a free one", and the runner reads the real port
// back off the READY line. Two hand-picked ports were already occupied on
// this machine (8791 answered 401, 8793 answered 404), so guessing a port is
// itself a source of false results.
const port = Number(process.env.STUB_PORT ?? 0);
const nonce = process.env.STUB_NONCE ?? 'no-nonce';

if (!scenario) {
  console.error(`unknown SCENARIO ${name}`);
  process.exit(2);
}

function body(status, path) {
  if (status === 403 && path.startsWith('/v1/')) {
    return JSON.stringify({
      error: 'Atlas access required',
      reason: 'atlas_entitlement_absent',
      detail: 'Atlas memory is a commercial entitlement.',
      activation_guide: '/docs/guides/plans-and-usage.html',
      activation_requires_session: true,
    });
  }
  if (status === 403) return JSON.stringify({ error: 'Atlas access required' });
  if (status === 401) return JSON.stringify({ error: 'Invalid API key' });
  if (status === 404) return JSON.stringify({ error: 'Not Found' });
  if (status === 503) return JSON.stringify({ error: 'Atlas access unverified' });
  return JSON.stringify({ models: [{ id: 'stub-model' }] });
}

const server = createServer((req, res) => {
  const path = (req.url ?? '').split('?')[0];
  let status;
  if (path === '/api/dev/agent/models') status = scenario.a;
  else if (path === '/v1/sessions') status = scenario.b;
  else status = scenario.control;

  res.writeHead(status, {
    'content-type': 'application/json',
    'x-lane-stub': nonce,
    // Records only WHETHER a credential was presented, never its value.
    'x-saw-api-key': String(typeof req.headers['x-api-key'] === 'string'),
  });
  res.end(body(status, path));
});

server.on('error', (error) => {
  console.error(`STUB FAILED TO BIND on ${port}: ${error.code ?? error.message}`);
  console.error('Nothing was exercised. Do NOT read any probe result from this run.');
  process.exit(3);
});

server.listen(port, '127.0.0.1', () => {
  const actual = server.address().port;
  console.error(`STUB READY port=${actual} scenario=${name} nonce=${nonce}`);
});
