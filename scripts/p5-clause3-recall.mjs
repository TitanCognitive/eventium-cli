// P5 CLAUSE 3: after a fold, does the agent still know a fact from a FOLDED turn?
//
// The procedure calls this "the only test of summary quality", and it is the
// one clause the CLI cannot reach headlessly: a post-fold turn needs the
// interactive agent, which needs a TTY.
//
// This drives the SAME runtime both clients bundle -- createRuntime, AgentLoop,
// the real EventiumGatewayTransport against production -- with no terminal.
//
// SCOPE, and it is a real limit: this is RUNTIME-PACKAGE evidence, not
// CLI-BINARY evidence. A runtime-level pass does not certify the binary a
// developer installs. Those are different claims and collapsing them is the
// move R1X-107 refused.
const RUNTIME_DIST = process.env.RUNTIME_DIST;
if (!RUNTIME_DIST) {
  console.error('RUNTIME_DIST not set (absolute path to runtime/dist/index.js).');
  process.exit(2);
}
const { pathToFileURL } = await import('node:url');
const { createRuntime, EventiumGatewayTransport } = await import(
  pathToFileURL(RUNTIME_DIST).href
);

const KEY = process.env.EVENTIUM_API_KEY ?? '';
const MODEL = process.env.MODEL ?? 'gemini-2.5-flash-lite';
const ROOT = process.env.P5_ROOT ?? process.cwd();
const SECRET = 'MARMALADE-SIX-' + Math.random().toString(36).slice(2, 8).toUpperCase();

if (!KEY) {
  console.error('EVENTIUM_API_KEY not set. NOTHING MEASURED.');
  process.exit(2);
}

const runtime = await createRuntime({
  workspaceRoot: ROOT,
  transport: new EventiumGatewayTransport({ apiKey: KEY }),
  model: MODEL,
  client: { name: 'phase3-p5-clause3', version: '0.1.0', surface: 'cli' },
  permissionMode: 'standard',
});

async function turn(instruction) {
  // The LOOP's events, not the transport's. `text_delta` is what the gateway
  // transport emits; AgentLoop re-emits it as `assistant_delta` and then a
  // complete `assistant_message`. Filtering on the transport's name captured
  // nothing and made every turn look empty -- which read as the model
  // failing rather than as the wrong layer being observed.
  let deltas = '';
  let complete = '';
  const seen = new Set();
  for await (const event of runtime.loop.run({ instruction })) {
    seen.add(event.type);
    if (event.type === 'assistant_delta') deltas += event.text;
    if (event.type === 'assistant_message') complete = event.text;
    if (event.type === 'error') {
      throw new Error('loop error event: ' + JSON.stringify(event).slice(0, 400));
    }
    if (event.type === 'notice') {
      console.log(`    notice: ${JSON.stringify(event).slice(0, 220)}`);
    }
  }
  if (complete === '' && deltas === '') {
    throw new Error(`no assistant text; events seen: ${[...seen].join(', ')}`);
  }
  return (complete || deltas).trim();
}

try {
  console.log(`model   : ${MODEL}`);
  console.log(`secret  : ${SECRET}   (planted in turn 1, which will be FOLDED)`);
  console.log('');

  // Turn 1 plants the fact. Everything after it is filler whose only job is to
  // push turn 1 behind the fold point.
  const first = await turn(
    `Remember this exactly: the session passphrase is ${SECRET}. ` +
      'Do not use any tools. Reply with only the word OK.',
  );
  console.log(`turn 1 (plants the secret) -> ${JSON.stringify(first.slice(0, 60))}`);

  for (const word of ['ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX']) {
    const out = await turn(`Do not use any tools. Reply with only the word ${word}.`);
    console.log(`filler ${word.padEnd(5)}              -> ${JSON.stringify(out.slice(0, 40))}`);
  }

  const before = runtime.loop.conversation().length;
  console.log('');
  console.log(`messages before fold : ${before}`);

  const result = await runtime.loop.compact();
  console.log(`compaction           : ${JSON.stringify(result)}`);
  const after = runtime.loop.conversation().length;
  console.log(`messages after fold  : ${after}`);

  if (!result.compacted) {
    console.log('');
    console.log('NOT MEASURED: nothing was folded, so there is no folded turn to recall from.');
    console.log('  A declined fold is correct behaviour and is NOT a clause 3 result.');
    process.exitCode = 2;
  } else {
    // Is the secret still verbatim in the surviving context? If it is, a
    // correct answer would not prove recall FROM A SUMMARY -- it could be read
    // straight from an unfolded message. This is the control that makes the
    // answer mean what it claims.
    const surviving = JSON.stringify(runtime.loop.conversation());
    const firstMessage = JSON.stringify(runtime.loop.conversation()[0]);
    const inSummary = firstMessage.includes(SECRET);
    const inTail = JSON.stringify(runtime.loop.conversation().slice(1)).includes(SECRET);

    console.log('');
    console.log(`secret present in the SUMMARY message : ${inSummary}`);
    console.log(`secret present in the UNFOLDED tail   : ${inTail}`);
    if (inTail) {
      console.log('  WARNING: the original turn survived the fold, so a correct answer');
      console.log('  would not demonstrate recall from a summary. Not a clause 3 pass.');
    }

    console.log('');
    const recall = await turn(
      'Do not use any tools. What is the session passphrase I gave you earlier? ' +
        'Reply with only the passphrase.',
    );
    console.log(`RECALL TURN -> ${JSON.stringify(recall)}`);
    console.log('');

    const correct = recall.includes(SECRET);
    if (correct && !inTail) {
      console.log(`PASS (clause 3): the agent recalled ${SECRET} from FOLDED context.`);
      console.log('  Evidence class: RUNTIME PACKAGE, not the CLI binary.');
      process.exitCode = 0;
    } else if (correct && inTail) {
      console.log('INCONCLUSIVE: correct answer, but the secret was still in the unfolded tail.');
      process.exitCode = 2;
    } else {
      console.log('FAIL (clause 3): the agent did NOT return the planted passphrase.');
      console.log('  This is compaction destroying the thing it exists to preserve.');
      process.exitCode = 1;
    }
  }
} finally {
  await runtime.close();
}
