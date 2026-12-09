// P6, resume half: does a session come back, and does the notice say what did NOT?
//
// The procedure's criterion: "the session is listed, resumes with its history,
// and the resume notice states what did and did not come back -- specifically
// that remembered permission answers were NOT carried over."
//
// `eventium resume` needs a terminal because it ends in `return runChat(...)`.
// But the resume BEHAVIOUR is the notice plus the restore; the chat loop is
// what happens afterwards. Both of those are runtime functions, so they can be
// exercised with no TTY.
//
// EVIDENCE CLASS: RUNTIME PACKAGE, not CLI BINARY. The CLI composes exactly
// these calls (`cli/src/commands/resume.ts:33-34, 44`), but a runtime-level
// pass does not certify the installed binary. Different claims.
//
// Read-only: it loads an existing session and restores into a throwaway loop.
// It writes nothing.
const RUNTIME_DIST = process.env.RUNTIME_DIST;
const SESSION_ID = process.env.SESSION_ID ?? '';
const WORKSPACE = process.env.WORKSPACE_ROOT ?? '';

if (!RUNTIME_DIST || !SESSION_ID || !WORKSPACE) {
  console.error('need RUNTIME_DIST, SESSION_ID and WORKSPACE_ROOT. NOTHING MEASURED.');
  process.exit(2);
}

const { pathToFileURL } = await import('node:url');
const rt = await import(pathToFileURL(RUNTIME_DIST).href);
const { SessionStore, continuityForResume, describeContinuity } = rt;

const store = new SessionStore();
const resolved = (await store.resolveId(WORKSPACE, SESSION_ID)) ?? SESSION_ID;
const checkpoint = await store.load(WORKSPACE, resolved);

if (!checkpoint) {
  console.error(`no checkpoint for ${SESSION_ID} under ${WORKSPACE}. NOTHING MEASURED.`);
  process.exit(2);
}

console.log(`session        : ${checkpoint.meta.id}`);
console.log(`origin surface : ${checkpoint.meta.surface}`);
console.log(`turns recorded : ${checkpoint.meta.turns}`);
console.log(`messages       : ${checkpoint.messages.length}`);
console.log('');

// CLAUSE: listed by `sessions`.
const listed = await store.list(WORKSPACE, 50);
const found = listed.some((meta) => meta.id === checkpoint.meta.id);
console.log(`listed by sessions()           : ${found}`);

// CLAUSE: the notice says what did and did not come back. Same-surface,
// same-workspace is the ordinary CLI resume.
const sameSurface = continuityForResume(checkpoint.meta, 'cli', WORKSPACE);
const sameText = describeContinuity(sameSurface);
console.log(`continuity (cli -> cli, same)  : ${sameSurface.level}`);
console.log(`  "${sameText}"`);

// And the case the criterion actually names: crossing surfaces is where the
// machine-local annex cannot follow, so this is where the notice must speak.
const crossSurface = continuityForResume(
  { ...checkpoint.meta, surface: 'vscode' },
  'cli',
  WORKSPACE,
);
const crossText = describeContinuity(crossSurface);
console.log(`continuity (vscode -> cli)     : ${crossSurface.level}`);
console.log(`  "${crossText}"`);
console.log(`  missing: ${JSON.stringify(crossSurface.missing ?? [])}`);

// CLAUSE: history actually comes back. Restore into a loop with a transport
// that cannot run a turn -- restoring must not need one, and a transport that
// could would let a silent re-fetch look like a restore.
const runtime = await rt.createRuntime({
  workspaceRoot: WORKSPACE,
  transport: {
    id: 'restore-only',
    description: 'refuses turns; restoring must not need one',
    async listModels() {
      return [];
    },
    // eslint-disable-next-line require-yield
    async *turn() {
      throw new Error('a restore must not call the gateway');
    },
  },
  model: checkpoint.meta.model,
  client: { name: 'phase3-p6-resume', version: '0.1.0', surface: 'cli' },
  permissionMode: 'standard',
});

try {
  const before = runtime.loop.conversation().length;
  runtime.loop.restore(checkpoint);
  const after = runtime.loop.conversation().length;
  console.log('');
  console.log(`loop messages before restore   : ${before}`);
  console.log(`loop messages after restore    : ${after}`);

  const restored = after === checkpoint.messages.length && after > 0;
  // The control: a fresh loop must START empty, or "after > 0" would hold
  // without the restore having done anything.
  const controlEmpty = before === 0;

  console.log('');
  const noticeNamesPermissions = crossText.includes('remembered permission answers');
  const checks = {
    'listed by sessions()': found,
    'a fresh loop starts empty (control)': controlEmpty,
    'history restored verbatim': restored,
    // CORRECTED after the first run. This asserted `level === 'partial'`,
    // which was MY MODEL of the design and not the criterion. The product
    // answers `full` with `missing: ["rememberedPermissions"]` and the
    // sentence "continues whole -- except remembered permission answers,
    // which are re-asked by design". That is more precise than 'partial',
    // because cli and vscode run on the same machine against the same
    // workspace: continuity IS whole but for one annex item. A fixture built
    // from an assumption tests the assumption.
    //
    // The criterion is that the notice states what did NOT come back. So
    // assert the NAMED LOSS, in the verdict and in the sentence, and leave
    // the level to the implementation.
    'the verdict names the lost annex item': (crossSurface.missing ?? []).includes(
      'rememberedPermissions',
    ),
    'the sentence names remembered permission answers': noticeNamesPermissions,
    'the sentence says they are re-asked, not silently dropped':
      crossText.includes('re-asked'),
  };
  for (const [name, ok] of Object.entries(checks)) {
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
  }

  const allOk = Object.values(checks).every(Boolean);
  console.log('');
  if (allOk) {
    console.log('PASS (P6 resume half). Evidence class: RUNTIME PACKAGE, not the CLI binary.');
    process.exitCode = 0;
  } else {
    console.log('FAIL (P6 resume half). Read the rows above.');
    process.exitCode = 1;
  }
} finally {
  await runtime.close();
}
