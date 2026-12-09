import { describe, expect, it, vi } from 'vitest';

import { PermissionEngine, rememberKey } from '../src/permissions/engine.js';
import type { PermissionRequest } from '../src/types.js';

const never = new AbortController().signal;

function writeRequest(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    tool: 'write_file',
    risk: 'write',
    description: 'write src/index.ts',
    paths: ['src/index.ts'],
    input: { path: 'src/index.ts' },
    ...overrides,
  };
}

function execRequest(command: string): PermissionRequest {
  return {
    tool: 'shell',
    risk: 'exec',
    description: `run \`${command}\``,
    command,
    input: { command },
  };
}

describe('non-interactive sessions deny rather than escalate', () => {
  it('denies a write when there is no prompter', async () => {
    const engine = new PermissionEngine({ mode: 'standard' });
    const outcome = await engine.check(writeRequest(), never);
    expect(outcome.decision).toBe('deny');
    expect(outcome.reason).toMatch(/non-interactive/i);
  });

  it('denies exec in every mode without a prompter, including trusted', async () => {
    for (const mode of ['strict', 'standard', 'trusted'] as const) {
      const engine = new PermissionEngine({ mode });
      const outcome = await engine.check(execRequest('npm test'), never);
      expect(outcome.decision, mode).toBe('deny');
    }
  });

  it('still allows reads without a prompter, so the agent can orient itself', async () => {
    const engine = new PermissionEngine({ mode: 'standard' });
    const outcome = await engine.check(
      { tool: 'read_file', risk: 'read', description: 'read x', input: {} },
      never,
    );
    expect(outcome.decision).toBe('allow');
  });
});

describe('deny mode', () => {
  it('denies every gated action but keeps reads', async () => {
    const prompter = vi.fn();
    const engine = new PermissionEngine({ mode: 'deny', prompter });

    expect((await engine.check(writeRequest(), never)).decision).toBe('deny');
    expect((await engine.check(execRequest('ls'), never)).decision).toBe('deny');
    expect(
      (await engine.check({ tool: 'read_file', risk: 'read', description: 'r', input: {} }, never))
        .decision,
    ).toBe('allow');

    // deny mode must not even consult the prompter: that is the whole point of
    // an unattended run.
    expect(prompter).not.toHaveBeenCalled();
  });
});

describe('rule precedence', () => {
  it('lets a deny rule beat an allow rule regardless of order', async () => {
    const engine = new PermissionEngine({
      mode: 'trusted',
      rules: [
        { tool: 'write_file', pattern: 'src/**', effect: 'allow' },
        { tool: 'write_file', pattern: 'src/generated/**', effect: 'deny', reason: 'generated code' },
      ],
    });

    const allowed = await engine.check(writeRequest({ paths: ['src/app.ts'] }), never);
    expect(allowed.decision).toBe('allow');

    const denied = await engine.check(writeRequest({ paths: ['src/generated/schema.ts'] }), never);
    expect(denied.decision).toBe('deny');
    expect(denied.reason).toBe('generated code');
  });

  it('requires every touched path to match an allow rule', async () => {
    const engine = new PermissionEngine({
      mode: 'standard',
      rules: [{ tool: 'apply_patch', pattern: 'src/**', effect: 'allow' }],
    });

    const insideOnly = await engine.check(
      writeRequest({ tool: 'apply_patch', paths: ['src/a.ts', 'src/b.ts'] }),
      never,
    );
    expect(insideOnly.decision).toBe('allow');

    // A patch that smuggles package.json alongside src/ files must not ride in
    // on the src/** allowance.
    const mixed = await engine.check(
      writeRequest({ tool: 'apply_patch', paths: ['src/a.ts', 'package.json'] }),
      never,
    );
    expect(mixed.decision).toBe('deny');
  });

  it('matches exec rules against the command line', async () => {
    const engine = new PermissionEngine({
      mode: 'standard',
      rules: [{ tool: 'shell', pattern: 'npm run *', effect: 'allow' }],
    });
    expect((await engine.check(execRequest('npm run build'), never)).decision).toBe('allow');
    expect((await engine.check(execRequest('curl http://evil'), never)).decision).toBe('deny');
  });
});

describe('unconditional denials', () => {
  it('refuses destructive commands even in trusted mode with an allow-all rule', async () => {
    const engine = new PermissionEngine({
      mode: 'trusted',
      rules: [{ tool: '*', effect: 'allow' }],
      prompter: async () => ({ decision: 'allow', reason: 'user said yes' }),
    });

    const cases = [
      'rm -rf /',
      'mkfs.ext4 /dev/sda1',
      'dd if=/dev/zero of=/dev/sda',
      'shutdown -h now',
      'git push --force origin main',
      'docker system prune -af',
      'systemctl stop nginx',
    ];

    for (const command of cases) {
      const outcome = await engine.check(execRequest(command), never);
      expect(outcome.decision, command).toBe('deny');
      expect(outcome.reason, command).toMatch(/blocked unconditionally/);
    }
  });

  it('permits a force push that uses a lease', async () => {
    const engine = new PermissionEngine({
      mode: 'trusted',
      rules: [{ tool: 'shell', pattern: 'git push*', effect: 'allow' }],
    });
    const outcome = await engine.check(execRequest('git push --force-with-lease origin topic'), never);
    expect(outcome.decision).toBe('allow');
  });
});

describe('remembered answers', () => {
  it('reuses an answer for the same target and asks again for a different one', async () => {
    const prompter = vi.fn(async () => ({
      decision: 'allow' as const,
      reason: 'approved',
      remember: true,
    }));
    const engine = new PermissionEngine({ mode: 'strict', prompter });

    await engine.check(writeRequest({ paths: ['src/a.ts'] }), never);
    await engine.check(writeRequest({ paths: ['src/a.ts'] }), never);
    expect(prompter).toHaveBeenCalledTimes(1);

    await engine.check(writeRequest({ paths: ['src/b.ts'] }), never);
    expect(prompter).toHaveBeenCalledTimes(2);
  });

  it('does not remember when the user did not ask to', async () => {
    const prompter = vi.fn(async () => ({ decision: 'allow' as const, reason: 'just once' }));
    const engine = new PermissionEngine({ mode: 'strict', prompter });

    await engine.check(writeRequest(), never);
    await engine.check(writeRequest(), never);
    expect(prompter).toHaveBeenCalledTimes(2);
  });

  it('keys exec memory on the program, not the whole command line', () => {
    const first = rememberKey(execRequest('npm run build'));
    const second = rememberKey(execRequest('npm run test'));
    expect(first).toBe(second);
    expect(first).not.toBe(rememberKey(execRequest('curl http://x')));
  });

  it('round-trips remembered keys for a resumed session', async () => {
    const prompter = vi.fn(async () => ({
      decision: 'allow' as const,
      reason: 'approved',
      remember: true,
    }));
    const first = new PermissionEngine({ mode: 'strict', prompter });
    await first.check(writeRequest(), never);

    const resumed = new PermissionEngine({
      mode: 'strict',
      remembered: first.rememberedKeys(),
      // No prompter: the resumed session must honour the remembered answer
      // without being able to ask.
    });
    expect((await resumed.check(writeRequest(), never)).decision).toBe('allow');
  });
});

describe('cancellation', () => {
  it('denies instead of prompting once the run is cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const prompter = vi.fn();
    const engine = new PermissionEngine({ mode: 'strict', prompter });

    const outcome = await engine.check(writeRequest(), controller.signal);
    expect(outcome.decision).toBe('deny');
    expect(prompter).not.toHaveBeenCalled();
  });
});
