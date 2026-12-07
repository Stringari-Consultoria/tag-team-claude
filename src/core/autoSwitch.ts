import { sameOwner } from './alerts';
import { hasReset, type UsageCache, type UsageSnapshot } from './usage';
import { CAP_KEYS, type CapKey } from './usageCap';
import { tokenHealth, type AccountMeta } from './vault';

/**
 * Troca automática entre contas **da mesma pessoa** (dono igual). Contas de pessoas diferentes
 * nunca entram: revezar contas alheias para fugir de limite vai contra os termos da Anthropic.
 *
 * - off: nunca troca sozinho.
 * - atLimit: troca quando a conta ativa fica sem folga (perto do limite do plano ou do limite da conta).
 * - smart: também troca antes, para gastar primeiro a capacidade que vai se perder mais cedo.
 */
export type AutoSwitchMode = 'off' | 'atLimit' | 'smart';

const WINDOW_MS: Record<CapKey, number> = {
  fiveHour: 5 * 60 * 60 * 1000,
  sevenDay: 7 * 24 * 60 * 60 * 1000,
};

/** Vantagem mínima (pontos de score) para a troca proativa, para não ficar alternando à toa. */
export const SMART_HYSTERESIS = 15;

export interface WindowRoom {
  key: CapKey;
  /** Teto que vale para a conta: o limite dela (se não liberado) ou 100. */
  limit: number;
  used: number;
  /** Pontos percentuais até o teto. */
  room: number;
  resetsAt?: number;
  /**
   * Folga que se perde na renovação, ponderada por quão perto ela está:
   * room × (fração da janela que já passou). Janela não iniciada (sem resetsAt) não perde nada.
   */
  expiring: number;
}

export type Ineligible = 'active' | 'noOwner' | 'otherOwner' | 'expired' | 'noUsage' | 'full' | 'pin';

export interface AccountRank {
  account: AccountMeta;
  /** Soma do `expiring` das janelas: quanto maior, mais urgente usar esta conta. */
  score: number;
  rooms: WindowRoom[];
  /** Alguma janela com folga abaixo do mínimo. */
  full: boolean;
  /** Motivo de não poder receber a troca; undefined = candidata. */
  ineligible?: Ineligible;
}

export interface RankOptions {
  /** Teto da conta na janela (limite da conta não liberado, ou 100). */
  limitOf: (meta: AccountMeta, key: CapKey) => number;
  /** Folga mínima (pontos) para a conta contar como utilizável. */
  minRoom: number;
  now?: number;
}

export function windowRooms(meta: AccountMeta, snapshot: UsageSnapshot, options: RankOptions): WindowRoom[] {
  const now = options.now ?? Date.now();
  const rooms: WindowRoom[] = [];
  for (const key of CAP_KEYS) {
    const w = snapshot.windows[key];
    if (!w) continue;
    const reset = hasReset(w, now);
    const used = reset ? 0 : w.utilization;
    const limit = options.limitOf(meta, key);
    const room = Math.max(0, limit - used);
    const resetsAt = reset ? undefined : w.resetsAt;
    const left = resetsAt ? Math.min(1, Math.max(0, (resetsAt - now) / WINDOW_MS[key])) : 1;
    rooms.push({ key, limit, used, room, resetsAt, expiring: room * (1 - left) });
  }
  return rooms;
}

/** Pontua uma conta (sem olhar elegibilidade). undefined se não há leitura de uso. */
export function scoreAccount(meta: AccountMeta, snapshot: UsageSnapshot | undefined, options: RankOptions): Omit<AccountRank, 'ineligible'> | undefined {
  if (!snapshot) return undefined;
  const rooms = windowRooms(meta, snapshot, options);
  if (!rooms.length) return undefined;
  return {
    account: meta,
    score: rooms.reduce((s, r) => s + r.expiring, 0),
    rooms,
    full: rooms.some((r) => r.room < options.minRoom),
  };
}

/**
 * Todas as contas com seu score, candidatas primeiro (maior score; empate: mais folga).
 * A conta ativa entra marcada como `active`.
 */
export function rankAccounts(active: AccountMeta, accounts: AccountMeta[], usage: UsageCache, options: RankOptions): AccountRank[] {
  const now = options.now ?? Date.now();
  const ranks = accounts.map((account): AccountRank => {
    const scored = scoreAccount(account, usage.get(account.id), options);
    const base: AccountRank = scored ?? { account, score: 0, rooms: [], full: false };
    let ineligible: Ineligible | undefined;
    if (account.id === active.id) ineligible = 'active';
    else if (!active.owner?.trim()) ineligible = 'noOwner';
    else if (!sameOwner(account, active)) ineligible = 'otherOwner';
    else if (tokenHealth(account, now) === 'expired') ineligible = 'expired';
    // Trocar sozinho para uma conta com PIN só se quem está usando já passou por um PIN.
    else if (account.locked && !active.locked) ineligible = 'pin';
    else if (!scored) ineligible = 'noUsage';
    else if (scored.full) ineligible = 'full';
    return { ...base, ineligible };
  });
  const minRoom = (r: AccountRank) => (r.rooms.length ? Math.min(...r.rooms.map((x) => x.room)) : 0);
  return ranks.sort((a, b) => {
    if (!a.ineligible !== !b.ineligible) return a.ineligible ? 1 : -1;
    return b.score - a.score || minRoom(b) - minRoom(a) || a.account.label.localeCompare(b.account.label);
  });
}

export interface AutoSwitchDecision {
  target: AccountRank;
  /** limit: a ativa ficou sem folga; expiring: outra conta tem capacidade que se perde antes. */
  reason: 'limit' | 'expiring';
}

/** Decide se troca agora. `ranks` vem de `rankAccounts` (inclui a ativa). */
export function decideAutoSwitch(ranks: AccountRank[], mode: AutoSwitchMode, hysteresis = SMART_HYSTERESIS): AutoSwitchDecision | undefined {
  if (mode === 'off') return undefined;
  const best = ranks.find((r) => !r.ineligible);
  const active = ranks.find((r) => r.ineligible === 'active');
  if (!best || !active?.rooms.length) return undefined;
  if (active.full) return { target: best, reason: 'limit' };
  if (mode === 'smart' && best.score - active.score >= hysteresis) return { target: best, reason: 'expiring' };
  return undefined;
}
