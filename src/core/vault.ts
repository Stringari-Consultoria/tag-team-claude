import type { AccountDirectory, SyncedAccount } from './accountSync';
import type { CredentialsFile, OauthAccount } from './claudeFiles';
import { hashPin, verifyPin, type PinHash } from './pin';
import type { UsageCaps } from './usageCap';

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
  /** Versão da lista sincronizada (updatedAt) já aplicada a esta conta nesta máquina. */
  syncedAt?: number;
  /** Limite de uso definido para a conta (% do limite do plano, por janela). Ao atingir, a conta é bloqueada. */
  usageCap?: UsageCaps;
}

/** Por que a conta foi bloqueada: inatividade (pede PIN) ou limite de uso atingido (libera sem PIN). */
export type LockReason = 'pin' | 'usageCap';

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
const LOCK_REASON_KEY = 'tagTeam.lockReason';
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
    /** Lista sincronizada entre máquinas (Settings Sync). Sem ela, tudo fica só nesta máquina. */
    private readonly directory?: AccountDirectory,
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

  /**
   * Cria ou atualiza a conta. Sem `label`, mantém o apelido existente ou, numa conta nova que já
   * está na lista sincronizada (salva em outra máquina), usa apelido, dono e PIN de lá.
   */
  async save(snapshot: AccountSnapshot, label?: string): Promise<AccountMeta> {
    const id = accountId(snapshot.oauthAccount);
    const existing = this.find(id);
    const synced = !existing && label === undefined ? this.syncedEntry(id) : undefined;
    const meta: AccountMeta = {
      id,
      label: label ?? existing?.label ?? synced?.label ?? defaultLabel(snapshot.oauthAccount),
      email: snapshot.oauthAccount.emailAddress,
      organizationName: snapshot.oauthAccount.organizationName,
      subscriptionType: snapshot.credentials.claudeAiOauth.subscriptionType,
      savedAt: Date.now(),
      refreshTokenExpiresAt: snapshot.credentials.claudeAiOauth.refreshTokenExpiresAt,
      locked: existing?.locked ?? (synced?.pin ? true : undefined),
      renewedAt: existing?.renewedAt,
      owner: existing?.owner ?? synced?.owner,
      usageCap: existing?.usageCap ?? synced?.usageCap,
      syncedAt: existing?.syncedAt ?? synced?.updatedAt,
    };
    // Segredo primeiro: se falhar, o índice não aponta para uma conta sem token.
    await this.secrets.store(SECRET_PREFIX + id, JSON.stringify(snapshot));
    if (synced?.pin) await this.secrets.store(PIN_PREFIX + id, JSON.stringify(synced.pin));
    await this.writeIndex([...this.list().filter((a) => a.id !== id), meta]);
    // Renovar token não muda nada que sincroniza; só publica conta nova ou dados alterados.
    const changed =
      !synced &&
      (!existing ||
        existing.label !== meta.label ||
        existing.email !== meta.email ||
        existing.organizationName !== meta.organizationName ||
        existing.subscriptionType !== meta.subscriptionType);
    return changed ? ((await this.publish(id)) ?? meta) : meta;
  }

  async rename(id: string, label: string): Promise<void> {
    await this.updateMeta(id, { label });
  }

  /** Conta bloqueada por inatividade: o login saiu dos arquivos do Claude Code, os tokens ficaram só aqui. */
  lockedId(): string | undefined {
    return this.state.get<string>(LOCKED_KEY);
  }

  /** Motivo do bloqueio atual (contas bloqueadas antes desta versão: PIN). */
  lockReason(): LockReason {
    return this.state.get<LockReason>(LOCK_REASON_KEY) ?? 'pin';
  }

  async setLockedId(id: string | undefined, reason: LockReason = 'pin'): Promise<void> {
    await this.state.update(LOCKED_KEY, id);
    await this.state.update(LOCK_REASON_KEY, id ? reason : undefined);
  }

  /** Conta usada antes da atual, para o atalho de alternar. */
  previousId(): string | undefined {
    const id = this.state.get<string>(PREVIOUS_KEY);
    return id && this.find(id) ? id : undefined;
  }

  async setPreviousId(id: string | undefined): Promise<void> {
    await this.state.update(PREVIOUS_KEY, id);
  }

  async updateMeta(id: string, patch: Partial<Pick<AccountMeta, 'label' | 'renewedAt' | 'needsLogin' | 'owner' | 'usageCap'>>): Promise<void> {
    await this.writeIndex(this.list().map((a) => (a.id === id ? { ...a, ...patch } : a)));
    if ('label' in patch || 'owner' in patch || 'usageCap' in patch) await this.publish(id);
  }

  /**
   * Remove a conta desta máquina (tokens e PIN). Com `everywhere`, também some da lista
   * sincronizada; sem, ela continua lá e aparece como "entrar nesta máquina".
   */
  async remove(id: string, everywhere = true): Promise<void> {
    await this.writeIndex(this.list().filter((a) => a.id !== id));
    await this.secrets.delete(SECRET_PREFIX + id);
    await this.secrets.delete(PIN_PREFIX + id);
    if (everywhere) await this.directory?.tombstone(id);
  }

  /** Define o PIN da conta; `undefined` remove. */
  async setPin(id: string, pin: string | undefined): Promise<void> {
    if (pin === undefined) await this.secrets.delete(PIN_PREFIX + id);
    else await this.secrets.store(PIN_PREFIX + id, JSON.stringify(await hashPin(pin)));
    await this.writeIndex(this.list().map((a) => (a.id === id ? { ...a, locked: pin !== undefined } : a)));
    await this.publish(id);
  }

  /** Conta salva em outra máquina (lista sincronizada), se houver. */
  syncedEntry(id: string): SyncedAccount | undefined {
    const e = this.directory?.get(id);
    return e && !e.removed ? e : undefined;
  }

  /** Contas da lista sincronizada que ainda não têm login nesta máquina. */
  remote(): SyncedAccount[] {
    return this.directory?.remote(this.list().map((a) => a.id)) ?? [];
  }

  /** Tira uma conta da lista sincronizada (de todas as máquinas) sem login aqui. */
  async forgetRemote(id: string): Promise<void> {
    await this.directory?.tombstone(id);
  }

  /**
   * Aplica o que chegou de outras máquinas: apelido, dono, PIN e remoções mais recentes que a
   * versão já aplicada aqui. Contas locais que ainda não estão na lista são publicadas.
   * Retorna true se algo mudou nesta máquina.
   */
  async applyDirectory(): Promise<boolean> {
    if (!this.directory?.enabled()) return false;
    let changed = false;
    for (const meta of this.list()) {
      const entry = this.directory.get(meta.id);
      if (!entry) {
        await this.publish(meta.id);
        continue;
      }
      if (entry.updatedAt <= (meta.syncedAt ?? 0)) continue;
      changed = true;
      if (entry.removed) {
        await this.remove(meta.id, false);
        continue;
      }
      if (entry.pin) await this.secrets.store(PIN_PREFIX + meta.id, JSON.stringify(entry.pin));
      else await this.secrets.delete(PIN_PREFIX + meta.id);
      await this.writeIndex(
        this.list().map((a) =>
          a.id === meta.id
            ? { ...a, label: entry.label, owner: entry.owner, usageCap: entry.usageCap, locked: entry.pin ? true : undefined, syncedAt: entry.updatedAt }
            : a,
        ),
      );
    }
    return changed;
  }

  /** Publica a conta na lista sincronizada e registra a versão como já aplicada aqui. */
  private async publish(id: string): Promise<AccountMeta | undefined> {
    const meta = this.find(id);
    if (!meta || !this.directory) return meta;
    const rawPin = await this.secrets.get(PIN_PREFIX + id);
    const stamp = await this.directory.publish(id, {
      label: meta.label,
      email: meta.email,
      organizationName: meta.organizationName,
      subscriptionType: meta.subscriptionType,
      owner: meta.owner,
      usageCap: meta.usageCap,
      pin: rawPin ? (JSON.parse(rawPin) as PinHash) : undefined,
    });
    if (stamp === undefined) return meta;
    const updated = { ...meta, syncedAt: stamp };
    await this.writeIndex(this.list().map((a) => (a.id === id ? updated : a)));
    return updated;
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
