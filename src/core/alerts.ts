import { hasReset, windowId, type UsageCache, type UsageKey, type UsageSnapshot } from './usage';
import { tokenHealth, type AccountMeta } from './vault';

export interface ThresholdAlert {
  accountId: string;
  key: UsageKey;
  threshold: number;
  pct: number;
  resetsAt?: number;
}

/** Janelas que geram alerta (as semanais por modelo seguem a semanal geral). */
const ALERT_KEYS: UsageKey[] = ['fiveHour', 'sevenDay'];

/** Chave de deduplicação: um alerta por limiar, por janela (resetsAt identifica a janela). */
export function alertKey(a: Pick<ThresholdAlert, 'accountId' | 'key' | 'threshold' | 'resetsAt'>): string {
  return `${a.accountId}|${a.key}|${windowId(a.resetsAt)}|${a.threshold}`;
}

/**
 * Limiares cruzados que ainda não foram avisados. Se vários foram cruzados de uma vez
 * (ex.: de 60% para 97%), só o maior vira alerta, mas todos entram em `seen`.
 */
export function thresholdAlerts(
  accountId: string,
  snapshot: UsageSnapshot,
  thresholds: number[],
  sent: ReadonlySet<string>,
  now = Date.now(),
): { alerts: ThresholdAlert[]; seen: string[] } {
  const sorted = [...new Set(thresholds.filter((t) => t > 0 && t <= 100))].sort((a, b) => a - b);
  const alerts: ThresholdAlert[] = [];
  const seen: string[] = [];
  for (const key of ALERT_KEYS) {
    const w = snapshot.windows[key];
    if (!w || hasReset(w, now)) continue;
    const crossed = sorted.filter((t) => w.utilization >= t);
    const fresh = crossed.filter((t) => !sent.has(alertKey({ accountId, key, threshold: t, resetsAt: w.resetsAt })));
    if (!fresh.length) continue;
    for (const t of fresh) seen.push(alertKey({ accountId, key, threshold: t, resetsAt: w.resetsAt }));
    alerts.push({ accountId, key, threshold: Math.max(...fresh), pct: Math.round(w.utilization), resetsAt: w.resetsAt });
  }
  return { alerts, seen };
}

/** Quando avisar que a janela de 5h liberou: só se ela chegou perto do limite. */
export function resetReminderAt(snapshot: UsageSnapshot, minPct: number, now = Date.now()): number | undefined {
  const w = snapshot.windows.fiveHour;
  if (!w?.resetsAt || w.resetsAt <= now || w.utilization < minPct) return undefined;
  return w.resetsAt;
}

export function sameOwner(a: AccountMeta, b: AccountMeta): boolean {
  const x = a.owner?.trim().toLowerCase();
  return !!x && x === b.owner?.trim().toLowerCase();
}

function peak(snapshot: UsageSnapshot | undefined, now: number): number | undefined {
  if (!snapshot) return undefined;
  const values = ALERT_KEYS.map((k) => snapshot.windows[k])
    .filter((w) => w && !hasReset(w, now))
    .map((w) => w!.utilization);
  return values.length ? Math.max(...values) : 0;
}

/**
 * Outra conta **da mesma pessoa** com folga, para quando a ativa está no limite.
 * Contas de pessoas diferentes nunca são sugeridas: revezar contas alheias para fugir de limite
 * vai contra os termos da Anthropic.
 */
export function suggestAlternative(
  active: AccountMeta,
  accounts: AccountMeta[],
  usage: UsageCache,
  options: { triggerPct?: number; maxCandidatePct?: number; now?: number } = {},
): { account: AccountMeta; pct: number } | undefined {
  const now = options.now ?? Date.now();
  const activePeak = peak(usage.get(active.id), now);
  if (activePeak === undefined || activePeak < (options.triggerPct ?? 95)) return undefined;
  const candidates = accounts
    .filter((a) => a.id !== active.id && sameOwner(a, active) && tokenHealth(a, now) !== 'expired')
    .map((a) => ({ account: a, pct: peak(usage.get(a.id), now) }))
    .filter((c): c is { account: AccountMeta; pct: number } => c.pct !== undefined && c.pct < (options.maxCandidatePct ?? 70))
    .sort((a, b) => a.pct - b.pct);
  return candidates[0];
}
