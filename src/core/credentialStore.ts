import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as os from 'os';
import { clearCredentials, ClaudeFileFormatError, parseCredentials, readCredentials, writeCredentials, type CredentialsFile } from './claudeFiles';
import type { ClaudePaths } from './paths';

/** Onde o Claude Code guarda os tokens OAuth: arquivo (Linux/Windows) ou Keychain (macOS). */
export interface CredentialStore {
  readonly description: string;
  /** Mudanças não geram evento de arquivo; o chamador precisa consultar periodicamente. */
  readonly needsPolling: boolean;
  read(): Promise<CredentialsFile | undefined>;
  write(credentials: CredentialsFile): Promise<void>;
  clear(): Promise<void>;
}

export class FileCredentialStore implements CredentialStore {
  readonly needsPolling = false;
  constructor(private readonly paths: ClaudePaths) {}
  get description() {
    return this.paths.credentialsFile;
  }
  read() {
    return readCredentials(this.paths);
  }
  write(credentials: CredentialsFile) {
    return writeCredentials(this.paths, credentials);
  }
  clear() {
    return clearCredentials(this.paths);
  }
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}
export type CommandRunner = (cmd: string, args: string[], stdin?: string) => Promise<RunResult>;

export const runCommand: CommandRunner = (cmd, args, stdin) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin ?? '');
  });

/**
 * Valor lido com `security find-generic-password -w`. Quando o dado guardado tem bytes não
 * imprimíveis (quebra de linha, acento...), o `security` devolve o valor em hexadecimal em vez
 * de texto: aceita os dois. undefined se não for JSON de nenhum jeito.
 */
export function decodeKeychainValue(raw: string): unknown | undefined {
  const tryJson = (text: string) => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  };
  const direct = tryJson(raw);
  if (direct !== undefined) return direct;
  if (/^(?:[0-9a-fA-F]{2})+$/.test(raw)) {
    const fromHex = tryJson(Buffer.from(raw, 'hex').toString('utf8').replace(/^\uFEFF/, '').trim());
    if (fromHex !== undefined) return fromHex;
  }
  return undefined;
}

/** Descreve o formato de um valor sem revelar o conteúdo (para diagnóstico). */
export function describeValueShape(raw: string): string {
  const kind = /^(?:[0-9a-fA-F]{2})+$/.test(raw)
    ? 'hex'
    : /^[A-Za-z0-9+/=_-]+$/.test(raw)
      ? 'base64-like'
      : raw.startsWith('{')
        ? 'JSON-like but unparsable'
        : 'unknown';
  return `${raw.length} chars, ${kind}`;
}

/** Código de saída do `security` quando o item não existe. */
const SEC_ITEM_NOT_FOUND = 44;

/**
 * Nome do item no Keychain, igual ao do Claude Code: "Claude Code-credentials",
 * com sufixo do hash da pasta quando CLAUDE_CONFIG_DIR está definido.
 */
export function keychainServiceName(paths: ClaudePaths, env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.CLAUDE_CONFIG_DIR?.trim();
  const suffix = custom ? `-${crypto.createHash('sha256').update(paths.configDir).digest('hex').slice(0, 8)}` : '';
  return `Claude Code-credentials${suffix}`;
}

function quote(v: string): string {
  return `"${v.replace(/(["\\])/g, '\\$1')}"`;
}

/**
 * Keychain do macOS via CLI `security`, como o Claude Code faz. Itens criados pelo `security`
 * já o têm na ACL, então ler e gravar não abre diálogo de permissão.
 */
export class KeychainCredentialStore implements CredentialStore {
  readonly needsPolling = true;

  constructor(
    readonly service: string,
    private readonly account: string = os.userInfo().username,
    private readonly run: CommandRunner = runCommand,
  ) {}

  get description() {
    return `Keychain: ${this.service}`;
  }

  async read(): Promise<CredentialsFile | undefined> {
    const res = await this.run('security', ['find-generic-password', '-a', this.account, '-w', '-s', this.service]);
    if (res.code === SEC_ITEM_NOT_FOUND) return undefined;
    if (res.code !== 0) throw new Error(`security find-generic-password falhou (${res.code}): ${res.stderr.trim()}`);
    const data = decodeKeychainValue(res.stdout.trim());
    if (data === undefined) {
      throw new ClaudeFileFormatError(`Keychain item "${this.service}" is not JSON (${describeValueShape(res.stdout.trim())})`);
    }
    return parseCredentials(data, `Keychain item "${this.service}"`);
  }

  async write(credentials: CredentialsFile): Promise<void> {
    // Segredo em hex via stdin do `security -i`: não aparece na linha de comando (ps).
    const hex = Buffer.from(JSON.stringify(credentials), 'utf8').toString('hex');
    const command = `add-generic-password -U -a ${quote(this.account)} -s ${quote(this.service)} -X ${quote(hex)}\n`;
    const res = await this.run('security', ['-i'], command);
    if (res.code !== 0) throw new Error(`security add-generic-password falhou (${res.code}): ${res.stderr.trim()}`);
  }

  async clear(): Promise<void> {
    const res = await this.run('security', ['delete-generic-password', '-a', this.account, '-s', this.service]);
    if (res.code !== 0 && res.code !== SEC_ITEM_NOT_FOUND) {
      throw new Error(`security delete-generic-password falhou (${res.code}): ${res.stderr.trim()}`);
    }
  }
}

/**
 * Keychain com fallback para o arquivo, espelhando o Claude Code no macOS:
 * lê do Keychain e, se não houver item, do arquivo. Grava no Keychain.
 */
export class FallbackCredentialStore implements CredentialStore {
  readonly needsPolling: boolean;
  constructor(
    private readonly primary: CredentialStore,
    private readonly secondary: CredentialStore,
  ) {
    this.needsPolling = primary.needsPolling || secondary.needsPolling;
  }
  get description() {
    return `${this.primary.description} (fallback: ${this.secondary.description})`;
  }
  async read() {
    return (await this.primary.read()) ?? this.secondary.read();
  }
  write(credentials: CredentialsFile) {
    return this.primary.write(credentials);
  }
  async clear() {
    await this.primary.clear();
    await this.secondary.clear();
  }
}

export function createCredentialStore(
  paths: ClaudePaths,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): CredentialStore {
  const file = new FileCredentialStore(paths);
  if (platform !== 'darwin') return file;
  return new FallbackCredentialStore(new KeychainCredentialStore(keychainServiceName(paths, env)), file);
}
