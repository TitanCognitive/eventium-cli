const KEY = process.env.EVENTIUM_API_KEY ?? '';
const URL_ = 'https://api.eventium.ai/api/auth/apex/assertion';
for (const [label, headers] of [
  ['no credential', { Accept: 'application/json' }],
  ['X-Api-Key    ', { Accept: 'application/json', 'X-Api-Key': KEY }],
  ['Bearer(apiKey)', { Accept: 'application/json', Authorization: `Bearer ${KEY}` }],
]) {
  const res = await fetch(URL_, { headers, signal: AbortSignal.timeout(25_000) });
  const text = await res.text();
  console.log(`${label} -> ${res.status}  build=${res.headers.get('x-eventium-backend-build') ?? '-'}`);
  console.log(`    ${text.replace(/\s+/g, ' ').slice(0, 300)}`);
}
