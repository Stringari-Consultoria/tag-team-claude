import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BACKUP_SUFFIX, patchOauthAccount, readClaudeUsageCache, readCredentials, readOauthAccount, type ClaudeUsageCache, type CredentialsFile, type OauthAccount } from '../src/core/claudeFiles';
import { hasReset, parseUsage, UsageCache, windowId, type FetchUsage } from '../src/core/usage';
import { UsageService } from '../src/core/usageService';
import { createTokenRefresher, type RefreshTokens } from '../src/core/tokenRefresh';
import { KeepAlive } from '../src/core/keepAlive';
import { withFileLock } from '../src/core/fileLock';
import { alertKey, resetReminderAt, suggestAlternative, thresholdAlerts } from '../src/core/alerts';
import { ActivityLog, dayKey } from '../src/core/activity';
import { terminateClaudeProcesses } from '../src/core/processGuard';
import { PRIVATE_ITEMS, PrivateHistory, PrivateHistoryError } from '../src/core/privateHistory';
import { redactEmail } from '../src/core/diagnostics';
import { gitBranch, listFolders, ProjectStore, scanProjects } from '../src/core/projects';
import { AccountDirectory, SYNC_ACCOUNTS_KEY } from '../src/core/accountSync';
import { countdownText } from '../src/core/time';
import { describeShape, EventLog, sanitizeLogLine } from '../src/core/eventLog';
import { ClaudeLockBusyError, clearRefreshLock, refreshLockInfo, refreshLockPath, withClaudeRefreshLock } from '../src/core/claudeLock';
import { buildViewModel, hueOf, initialsOf, usageLevel } from '../src/ui/viewModel';
import { resolveClaudePaths, type ClaudePaths } from '../src/core/paths';
import { fromProc, parsePs, parseTasklist } from '../src/core/processGuard';
import { createCredentialStore, decodeKeychainValue, describeValueShape, FallbackCredentialStore, FileCredentialStore, KeychainCredentialStore, keychainServiceName, type CommandRunner } from '../src/core/credentialStore';
import type { TokenOwner } from '../src/core/profile';
import { InconsistentLoginError, Switcher, TargetLoginRejectedError } from '../src/core/switcher';
import { EXPIRING_WINDOW_MS, tokenHealth, Vault, type AccountMeta, type KeyValueStore, type SecretStore } from '../src/core/vault';
import { capBreach, capNear, CapReleases, capStatuses, normalizeCap, releaseUntil } from '../src/core/usageCap';
import { decideAutoSwitch, rankAccounts, scoreAccount, SMART_HYSTERESIS } from '../src/core/autoSwitch';

function memorySecrets(): SecretStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: async (k) => data.get(k),
    store: async (k, v) => void data.set(k, v),
    delete: async (k) => void data.delete(k),
  };
}

function memoryState(): KeyValueStore {
  const data = new Map<string, unknown>();
  return { get: <T>(k: string) => data.get(k) as T | undefined, update: async (k, v) => void data.set(k, v) };
}

function creds(tag: string, org: string): CredentialsFile {
  return {
    claudeAiOauth: { accessToken: `access-${tag}`, refreshToken: `refresh-${tag}`, subscriptionType: 'max' },
    organizationUuid: org,
  };
}

function account(tag: string, org: string): OauthAccount {
  return { accountUuid: `uuid-${tag}`, emailAddress: `${tag}@example.com`, organizationUuid: org, displayName: tag };
}

const isWindows = process.platform === 'win32';
let home: string;
let paths: ClaudePaths;

async function login(tag: string, org: string, extra: Record<string, unknown> = {}) {
  await fs.mkdir(paths.configDir, { recursive: true });
  await fs.writeFile(paths.credentialsFile, JSON.stringify(creds(tag, org)), { mode: 0o600 });
  await fs.writeFile(paths.globalConfigFile, JSON.stringify({ ...extra, oauthAccount: account(tag, org) }, null, 2), { mode: 0o644 });
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-switcher-'));
  paths = resolveClaudePaths({}, home);
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

describe('resolveClaudePaths', () => {
  it('usa ~/.claude e ~/.claude.json por padrão', () => {
    expect(resolveClaudePaths({}, '/h')).toEqual({
      configDir: path.join('/h', '.claude'),
      credentialsFile: path.join('/h', '.claude', '.credentials.json'),
      globalConfigFile: path.join('/h', '.claude.json'),
    });
  });

  it('respeita CLAUDE_CONFIG_DIR', () => {
    expect(resolveClaudePaths({ CLAUDE_CONFIG_DIR: '/cfg' }, '/h')).toEqual({
      configDir: '/cfg',
      credentialsFile: path.join('/cfg', '.credentials.json'),
      globalConfigFile: path.join('/cfg', '.claude.json'),
    });
  });
});

describe('patchOauthAccount', () => {
  it('altera só oauthAccount, preserva o resto, a permissão e faz backup', async () => {
    await login('a', 'org1', { projects: { '/x': { allowedTools: [] } }, numStartups: 7 });
    const before = await fs.readFile(paths.globalConfigFile, 'utf8');

    await patchOauthAccount(paths, account('b', 'org2'));

    const after = JSON.parse(await fs.readFile(paths.globalConfigFile, 'utf8'));
    expect(after.projects).toEqual({ '/x': { allowedTools: [] } });
    expect(after.numStartups).toBe(7);
    expect(after.oauthAccount.emailAddress).toBe('b@example.com');
    if (!isWindows) expect((await fs.stat(paths.globalConfigFile)).mode & 0o777).toBe(0o644);
    expect(await fs.readFile(paths.globalConfigFile + BACKUP_SUFFIX, 'utf8')).toBe(before);
  });

  it('recusa JSON inválido sem alterar o arquivo', async () => {
    await fs.writeFile(paths.globalConfigFile, '{ quebrado');
    await expect(patchOauthAccount(paths, account('b', 'org2'))).rejects.toThrow();
    expect(await fs.readFile(paths.globalConfigFile, 'utf8')).toBe('{ quebrado');
  });

  it('remove a chave quando recebe undefined', async () => {
    await login('a', 'org1');
    await patchOauthAccount(paths, undefined);
    expect(await readOauthAccount(paths)).toBeUndefined();
  });
});

describe('Switcher', () => {
  it('troca de conta e volta', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault);

    await login('a', 'org1');
    const a = await switcher.saveActive('Gabriel');
    await login('b', 'org2');
    const b = await switcher.saveActive('Colega');

    await switcher.switchTo(a!.id);
    expect((await readCredentials(paths))!.claudeAiOauth.accessToken).toBe('access-a');
    expect((await readOauthAccount(paths))!.emailAddress).toBe('a@example.com');
    if (!isWindows) expect((await fs.stat(paths.credentialsFile)).mode & 0o777).toBe(0o600);

    await switcher.switchTo(b!.id);
    expect((await readCredentials(paths))!.claudeAiOauth.accessToken).toBe('access-b');
    expect(await switcher.activeId()).toBe(b!.id);
    expect(vault.list().map((m) => m.label)).toEqual(['Colega', 'Gabriel']);
  });

  it('guarda o token renovado da conta ativa antes de sair dela', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault);

    await login('a', 'org1');
    const a = await switcher.saveActive();
    await login('b', 'org2');
    const b = await switcher.saveActive();
    await switcher.switchTo(a!.id);

    // Claude Code renova o token da conta A enquanto ela está ativa.
    const rotated = creds('a', 'org1');
    rotated.claudeAiOauth.refreshToken = 'refresh-a-rotated';
    await fs.writeFile(paths.credentialsFile, JSON.stringify(rotated));

    await switcher.switchTo(b!.id);
    await switcher.switchTo(a!.id);
    expect((await readCredentials(paths))!.claudeAiOauth.refreshToken).toBe('refresh-a-rotated');
  });

  it('recusa salvar quando credenciais e perfil são de organizações diferentes', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault);
    await login('a', 'org1');
    await fs.writeFile(paths.credentialsFile, JSON.stringify(creds('b', 'org2')));
    await expect(switcher.saveActive()).rejects.toThrow(InconsistentLoginError);
    expect(vault.list()).toEqual([]);
  });

  it('sessão antiga grava token de outra organização: guarda no dono e avisa', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault);
    await login('a', 'org1');
    const a = await switcher.saveActive();
    await login('b', 'org2');
    const b = await switcher.saveActive();
    await switcher.switchTo(a!.id);

    // Sessão antiga da conta B renova o token depois da troca para A.
    const staleB = creds('b', 'org2');
    staleB.claudeAiOauth.refreshToken = 'refresh-b-rotated';
    await fs.writeFile(paths.credentialsFile, JSON.stringify(staleB));

    const state = await switcher.state();
    expect(state.kind).toBe('mismatch');
    if (state.kind !== 'mismatch') return;
    expect(state.expected?.id).toBe(a!.id);
    expect(state.tokenOwner?.id).toBe(b!.id);
    expect((await vault.load(b!.id))!.credentials.claudeAiOauth.refreshToken).toBe('refresh-b-rotated');
    expect((await vault.load(a!.id))!.credentials.claudeAiOauth.refreshToken).toBe('refresh-a');

    // Reparar = trocar de novo para a conta esperada.
    await switcher.switchTo(a!.id);
    expect((await switcher.state()).kind).toBe('ok');
    expect((await readCredentials(paths))!.claudeAiOauth.accessToken).toBe('access-a');
  });

  it('mesma organização: usa a API de perfil para achar o dono dos tokens', async () => {
    const owners: Record<string, TokenOwner> = {
      'access-a': { accountUuid: 'uuid-a', organizationUuid: 'org1' },
      'access-b': { accountUuid: 'uuid-b', organizationUuid: 'org1' },
    };
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault, { identify: async (c) => owners[c.claudeAiOauth.accessToken] });
    await login('a', 'org1');
    const a = await switcher.saveActive();
    await login('b', 'org1');
    const b = await switcher.saveActive();
    await switcher.switchTo(a!.id);

    await fs.writeFile(paths.credentialsFile, JSON.stringify(creds('b', 'org1')));
    const state = await switcher.state();
    expect(state.kind).toBe('mismatch');
    if (state.kind === 'mismatch') expect(state.tokenOwner?.id).toBe(b!.id);
  });

  it('token renovado da própria conta continua ok (API confirma ou está offline)', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault, { identify: async () => undefined });
    await login('a', 'org1');
    const a = await switcher.saveActive();
    const rotated = creds('a2', 'org1');
    await fs.writeFile(paths.credentialsFile, JSON.stringify(rotated));
    const state = await switcher.state();
    expect(state.kind).toBe('ok');
    expect((await vault.load(a!.id))!.credentials.claudeAiOauth.accessToken).toBe('access-a2');
  });

  it('restaura as credenciais se não conseguir gravar o perfil', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault);
    await login('b', 'org2');
    const b = await switcher.saveActive();
    await login('a', 'org1');
    await fs.writeFile(paths.globalConfigFile, '{ quebrado');

    await expect(switcher.switchTo(b!.id)).rejects.toThrow();
    expect((await readCredentials(paths))!.claudeAiOauth.accessToken).toBe('access-a');
  });

  it('remove conta do índice e do cofre', async () => {
    const secrets = memorySecrets();
    const vault = new Vault(secrets, memoryState());
    const switcher = new Switcher(paths, vault);
    await login('a', 'org1');
    const a = await switcher.saveActive();
    await vault.remove(a!.id);
    expect(vault.list()).toEqual([]);
    expect(secrets.data.size).toBe(0);
  });
});

describe('detecção de processos', () => {
  it('acha o binário nativo e a instalação via npm, ignorando o próprio processo', async () => {
    const proc = path.join(home, 'proc');
    const add = async (pid: number, args: string[]) => {
      await fs.mkdir(path.join(proc, String(pid)), { recursive: true });
      await fs.writeFile(path.join(proc, String(pid), 'cmdline'), args.join('\0') + '\0');
    };
    await add(10, ['/ext/resources/native-binary/claude', '--output-format', 'stream-json']);
    await add(11, ['/usr/bin/node', '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js']);
    await add(12, ['/usr/bin/bash']);
    await add(13, ['claude']);
    await fs.mkdir(path.join(proc, 'self'));

    const found = await fromProc(proc, 13);
    expect(found.map((p) => p.pid)).toEqual([10, 11]);
  });
});

describe('Vault: PIN e validade', () => {
  it('PIN trava a conta, sobrevive a atualizações de token e some ao remover', async () => {
    const secrets = memorySecrets();
    const vault = new Vault(secrets, memoryState());
    const switcher = new Switcher(paths, vault);
    await login('a', 'org1');
    const a = await switcher.saveActive();

    expect(await vault.checkPin(a!.id, 'qualquer')).toBe(true);
    await vault.setPin(a!.id, '1234');
    expect(vault.find(a!.id)!.locked).toBe(true);
    expect(await vault.checkPin(a!.id, '1234')).toBe(true);
    expect(await vault.checkPin(a!.id, '0000')).toBe(false);
    expect([...secrets.data.values()].some((v) => v.includes('1234'))).toBe(false);

    await fs.writeFile(paths.credentialsFile, JSON.stringify(creds('a2', 'org1')));
    await switcher.state();
    expect(vault.find(a!.id)!.locked).toBe(true);

    await vault.setPin(a!.id, undefined);
    expect(vault.find(a!.id)!.locked).toBe(false);
    await vault.setPin(a!.id, '1234');
    await vault.remove(a!.id);
    expect(secrets.data.size).toBe(0);
  });

  it('guarda a validade do refresh token e classifica', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const c = creds('a', 'org1');
    c.claudeAiOauth.refreshTokenExpiresAt = 1_000_000;
    const meta = await vault.save({ credentials: c, oauthAccount: account('a', 'org1') });
    expect(meta.refreshTokenExpiresAt).toBe(1_000_000);

    const at = (ms?: number): AccountMeta => ({ ...meta, refreshTokenExpiresAt: ms });
    expect(tokenHealth(at(undefined), 0)).toBe('unknown');
    expect(tokenHealth(at(100), 100)).toBe('expired');
    expect(tokenHealth(at(100 + EXPIRING_WINDOW_MS), 100)).toBe('expiring');
    expect(tokenHealth(at(101 + EXPIRING_WINDOW_MS), 100)).toBe('ok');
  });
});

describe('detecção de processos: macOS e Windows', () => {
  it('ps: binário nativo (inclusive em caminho com espaço) e npm', () => {
    const out = [
      '  101 /Users/g/.vscode/extensions/anthropic.claude-code-2.1.0-darwin-arm64/resources/native-binary/claude --output-format stream-json',
      '  102 /Users/g/Library/Application Support/Code/native-binary/claude --verbose',
      '  103 node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js',
      '  104 vim notes/claude.md',
      '  105 /bin/zsh -l',
      '  106 claude',
    ].join('\n');
    expect(parsePs(out, 106).map((p) => p.pid)).toEqual([101, 102, 103]);
  });

  it('tasklist: só claude.exe', () => {
    const out = '"claude.exe","4242","Console","1","120.000 K"\r\n"Code.exe","10","Console","1","1 K"\r\n"claude.exe","7","Console","1","1 K"';
    expect(parseTasklist(out, 7).map((p) => p.pid)).toEqual([4242]);
  });
});

describe('Keychain (macOS)', () => {
  function fakeSecurity() {
    const items = new Map<string, string>();
    const calls: { args: string[]; stdin?: string }[] = [];
    const run: CommandRunner = async (cmd, args, stdin) => {
      expect(cmd).toBe('security');
      calls.push({ args, stdin });
      if (args[0] === 'find-generic-password') {
        const v = items.get(args[args.indexOf('-s') + 1]);
        return v === undefined ? { code: 44, stdout: '', stderr: 'not found' } : { code: 0, stdout: v + '\n', stderr: '' };
      }
      if (args[0] === '-i') {
        const m = /-s "([^"]+)" -X "([0-9a-f]+)"/.exec(stdin!)!;
        items.set(m[1], Buffer.from(m[2], 'hex').toString('utf8'));
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'delete-generic-password') {
        const had = items.delete(args[args.indexOf('-s') + 1]);
        return { code: had ? 0 : 44, stdout: '', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };
    return { items, calls, run };
  }

  it('lê, grava via stdin em hex (sem segredo no argv) e apaga', async () => {
    const sec = fakeSecurity();
    const store = new KeychainCredentialStore('Claude Code-credentials', 'gabriel', sec.run);
    expect(await store.read()).toBeUndefined();

    await store.write(creds('a', 'org1'));
    expect(sec.calls.every((c) => !c.args.join(' ').includes('access-a'))).toBe(true);
    expect(sec.calls.at(-1)!.stdin).toContain('-a "gabriel"');
    expect((await store.read())!.claudeAiOauth.accessToken).toBe('access-a');

    await store.clear();
    await store.clear();
    expect(await store.read()).toBeUndefined();
  });

  it('nome do serviço segue o Claude Code, com hash quando há CLAUDE_CONFIG_DIR', () => {
    expect(keychainServiceName(resolveClaudePaths({}, '/Users/g'), {})).toBe('Claude Code-credentials');
    const custom = keychainServiceName(resolveClaudePaths({ CLAUDE_CONFIG_DIR: '/cfg' }, '/Users/g'), { CLAUDE_CONFIG_DIR: '/cfg' });
    expect(custom).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
  });

  it('fallback: Keychain primeiro, arquivo se não houver item', async () => {
    const sec = fakeSecurity();
    const store = new FallbackCredentialStore(new KeychainCredentialStore('svc', 'g', sec.run), new FileCredentialStore(paths));
    await login('file', 'org1');
    expect((await store.read())!.claudeAiOauth.accessToken).toBe('access-file');
    await store.write(creds('kc', 'org1'));
    expect((await store.read())!.claudeAiOauth.accessToken).toBe('access-kc');
  });

  it('troca de conta funciona com o Keychain', async () => {
    const sec = fakeSecurity();
    const kc = new KeychainCredentialStore('svc', 'g', sec.run);
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault, { credentials: kc });

    await login('a', 'org1');
    await kc.write(creds('a', 'org1'));
    await fs.rm(paths.credentialsFile);
    const a = await switcher.saveActive();
    await patchOauthAccount(paths, account('b', 'org2'));
    await kc.write(creds('b', 'org2'));
    const b = await switcher.saveActive();

    await switcher.switchTo(a!.id);
    expect((await kc.read())!.claudeAiOauth.accessToken).toBe('access-a');
    await switcher.switchTo(b!.id);
    expect((await kc.read())!.claudeAiOauth.accessToken).toBe('access-b');
  });

  it('createCredentialStore escolhe por plataforma', () => {
    expect(createCredentialStore(paths, 'linux')).toBeInstanceOf(FileCredentialStore);
    expect(createCredentialStore(paths, 'win32')).toBeInstanceOf(FileCredentialStore);
    expect(createCredentialStore(paths, 'darwin')).toBeInstanceOf(FallbackCredentialStore);
  });
});

describe('uso (limites 5h e semanal)', () => {
  const body = {
    five_hour: { utilization: 26, resets_at: '2026-09-25T19:10:00.29+00:00', locked_reason: null },
    seven_day: { utilization: 13.5, resets_at: '2026-09-29T05:00:00+00:00' },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: 2, resets_at: null },
    nimbus_quill: { utilization: 0 },
  };

  it('interpreta a resposta da API', () => {
    const snap = parseUsage(body, 123)!;
    expect(snap.fetchedAt).toBe(123);
    expect(snap.windows.fiveHour).toEqual({ utilization: 26, resetsAt: Date.parse('2026-09-25T19:10:00.29Z'), lockedReason: undefined });
    expect(snap.windows.sevenDay!.utilization).toBe(13.5);
    expect(snap.windows.sevenDayOpus).toBeUndefined();
    expect(snap.windows.sevenDaySonnet!.resetsAt).toBeUndefined();
    expect(parseUsage({ foo: 1 })).toBeUndefined();
    expect(hasReset(snap.windows.fiveHour!, Date.parse('2026-09-25T19:10:01Z'))).toBe(true);
  });

  async function setup(fetchUsage: FetchUsage, readClaudeCache?: () => Promise<ClaudeUsageCache | undefined>) {
    const vault = new Vault(memorySecrets(), memoryState());
    const cache = new UsageCache(memoryState());
    const switcher = new Switcher(paths, vault);
    let now = 1_000_000;
    const service = new UsageService(vault, cache, fetchUsage, { readClaudeCache, now: () => now });
    return { vault, cache, switcher, service, tick: (ms: number) => (now += ms), now: () => now };
  }

  it('busca ativa e parada, respeita intervalos e ignora token vencido', async () => {
    const calls: string[] = [];
    const s = await setup(async (token) => {
      calls.push(token);
      return parseUsage(body, s.now());
    });
    const expired = (tag: string) => {
      const c = creds(tag, 'org-' + tag);
      c.claudeAiOauth.expiresAt = 0;
      return c;
    };
    await login('b', 'org-b');
    const b = await s.switcher.saveActive();
    await login('a', 'org-a');
    const a = await s.switcher.saveActive();
    // Conta C parada com access token vencido: não consulta.
    await s.vault.save({ credentials: expired('c'), oauthAccount: account('c', 'org-c') });

    const state = await s.switcher.state();
    expect(await s.service.refresh(state)).toBe(true);
    expect(calls.sort()).toEqual(['access-a', 'access-b']);
    expect(s.cache.get(a!.id)!.windows.fiveHour!.utilization).toBe(26);

    calls.length = 0;
    s.tick(30_000);
    expect(await s.service.refresh(state)).toBe(false);
    s.tick(31_000);
    await s.service.refresh(state);
    expect(calls).toEqual(['access-a']);
    expect(s.cache.get(b!.id)).toBeDefined();

    await s.vault.remove(b!.id);
    await s.service.refresh(state, true);
    expect(s.cache.get(b!.id)).toBeUndefined();
  });

  it('intervalo das contas paradas pode mudar em tempo real (troca automática lê mais seguido)', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault);
    let now = 1_000_000;
    let fast = false;
    const calls: string[] = [];
    const service = new UsageService(vault, new UsageCache(memoryState()), async (t) => (calls.push(t), parseUsage(body, now)), {
      now: () => now,
      inactiveIntervalMs: () => (fast ? 2 * 60_000 : 5 * 60_000),
    });
    await login('b', 'org-b');
    await switcher.saveActive();
    await login('a', 'org-a');
    await switcher.saveActive();
    const state = await switcher.state();
    await service.refresh(state);
    calls.length = 0;

    now += 2 * 60_000 + 1;
    await service.refresh(state);
    expect(calls).toEqual(['access-a']);
    calls.length = 0;
    fast = true;
    now += 2 * 60_000 + 1;
    await service.refresh(state);
    expect(calls.sort()).toEqual(['access-a', 'access-b']);
  });

  it('sem rede, usa o cache do Claude Code para a conta ativa', async () => {
    const s = await setup(
      async () => undefined,
      async () => ({ accountUuid: 'uuid-a', fetchedAt: 999, utilization: body }),
    );
    await login('a', 'org1');
    const a = await s.switcher.saveActive();
    expect(await s.service.refresh(await s.switcher.state())).toBe(true);
    expect(s.cache.get(a!.id)).toMatchObject({ fetchedAt: 999, windows: { sevenDay: { utilization: 13.5 } } });
  });

  it('lê cachedUsageUtilization de ~/.claude.json', async () => {
    await login('a', 'org1', { cachedUsageUtilization: { fetchedAtMs: 5, accountUuid: 'uuid-a', utilization: body } });
    expect(await readClaudeUsageCache(paths)).toEqual({ accountUuid: 'uuid-a', fetchedAt: 5, utilization: body });
  });
});

describe('renovação de token', () => {
  const DAY = 24 * 60 * 60 * 1000;

  function fakeFetch(status: number, body: unknown, seen?: { url?: string; init?: RequestInit }) {
    return (async (url: string, init?: RequestInit) => {
      if (seen) Object.assign(seen, { url, init });
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
  }

  it('manda o pedido como o Claude Code e monta as credenciais novas', async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const refresh = createTokenRefresher(
      fakeFetch(200, { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, refresh_token_expires_in: 30 * 86400, scope: 'user:inference user:profile' }, seen),
      () => 1000,
    );
    const c = creds('a', 'org1');
    c.claudeAiOauth.scopes = ['user:inference', 'user:profile'];
    const res = await refresh(c);

    expect(seen.url).toBe('https://platform.claude.com/v1/oauth/token');
    expect(JSON.parse(seen.init!.body as string)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-a',
      client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
      scope: 'user:inference user:profile',
    });
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;
    expect(res.credentials.organizationUuid).toBe('org1');
    expect(res.credentials.claudeAiOauth).toMatchObject({
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      expiresAt: 1000 + 3600_000,
      refreshTokenExpiresAt: 1000 + 30 * DAY,
      subscriptionType: 'max',
    });
  });

  it('invalid_grant condena; outros erros não', async () => {
    expect((await createTokenRefresher(fakeFetch(400, { error: 'invalid_grant' }))(creds('a', 'o'))).kind).toBe('invalid');
    expect((await createTokenRefresher(fakeFetch(400, { error: 'invalid_scope' }))(creds('a', 'o'))).kind).toBe('error');
    expect((await createTokenRefresher(fakeFetch(503, {}))(creds('a', 'o'))).kind).toBe('error');
    const offline = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect(await createTokenRefresher(offline)(creds('a', 'o'))).toEqual({ kind: 'error', message: 'offline' });
  });

  async function keepAliveSetup(refresh: RefreshTokens) {
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault);
    let now = 100 * DAY;
    const keepAlive = new KeepAlive(switcher, vault, refresh, { now: () => now });
    const withExpiry = (tag: string, org: string, expiresAt: number) => {
      const c = creds(tag, org);
      c.claudeAiOauth.refreshTokenExpiresAt = expiresAt;
      return c;
    };
    return { vault, switcher, keepAlive, withExpiry, now: () => now, tick: (ms: number) => (now += ms) };
  }

  it('renova só contas paradas perto de expirar e nunca a ativa', async () => {
    const calls: string[] = [];
    const s = await keepAliveSetup(async (c) => {
      calls.push(c.claudeAiOauth.refreshToken);
      return {
        kind: 'ok',
        credentials: { ...c, claudeAiOauth: { ...c.claudeAiOauth, refreshToken: c.claudeAiOauth.refreshToken + '-new', refreshTokenExpiresAt: s.now() + 30 * DAY } },
      };
    });
    const soon = s.now() + 3 * DAY;
    const later = s.now() + 20 * DAY;
    const b = await s.vault.save({ credentials: s.withExpiry('b', 'org-b', soon), oauthAccount: account('b', 'org-b') });
    await s.vault.save({ credentials: s.withExpiry('c', 'org-c', later), oauthAccount: account('c', 'org-c') });
    // Conta A ativa, também perto de expirar: é do Claude Code.
    await login('a', 'org-a');
    await s.vault.save({ credentials: s.withExpiry('a', 'org-a', soon), oauthAccount: account('a', 'org-a') });
    await fs.writeFile(paths.credentialsFile, JSON.stringify(s.withExpiry('a', 'org-a', soon)));

    const outcomes = await s.keepAlive.run();
    expect(calls).toEqual(['refresh-b']);
    expect(outcomes.map((o) => [o.meta.id, o.outcome])).toEqual([[b.id, 'renewed']]);
    const saved = await s.vault.load(b.id);
    expect(saved!.credentials.claudeAiOauth.refreshToken).toBe('refresh-b-new');
    expect(saved!.oauthAccount.emailAddress).toBe('b@example.com');
    expect(s.vault.find(b.id)!.renewedAt).toBe(s.now());

    // Já renovada: não repete.
    expect(await s.keepAlive.run()).toEqual([]);
    expect(calls).toEqual(['refresh-b']);
  });

  it('refresh recusado marca a conta como precisando de login; login novo limpa', async () => {
    const s = await keepAliveSetup(async () => ({ kind: 'invalid', status: 400 }));
    const b = await s.vault.save({ credentials: s.withExpiry('b', 'org-b', s.now() + DAY), oauthAccount: account('b', 'org-b') });
    const [o] = await s.keepAlive.run();
    expect(o.outcome).toBe('needsLogin');
    expect(s.vault.find(b.id)!.needsLogin).toBe(true);
    expect(tokenHealth(s.vault.find(b.id)!)).toBe('expired');
    expect(await s.keepAlive.run()).toEqual([]);

    await s.vault.save({ credentials: s.withExpiry('b2', 'org-b', s.now() + 30 * DAY), oauthAccount: account('b', 'org-b') });
    expect(s.vault.find(b.id)!.needsLogin).toBeUndefined();
  });

  it('erro de rede não marca nada e tenta de novo na próxima', async () => {
    let fail = true;
    const s = await keepAliveSetup(async (c) => (fail ? { kind: 'error', message: 'offline' } : { kind: 'ok', credentials: c }));
    const b = await s.vault.save({ credentials: s.withExpiry('b', 'org-b', s.now() + DAY), oauthAccount: account('b', 'org-b') });
    expect((await s.keepAlive.run())[0].outcome).toBe('error');
    expect(s.vault.find(b.id)!.needsLogin).toBeUndefined();
    fail = false;
    expect((await s.keepAlive.run())[0].outcome).toBe('renewed');
  });

  it('trava de arquivo: segunda janela pula, trava velha é descartada', async () => {
    const lock = path.join(home, 'lock', 'keepalive.lock');
    let inner: unknown = 'not-run';
    const outer = await withFileLock(lock, async () => {
      inner = await withFileLock(lock, async () => 'ran');
      return 'outer';
    });
    expect(outer).toBe('outer');
    expect(inner).toBeUndefined();

    await fs.writeFile(lock, 'morto');
    const old = new Date(Date.now() - 10 * 60 * 1000);
    await fs.utimes(lock, old, old);
    expect(await withFileLock(lock, async () => 'ran')).toBe('ran');
    await expect(fs.stat(lock)).rejects.toThrow();
  });
});

describe('view model do painel', () => {
  it('iniciais e cor estáveis', () => {
    expect(initialsOf('Claude05')).toBe('C05');
    expect(initialsOf('Maria Souza')).toBe('MS');
    expect(initialsOf('gabriel')).toBe('GA');
    expect(hueOf('x:1')).toBe(hueOf('x:1'));
    expect(usageLevel(69)).toBe('ok');
    expect(usageLevel(70)).toBe('warn');
    expect(usageLevel(90)).toBe('danger');
  });

  it('separa a ativa, marca janela resetada e uso desatualizado', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const cache = new UsageCache(memoryState());
    const switcher = new Switcher(paths, vault);
    await login('b', 'org-b');
    const b = await switcher.saveActive('Colega');
    await login('a', 'org-a');
    const a = await switcher.saveActive('Gabriel');
    const now = Date.parse('2026-09-25T18:00:00Z');
    await cache.set(a!.id, { fetchedAt: now - 1000, windows: { fiveHour: { utilization: 91.4, resetsAt: now + 3600_000 } } });
    await cache.set(b!.id, { fetchedAt: now - 5 * 3600_000, windows: { fiveHour: { utilization: 50, resetsAt: now - 1 }, sevenDay: { utilization: 20 } } });

    const vm = buildViewModel(await switcher.state(), vault.list(), cache, true, now);
    expect(vm.active!.label).toBe('Gabriel');
    expect(vm.active!.usage[0]).toMatchObject({ key: 'fiveHour', pct: 91, level: 'danger', reset: false });
    expect(vm.others.map((o) => o.label)).toEqual(['Colega']);
    expect(vm.others[0].usageStale).toBe(true);
    expect(vm.others[0].usage[0]).toMatchObject({ reset: true, pct: 0 });

    const hidden = buildViewModel(await switcher.state(), vault.list(), cache, false, now);
    expect(hidden.active!.usage).toEqual([]);
  });

  it('conta não salva vira card ativo; login trocado vira aviso', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const cache = new UsageCache(memoryState());
    const switcher = new Switcher(paths, vault);
    await login('a', 'org-a');
    const vm = buildViewModel(await switcher.state(), vault.list(), cache, true);
    expect(vm.active).toMatchObject({ unsaved: true, email: 'a@example.com' });

    await switcher.saveActive('A');
    await fs.writeFile(paths.credentialsFile, JSON.stringify(creds('x', 'org-x')));
    const mm = buildViewModel(await switcher.state(), vault.list(), cache, true);
    expect(mm.banner).toEqual({ kind: 'mismatch', expected: 'A', tokenOwner: undefined });
  });
});

describe('bloqueio e conta anterior', () => {
  it('bloqueia tirando o login dos arquivos e desbloqueia trocando de volta', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault);
    await login('a', 'org-a');
    const a = await switcher.saveActive();

    const locked = await switcher.lock();
    expect(locked!.id).toBe(a!.id);
    expect(await readCredentials(paths)).toBeUndefined();
    expect(await readOauthAccount(paths)).toBeUndefined();
    expect(await switcher.state()).toMatchObject({ kind: 'locked', meta: { id: a!.id } });

    await switcher.switchTo(a!.id);
    expect((await switcher.state()).kind).toBe('ok');
    expect(vault.lockedId()).toBeUndefined();
  });

  it('sessão antiga renovando durante o bloqueio: guarda o token e mantém bloqueado', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault);
    await login('a', 'org-a');
    const a = await switcher.saveActive();
    await switcher.lock();

    const rotated = creds('a', 'org-a');
    rotated.claudeAiOauth.refreshToken = 'refresh-a-rotated';
    await fs.writeFile(paths.credentialsFile, JSON.stringify(rotated));

    expect((await switcher.state()).kind).toBe('locked');
    expect(await readCredentials(paths)).toBeUndefined();
    expect((await vault.load(a!.id))!.credentials.claudeAiOauth.refreshToken).toBe('refresh-a-rotated');
  });

  it('tokens sem perfil (sem bloqueio) viram mismatch com o dono identificado', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault);
    await login('a', 'org-a');
    const a = await switcher.saveActive();
    await patchOauthAccount(paths, undefined);
    expect(await switcher.state()).toMatchObject({ kind: 'mismatch', tokenOwner: { id: a!.id } });
  });

  it('lembra a conta anterior para o atalho de alternar', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault);
    await login('b', 'org-b');
    const b = await switcher.saveActive();
    await login('a', 'org-a');
    const a = await switcher.saveActive();
    await switcher.switchTo(b!.id);
    expect(vault.previousId()).toBe(a!.id);
    await switcher.switchTo(a!.id);
    expect(vault.previousId()).toBe(b!.id);
    await vault.remove(b!.id);
    expect(vault.previousId()).toBeUndefined();
  });
});

describe('alertas de limite', () => {
  const now = 1_000_000;
  const snap = (five: number, week: number, resetsAt = now + 3600_000) => ({
    fetchedAt: now,
    windows: { fiveHour: { utilization: five, resetsAt }, sevenDay: { utilization: week, resetsAt: now + 5 * 86400_000 } },
  });

  it('avisa cada limiar uma vez por janela, só o maior quando cruza vários', () => {
    const sent = new Set<string>();
    let r = thresholdAlerts('a', snap(50, 10), [80, 95], sent, now);
    expect(r.alerts).toEqual([]);

    r = thresholdAlerts('a', snap(97, 10), [80, 95], sent, now);
    expect(r.alerts).toEqual([{ accountId: 'a', key: 'fiveHour', threshold: 95, pct: 97, resetsAt: now + 3600_000 }]);
    r.seen.forEach((k) => sent.add(k));
    expect(thresholdAlerts('a', snap(99, 10), [80, 95], sent, now).alerts).toEqual([]);

    // Janela nova (outro resetsAt): pode avisar de novo.
    expect(thresholdAlerts('a', snap(85, 10, now + 7200_000), [80, 95], sent, now).alerts[0].threshold).toBe(80);
    expect(alertKey({ accountId: 'a', key: 'fiveHour', threshold: 80, resetsAt: 5 * 60_000 })).toBe('a|fiveHour|5|80');
  });

  it('a mesma janela com resets_at variando em milissegundos não repete o aviso', () => {
    // Valores reais da API em leituras seguidas da mesma janela de 5h.
    expect(windowId(1796764199549)).toBe(windowId(1796764200081));
    expect(windowId(1796764199850)).toBe(windowId(1796764200199));
    expect(windowId(1796764200000)).not.toBe(windowId(1796764200000 + 3600_000));
    expect(windowId(undefined)).toBe('none');
    const sent = new Set<string>();
    const at = (ms: number) => ({ fetchedAt: now, windows: { fiveHour: { utilization: 85, resetsAt: ms } } });
    const first = thresholdAlerts('a', at(now + 3600_000 - 150), [80], sent, now);
    first.seen.forEach((k) => sent.add(k));
    expect(first.alerts).toHaveLength(1);
    expect(thresholdAlerts('a', at(now + 3600_000 + 81), [80], sent, now).alerts).toEqual([]);
  });

  it('lembrete de reset só quando a janela chegou perto do limite', () => {
    expect(resetReminderAt(snap(85, 0), 80, now)).toBe(now + 3600_000);
    expect(resetReminderAt(snap(40, 0), 80, now)).toBeUndefined();
    expect(resetReminderAt(snap(85, 0, now - 1), 80, now)).toBeUndefined();
  });

  it('sugere só contas da mesma pessoa, com folga e login válido', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const cache = new UsageCache(memoryState());
    const mk = async (tag: string, owner?: string) => {
      const m = await vault.save({ credentials: creds(tag, 'org-' + tag), oauthAccount: account(tag, 'org-' + tag) });
      if (owner) await vault.updateMeta(m.id, { owner });
      return vault.find(m.id)!;
    };
    const mine1 = await mk('m1', 'Gabriel');
    const mine2 = await mk('m2', ' gabriel ');
    const colleague = await mk('c1', 'Maria');
    await cache.set(mine1.id, snap(96, 20));
    await cache.set(mine2.id, snap(30, 40));
    await cache.set(colleague.id, snap(0, 0));

    expect(suggestAlternative(mine1, vault.list(), cache, { now })).toEqual({ account: mine2, pct: 40 });
    await cache.set(mine2.id, snap(30, 75));
    expect(suggestAlternative(mine1, vault.list(), cache, { now })).toBeUndefined();
    await cache.set(mine1.id, snap(50, 20));
    expect(suggestAlternative(mine1, vault.list(), cache, { now })).toBeUndefined();
  });
});

describe('tempo de uso por conta', () => {
  it('soma minutos por dia, guarda o pico e resume 7 dias', async () => {
    const log = new ActivityLog(memoryState());
    const day = (d: number) => new Date(2026, 8, d, 12).getTime();
    await log.addMinutes('a', 30, day(20));
    await log.addMinutes('a', 15, day(25));
    await log.addMinutes('a', 5, day(25));
    await log.recordPeak('a', 42.4, day(25));
    await log.recordPeak('a', 10, day(25));

    const sum = log.summary('a', day(25));
    expect(sum.today).toBe(20);
    expect(sum.total).toBe(50);
    expect(sum.days).toHaveLength(7);
    expect(sum.days[6]).toEqual({ day: dayKey(day(25)), minutes: 20, peak5h: 42 });
    expect(sum.days[1]).toMatchObject({ day: dayKey(day(20)), minutes: 30 });
    expect(log.summary('outra', day(25)).total).toBe(0);
  });
});

describe('encerrar sessões', () => {
  it('SIGTERM no Unix, taskkill no Windows, ignora quem já saiu', async () => {
    const killed: number[] = [];
    const n = await terminateClaudeProcesses(
      [{ pid: 1, args: [] }, { pid: 2, args: [] }],
      'linux',
      undefined,
      (pid) => {
        if (pid === 2) throw new Error('ESRCH');
        killed.push(pid);
      },
    );
    expect(n).toBe(1);
    expect(killed).toEqual([1]);
    const calls: string[][] = [];
    await terminateClaudeProcesses([{ pid: 9, args: [] }], 'win32', async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { code: 0, stdout: '', stderr: '' };
    });
    expect(calls).toEqual([['taskkill', '/PID', '9']]);
  });
});

describe.skipIf(isWindows)('histórico privado', () => {
  async function seed() {
    await fs.mkdir(path.join(paths.configDir, 'projects', 'p1'), { recursive: true });
    await fs.writeFile(path.join(paths.configDir, 'projects', 'p1', 's.jsonl'), 'conversa do A');
    await fs.writeFile(path.join(paths.configDir, 'history.jsonl'), 'prompt do A\n');
    await fs.writeFile(path.join(paths.configDir, 'settings.json'), '{}');
  }
  const read = (rel: string) => fs.readFile(path.join(paths.configDir, rel), 'utf8');

  it('liga movendo os dados, separa por conta e desliga devolvendo tudo', async () => {
    await seed();
    const ph = new PrivateHistory(paths.configDir, 'linux');
    expect(await ph.status()).toBe('off');

    await ph.enable('A');
    expect(await ph.status()).toBe('on');
    expect(await read('projects/p1/s.jsonl')).toBe('conversa do A');
    expect(await ph.currentSlotOwner(['B', 'A'])).toBe('A');
    // O que não é pessoal não é tocado.
    expect((await fs.lstat(path.join(paths.configDir, 'settings.json'))).isSymbolicLink()).toBe(false);

    await ph.activate('B');
    expect(await read('history.jsonl')).toBe('');
    await expect(read('projects/p1/s.jsonl')).rejects.toThrow();
    await fs.appendFile(path.join(paths.configDir, 'history.jsonl'), 'prompt do B\n');

    await ph.activate('A');
    expect(await read('history.jsonl')).toBe('prompt do A\n');

    await ph.disable('A');
    expect(await ph.status()).toBe('off');
    expect((await fs.lstat(path.join(paths.configDir, 'projects'))).isDirectory()).toBe(true);
    expect(await read('projects/p1/s.jsonl')).toBe('conversa do A');
    // Os dados do B continuam guardados.
    expect(await fs.readFile(path.join(ph.slot('B'), 'history.jsonl'), 'utf8')).toBe('prompt do B\n');
  });

  it('não sobrescreve pasta real nem mistura históricos', async () => {
    await seed();
    const ph = new PrivateHistory(paths.configDir, 'linux');
    await expect(ph.activate('A')).rejects.toThrow(PrivateHistoryError);
    await fs.mkdir(path.join(ph.slot('A'), 'projects'), { recursive: true });
    await expect(ph.enable('A')).rejects.toThrow(PrivateHistoryError);
    expect(await read('projects/p1/s.jsonl')).toBe('conversa do A');
    expect(PRIVATE_ITEMS.map((i) => i.name)).toContain('history.jsonl');
  });

  it('Windows não é suportado', async () => {
    await expect(new PrivateHistory(paths.configDir, 'win32').enable('A')).rejects.toThrow(PrivateHistoryError);
  });
});

describe('diagnóstico', () => {
  it('mascara emails', () => {
    expect(redactEmail('gabriel@empresa.com')).toBe('g•••@empresa.com');
    expect(redactEmail('sem-arroba')).toBe('•••');
  });
});

describe('traduções', () => {
  const load = (f: string) => JSON.parse(require('fs').readFileSync(path.join(__dirname, '..', f), 'utf8')) as Record<string, string>;
  const placeholders = (s: string) => (s.match(/\{\d+\}/g) ?? []).sort().join();

  it('todo texto do código tem tradução pt-BR com os mesmos {0}', () => {
    const en = load('l10n/bundle.l10n.json');
    const pt = load('l10n/bundle.l10n.pt-br.json');
    const missing = Object.keys(en).filter((k) => !(k in pt));
    expect(missing).toEqual([]);
    const broken = Object.keys(en).filter((k) => placeholders(k) !== placeholders(pt[k]));
    expect(broken).toEqual([]);
  });

  it('package.nls tem as mesmas chaves nos dois idiomas', () => {
    expect(Object.keys(load('package.nls.pt-br.json')).sort()).toEqual(Object.keys(load('package.nls.json')).sort());
  });
});

describe('manifesto', () => {
  it('o painel webview não reutiliza o ID da TreeView antiga (0.6)', () => {
    const pkg = JSON.parse(require('fs').readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const views = pkg.contributes.views.tagTeam;
    expect(views).toEqual([
      expect.objectContaining({ type: 'webview', id: 'tagTeam.accountsView' }),
      expect.not.objectContaining({ type: 'webview' }),
    ]);
    expect(views[1].id).toBe('tagTeam.projectsView');
    expect(JSON.stringify(pkg.contributes)).not.toContain('tagTeam.list');
  });
});

describe('projetos', () => {
  async function tree(spec: Record<string, string>) {
    const root = path.join(home, 'Development');
    for (const [rel, content] of Object.entries(spec)) {
      const full = path.join(root, rel);
      await fs.mkdir(path.dirname(full), { recursive: true });
      if (rel.endsWith('/')) await fs.mkdir(full, { recursive: true });
      else await fs.writeFile(full, content);
    }
    return root;
  }

  it('lista subpastas com tipo detectado, ignorando ocultas e dependências', async () => {
    const root = await tree({
      'clients/caffezia/app/.git/HEAD': 'ref: refs/heads/main\n',
      'clients/caffezia/app/package.json': '{}',
      'clients/gurufood/.git/HEAD': 'ref: refs/heads/develop\n',
      'personal/korvio/pyproject.toml': '',
      'personal/korvio/node_modules/x/': '',
      'personal/.secret/': '',
      'sandbox/': '',
    });
    const top = await listFolders(root);
    expect(top.map((f) => [f.name, f.hasChildren])).toEqual([
      ['clients', true],
      ['personal', true],
      ['sandbox', false],
    ]);
    const clients = await listFolders(path.join(root, 'clients'));
    expect(clients.map((c) => c.name)).toEqual(['caffezia', 'gurufood']);
    expect(clients[1].kinds).toEqual(['git']);
    const caffezia = await listFolders(path.join(root, 'clients', 'caffezia'));
    expect(caffezia[0].kinds).toEqual(['git', 'node']);
    const personal = await listFolders(path.join(root, 'personal'));
    expect(personal).toEqual([expect.objectContaining({ name: 'korvio', kinds: ['python'], hasChildren: false })]);
  });

  it('lê a branch do git, inclusive em worktree e HEAD destacado', async () => {
    const root = await tree({
      'a/.git/HEAD': 'ref: refs/heads/feature/x\n',
      'b/.git': 'gitdir: ../gitdirs/b\n',
      'gitdirs/b/HEAD': 'ref: refs/heads/main\n',
      'c/.git/HEAD': '0123456789abcdef0123456789abcdef01234567\n',
      'd/': '',
    });
    expect(await gitBranch(path.join(root, 'a'))).toBe('feature/x');
    expect(await gitBranch(path.join(root, 'b'))).toBe('main');
    expect(await gitBranch(path.join(root, 'c'))).toBe('0123456');
    expect(await gitBranch(path.join(root, 'd'))).toBeUndefined();
  });

  it('varre até a profundidade pedida para a busca rápida', async () => {
    const root = await tree({ 'clients/imex/api/deep/x/': '', 'personal/korvio/': '' });
    const found = await scanProjects([root], 3);
    expect(found.map((p) => p.relative)).toEqual(['clients', 'clients/imex', 'clients/imex/api', 'personal', 'personal/korvio']);
    expect(found.every((p) => p.root === root)).toBe(true);
  });

  it('guarda apelido, ocultos, favoritos e conta herdada pela pasta-mãe', async () => {
    const store = new ProjectStore(memoryState());
    const imex = path.join(home, 'Development', 'clients', 'imex-medical');
    await store.setAlias(imex, 'Imex Medical');
    expect(store.displayName(imex)).toBe('Imex Medical');
    expect(store.displayName(imex + path.sep)).toBe('Imex Medical');
    await store.setAlias(imex, 'imex-medical');
    expect(store.alias(imex)).toBeUndefined();

    await store.setHidden(imex, true);
    expect(store.isHidden(imex)).toBe(true);
    await store.setHidden(imex, false);
    expect(store.isHidden(imex)).toBe(false);

    await store.setFavorite(imex, true);
    await store.setFavorite(imex, true);
    expect(store.favorites()).toEqual([imex]);

    await store.setAccount(imex, 'claude05@imex.com');
    expect(store.accountFor(path.join(imex, 'api', 'src'))).toEqual({ email: 'claude05@imex.com', from: imex });
    expect(store.accountFor(path.join(home, 'Development', 'personal'))).toBeUndefined();
    await store.setAccount(imex, undefined);
    expect(store.accountFor(imex)).toBeUndefined();
  });
});

describe('sincronização entre máquinas', () => {
  /** Duas máquinas: keyring e estado local separados; o estado sincronizado (Settings Sync) é compartilhado. */
  function twoMachines() {
    const synced = memoryState();
    let clock = 1_000;
    const tick = () => (clock += 10);
    const machine = () => {
      const secrets = memorySecrets();
      const local = memoryState();
      const dir = new AccountDirectory(synced, () => true, tick);
      return { secrets, vault: new Vault(secrets, local, dir), dir };
    };
    return { a: machine(), b: machine(), synced };
  }
  const snap = (tag: string) => ({ credentials: creds(tag, 'org-' + tag), oauthAccount: account(tag, 'org-' + tag) });

  it('publica só metadados, nunca tokens', async () => {
    const { a, synced } = twoMachines();
    await a.vault.save(snap('x'), 'Conta X');
    await a.vault.setPin('uuid-x:org-x', '1234');
    const raw = JSON.stringify(synced.get(SYNC_ACCOUNTS_KEY));
    expect(raw).toContain('Conta X');
    expect(raw).not.toContain('access-x');
    expect(raw).not.toContain('refresh-x');
    expect(raw).not.toContain('1234');
  });

  it('conta salva em A aparece em B para entrar; o login em B herda apelido, dono e PIN', async () => {
    const { a, b } = twoMachines();
    const x = await a.vault.save(snap('x'), 'Conta X');
    await a.vault.updateMeta(x.id, { owner: 'Gabriel' });
    await a.vault.setPin(x.id, '1234');

    expect(b.vault.remote().map((r) => [r.label, r.owner])).toEqual([['Conta X', 'Gabriel']]);

    // Login da mesma conta em B (tokens próprios de B).
    const inB = await b.vault.save(snap('x'));
    expect(inB).toMatchObject({ label: 'Conta X', owner: 'Gabriel', locked: true });
    expect(await b.vault.checkPin(x.id, '1234')).toBe(true);
    expect(await b.vault.checkPin(x.id, '0000')).toBe(false);
    expect(b.vault.remote()).toEqual([]);
    // Tokens de cada máquina continuam separados.
    expect((await b.vault.load(x.id))!.credentials.claudeAiOauth.accessToken).toBe('access-x');
  });

  it('renomear, trocar dono e PIN em uma máquina chega na outra', async () => {
    const { a, b } = twoMachines();
    const x = await a.vault.save(snap('x'), 'X');
    await b.vault.save(snap('x'));
    await a.vault.rename(x.id, 'Novo nome');
    await a.vault.setPin(x.id, '9999');

    expect(await b.vault.applyDirectory()).toBe(true);
    expect(b.vault.find(x.id)).toMatchObject({ label: 'Novo nome', locked: true });
    expect(await b.vault.checkPin(x.id, '9999')).toBe(true);
    expect(await b.vault.applyDirectory()).toBe(false);

    await b.vault.setPin(x.id, undefined);
    await a.vault.applyDirectory();
    expect(a.vault.find(x.id)!.locked).toBeFalsy();
    expect(await a.vault.checkPin(x.id, 'qualquer')).toBe(true);
  });

  it('renovar token não publica nada', async () => {
    const { a, synced } = twoMachines();
    const x = await a.vault.save(snap('x'), 'X');
    const before = JSON.stringify(synced.get(SYNC_ACCOUNTS_KEY));
    const rotated = snap('x');
    rotated.credentials.claudeAiOauth.refreshToken = 'refresh-x-2';
    await a.vault.save(rotated);
    expect(JSON.stringify(synced.get(SYNC_ACCOUNTS_KEY))).toBe(before);
    expect(a.vault.find(x.id)!.label).toBe('X');
  });

  it('remover de todas as máquinas propaga; remover só desta máquina mantém para entrar de novo', async () => {
    const { a, b } = twoMachines();
    const x = await a.vault.save(snap('x'), 'X');
    const y = await a.vault.save(snap('y'), 'Y');
    await b.vault.save(snap('x'));
    await b.vault.save(snap('y'));

    await a.vault.remove(y.id, false);
    await b.vault.applyDirectory();
    expect(b.vault.find(y.id)).toBeDefined();
    expect(a.vault.remote().map((r) => r.id)).toEqual([y.id]);

    await a.vault.remove(x.id, true);
    await b.vault.applyDirectory();
    expect(b.vault.find(x.id)).toBeUndefined();
    expect(await b.vault.load(x.id)).toBeUndefined();
    expect(b.vault.remote().map((r) => r.id)).toEqual([]);
  });

  it('contas antigas (antes da sincronização) são publicadas na primeira vez', async () => {
    const synced = memoryState();
    const secrets = memorySecrets();
    const local = memoryState();
    await new Vault(secrets, local).save(snap('x'), 'Antiga');
    const vault = new Vault(secrets, local, new AccountDirectory(synced));
    await vault.applyDirectory();
    expect(Object.values(synced.get<Record<string, { label: string }>>(SYNC_ACCOUNTS_KEY)!).map((e) => e.label)).toEqual(['Antiga']);
  });

  it('desligado, não publica nem lista contas remotas', async () => {
    const synced = memoryState();
    const vault = new Vault(memorySecrets(), memoryState(), new AccountDirectory(synced, () => false));
    await vault.save(snap('x'), 'X');
    expect(synced.get(SYNC_ACCOUNTS_KEY)).toBeUndefined();
    expect(vault.remote()).toEqual([]);
  });
});

describe('projetos com chaves portáveis', () => {
  it('guarda relativo à pasta de projetos e resolve em outro disco', async () => {
    const synced = memoryState();
    const machineA = new ProjectStore(synced, () => ['/media/gabriel/ARQUIVOS1/Development']);
    const machineB = new ProjectStore(synced, () => ['/home/outro/Development']);
    await machineA.setAlias('/media/gabriel/ARQUIVOS1/Development/clients/imex-medical', 'Imex');
    await machineA.setFavorite('/media/gabriel/ARQUIVOS1/Development/personal/korvio', true);
    await machineA.setAccount('/media/gabriel/ARQUIVOS1/Development/clients/imex-medical', 'c5@imex.com');

    expect(machineA.key('/media/gabriel/ARQUIVOS1/Development/clients/imex-medical')).toBe('@Development/clients/imex-medical');
    expect(machineB.displayName('/home/outro/Development/clients/imex-medical')).toBe('Imex');
    expect(machineB.favorites()).toEqual([path.resolve('/home/outro/Development', 'personal', 'korvio')]);
    expect(machineB.accountFor('/home/outro/Development/clients/imex-medical/api')?.email).toBe('c5@imex.com');
  });

  it('converte preferências antigas (caminho absoluto) para a chave portável', async () => {
    const state = memoryState();
    await state.update('tagTeam.projects', { aliases: { '/d/Development/a': 'A' }, hidden: ['/d/Development/b'], favorites: [], accounts: {} });
    const store = new ProjectStore(state, () => ['/d/Development']);
    expect(store.alias('/d/Development/a')).toBe('A');
    expect(store.isHidden('/d/Development/b')).toBe(true);
    await store.setFavorite('/d/Development/a', true);
    expect(state.get<{ aliases: Record<string, string> }>('tagTeam.projects')!.aliases).toEqual({ '@Development/a': 'A' });
  });
});

describe('contagem regressiva', () => {
  const M = 60_000;
  it('nunca mostra 60m e arredonda para cima', () => {
    expect(countdownText(119.6 * M, 0)).toBe('2h 00m');
    expect(countdownText(119 * M, 0)).toBe('1h 59m');
    expect(countdownText(60 * M, 0)).toBe('1h 00m');
    expect(countdownText(59.2 * M, 0)).toBe('1h 00m');
    expect(countdownText(30 * 1000, 0)).toBe('1m');
    expect(countdownText(-5, 0)).toBe('1m');
    expect(countdownText((3 * 1440 + 9 * 60 + 30) * M, 0)).toBe('3d 9h');
  });
});

describe('painel (webview)', () => {
  it('não usa style="" inline, que a CSP do webview descarta', () => {
    const js = require('fs').readFileSync(path.join(__dirname, '..', 'media', 'sidebar.js'), 'utf8') as string;
    expect(js).not.toMatch(/style="/);
    expect(js).toContain("setProperty('--pct'");
  });
});

describe('trava de renovação do Claude Code', () => {
  it('segura durante a operação e solta no fim', async () => {
    const lock = refreshLockPath(paths.configDir);
    let seenInside = false;
    await withClaudeRefreshLock(paths.configDir, async () => {
      seenInside = (await fs.stat(lock)).isDirectory();
    });
    expect(seenInside).toBe(true);
    await expect(fs.stat(lock)).rejects.toThrow();
  });

  it('espera uma trava viva e desiste no tempo limite; descarta uma abandonada', async () => {
    const lock = refreshLockPath(paths.configDir);
    await fs.mkdir(lock, { recursive: true });
    await expect(withClaudeRefreshLock(paths.configDir, async () => 'x', { timeoutMs: 300, pollMs: 50 })).rejects.toThrow(ClaudeLockBusyError);

    const old = new Date(Date.now() - 2 * 60_000);
    await fs.utimes(lock, old, old);
    expect(await withClaudeRefreshLock(paths.configDir, async () => 'ok', { timeoutMs: 300, pollMs: 50 })).toBe('ok');
  });

  it('libera quando a outra sessão solta a trava', async () => {
    const lock = refreshLockPath(paths.configDir);
    await fs.mkdir(lock, { recursive: true });
    setTimeout(() => void fs.rm(lock, { recursive: true, force: true }), 150);
    expect(await withClaudeRefreshLock(paths.configDir, async () => 'ok', { timeoutMs: 2000, pollMs: 50 })).toBe('ok');
  });

  it('informa idade e limpa a trava (e a antiga)', async () => {
    expect(await refreshLockInfo(paths.configDir)).toEqual({ exists: false });
    await fs.mkdir(refreshLockPath(paths.configDir), { recursive: true });
    await fs.mkdir(`${paths.configDir}.lock`, { recursive: true });
    expect((await refreshLockInfo(paths.configDir)).exists).toBe(true);
    expect(await clearRefreshLock(paths.configDir)).toBe(true);
    expect(await refreshLockInfo(paths.configDir)).toEqual({ exists: false });
    await expect(fs.stat(`${paths.configDir}.lock`)).rejects.toThrow();
  });
});

describe('troca com trava e token de destino renovado', () => {
  async function setup(refresh?: RefreshTokens) {
    const vault = new Vault(memorySecrets(), memoryState());
    const locked: boolean[] = [];
    const switcher = new Switcher(paths, vault, {
      refreshLock: async (fn) => {
        locked.push(true);
        return withClaudeRefreshLock(paths.configDir, fn);
      },
      refreshBeforeSwitch: () => refresh,
    });
    await login('b', 'org-b');
    const b = await switcher.saveActive();
    await login('a', 'org-a');
    const a = await switcher.saveActive();
    return { vault, switcher, a: a!, b: b!, locked };
  }
  const expireB = async (vault: Vault, id: string) => {
    const s = (await vault.load(id))!;
    s.credentials.claudeAiOauth.expiresAt = Date.now() - 1000;
    await vault.save(s);
  };

  it('troca dentro da trava do Claude Code', async () => {
    const { switcher, b, locked } = await setup();
    await switcher.switchTo(b.id);
    expect(locked).toEqual([true]);
    await expect(fs.stat(refreshLockPath(paths.configDir))).rejects.toThrow();
  });

  it('renova o access token vencido da conta de destino antes de trocar', async () => {
    const calls: string[] = [];
    const { vault, switcher, b } = await setup(async (c) => {
      calls.push(c.claudeAiOauth.refreshToken);
      return { kind: 'ok', credentials: { ...c, claudeAiOauth: { ...c.claudeAiOauth, accessToken: 'access-b-new', refreshToken: 'refresh-b-new', expiresAt: Date.now() + 3600_000 } } };
    });
    await expireB(vault, b.id);
    await switcher.switchTo(b.id);
    expect(calls).toEqual(['refresh-b']);
    expect((await readCredentials(paths))!.claudeAiOauth.accessToken).toBe('access-b-new');
    expect((await vault.load(b.id))!.credentials.claudeAiOauth.refreshToken).toBe('refresh-b-new');
  });

  it('token ainda válido não é renovado', async () => {
    const calls: string[] = [];
    const { vault, switcher, b } = await setup(async (c) => (calls.push('x'), { kind: 'ok', credentials: c }));
    const s = (await vault.load(b.id))!;
    s.credentials.claudeAiOauth.expiresAt = Date.now() + 3600_000;
    await vault.save(s);
    await switcher.switchTo(b.id);
    expect(calls).toEqual([]);
  });

  it('login recusado aborta a troca sem mexer nos arquivos; sem rede, troca com o token antigo', async () => {
    const rejected = await setup(async () => ({ kind: 'invalid', status: 400 }));
    await expireB(rejected.vault, rejected.b.id);
    await expect(rejected.switcher.switchTo(rejected.b.id)).rejects.toThrow(TargetLoginRejectedError);
    expect((await readCredentials(paths))!.claudeAiOauth.accessToken).toBe('access-a');
    expect(rejected.vault.find(rejected.b.id)!.needsLogin).toBe(true);

    const offline = await setup(async () => ({ kind: 'error', message: 'offline' }));
    await expireB(offline.vault, offline.b.id);
    await offline.switcher.switchTo(offline.b.id);
    expect((await readCredentials(paths))!.claudeAiOauth.accessToken).toBe('access-b');
  });
});

describe('formato do Claude Code 2.1.299+', () => {
  it('arquivo só com tokens de MCP (mcpOAuth) é "sem login", não erro de formato', async () => {
    await fs.mkdir(paths.configDir, { recursive: true });
    await fs.writeFile(paths.credentialsFile, JSON.stringify({ mcpOAuth: { 'claude_design|x': { accessToken: 'mcp' } } }));
    expect(await readCredentials(paths)).toBeUndefined();
    const vault = new Vault(memorySecrets(), memoryState());
    expect((await new Switcher(paths, vault).state()).kind).toBe('loggedOut');
  });

  it('credenciais com mcpOAuth junto continuam válidas e viajam no snapshot', async () => {
    await login('a', 'org-a');
    const withMcp = { ...creds('a', 'org-a'), mcpOAuth: { 'claude_design|x': { accessToken: 'mcp-a' } } };
    await fs.writeFile(paths.credentialsFile, JSON.stringify(withMcp));
    const vault = new Vault(memorySecrets(), memoryState());
    const a = await new Switcher(paths, vault).saveActive();
    expect((await vault.load(a!.id))!.credentials.mcpOAuth).toEqual(withMcp.mcpOAuth);
  });

  it('claudeAiOauth quebrado aponta o campo que falta', async () => {
    await fs.mkdir(paths.configDir, { recursive: true });
    await fs.writeFile(paths.credentialsFile, JSON.stringify({ claudeAiOauth: { accessToken: 'x' } }));
    await expect(readCredentials(paths)).rejects.toThrow(/refreshToken/);
  });

  it('arquivo pela metade (gravação em andamento) é relido até ficar completo', async () => {
    await login('a', 'org-a');
    const full = await fs.readFile(paths.credentialsFile, 'utf8');
    await fs.writeFile(paths.credentialsFile, full.slice(0, 10));
    setTimeout(() => void fs.writeFile(paths.credentialsFile, full), 150);
    expect((await readCredentials(paths))!.claudeAiOauth.accessToken).toBe('access-a');
  });

  it('JSON inválido que não se resolve vira erro de formato com detalhe', async () => {
    await fs.mkdir(paths.configDir, { recursive: true });
    await fs.writeFile(paths.credentialsFile, '{ quebrado');
    await expect(readCredentials(paths)).rejects.toThrow(/not valid JSON/);
  });
});

describe('Keychain do macOS (Claude Code 2.1.299+)', () => {
  const value = { ...creds('a', 'org-a'), mcpOAuth: { 'claude_design|x': { accessToken: 'mcp' } } };

  it('lê o valor quando o security devolve hexadecimal (dados não imprimíveis)', async () => {
    const pretty = JSON.stringify(value, null, 2);
    const hex = Buffer.from(pretty, 'utf8').toString('hex');
    const run: CommandRunner = async () => ({ code: 0, stdout: hex + '\n', stderr: '' });
    const store = new KeychainCredentialStore('Claude Code-credentials', 'g', run);
    expect((await store.read())!.claudeAiOauth.accessToken).toBe('access-a');
  });

  it('item só com tokens de MCP é "sem login"', async () => {
    const run: CommandRunner = async () => ({ code: 0, stdout: JSON.stringify({ mcpOAuth: {} }), stderr: '' });
    expect(await new KeychainCredentialStore('svc', 'g', run).read()).toBeUndefined();
  });

  it('erro descreve o formato sem revelar o conteúdo', async () => {
    const secret = 'c2VjcmV0LXRva2VuLWRvLWNsYXVkZQ==';
    const run: CommandRunner = async () => ({ code: 0, stdout: secret, stderr: '' });
    const err = await new KeychainCredentialStore('svc', 'g', run).read().catch((e: Error) => e);
    expect(String(err)).toMatch(/base64-like/);
    expect(String(err)).not.toContain(secret);
    expect(decodeKeychainValue('{"a":1}')).toEqual({ a: 1 });
    expect(decodeKeychainValue('zz')).toBeUndefined();
    expect(describeValueShape('7b7d')).toBe('4 chars, hex');
  });
});

describe('log persistente', () => {
  it('mascara emails, tokens e sequências longas que parecem segredo', () => {
    const line = sanitizeLogLine('switched to gabriel@empresa.com with sk-ant-oat01-abcDEF_123 and c2VjcmV0LXRva2VuLWRvLWNsYXVkZS1jb20tdGFtYW5obw== ok');
    expect(line).toBe('switched to g•••@empresa.com with [token] and [redacted] ok');
    expect(sanitizeLogLine('Claude Code extension 2.1.299 (was 2.1.284)')).toBe('Claude Code extension 2.1.299 (was 2.1.284)');
  });

  it('grava linhas com nível e data, sem quebrar linha', async () => {
    const log = new EventLog(path.join(home, 'log', 'tag-team.log'), 1_000_000, () => new Date('2026-10-16T12:00:00Z'));
    await log.write('info', 'Login state: start → active "Gabriel"');
    await log.write('warn', 'duas\nlinhas');
    expect(await log.tail(10)).toEqual([
      '2026-10-16T12:00:00.000Z [info] Login state: start → active "Gabriel"',
      '2026-10-16T12:00:00.000Z [warn] duas ⏎ linhas',
    ]);
  });

  it('roda o arquivo ao passar do limite e o tail junta os dois', async () => {
    const file = path.join(home, 'log', 'tag-team.log');
    const log = new EventLog(file, 200);
    for (let i = 0; i < 12; i++) await log.write('info', `evento ${i}`);
    expect((await fs.stat(file)).size).toBeLessThanOrEqual(200);
    await expect(fs.stat(`${file}.1`)).resolves.toBeDefined();
    const tail = await log.tail(5);
    expect(tail.map((l) => l.split('] ')[1])).toEqual(['evento 7', 'evento 8', 'evento 9', 'evento 10', 'evento 11']);
  });

  it('descreve a estrutura sem valores', () => {
    const shape = describeShape({ claudeAiOauth: { accessToken: 'segredo', expiresAt: 1, scopes: ['a'] }, mcpOAuth: {} });
    expect(shape).toBe('{claudeAiOauth:{accessToken:string, expiresAt:number, scopes:array(1)}, mcpOAuth:{}}');
    expect(shape).not.toContain('segredo');
  });
});

describe('limite de uso por conta', () => {
  const now = 10_000_000;
  const H = 3600_000;
  const snap = (five: number, week = 0, resetsAt = now + H) => ({
    fetchedAt: now,
    windows: { fiveHour: { utilization: five, resetsAt }, sevenDay: { utilization: week, resetsAt: now + 3 * 24 * H } },
  });
  const never = () => false;

  it('aceita só 1–99', () => {
    expect(normalizeCap(80)).toBe(80);
    expect(normalizeCap(79.6)).toBe(80);
    expect(normalizeCap(0)).toBeUndefined();
    expect(normalizeCap(100)).toBeUndefined();
    expect(normalizeCap(NaN)).toBeUndefined();
    expect(normalizeCap(undefined)).toBeUndefined();
  });

  it('classifica cada janela com limite: ok, perto e atingido', () => {
    const caps = { fiveHour: 80 };
    expect(capStatuses(undefined, snap(90), never, 10, now)).toEqual([]);
    expect(capStatuses(caps, undefined, never, 10, now)).toEqual([]);
    expect(capStatuses(caps, snap(69), never, 10, now)[0].level).toBe('ok');
    expect(capStatuses(caps, snap(70), never, 10, now)[0].level).toBe('near');
    const reached = capStatuses(caps, snap(80, 99), never, 10, now);
    // Semanal sem limite não entra, mesmo a 99%.
    expect(reached).toEqual([{ key: 'fiveHour', cap: 80, pct: 80, resetsAt: now + H, released: false, level: 'reached' }]);
    expect(capBreach(reached)?.key).toBe('fiveHour');
    expect(capNear(capStatuses(caps, snap(75), never, 10, now))?.key).toBe('fiveHour');
  });

  it('janela que já virou não conta como estourada', () => {
    const st = capStatuses({ fiveHour: 80 }, snap(95, 0, now - 1), never, 10, now);
    expect(st[0]).toMatchObject({ pct: 0, level: 'ok' });
    expect(capBreach(st)).toBeUndefined();
  });

  it('limite semanal funciona do mesmo jeito', () => {
    const st = capStatuses({ sevenDay: 50 }, snap(10, 60), never, 10, now);
    expect(capBreach(st)).toMatchObject({ key: 'sevenDay', cap: 50 });
  });

  it('liberação vale até a janela virar e não bloqueia nem avisa', async () => {
    const releases = new CapReleases(memoryState(), () => now);
    const until = releaseUntil('fiveHour', now + H, now);
    expect(until).toBe(now + H);
    // Sem resetsAt (ou já passado): uma janela inteira a partir de agora.
    expect(releaseUntil('fiveHour', undefined, now)).toBe(now + 5 * H);
    expect(releaseUntil('sevenDay', now - 1, now)).toBe(now + 7 * 24 * H);

    await releases.release('a', 'fiveHour', until);
    const st = capStatuses({ fiveHour: 80 }, snap(95), releases.checker('a', now), 10, now);
    expect(st[0]).toMatchObject({ released: true, level: 'reached' });
    expect(capBreach(st)).toBeUndefined();
    expect(capNear(capStatuses({ fiveHour: 80 }, snap(75), releases.checker('a', now), 10, now))).toBeUndefined();
    // Outra conta e janela seguinte não herdam a liberação.
    expect(releases.isReleased('b', 'fiveHour', now)).toBe(false);
    expect(releases.isReleased('a', 'fiveHour', until)).toBe(false);

    await releases.clear('a');
    expect(releases.isReleased('a', 'fiveHour', now)).toBe(false);
  });

  it('bloqueio pelo limite guarda o motivo; desbloqueio limpa', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const switcher = new Switcher(paths, vault);
    await login('a', 'org-a');
    const a = await switcher.saveActive();

    await switcher.lock('usageCap');
    expect(await readCredentials(paths)).toBeUndefined();
    expect(await switcher.state()).toMatchObject({ kind: 'locked', reason: 'usageCap', meta: { id: a!.id } });

    // Passou o tempo de bloqueio automático: vira bloqueio por PIN.
    await vault.setLockedId(a!.id, 'pin');
    expect(await switcher.state()).toMatchObject({ kind: 'locked', reason: 'pin' });

    await switcher.switchTo(a!.id);
    expect((await switcher.state()).kind).toBe('ok');
    expect(vault.lockReason()).toBe('pin');
    // Bloqueio padrão (inatividade) continua sendo por PIN.
    await switcher.lock();
    expect(await switcher.state()).toMatchObject({ kind: 'locked', reason: 'pin' });
  });

  it('limite fica na conta, sobrevive a salvar de novo e sincroniza entre máquinas', async () => {
    const synced = memoryState();
    let clock = 1_000;
    const machine = () => new Vault(memorySecrets(), memoryState(), new AccountDirectory(synced, () => true, () => (clock += 10)));
    const m1 = machine();
    const m2 = machine();
    const s = { credentials: creds('x', 'org-x'), oauthAccount: account('x', 'org-x') };
    const meta = await m1.save(s, 'X');
    await m2.save(s);

    await m1.updateMeta(meta.id, { usageCap: { fiveHour: 80 } });
    await m1.save(s);
    expect(m1.find(meta.id)!.usageCap).toEqual({ fiveHour: 80 });

    expect(await m2.applyDirectory()).toBe(true);
    expect(m2.find(meta.id)!.usageCap).toEqual({ fiveHour: 80 });

    await m1.updateMeta(meta.id, { usageCap: undefined });
    await m2.applyDirectory();
    expect(m2.find(meta.id)!.usageCap).toBeUndefined();
  });

  it('painel: marca o limite, cores relativas a ele e botão de liberar', async () => {
    const vault = new Vault(memorySecrets(), memoryState());
    const cache = new UsageCache(memoryState());
    const switcher = new Switcher(paths, vault);
    await login('a', 'org-a');
    const a = (await switcher.saveActive('A'))!;
    await vault.updateMeta(a.id, { usageCap: { fiveHour: 80 } });
    await cache.set(a.id, snap(72));
    const caps = (m: AccountMeta, t: number) => capStatuses(m.usageCap, cache.get(m.id), never, 10, t);

    const vm = buildViewModel(await switcher.state(), vault.list(), cache, true, now, { caps });
    // 72% de um limite de 80% é 90% do permitido: vermelho.
    expect(vm.active!.usage[0]).toMatchObject({ key: 'fiveHour', pct: 72, cap: 80, capReleased: false, level: 'danger' });
    expect(vm.active!.usage[1].cap).toBeUndefined();
    expect(vm.active!.capPressing).toBe(true);
    expect(usageLevel(40, 80)).toBe('ok');
    expect(usageLevel(56, 80)).toBe('warn');

    await switcher.lock('usageCap');
    const locked = buildViewModel(await switcher.state(), vault.list(), cache, true, now, { caps });
    expect(locked.banner).toEqual({ kind: 'locked', label: 'A', reason: 'usageCap' });
  });
});

describe('troca automática', () => {
  const now = 50_000_000;
  const H = 3600_000;
  const opts = { minRoom: 5, now, limitOf: () => 100 };
  /** fiveHour: [uso, horas até renovar | undefined = janela não iniciada]; idem semanal. */
  const usage = (five: [number, number?], week: [number, number?]) => ({
    fetchedAt: now,
    windows: {
      fiveHour: { utilization: five[0], resetsAt: five[1] === undefined ? undefined : now + five[1] * H },
      sevenDay: { utilization: week[0], resetsAt: week[1] === undefined ? undefined : now + week[1] * H },
    },
  });

  async function setup(owners: Record<string, string | undefined>) {
    const vault = new Vault(memorySecrets(), memoryState());
    const cache = new UsageCache(memoryState());
    const ids: Record<string, string> = {};
    for (const [tag, owner] of Object.entries(owners)) {
      const m = await vault.save({ credentials: creds(tag, 'org-' + tag), oauthAccount: account(tag, 'org-' + tag) }, tag.toUpperCase());
      if (owner) await vault.updateMeta(m.id, { owner });
      ids[tag] = m.id;
    }
    const meta = (tag: string) => vault.find(ids[tag])!;
    return { vault, cache, ids, meta };
  }

  it('score: folga que se perde logo vale mais; janela não iniciada não perde nada', () => {
    const m = { id: 'x', label: 'X', email: 'x', savedAt: 0 } as AccountMeta;
    // 5h com 60% livre renovando em 30 min (90% da janela passou): 54. Semanal 50% livre, 3,5 dias de 7: 25.
    expect(scoreAccount(m, usage([40, 0.5], [50, 84]), opts)!.score).toBeCloseTo(54 + 25);
    expect(scoreAccount(m, usage([0], [0]), opts)!.score).toBe(0);
    // Janela que já renovou conta como livre e não iniciada.
    expect(scoreAccount(m, usage([90, -1], [0]), opts)!.rooms[0]).toMatchObject({ used: 0, room: 100, expiring: 0 });
    // Teto do limite próprio: 80% de limite e 78% de uso = sem folga.
    expect(scoreAccount(m, usage([78, 2], [0]), { ...opts, limitOf: (_m, k) => (k === 'fiveHour' ? 80 : 100) })!.full).toBe(true);
  });

  it('só considera contas do mesmo dono, com login válido, leitura de uso e folga', async () => {
    const { vault, cache, ids, meta } = await setup({ a: 'Gabriel', b: ' gabriel ', c: 'Maria', d: 'Gabriel', e: 'Gabriel' });
    await cache.set(ids.a, usage([50, 2], [30, 100]));
    await cache.set(ids.b, usage([10, 1], [20, 50]));
    await cache.set(ids.c, usage([0], [0]));
    await cache.set(ids.d, usage([97, 3], [20, 50]));
    // e: sem leitura.
    const ranks = rankAccounts(meta('a'), vault.list(), cache, opts);
    const by = Object.fromEntries(ranks.map((r) => [r.account.label, r.ineligible]));
    expect(by).toEqual({ A: 'active', B: undefined, C: 'otherOwner', D: 'full', E: 'noUsage' });
    expect(ranks[0].account.label).toBe('B');

    // Ativa sem dono: nada é candidato.
    await vault.updateMeta(ids.a, { owner: undefined });
    expect(rankAccounts(meta('a'), vault.list(), cache, opts).every((r) => r.ineligible)).toBe(true);
  });

  it('conta com PIN só entra se a ativa também tem PIN', async () => {
    const { vault, cache, ids, meta } = await setup({ a: 'G', b: 'G' });
    await cache.set(ids.b, usage([10, 1], [10, 10]));
    await vault.setPin(ids.b, '1234');
    expect(rankAccounts(meta('a'), vault.list(), cache, opts).find((r) => r.account.id === ids.b)!.ineligible).toBe('pin');
    await vault.setPin(ids.a, '9999');
    expect(rankAccounts(meta('a'), vault.list(), cache, opts).find((r) => r.account.id === ids.b)!.ineligible).toBeUndefined();
  });

  it('decide: no limite troca para a de capacidade que renova antes; smart troca antes só com vantagem clara', async () => {
    const { vault, cache, ids, meta } = await setup({ a: 'G', b: 'G', c: 'G' });
    // b: semanal com 60% livre renovando em 12h. c: tudo livre, nada iniciado.
    await cache.set(ids.b, usage([0], [40, 12]));
    await cache.set(ids.c, usage([0], [0]));

    await cache.set(ids.a, usage([96, 4], [30, 150]));
    let ranks = rankAccounts(meta('a'), vault.list(), cache, opts);
    expect(decideAutoSwitch(ranks, 'off')).toBeUndefined();
    expect(decideAutoSwitch(ranks, 'atLimit')).toMatchObject({ reason: 'limit', target: { account: { id: ids.b } } });

    // Ativa com folga: atLimit não mexe; smart troca porque a semanal de b se perde em 12h.
    await cache.set(ids.a, usage([20, 4], [30, 150]));
    ranks = rankAccounts(meta('a'), vault.list(), cache, opts);
    expect(decideAutoSwitch(ranks, 'atLimit')).toBeUndefined();
    expect(decideAutoSwitch(ranks, 'smart')).toMatchObject({ reason: 'expiring', target: { account: { id: ids.b } } });

    // Vantagem pequena (abaixo da histerese): fica.
    await cache.set(ids.b, usage([0], [96 - SMART_HYSTERESIS, 12]));
    ranks = rankAccounts(meta('a'), vault.list(), cache, opts);
    expect(decideAutoSwitch(ranks, 'smart')).toBeUndefined();

    // Ninguém com folga: não troca.
    await cache.set(ids.a, usage([99, 1], [30, 150]));
    await cache.set(ids.b, usage([99, 1], [0]));
    await cache.set(ids.c, usage([0], [98, 10]));
    expect(decideAutoSwitch(rankAccounts(meta('a'), vault.list(), cache, opts), 'smart')).toBeUndefined();
  });

  it('respeita o limite próprio da conta candidata', async () => {
    const { vault, cache, ids, meta } = await setup({ a: 'G', b: 'G' });
    await cache.set(ids.a, usage([99, 1], [10, 100]));
    await cache.set(ids.b, usage([70, 1], [10, 100]));
    const limitOf = (m: AccountMeta, k: string) => (m.id === ids.b && k === 'fiveHour' ? 72 : 100);
    const ranks = rankAccounts(meta('a'), vault.list(), cache, { ...opts, limitOf });
    expect(ranks.find((r) => r.account.id === ids.b)!.ineligible).toBe('full');
    expect(decideAutoSwitch(ranks, 'atLimit')).toBeUndefined();
  });
});
