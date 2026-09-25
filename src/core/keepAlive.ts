import type { Switcher } from './switcher';
import type { RefreshTokens } from './tokenRefresh';
import type { AccountMeta, Vault } from './vault';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export interface KeepAliveOptions {
  /** Renova quando faltar menos que isso para o refresh token expirar (função: relida a cada uso). */
  renewBeforeMs?: number | (() => number);
  /** Sem data de validade conhecida, renova quando o snapshot tiver essa idade. */
  unknownExpiryAgeMs?: number;
  /** Intervalo mínimo entre renovações da mesma conta (evita laço se o servidor não estender a validade). */
  minIntervalMs?: number;
  /** Trava entre janelas do VS Code; retorna undefined se outra janela estiver renovando. */
  lock?: <T>(fn: () => Promise<T>) => Promise<T | undefined>;
  now?: () => number;
}

export type RenewOutcome = { meta: AccountMeta; outcome: 'renewed' | 'needsLogin' | 'error'; message?: string };

/**
 * Renova tokens de contas paradas antes de expirarem. A conta ativa nunca é tocada:
 * quem renova é o próprio Claude Code, e duas renovações com o mesmo refresh token
 * invalidariam uma delas.
 */
export class KeepAlive {
  private readonly renewBeforeMs: () => number;
  private readonly unknownExpiryAgeMs: number;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly lock: <T>(fn: () => Promise<T>) => Promise<T | undefined>;

  constructor(
    private readonly switcher: Switcher,
    private readonly vault: Vault,
    private readonly refresh: RefreshTokens,
    options: KeepAliveOptions = {},
  ) {
    const before = options.renewBeforeMs ?? 7 * DAY_MS;
    this.renewBeforeMs = typeof before === 'function' ? before : () => before;
    this.unknownExpiryAgeMs = options.unknownExpiryAgeMs ?? 20 * DAY_MS;
    this.minIntervalMs = options.minIntervalMs ?? DAY_MS;
    this.now = options.now ?? Date.now;
    this.lock = options.lock ?? ((fn) => fn());
  }

  isDue(meta: AccountMeta, activeId: string | undefined): boolean {
    if (meta.id === activeId || meta.needsLogin) return false;
    const now = this.now();
    if (meta.renewedAt && now - meta.renewedAt < this.minIntervalMs) return false;
    if (meta.refreshTokenExpiresAt) return meta.refreshTokenExpiresAt - now <= this.renewBeforeMs();
    return now - meta.savedAt >= this.unknownExpiryAgeMs;
  }

  async run(): Promise<RenewOutcome[]> {
    const due = this.vault.list().filter((m) => this.isDue(m, undefined));
    const outcomes: RenewOutcome[] = [];
    for (const candidate of due) {
      const outcome = await this.lock(() => this.switcher.exclusive(() => this.renew(candidate.id)));
      if (outcome) outcomes.push(outcome);
    }
    return outcomes;
  }

  /** Renova uma conta parada agora, mesmo que ainda não esteja perto de expirar. */
  async renewNow(id: string): Promise<RenewOutcome | undefined> {
    return this.lock(() => this.switcher.exclusive(() => this.renew(id, true)));
  }

  private async renew(id: string, force = false): Promise<RenewOutcome | undefined> {
    // Relê tudo dentro da trava: outra janela pode ter renovado, ou a conta pode ter virado a ativa.
    const meta = this.vault.find(id);
    const activeId = await this.switcher.activeId();
    if (!meta || meta.id === activeId || (!force && !this.isDue(meta, activeId))) return undefined;
    const snapshot = await this.vault.load(id);
    if (!snapshot) return undefined;

    const result = await this.refresh(snapshot.credentials);
    if (result.kind === 'ok') {
      // Depois de girar, o refresh token antigo não vale mais: salvar é obrigatório.
      const saved = await this.vault.save({ credentials: result.credentials, oauthAccount: snapshot.oauthAccount });
      await this.vault.updateMeta(id, { renewedAt: this.now() });
      return { meta: { ...saved, renewedAt: this.now() }, outcome: 'renewed' };
    }
    if (result.kind === 'invalid') {
      await this.vault.updateMeta(id, { needsLogin: true });
      return { meta, outcome: 'needsLogin' };
    }
    return { meta, outcome: 'error', message: result.message };
  }
}
