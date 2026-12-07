import type { SyncedAccount } from '../core/accountSync';
import type { ActivityLog, DayActivity } from '../core/activity';
import type { ActiveState } from '../core/switcher';
import { hasReset, USAGE_LABELS, type UsageCache, type UsageKey } from '../core/usage';
import type { CapStatus } from '../core/usageCap';
import { accountId, defaultLabel, tokenHealth, type AccountMeta, type TokenHealth } from '../core/vault';

/** Dados já prontos para o webview: só tipos serializáveis, nada de lógica no HTML além de formatação. */
export interface UsageVM {
  key: UsageKey;
  label: string;
  /** 0–100, arredondado */
  pct: number;
  resetsAt?: number;
  /** A janela já virou desde a leitura: o percentual guardado não vale mais. */
  reset: boolean;
  level: 'ok' | 'warn' | 'danger';
  lockedReason?: string;
  /** Limite definido para a conta nesta janela (%). */
  cap?: number;
  /** Uso acima do limite liberado até a janela virar. */
  capReleased?: boolean;
}

export interface AccountVM {
  id: string;
  label: string;
  email: string;
  organizationName?: string;
  plan?: string;
  initials: string;
  hue: number;
  active: boolean;
  locked: boolean;
  health: TokenHealth;
  expiresAt?: number;
  needsLogin: boolean;
  usage: UsageVM[];
  usageFetchedAt?: number;
  /** Leitura de uso antiga (conta parada cujo token de acesso já venceu). */
  usageStale: boolean;
  /** Conta logada agora que ainda não está salva no cofre. */
  unsaved?: boolean;
  owner?: string;
  /** A API de uso falhou seguidas vezes e não há leitura guardada. */
  usageUnavailable: boolean;
  /** Tempo de uso nesta máquina (minutos): hoje, 7 dias e por dia. */
  activity?: { today: number; total: number; days: ({ day: string } & DayActivity)[] };
  /** Alguma janela perto ou acima do limite da conta, sem liberação: mostra "Liberar". */
  capPressing?: boolean;
}

export type Banner =
  | { kind: 'mismatch'; expected?: string; tokenOwner?: string }
  | { kind: 'locked'; label: string; reason: 'pin' | 'usageCap' }
  | { kind: 'loggedOut' };

/** Conta salva em outra máquina (Settings Sync), ainda sem login nesta. */
export interface RemoteVM {
  id: string;
  label: string;
  email: string;
  owner?: string;
  initials: string;
  hue: number;
  locked: boolean;
}

export interface ViewModel {
  active?: AccountVM;
  others: AccountVM[];
  remote: RemoteVM[];
  banner?: Banner;
  usageEnabled: boolean;
  privateHistory: boolean;
  now: number;
}

export interface ViewModelExtras {
  remote?: SyncedAccount[];
  activity?: ActivityLog;
  usageUnavailable?: (id: string) => boolean;
  privateHistory?: boolean;
  /** Situação dos limites de uso da conta. */
  caps?: (meta: AccountMeta, now: number) => CapStatus[];
}

const USAGE_ORDER: UsageKey[] = ['fiveHour', 'sevenDay', 'sevenDayOpus', 'sevenDaySonnet'];
const STALE_MS = 30 * 60 * 1000;

/** "Claude05" → "C05", "Maria Souza" → "MS", "gabriel" → "GA". */
export function initialsOf(label: string): string {
  const words = label.trim().split(/[\s._@-]+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  const word = words[0] ?? '?';
  const digits = /(\d{1,2})$/.exec(word)?.[1];
  if (digits && word.length > digits.length) return (word[0] + digits).toUpperCase();
  return word.slice(0, 2).toUpperCase();
}

/** Matiz estável por conta, para o avatar ter sempre a mesma cor. */
export function hueOf(id: string): number {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 360;
}

/** Cor da barra. Com limite da conta (não liberado), as faixas são relativas a ele. */
export function usageLevel(pct: number, cap?: number): UsageVM['level'] {
  const rel = cap ? (pct / cap) * 100 : pct;
  if (rel >= 90) return 'danger';
  if (rel >= 70) return 'warn';
  return 'ok';
}

function usageOf(id: string, cache: UsageCache, now: number, caps: CapStatus[]): Pick<AccountVM, 'usage' | 'usageFetchedAt' | 'usageStale'> {
  const snap = cache.get(id);
  if (!snap) return { usage: [], usageStale: false };
  const usage = USAGE_ORDER.filter((k) => snap.windows[k]).map((key) => {
    const w = snap.windows[key]!;
    const reset = hasReset(w, now);
    const pct = reset ? 0 : Math.round(w.utilization);
    const c = caps.find((x) => x.key === key);
    return {
      key,
      label: USAGE_LABELS[key],
      pct,
      resetsAt: w.resetsAt,
      reset,
      level: usageLevel(pct, c && !c.released ? c.cap : undefined),
      lockedReason: w.lockedReason,
      ...(c ? { cap: c.cap, capReleased: c.released } : {}),
    };
  });
  return { usage, usageFetchedAt: snap.fetchedAt, usageStale: now - snap.fetchedAt > STALE_MS };
}

function accountVM(meta: AccountMeta, active: boolean, cache: UsageCache, now: number, extras: ViewModelExtras): AccountVM {
  const caps = extras.caps?.(meta, now) ?? [];
  return {
    capPressing: caps.some((c) => c.level !== 'ok' && !c.released),
    owner: meta.owner,
    usageUnavailable: extras.usageUnavailable?.(meta.id) ?? false,
    activity: extras.activity?.summary(meta.id, now),
    id: meta.id,
    label: meta.label,
    email: meta.email,
    organizationName: meta.organizationName,
    plan: meta.subscriptionType,
    initials: initialsOf(meta.label),
    hue: hueOf(meta.id),
    active,
    locked: !!meta.locked,
    health: tokenHealth(meta, now),
    expiresAt: meta.refreshTokenExpiresAt,
    needsLogin: !!meta.needsLogin,
    ...usageOf(meta.id, cache, now, caps),
    // A conta ativa é relida a cada minuto; "desatualizado" só faz sentido nas paradas.
    ...(active ? { usageStale: false } : {}),
  };
}

export function buildViewModel(
  state: ActiveState | undefined,
  accounts: AccountMeta[],
  cache: UsageCache,
  usageEnabled: boolean,
  now = Date.now(),
  extras: ViewModelExtras = {},
): ViewModel {
  let activeId: string | undefined;
  let active: AccountVM | undefined;
  let banner: Banner | undefined;

  if (state?.kind === 'ok') {
    activeId = state.meta.id;
  } else if (state?.kind === 'unsaved') {
    const o = state.snapshot.oauthAccount;
    activeId = accountId(o);
    const label = defaultLabel(o);
    active = {
      id: activeId,
      label,
      email: o.emailAddress,
      organizationName: o.organizationName,
      plan: state.snapshot.credentials.claudeAiOauth.subscriptionType,
      initials: initialsOf(label),
      hue: hueOf(activeId),
      active: true,
      locked: false,
      health: 'unknown',
      needsLogin: false,
      usage: [],
      usageStale: false,
      usageUnavailable: false,
      unsaved: true,
    };
  } else if (state?.kind === 'mismatch') {
    activeId = state.expected?.id;
    banner = { kind: 'mismatch', expected: state.expected?.label ?? state.profile?.emailAddress, tokenOwner: state.tokenOwner?.label };
  } else if (state?.kind === 'locked') {
    // Continua no topo, com o cadeado: é a conta "em uso" desta pessoa, só que bloqueada.
    activeId = state.meta.id;
    banner = { kind: 'locked', label: state.meta.label, reason: state.reason };
  } else if (state?.kind === 'loggedOut') {
    banner = { kind: 'loggedOut' };
  }

  const vms = accounts.map((m) => accountVM(m, m.id === activeId, cache, now, extras));
  active ??= vms.find((a) => a.active);
  const others = vms.filter((a) => !a.active);
  if (!usageEnabled) for (const a of [active, ...others]) if (a) a.usage = [];
  const remote = (extras.remote ?? []).map((r) => ({
    id: r.id,
    label: r.label,
    email: r.email,
    owner: r.owner,
    initials: initialsOf(r.label),
    hue: hueOf(r.id),
    locked: !!r.pin,
  }));
  return { active, others, remote, banner, usageEnabled, privateHistory: !!extras.privateHistory, now };
}
