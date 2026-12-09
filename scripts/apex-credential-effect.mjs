// Does the developer API key authenticate on the Apex surfaces?
//
// Owner condition 8 needs authenticated agent execution on production Apex
// and Apex Next. Before anyone counts on this session to produce it, the
// question is whether the credential this session holds is even accepted
// there -- Apex is a different surface from the API gateway.
//
// READ-ONLY BY CONSTRUCTION. GET only. A POST to /v1/sessions on production
// Apex could create state, and probing authorization must not provision
// anything.
const KEY = process.env.EVENTIUM_API_KEY ?? '';
if (!KEY) {
  console.error('EVENTIUM_API_KEY not set. NOTHING MEASURED.');
  process.exit(2);
}

const HOSTS = ['apex.eventium.ai', 'apex-next.eventium.ai', 'api.eventium.ai'];
const PATHS = ['/v1/sessions', '/v1/workspaces'];

for (const host of HOSTS) {
  console.log(`\n=== ${host} ===`);
  for (const path of PATHS) {
    for (const [label, headers] of [
      ['no credential  ', { Accept: 'application/json' }],
      ['X-Api-Key      ', { Accept: 'application/json', 'X-Api-Key': KEY }],
    ]) {
      let line = `  ${path.padEnd(16)} ${label}`;
      try {
        const res = await fetch(`https://${host}${path}`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(25_000),
        });
        const text = await res.text();
        let gate = '';
        try {
          const body = JSON.parse(text);
          const inner = body.error && typeof body.error === 'object' ? body.error : body;
          gate = [inner.code, body.reason ?? inner.reason, inner.message ?? body.error]
            .filter((v) => typeof v === 'string')
            .join(' | ')
            .slice(0, 110);
        } catch {
          gate = text.replace(/\s+/g, ' ').slice(0, 80);
        }
        line += ` ${String(res.status).padEnd(4)} ${gate}`;
      } catch (error) {
        line += ` ---  ${error?.message ?? String(error)}`;
      }
      console.log(line);
    }
  }
}
