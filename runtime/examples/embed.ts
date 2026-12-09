/**
 * Embedding the agent runtime — the example the Agent Runtime guide publishes.
 *
 * This file exists so the published example cannot drift from the API. It is
 * compiled by `npm run typecheck`, and `devtools/cli/test/docs.test.ts`
 * asserts that the snippet in `agent-runtime.html` is this file's body. So a
 * change to `createRuntime`'s options, to `AgentLoop.run`, or to the transport
 * constructor breaks the build rather than silently making the documentation
 * wrong.
 *
 * The first version of this example, written from memory before being
 * compiled, was wrong in three ways at once: it omitted the required `client`
 * field, it called `runtime.run()` when the loop is `runtime.loop.run()`, and
 * it passed `token` where the transport takes `apiKey`. Every one of those
 * would have failed on a reader's first attempt. Prose about an API is a
 * claim; a compiled file is a measurement.
 *
 * Not executed here: running it needs a credential and a deployed gateway.
 * It is typechecked, which is a weaker claim than "it works" and is stated as
 * such in the guide.
 */

import {
  EventiumGatewayTransport,
  createRuntime,
  resolveBaseUrl,
} from '../src/index.js';

export async function runOneInstruction(instruction: string): Promise<void> {
  const apiKey = process.env.EVENTIUM_API_KEY;
  if (!apiKey) throw new Error('EVENTIUM_API_KEY is not set');

  // Production is a default resolved at run time, never a literal in a config
  // file. Plaintext HTTP is refused off loopback.
  const endpoint = resolveBaseUrl({});

  const transport = new EventiumGatewayTransport({
    apiKey,
    baseUrl: endpoint.baseUrl,
    // Every request, including the successful ones, with its request id.
    onRequest: (trace) => {
      process.stderr.write(`${trace.status} ${trace.path} ${trace.requestId ?? ''}\n`);
    },
  });

  const runtime = await createRuntime({
    transport,
    workspaceRoot: process.cwd(),
    model: 'claude-opus-5',
    permissionMode: 'standard',
    // Identifies the calling product in audit records.
    client: { name: 'my-tool', version: '1.0.0', surface: 'test' },
    // No `prompter`: every gated action is DENIED rather than allowed. Supply
    // one to ask a human. The runtime never escalates its own privileges.
  });

  try {
    for await (const event of runtime.loop.run({ instruction })) {
      switch (event.type) {
        case 'tool_start':
          process.stderr.write(`-> ${event.description} [${event.risk}]\n`);
          break;
        case 'tool_end':
          process.stderr.write(`   ${event.ok ? 'OK' : 'FAILED'} ${event.summary}\n`);
          break;
        case 'permission_decision':
          // A denial is information for the model, not a crash.
          if (event.decision === 'deny') {
            process.stderr.write(`   denied: ${event.reason}\n`);
          }
          break;
        case 'assistant_message':
          process.stdout.write(`${event.text}\n`);
          break;
        case 'error':
          // `retryable` is stated by the service where the dialect allows it,
          // and inferred otherwise. `requestId` is the only thing correlating
          // this with the service's own logs.
          process.stderr.write(
            `${event.code}: ${event.message} ${event.requestId ?? ''}\n`,
          );
          break;
        default:
          break;
      }
    }
  } finally {
    await runtime.close();
  }
}
