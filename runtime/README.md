# @eventium/agent-runtime

The shared agent runtime behind the Eventium CLI and Eventium for VS Code.

It owns the agent loop, the local tool set, permission enforcement, session
checkpoints, the audit trail and the governed model transport. It owns **no
UI**: it emits a typed `AgentEvent` stream and each surface renders it — the
CLI to a terminal, the extension to a webview and VS Code's native diff view.

Nothing under `src/` may import a TTY or editor module. `test/no-ui-imports.test.ts`
fails the build if anything does, because a violation would break the *other*
product, at runtime, long after the change.

```ts
import { createRuntime, EventiumGatewayTransport } from '@eventium/agent-runtime';

const runtime = await createRuntime({
  workspaceRoot: process.cwd(),
  transport: new EventiumGatewayTransport({ apiKey }),
  model: 'claude-opus-5',
  client: { name: 'my-tool', version: '1.0.0', surface: 'cli' },
  permissionMode: 'standard',
  prompter: askTheUser,          // omit it and gated actions are DENIED
});

for await (const event of runtime.loop.run({ instruction })) {
  render(event);
}
```

## Design rules

1. **No prompter means deny.** The runtime never escalates its own privileges
   because asking was impossible.
2. **Tools run locally; the model never does.** Every call crosses the
   permission engine first.
3. **Workspace confinement** is enforced on the real path, so a symlink or a
   junction cannot point out of the tree.
4. **A denied tool is not a crash** — the denial goes back to the model as a
   tool result it can adapt to.
5. **Transient is not permanent.** 502/503/429 and socket errors retry with
   jittered backoff; 401/403/422 do not; exhausted provider credits never do.

## Not published

An internal package, consumed by the two products through a file dependency.

Apache-2.0. © Titan Virtual Corp.
