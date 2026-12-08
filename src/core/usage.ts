import { describeShape } from './eventLog';
import type { KeyValueStore } from './vault';

export interface UsageWindow {
  /** 0–100 */
  utilization: number;
  resetsAt?: number;
  lockedReason?: string;
}

export type UsageKey = 'fiveHour' | 'sevenDay' | 'sevenDayOpus' | 'sevenDaySonnet';

export interface UsageSnapshot {
  fetchedAt: number;
  windows: Partial<Record<UsageKey, UsageWindow>>;
}

/** Nomes em inglês; a UI traduz (usageLabel em src/ui/format.ts e strings do webview). */
export const USAGE_LABELS: Record<UsageKey, string> = {
  fiveHour: 'Session (5h)',
  sevenDay: 'Weekly',
  sevenDayOpus: 'Weekly Opus',
  sevenDaySonnet: 'Weekly Sonnet',
};

const API_FIELDS: Record<UsageKey, string> = {
  fiveHour: 'five_hour',
  sevenDay: 'seven_day',
  sevenDayOpus: 'seven_day_opus',
  sevenDaySonnet: 'seven_day_sonnet',
};

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

function parseWindow(raw: unknown): UsageWindow | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const w = raw as { utilization?: unknown; resets_at?: unknown; locked_reason?: unknown };
  if (typeof w.utilization !== 'number') return undefined;
  const resetsAt = typeof w.resets_at === 'string' ? Date.parse(w.resets_at) : NaN;
  return {
    utilization: w.utilization,
    resetsAt: Number.isNaN(resetsAt) ? undefined : resetsAt,
    lockedReason: typeof w.locked_reason === 'string' ? w.locked_reason : undefined,
  };
}

/** Resposta de /api/oauth/usage (o mesmo que o `/usage` do Claude Code mostra). */
export function parseUsage(body: unknown, now = Date.now()): UsageSnapshot | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const windows: UsageSnapshot['windows'] = {};
  for (const key of Object.keys(API_FIELDS) as UsageKey[]) {
    const w = parseWindow((body as Record<string, unknown>)[API_FIELDS[key]]);
    if (w) windows[key] = w;
  }
  return Object.keys(windows).length ? { fetchedAt: now, windows } : undefined;
}

export type FetchUsage = (accessToken: string) => Promise<UsageSnapshot | undefined>;

export function createUsageFetcher(fetchImpl: typeof fetch = fetch, timeoutMs = 8000, onError?: (reason: string) => void): FetchUsage {
  return async (accessToken) => {
    try {
      const res = await fetchImpl(USAGE_URL, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        onError?.(`usage API HTTP ${res.status}`);
        return undefined;
      }
      const body: unknown = await res.json();
      const parsed = parseUsage(body);
      if (!parsed) onError?.(`usage API answered an unexpected shape: ${describeShape(body)}`);
      return parsed;
    } catch (err) {
      onError?.(`usage API request failed: ${(err as Error).message}`);
      return undefined;
    }
  };
}

/**
 * Identifica a janela para deduplicar avisos. A API devolve o `resets_at` com variação de
 * milissegundos entre leituras (ex.: 21:09:59.850 e 21:10:00.081), então arredonda para o minuto.
 */
export function windowId(resetsAt: number | undefined): string {
  return resetsAt === undefined ? 'none' : String(Math.round(resetsAt / 60_000));
}

/** Janela já resetou desde a última leitura: o valor guardado não vale mais. */
export function hasReset(w: UsageWindow, now = Date.now()): boolean {
  return w.resetsAt !== undefined && w.resetsAt <= now;
}

const CACHE_KEY = 'tagTeam.usage';

/** Último uso conhecido de cada conta (sem segredos), para mostrar contas que não estão ativas. */
export class UsageCache {
  constructor(private readonly state: KeyValueStore) {}

  private all(): Record<string, UsageSnapshot> {
    return this.state.get<Record<string, UsageSnapshot>>(CACHE_KEY) ?? {};
  }

  get(id: string): UsageSnapshot | undefined {
    return this.all()[id];
  }

  async set(id: string, snapshot: UsageSnapshot): Promise<void> {
    await this.state.update(CACHE_KEY, { ...this.all(), [id]: snapshot });
  }

  /** Remove contas que não existem mais no cofre. */
  async prune(ids: string[]): Promise<void> {
    const all = this.all();
    const kept = Object.fromEntries(Object.entries(all).filter(([id]) => ids.includes(id)));
    if (Object.keys(kept).length !== Object.keys(all).length) await this.state.update(CACHE_KEY, kept);
  }
}
