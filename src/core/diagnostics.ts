import { promises as fs } from 'fs';
import type { CredentialStore } from './credentialStore';
import type { ClaudePaths } from './paths';

export interface DiagnosticCheck {
  name: string;
  ok: boolean | 'warn';
  detail: string;
}

/** "gabriel@empresa.com" → "g•••@empresa.com": o relatório pode ir para uma issue pública. */
export function redactEmail(email: string): string {
  const [user, domain] = email.split('@');
  if (!domain) return '•••';
  return `${user.slice(0, 1)}•••@${domain}`;
}

async function describeFile(file: string): Promise<string> {
  try {
    const st = await fs.stat(file);
    return `exists, ${st.size} bytes, mode ${(st.mode & 0o777).toString(8)}`;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : `error: ${(err as Error).message}`;
  }
}

export interface DiagnosticsInput {
  paths: ClaudePaths;
  credentials: CredentialStore;
  extensionVersion: string;
  vscodeVersion: string;
  claudeCodeVersion?: string;
  /** Guarda, lê e apaga um valor de teste no SecretStorage. */
  probeSecrets: () => Promise<boolean>;
  /** Status HTTP de uma chamada autenticada (ex.: profile, usage) ou mensagem de erro. */
  probeApi: (name: 'profile' | 'usage') => Promise<number | string>;
  savedAccounts: number;
  activeEmail?: string;
  openSessions: number;
  settings: Record<string, unknown>;
  privateHistory: string;
  /** Trava de renovação do Claude Code (`.oauth_refresh.lock`). */
  refreshLock?: { exists: boolean; ageMs?: number };
  /** Últimas linhas do log persistente (já sem segredos). */
  recentEvents?: string[];
}

/** Checks rendered as a Markdown report (in English, for issues), with no tokens and masked emails. */
export async function runDiagnostics(input: DiagnosticsInput): Promise<{ checks: DiagnosticCheck[]; markdown: string }> {
  const checks: DiagnosticCheck[] = [];
  const add = (name: string, ok: DiagnosticCheck['ok'], detail: string) => checks.push({ name, ok, detail });

  let credsOk: boolean | 'warn' = false;
  let credsDetail: string;
  try {
    const creds = await input.credentials.read();
    credsOk = creds ? true : 'warn';
    credsDetail = creds ? `read from ${input.credentials.description}` : `no login in ${input.credentials.description}`;
  } catch (err) {
    credsDetail = `failed reading ${input.credentials.description}: ${(err as Error).message}`;
  }
  add('Claude Code credentials', credsOk, credsDetail);
  add('Global config file', true, `${input.paths.globalConfigFile}: ${await describeFile(input.paths.globalConfigFile)}`);
  add('Active account', input.activeEmail ? true : 'warn', input.activeEmail ? redactEmail(input.activeEmail) : 'none');

  const secretsOk = await input.probeSecrets().catch(() => false);
  add('Keyring (SecretStorage)', secretsOk, secretsOk ? 'store/get/delete worked' : 'failed: accounts cannot be saved');

  for (const api of ['profile', 'usage'] as const) {
    const res = await input.probeApi(api).catch((err: Error) => err.message);
    const ok = res === 200 ? true : typeof res === 'number' && res === 401 ? 'warn' : false;
    add(`API ${api}`, ok, typeof res === 'number' ? `HTTP ${res}${res === 401 ? ' (token expired; Claude Code refreshes it on next use)' : ''}` : res);
  }

  add('Claude Code', input.claudeCodeVersion ? true : 'warn', input.claudeCodeVersion ? `official extension ${input.claudeCodeVersion}` : 'official extension not found');
  add('Open sessions', true, String(input.openSessions));
  add('Saved accounts', true, String(input.savedAccounts));
  add('Private history', true, input.privateHistory);
  if (input.refreshLock) {
    const age = Math.round((input.refreshLock.ageMs ?? 0) / 1000);
    add(
      'Claude Code refresh lock',
      !input.refreshLock.exists ? true : age > 60 ? false : 'warn',
      !input.refreshLock.exists
        ? 'free'
        : age > 60
          ? `stuck for ${age}s (a session exited mid-refresh); run "Tag Team: Release Claude Login Lock"`
          : `held, updated ${age}s ago (a session is refreshing)`,
    );
  }

  const icon = (ok: DiagnosticCheck['ok']) => (ok === true ? '✅' : ok === 'warn' ? '⚠️' : '❌');
  const markdown = [
    '# Tag Team — diagnostics',
    '',
    `- Tag Team ${input.extensionVersion} · VS Code ${input.vscodeVersion} · ${process.platform} ${process.arch}${process.env.FLATPAK_ID ? ` · Flatpak (${process.env.FLATPAK_ID})` : ''}`,
    `- Claude config dir: \`${input.paths.configDir}\`${process.env.CLAUDE_CONFIG_DIR ? ' (CLAUDE_CONFIG_DIR)' : ''}`,
    '',
    '| | Check | Detail |',
    '|---|---|---|',
    ...checks.map((c) => `| ${icon(c.ok)} | ${c.name} | ${c.detail.replace(/\|/g, '\\|')} |`),
    '',
    '## Settings',
    '```json',
    JSON.stringify(input.settings, null, 2),
    '```',
    '',
    ...(input.recentEvents?.length ? ['', '## Recent events', '```', ...input.recentEvents, '```'] : []),
    '',
    '_No tokens included; emails are masked. Review before sharing._',
  ].join('\n');
  return { checks, markdown };
}
