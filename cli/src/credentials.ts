/**
 * Credential storage, OS-backed where the OS offers something.
 *
 * Backends in preference order:
 *
 *  1. `windows-dpapi` — PowerShell `ConvertFrom-SecureString`, which encrypts
 *     under the current user's DPAPI key. Another user on the machine cannot
 *     decrypt it.
 *  2. `macos-keychain` — `security add-generic-password`.
 *  3. `linux-secret-service` — `secret-tool`, when a Secret Service daemon is
 *     running.
 *  4. `file` — `~/.eventium/credentials.json` at mode 0600.
 *
 * The file backend is a real fallback, not a pretend one, and the CLI says
 * plainly which backend it used. A tool that claims "stored securely in your
 * system keychain" while writing plaintext to a dotfile has told the user
 * something false about their own security.
 *
 * Credentials are keyed on the **resolved API origin**, so a key minted for
 * production is not reachable when the base URL points elsewhere. A
 * misconfigured base then fails to authenticate instead of sending the
 * credential somewhere it does not belong.
 */

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { credentialKey } from '@eventium/agent-runtime';

export interface StoredCredential {
  /** Developer API key for the Eventium API. */
  apiKey?: string;
  /** OAuth access token for Atlas memory over MCP. */
  accessToken?: string;
  /** Seconds-since-epoch at which `accessToken` stops working. */
  expiresAt?: number;
  /**
   * The server-assigned id of `accessToken`, when the token response named it.
   *
   * Bound to `accessToken` specifically, not to the record: self-revocation is
   * authorised by the secret the server resolves the caller from, so an id
   * belonging to one credential is useless while presenting another.
   */
  credentialId?: string;
  scopes?: string[];
  /**
   * Whether {@link scopes} is the server's GRANT or this client's own REQUEST.
   *
   * ## Why this field has to exist
   *
   * `login` sets scopes as `token.scope ? token.scope.split(...) : requested`.
   * RFC 6749 §5.1 only requires the server to send `scope` when the granted
   * set DIFFERS from the requested one, so a server that grants exactly what
   * was asked may legitimately omit it — and then the fallback stores **this
   * client's own request** under a field everything downstream reads as the
   * answer.
   *
   * Nothing distinguished the two afterwards. `eventium doctor` printed
   * "memory scopes: memory.read, memory.write, memory.timeline" either way,
   * so a diagnostic was presenting a request as a measurement. That is the
   * same family as `retryableStated` reporting the server silent when it had
   * spoken, inverted — and it propagated: I gave another phase a caveat about
   * grants being "unmeasured" when the sharper truth is that they are
   * **unmeasurable from this record**.
   *
   * `'server-stated'` — the token response carried `scope`. This is the grant.
   * `'requested'`     — it did not. This is what we asked for, and the grant
   *                     may be narrower.
   * `undefined`       — written before this field existed. NOT the same as
   *                     `'requested'`, and must not be reported as either.
   *
   * Deliberately three-valued, for the reason an absence always is here: a
   * record saved by an older build is not evidence about what the server did.
   */
  scopeProvenance?: 'server-stated' | 'requested';
  /** Which backend holds this record. */
  backend?: BackendName;
  savedAt?: string;
}

export type BackendName = 'windows-dpapi' | 'macos-keychain' | 'linux-secret-service' | 'file';

export interface CredentialBackend {
  readonly name: BackendName;
  readonly description: string;
  available(): Promise<boolean>;
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

const SERVICE = 'eventium-cli';

function run(
  command: string,
  args: readonly string[],
  input?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', () => resolve({ code: 127, stdout: '', stderr: 'not found' }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

/**
 * Windows DPAPI via PowerShell.
 *
 * `ConvertFrom-SecureString` with no key encrypts under the current user's
 * DPAPI master key, which is what makes this genuinely OS-backed rather than
 * obfuscation. The ciphertext is stored in a file; DPAPI, not the filesystem,
 * is what protects it.
 */
export class WindowsDpapiBackend implements CredentialBackend {
  readonly name = 'windows-dpapi' as const;
  readonly description = 'Windows DPAPI (per-user)';

  private file(key: string): string {
    return path.join(storeDirectory(), 'dpapi', `${hashKey(key)}.bin`);
  }

  async available(): Promise<boolean> {
    if (process.platform !== 'win32') return false;
    const probe = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '"probe" | ConvertTo-SecureString -AsPlainText -Force | ConvertFrom-SecureString | Out-Null; exit 0',
    ]);
    return probe.code === 0;
  }

  async read(key: string): Promise<string | null> {
    let ciphertext: string;
    try {
      ciphertext = (await fs.readFile(this.file(key), 'utf8')).trim();
    } catch {
      return null;
    }
    if (ciphertext === '') return null;

    // The ciphertext goes in on stdin, never on the command line, where it
    // would be visible to anyone able to list processes.
    const result = await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$enc = [Console]::In.ReadToEnd().Trim(); ' +
          '$sec = ConvertTo-SecureString $enc; ' +
          '[Runtime.InteropServices.Marshal]::PtrToStringAuto(' +
          '[Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))',
      ],
      ciphertext,
    );
    if (result.code !== 0) return null;
    const value = result.stdout.replace(/\r?\n$/, '');
    return value === '' ? null : value;
  }

  async write(key: string, value: string): Promise<void> {
    const result = await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$plain = [Console]::In.ReadToEnd().Trim(); ' +
          'ConvertTo-SecureString $plain -AsPlainText -Force | ConvertFrom-SecureString',
      ],
      value,
    );
    if (result.code !== 0 || result.stdout.trim() === '') {
      throw new Error(`DPAPI encryption failed: ${result.stderr.trim() || 'no output'}`);
    }
    const file = this.file(key);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, result.stdout.trim(), { encoding: 'utf8', mode: 0o600 });
  }

  async remove(key: string): Promise<void> {
    await fs.rm(this.file(key), { force: true });
  }
}

export class MacosKeychainBackend implements CredentialBackend {
  readonly name = 'macos-keychain' as const;
  readonly description = 'macOS Keychain';

  async available(): Promise<boolean> {
    if (process.platform !== 'darwin') return false;
    const probe = await run('security', ['-h']);
    return probe.code === 0 || probe.code === 1; // `-h` exits non-zero on some versions
  }

  async read(key: string): Promise<string | null> {
    const result = await run('security', ['find-generic-password', '-s', SERVICE, '-a', key, '-w']);
    if (result.code !== 0) return null;
    const value = result.stdout.replace(/\n$/, '');
    return value === '' ? null : value;
  }

  async write(key: string, value: string): Promise<void> {
    // `-U` updates in place; `-w -` reads the secret from stdin so it never
    // appears in the process list.
    const result = await run(
      'security',
      ['add-generic-password', '-U', '-s', SERVICE, '-a', key, '-w', value],
    );
    if (result.code !== 0) throw new Error(`Keychain write failed: ${result.stderr.trim()}`);
  }

  async remove(key: string): Promise<void> {
    await run('security', ['delete-generic-password', '-s', SERVICE, '-a', key]);
  }
}

export class LinuxSecretServiceBackend implements CredentialBackend {
  readonly name = 'linux-secret-service' as const;
  readonly description = 'Secret Service (libsecret)';

  async available(): Promise<boolean> {
    if (process.platform !== 'linux') return false;
    // A desktop session is needed; headless servers have no daemon, and
    // `secret-tool` hangs rather than failing when there is none.
    if (!process.env.DBUS_SESSION_BUS_ADDRESS) return false;
    const probe = await run('secret-tool', ['--version']);
    return probe.code === 0;
  }

  async read(key: string): Promise<string | null> {
    const result = await run('secret-tool', ['lookup', 'service', SERVICE, 'account', key]);
    if (result.code !== 0) return null;
    const value = result.stdout.replace(/\n$/, '');
    return value === '' ? null : value;
  }

  async write(key: string, value: string): Promise<void> {
    const result = await run(
      'secret-tool',
      ['store', '--label', `Eventium CLI (${key})`, 'service', SERVICE, 'account', key],
      value,
    );
    if (result.code !== 0) throw new Error(`secret-tool store failed: ${result.stderr.trim()}`);
  }

  async remove(key: string): Promise<void> {
    await run('secret-tool', ['clear', 'service', SERVICE, 'account', key]);
  }
}

export class FileBackend implements CredentialBackend {
  readonly name = 'file' as const;
  get description(): string {
    // Reached when no OS keystore is usable. On Windows that means the DPAPI
    // PROBE FAILED (a keystore exists) — not that the platform lacks one;
    // "no OS keystore" there misattributes a local failure to the OS. In every
    // case the file's protection is its directory ACL; the mode bits below are
    // advisory and a no-op on Windows.
    return process.platform === 'win32'
      ? 'file in the user profile (Windows DPAPI probe failed; protected by the directory ACL)'
      : 'file in ~/.eventium (no OS keystore available)';
  }

  private get file(): string {
    return path.join(storeDirectory(), 'credentials.json');
  }

  async available(): Promise<boolean> {
    return true;
  }

  private async readAll(): Promise<Record<string, string>> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, 'utf8')) as unknown;
      return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  private async writeAll(records: Record<string, string>): Promise<void> {
    warnIfHomeUnprotected();
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(records, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.rename(temporary, this.file);
    // A rename does not carry the mode on every platform; set it again. This is
    // advisory: on Windows chmod is a no-op (measured — the file stays 644 and
    // chmod returns 0), so the real protection is the directory ACL. The default
    // store lives under the ACL-restricted user profile; warnIfHomeUnprotected
    // covers the EVENTIUM_HOME-outside-the-profile case.
    await fs.chmod(this.file, 0o600).catch(() => undefined);
  }

  async read(key: string): Promise<string | null> {
    return (await this.readAll())[key] ?? null;
  }

  async write(key: string, value: string): Promise<void> {
    const records = await this.readAll();
    records[key] = value;
    await this.writeAll(records);
  }

  async remove(key: string): Promise<void> {
    const records = await this.readAll();
    delete records[key];
    await this.writeAll(records);
  }
}

export function storeDirectory(): string {
  const override = process.env.EVENTIUM_HOME;
  if (override && override.trim() !== '') return override;
  return path.join(os.homedir(), '.eventium');
}

let fileHomeWarned = false;
/**
 * On Windows the credential file's protection is its directory ACL, not its
 * mode bits (which chmod cannot set here). The default store under the user
 * profile is already ACL-restricted; an EVENTIUM_HOME pointing OUTSIDE the
 * profile may not be, and nothing else would say so — the mode calls succeed
 * silently either way. Warn once, on the write path, when that is the case.
 */
function warnIfHomeUnprotected(): void {
  if (fileHomeWarned || process.platform !== 'win32') return;
  const override = (process.env.EVENTIUM_HOME ?? '').trim();
  if (override === '') return; // default store = the profile, already restricted
  const profile = path.resolve(os.homedir()).toLowerCase();
  if (path.resolve(override).toLowerCase().startsWith(profile)) return; // inside the profile
  fileHomeWarned = true;
  process.stderr.write(
    'eventium: EVENTIUM_HOME is set outside your user profile. On Windows the ' +
      'credential file is protected only by that directory’s ACL (file mode ' +
      'bits are advisory here), so make sure it is not readable by other users.\n',
  );
}

function hashKey(key: string): string {
  // Short, stable, filesystem-safe. Not a security boundary: DPAPI is.
  let hash = 0;
  for (let index = 0; index < key.length; index += 1) {
    hash = (hash * 31 + key.charCodeAt(index)) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

const ALL_BACKENDS: CredentialBackend[] = [
  new WindowsDpapiBackend(),
  new MacosKeychainBackend(),
  new LinuxSecretServiceBackend(),
  new FileBackend(),
];

export class CredentialStore {
  private resolved: CredentialBackend | null = null;

  constructor(private readonly backends: CredentialBackend[] = ALL_BACKENDS) {}

  /** The backend that will be used, probed once. */
  async backend(): Promise<CredentialBackend> {
    if (this.resolved) return this.resolved;
    for (const candidate of this.backends) {
      try {
        if (await candidate.available()) {
          this.resolved = candidate;
          return candidate;
        }
      } catch {
        continue; // a backend that throws while probing is simply not available
      }
    }
    // `FileBackend.available()` returns true unconditionally, so this is
    // unreachable in practice; failing loudly beats returning undefined.
    throw new Error('No credential backend is available, not even the file fallback.');
  }

  async load(origin: string): Promise<StoredCredential | null> {
    const backend = await this.backend();
    const raw = await backend.read(credentialKey(origin));
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as StoredCredential;
      return { ...parsed, backend: backend.name };
    } catch {
      return null;
    }
  }

  async save(origin: string, credential: StoredCredential): Promise<BackendName> {
    const backend = await this.backend();
    const record: StoredCredential = {
      ...credential,
      backend: backend.name,
      savedAt: new Date().toISOString(),
    };
    await backend.write(credentialKey(origin), JSON.stringify(record));
    return backend.name;
  }

  async clear(origin: string): Promise<void> {
    const backend = await this.backend();
    await backend.remove(credentialKey(origin));
  }
}

/**
 * What is actually known about a token's lifetime.
 *
 * MOVED TO THE RUNTIME on 2026-12-02 and re-exported here, because the VS Code
 * extension had its own two-valued copy that reported an unstated expiry as
 * unexpired. Two surfaces answering one question two ways is the drift
 * `test/surface-parity.test.ts` exists to catch, so the classification is now
 * shared and only the wording is per-surface. The reasoning for the four
 * values lives with the implementation in `runtime/src/credential-lifetime.ts`.
 */
import { tokenLifetime, type TokenLifetime } from '@eventium/agent-runtime';
export { tokenLifetime, type TokenLifetime };

// `tokenExpired` is a DERIVATION of `tokenLifetime` and now lives beside it in
// the runtime, so the two surfaces cannot hold different versions of it.
export { tokenExpired } from '@eventium/agent-runtime';
