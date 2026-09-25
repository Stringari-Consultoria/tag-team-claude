import type { KeyValueStore } from './vault';

export interface DayActivity {
  /** Minutos com a janela do VS Code em uso por esta conta. */
  minutes: number;
  /** Maior uso da janela de 5h visto no dia (0–100). */
  peak5h?: number;
}

type Log = Record<string, Record<string, DayActivity>>;

const KEY = 'tagTeam.activity';
const KEEP_DAYS = 31;

/** "2026-09-25" no fuso local. */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Quanto tempo cada conta foi usada nesta máquina, por dia. Sem segredos; fica no globalState. */
export class ActivityLog {
  constructor(private readonly state: KeyValueStore) {}

  private all(): Log {
    return this.state.get<Log>(KEY) ?? {};
  }

  async addMinutes(accountId: string, minutes: number, now = Date.now()): Promise<void> {
    await this.mutate(accountId, now, (d) => ({ ...d, minutes: d.minutes + minutes }));
  }

  async recordPeak(accountId: string, pct: number, now = Date.now()): Promise<void> {
    const current = this.all()[accountId]?.[dayKey(now)]?.peak5h ?? -1;
    if (pct <= current) return;
    await this.mutate(accountId, now, (d) => ({ ...d, peak5h: Math.round(pct) }));
  }

  /** Últimos `days` dias (hoje por último), com zeros nos dias sem uso. */
  summary(accountId: string, now = Date.now(), days = 7): { today: number; total: number; days: ({ day: string } & DayActivity)[] } {
    const log = this.all()[accountId] ?? {};
    const out: ({ day: string } & DayActivity)[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const date = new Date(now);
      date.setDate(date.getDate() - i);
      const day = dayKey(date.getTime());
      out.push({ day, minutes: log[day]?.minutes ?? 0, peak5h: log[day]?.peak5h });
    }
    return { today: out[out.length - 1].minutes, total: out.reduce((s, d) => s + d.minutes, 0), days: out };
  }

  async remove(accountId: string): Promise<void> {
    const all = this.all();
    if (!(accountId in all)) return;
    delete all[accountId];
    await this.state.update(KEY, all);
  }

  private async mutate(accountId: string, now: number, fn: (d: DayActivity) => DayActivity): Promise<void> {
    const all = this.all();
    const account = { ...(all[accountId] ?? {}) };
    const day = dayKey(now);
    account[day] = fn(account[day] ?? { minutes: 0 });
    const cutoff = dayKey(now - KEEP_DAYS * 24 * 60 * 60 * 1000);
    for (const d of Object.keys(account)) if (d < cutoff) delete account[d];
    await this.state.update(KEY, { ...all, [accountId]: account });
  }
}
