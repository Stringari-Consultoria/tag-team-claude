import { promises as fs } from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { describeShape } from './eventLog';
import type { ClaudePaths } from './paths';

/** Conteúdo de .credentials.json. Guardamos o objeto inteiro para não perder campos futuros. */
export interface CredentialsFile {
  claudeAiOauth: {
    accessToken: string;
    refreshToken: string;
    expiresAt?: number;
    refreshTokenExpiresAt?: number;
    subscriptionType?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** Campo `oauthAccount` de ~/.claude.json. */
export interface OauthAccount {
  accountUuid: string;
  emailAddress: string;
  organizationUuid?: string;
  organizationName?: string;
  displayName?: string;
  [key: string]: unknown;
}

export class ClaudeFileFormatError extends Error {}

export const BACKUP_SUFFIX = '.switcher-bak';

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isCredentialsFile(v: unknown): v is CredentialsFile {
  return (
    isObject(v) &&
    isObject(v.claudeAiOauth) &&
    typeof v.claudeAiOauth.accessToken === 'string' &&
    typeof v.claudeAiOauth.refreshToken === 'string'
  );
}

export function isOauthAccount(v: unknown): v is OauthAccount {
  return isObject(v) && typeof v.accountUuid === 'string' && typeof v.emailAddress === 'string';
}

/**
 * Lê JSON tolerando o Claude Code no meio de uma gravação: um arquivo pela metade (vazio ou
 * truncado) é relido algumas vezes antes de ser considerado inválido.
 */
async function readJson(file: string, attempts = 4): Promise<unknown | undefined> {
  for (let i = 1; ; i++) {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    try {
      return JSON.parse(raw);
    } catch {
      if (i >= attempts) throw new ClaudeFileFormatError(`${file} is not valid JSON (${raw.length} bytes)`);
      await new Promise((r) => setTimeout(r, 100 * i));
    }
  }
}

/** No Windows o rename falha com EPERM/EBUSY enquanto outro processo está lendo o arquivo. */
async function renameWithRetry(from: string, to: string, attempts = 5): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      return await fs.rename(from, to);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (i >= attempts || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
      await new Promise((r) => setTimeout(r, 50 * i));
    }
  }
}

/** Grava em arquivo temporário e renomeia, para o Claude Code nunca ler um arquivo pela metade. */
async function writeFileAtomic(file: string, content: string, mode: number): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fs.writeFile(tmp, content, { mode });
    await fs.chmod(tmp, mode);
    await renameWithRetry(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

async function fileMode(file: string, fallback: number): Promise<number> {
  try {
    return (await fs.stat(file)).mode & 0o777;
  } catch {
    return fallback;
  }
}

export async function readCredentials(paths: ClaudePaths): Promise<CredentialsFile | undefined> {
  return parseCredentials(await readJson(paths.credentialsFile), paths.credentialsFile);
}

/**
 * Valida o conteúdo das credenciais. Desde a 2.1.299 o Claude Code guarda também tokens de
 * servidores MCP (`mcpOAuth`) no mesmo arquivo: sem `claudeAiOauth` é só "sem login Claude".
 */
export function parseCredentials(data: unknown, source: string): CredentialsFile | undefined {
  if (data === undefined) return undefined;
  if (!isObject(data)) throw new ClaudeFileFormatError(`${source}: expected a JSON object, got ${describeShape(data)}`);
  if (data.claudeAiOauth === undefined || data.claudeAiOauth === null) return undefined;
  if (!isCredentialsFile(data)) {
    const oauth = isObject(data.claudeAiOauth) ? data.claudeAiOauth : {};
    const missing = ['accessToken', 'refreshToken'].filter((k) => typeof oauth[k] !== 'string');
    throw new ClaudeFileFormatError(`${source}: claudeAiOauth without ${missing.join(', ') || 'expected fields'}; shape ${describeShape(data)}`);
  }
  return data;
}

export async function writeCredentials(paths: ClaudePaths, creds: CredentialsFile): Promise<void> {
  await writeFileAtomic(paths.credentialsFile, JSON.stringify(creds), 0o600);
}

export async function clearCredentials(paths: ClaudePaths): Promise<void> {
  await fs.rm(paths.credentialsFile, { force: true });
}

export async function readOauthAccount(paths: ClaudePaths): Promise<OauthAccount | undefined> {
  const data = await readJson(paths.globalConfigFile);
  if (!isObject(data) || !isOauthAccount(data.oauthAccount)) return undefined;
  return data.oauthAccount;
}

/**
 * Altera só a chave `oauthAccount` de ~/.claude.json, preservando todo o resto.
 * O arquivo é relido imediatamente antes de gravar porque o Claude Code escreve nele com frequência.
 * `undefined` remove a chave (equivale a um logout local).
 */
export async function patchOauthAccount(paths: ClaudePaths, account: OauthAccount | undefined): Promise<void> {
  const file = paths.globalConfigFile;
  let raw: string | undefined;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  let config: Record<string, unknown> = {};
  if (raw !== undefined) {
    const parsed: unknown = (() => {
      try {
        return JSON.parse(raw);
      } catch {
        throw new ClaudeFileFormatError(`${file} não é um JSON válido; nada foi alterado`);
      }
    })();
    if (!isObject(parsed)) throw new ClaudeFileFormatError(`Formato inesperado em ${file}; nada foi alterado`);
    config = parsed;
    await writeFileAtomic(file + BACKUP_SUFFIX, raw, 0o600);
  }

  if (account) config.oauthAccount = account;
  else delete config.oauthAccount;

  const mode = await fileMode(file, 0o600);
  await writeFileAtomic(file, JSON.stringify(config, null, 2), mode);
}

/** Cache de uso que o próprio Claude Code grava em ~/.claude.json (`cachedUsageUtilization`). */
export interface ClaudeUsageCache {
  accountUuid: string;
  fetchedAt: number;
  utilization: unknown;
}

export async function readClaudeUsageCache(paths: ClaudePaths): Promise<ClaudeUsageCache | undefined> {
  const data = await readJson(paths.globalConfigFile).catch(() => undefined);
  const cached = isObject(data) ? data.cachedUsageUtilization : undefined;
  if (!isObject(cached) || typeof cached.accountUuid !== 'string' || typeof cached.fetchedAtMs !== 'number') return undefined;
  return { accountUuid: cached.accountUuid, fetchedAt: cached.fetchedAtMs, utilization: cached.utilization };
}
