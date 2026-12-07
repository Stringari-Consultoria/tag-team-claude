import type { ClaudeUsageCache } from './claudeFiles';
import type { ActiveState } from './switcher';
import { parseUsage, type FetchUsage, type UsageCache } from './usage';
import { accountId, type Vault } from './vault';

export interface UsageServiceOptions {
  /** Intervalo mínimo entre consultas da conta ativa. */
  activeIntervalMs?: number;
  /** Intervalo mínimo para contas paradas (usam o access token salvo enquanto ele valer). Função: relida a cada consulta. */
  inactiveIntervalMs?: number | (() => number);
  /** Cache que o Claude Code grava; evita rede e cobre a conta ativa com token vencido. */
  readClaudeCache?: () => Promise<ClaudeUsageCache | undefined>;
  now?: () => number;
}

/** Margem para não usar um access token prestes a vencer. */
const TOKEN_MARGIN_MS = 60 * 1000;

export class UsageService {
  private readonly lastAttempt = new Map<string, number>();
  private readonly inflight = new Set<string>();
  private readonly failures = new Map<string, number>();
  private readonly activeIntervalMs: number;
  private readonly inactiveIntervalMs: () => number;
  private readonly now: () => number;

  constructor(
    private readonly vault: Vault,
    private readonly cache: UsageCache,
    private readonly fetchUsage: FetchUsage,
    private readonly options: UsageServiceOptions = {},
  ) {
    this.activeIntervalMs = options.activeIntervalMs ?? 60 * 1000;
    const inactive = options.inactiveIntervalMs ?? 5 * 60 * 1000;
    this.inactiveIntervalMs = typeof inactive === 'function' ? inactive : () => inactive;
    this.now = options.now ?? Date.now;
  }

  /** Atualiza o uso das contas salvas. Retorna true se algum valor mudou. */
  async refresh(state: ActiveState, force = false): Promise<boolean> {
    const accounts = this.vault.list();
    await this.cache.prune(accounts.map((a) => a.id));
    const activeId = state.kind === 'ok' ? accountId(state.snapshot.oauthAccount) : undefined;

    const results = await Promise.all(
      accounts.map(async (meta) => {
        const active = meta.id === activeId;
        if (this.inflight.has(meta.id)) return false;
        const now = this.now();
        const interval = active ? this.activeIntervalMs : this.inactiveIntervalMs();
        if (!force && now - (this.lastAttempt.get(meta.id) ?? 0) < interval) return false;
        this.lastAttempt.set(meta.id, now);
        this.inflight.add(meta.id);
        try {
          const oauth =
            active && state.kind === 'ok' ? state.snapshot.credentials.claudeAiOauth : (await this.vault.load(meta.id))?.credentials.claudeAiOauth;
          const tokenValid = oauth && (oauth.expiresAt === undefined || oauth.expiresAt > now + TOKEN_MARGIN_MS);
          const fetched = tokenValid ? await this.fetchUsage(oauth.accessToken) : undefined;
          if (fetched) {
            this.failures.delete(meta.id);
            await this.cache.set(meta.id, fetched);
            return true;
          }
          if (tokenValid) this.failures.set(meta.id, (this.failures.get(meta.id) ?? 0) + 1);
          return active ? this.fromClaudeCache(meta.id, state) : false;
        } finally {
          this.inflight.delete(meta.id);
        }
      }),
    );
    return results.some(Boolean);
  }

  /** A API de uso falhou seguidas vezes e não há leitura guardada (formato mudou, sem rede...). */
  unavailable(id: string): boolean {
    return (this.failures.get(id) ?? 0) >= 2 && !this.cache.get(id);
  }

  private async fromClaudeCache(id: string, state: ActiveState): Promise<boolean> {
    if (state.kind !== 'ok' || !this.options.readClaudeCache) return false;
    const cached = await this.options.readClaudeCache();
    if (!cached || cached.accountUuid !== state.snapshot.oauthAccount.accountUuid) return false;
    const current = this.cache.get(id);
    if (current && current.fetchedAt >= cached.fetchedAt) return false;
    const snapshot = parseUsage(cached.utilization, cached.fetchedAt);
    if (!snapshot) return false;
    await this.cache.set(id, snapshot);
    return true;
  }
}
