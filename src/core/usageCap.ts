import { hasReset, type UsageKey, type UsageSnapshot } from './usage';
import type { KeyValueStore } from './vault';

/** Janelas que aceitam limite por conta. */
export type CapKey = Extract<UsageKey, 'fiveHour' | 'sevenDay'>;
export const CAP_KEYS: CapKey[] = ['fiveHour', 'sevenDay'];

/** Limite de uso por janela (1–99 % do limite do plano). Sem chave = sem limite. */
export type UsageCaps = Partial<Record<CapKey, number>>;

/** Duração de cada janela, para liberar quando a API não informa quando ela vira. */
const WINDOW_MS: Record<CapKey, number> = {
  fiveHour: 5 * 60 * 60 * 1000,
  sevenDay: 7 * 24 * 60 * 60 * 1000,
};

export interface CapStatus {
  key: CapKey;
  cap: number;
  /** Uso atual (0 se a janela já virou desde a leitura). */
  pct: number;
  resetsAt?: number;
  /** Alguém liberou o uso acima do limite nesta janela. */
  released: boolean;
  /** near = a `margin` pontos do limite. */
  level: 'ok' | 'near' | 'reached';
}

export function hasCaps(caps: UsageCaps | undefined): caps is UsageCaps {
  return !!caps && CAP_KEYS.some((k) => caps[k] !== undefined);
}

/** Aceita só 1–99; 100 ou mais é o próprio limite do plano (= sem limite). */
export function normalizeCap(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const v = Math.round(value);
  return v >= 1 && v < 100 ? v : undefined;
}

/** Situação de cada janela com limite. Janela sem leitura fica de fora. */
export function capStatuses(
  caps: UsageCaps | undefined,
  snapshot: UsageSnapshot | undefined,
  isReleased: (key: CapKey) => boolean,
  margin: number,
  now = Date.now(),
): CapStatus[] {
  if (!hasCaps(caps) || !snapshot) return [];
  const out: CapStatus[] = [];
  for (const key of CAP_KEYS) {
    const cap = normalizeCap(caps[key]);
    const w = snapshot.windows[key];
    if (cap === undefined || !w) continue;
    const pct = hasReset(w, now) ? 0 : w.utilization;
    const level = pct >= cap ? 'reached' : pct >= cap - Math.max(0, margin) ? 'near' : 'ok';
    out.push({ key, cap, pct, resetsAt: w.resetsAt, released: isReleased(key), level });
  }
  return out;
}

/** Janela que estourou o limite e não foi liberada: a conta deve ser bloqueada. */
export function capBreach(statuses: CapStatus[]): CapStatus | undefined {
  return statuses.find((s) => s.level === 'reached' && !s.released);
}

/** Janela perto do limite (sem liberação): hora de avisar. */
export function capNear(statuses: CapStatus[]): CapStatus | undefined {
  return statuses.find((s) => s.level === 'near' && !s.released);
}

/** Até quando vale liberar agora: até a janela virar. */
export function releaseUntil(key: CapKey, resetsAt: number | undefined, now = Date.now()): number {
  return resetsAt && resetsAt > now ? resetsAt : now + WINDOW_MS[key];
}

const RELEASES_KEY = 'tagTeam.capReleases';

/**
 * Liberações de uso acima do limite, por conta e janela, até a janela virar. Ficam no globalState
 * (todas as janelas do VS Code desta máquina enxergam), mas não sincronizam entre máquinas.
 */
export class CapReleases {
  constructor(
    private readonly state: KeyValueStore,
    private readonly now: () => number = Date.now,
  ) {}

  private all(): Record<string, Partial<Record<CapKey, number>>> {
    return this.state.get<Record<string, Partial<Record<CapKey, number>>>>(RELEASES_KEY) ?? {};
  }

  isReleased(id: string, key: CapKey, now = this.now()): boolean {
    const until = this.all()[id]?.[key];
    return until !== undefined && until > now;
  }

  /** Função para `capStatuses`. */
  checker(id: string, now = this.now()): (key: CapKey) => boolean {
    return (key) => this.isReleased(id, key, now);
  }

  async release(id: string, key: CapKey, until: number): Promise<void> {
    const all = this.all();
    await this.write({ ...all, [id]: { ...all[id], [key]: until } });
  }

  /** Volta a aplicar o limite (ex.: limite alterado). */
  async clear(id: string): Promise<void> {
    const all = this.all();
    if (!(id in all)) return;
    delete all[id];
    await this.write(all);
  }

  /** Grava descartando liberações vencidas. */
  private async write(all: Record<string, Partial<Record<CapKey, number>>>): Promise<void> {
    const now = this.now();
    const kept: Record<string, Partial<Record<CapKey, number>>> = {};
    for (const [id, keys] of Object.entries(all)) {
      const live = Object.fromEntries(Object.entries(keys).filter(([, until]) => (until ?? 0) > now));
      if (Object.keys(live).length) kept[id] = live;
    }
    await this.state.update(RELEASES_KEY, kept);
  }
}
