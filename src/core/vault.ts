import type { CredentialsFile, OauthAccount } from './claudeFiles';
import { hashPin, verifyPin, type PinHash } from './pin';

/** Subconjunto de vscode.SecretStorage (permite testar sem o VS Code). */
export interface SecretStore {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

/** Subconjunto de vscode.Memento. */
export interface KeyValueStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

export interface AccountSnapshot {
  credentials: CredentialsFile;
  oauthAccount: OauthAccount;
}

/** Dados sem segredo, usados para listar contas. */
export interface AccountMeta {
  id: string;
  label: string;
  email: string;
  organizationName?: string;
  subscriptionType?: string;
  savedAt: number;
  /** Validade do refresh token; depois disso a conta precisa de login de novo. */
  refreshTokenExpiresAt?: number;
  /** Troca para esta conta pede PIN. O hash fica no SecretStorage. */
  locked?: boolean;
  /** Última renovação automática feita pela extensão (conta parada). */
  renewedAt?: number;
  /** O servidor recusou o refresh token: só um login novo resolve. */
  needsLogin?: boolean;
  /** Pessoa dona da conta. Sugestões de troca por limite só consideram contas da mesma pessoa. */
  owner?: string;
}

export type TokenHealth = 'ok' | 'expiring' | 'expired' | 'unknown';

export const EXPIRING_WINDOW_MS = 5 * 24 * 60 * 60 * 1000;

export function tokenHealth(meta: AccountMeta, now = Date.now()): TokenHealth {
  if (meta.needsLogin) return 'expired';
  if (!meta.refreshTokenExpiresAt) return 'unknown';
  if (meta.refreshTokenExpiresAt <= now) return 'expired';
  return meta.refreshTokenExpiresAt - now <= EXPIRING_WINDOW_MS ? 'expiring' : 'ok';
}

const INDEX_KEY = 'tagTeam.index';
const LOCKED_KEY = 'tagTeam.lockedAccount';
const PREVIOUS_KEY = 'tagTeam.previousAccount';
const SECRET_PREFIX = 'tagTeam.account:';
const PIN_PREFIX = 'tagTeam.pin:';

/** A mesma pessoa pode estar em mais de uma organização, então a chave inclui as duas. */
export function accountId(account: OauthAccount): string {
  return `${account.accountUuid}:${account.organizationUuid ?? ''}`;
}

export class Vault {
  constructor(
    private readonly secrets: SecretStore,
    private readonly state: KeyValueStore,
  ) {}

  list(): AccountMeta[] {
    return [...(this.state.get<AccountMeta[]>(INDEX_KEY) ?? [])];
  }

  find(id: string): AccountMeta | undefined {
    return this.list().find((a) => a.id === id);
  }

  async load(id: string): Promise<AccountSnapshot | undefined> {
    const raw = await this.secrets.get(SECRET_PREFIX + id);
    return raw ? (JSON.parse(raw) as AccountSnapshot) : undefined;
  }

  /** Cria ou atualiza a conta. Sem `label`, mantém o apelido existente. */
  async save(snapshot: AccountSnapshot, label?: string): Promise<AccountMeta> {
    const id = accountId(snapshot.oauthAccount);
    const existing = this.find(id);
    const meta: AccountMeta = {
      id,
      label: label ?? existing?.label ?? defaultLabel(snapshot.oauthAccount),
      email: snapshot.oauthAccount.emailAddress,
      organizationName: snapshot.oauthAccount.organizationName,
      subscriptionType: snapshot.credentials.claudeAiOauth.subscriptionType,
      savedAt: Date.now(),
      refreshTokenExpiresAt: snapshot.credentials.claudeAiOauth.refreshTokenExpiresAt,
      locked: existing?.locked,
      renewedAt: existing?.renewedAt,
      owner: existing?.owner,
    };
    // Segredo primeiro: se falhar, o índice não aponta para uma conta sem token.
    await this.secrets.store(SECRET_PREFIX + id, JSON.stringify(snapshot));
    await this.writeIndex([...this.list().filter((a) => a.id !== id), meta]);
    return meta;
  }

  async rename(id: string, label: string): Promise<void> {
    await this.updateMeta(id, { label });
  }

  /** Conta bloqueada por inatividade: o login saiu dos arquivos do Claude Code, os tokens ficaram só aqui. */
  lockedId(): string | undefined {
    return this.state.get<string>(LOCKED_KEY);
  }

  async setLockedId(id: string | undefined): Promise<void> {
    await this.state.update(LOCKED_KEY, id);
  }

  /** Conta usada antes da atual, para o atalho de alternar. */
  previousId(): string | undefined {
    const id = this.state.get<string>(PREVIOUS_KEY);
    return id && this.find(id) ? id : undefined;
  }

  async setPreviousId(id: string | undefined): Promise<void> {
    await this.state.update(PREVIOUS_KEY, id);
  }

  async updateMeta(id: string, patch: Partial<Pick<AccountMeta, 'label' | 'renewedAt' | 'needsLogin' | 'owner'>>): Promise<void> {
    await this.writeIndex(this.list().map((a) => (a.id === id ? { ...a, ...patch } : a)));
  }

  async remove(id: string): Promise<void> {
    await this.writeIndex(this.list().filter((a) => a.id !== id));
    await this.secrets.delete(SECRET_PREFIX + id);
    await this.secrets.delete(PIN_PREFIX + id);
  }

  /** Define o PIN da conta; `undefined` remove. */
  async setPin(id: string, pin: string | undefined): Promise<void> {
    if (pin === undefined) await this.secrets.delete(PIN_PREFIX + id);
    else await this.secrets.store(PIN_PREFIX + id, JSON.stringify(await hashPin(pin)));
    await this.writeIndex(this.list().map((a) => (a.id === id ? { ...a, locked: pin !== undefined } : a)));
  }

  /** Contas sem PIN sempre passam. */
  async checkPin(id: string, pin: string): Promise<boolean> {
    const raw = await this.secrets.get(PIN_PREFIX + id);
    if (!raw) return true;
    return verifyPin(pin, JSON.parse(raw) as PinHash);
  }

  private async writeIndex(accounts: AccountMeta[]): Promise<void> {
    accounts.sort((a, b) => a.label.localeCompare(b.label));
    await this.state.update(INDEX_KEY, accounts);
  }
}

export function defaultLabel(account: OauthAccount): string {
  return account.displayName || account.emailAddress;
}
