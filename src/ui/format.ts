import { tokenHealth, type AccountMeta } from '../core/vault';

const DAY_MS = 24 * 60 * 60 * 1000;

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

/** Texto curto sobre a validade do login, ou undefined se estiver tudo bem. */
export function healthText(meta: AccountMeta, now = Date.now()): string | undefined {
  switch (tokenHealth(meta, now)) {
    case 'expired':
      return 'login expirado';
    case 'expiring': {
      const days = Math.ceil((meta.refreshTokenExpiresAt! - now) / DAY_MS);
      return days <= 1 ? 'expira em menos de 1 dia' : `expira em ${days} dias`;
    }
    default:
      return undefined;
  }
}

export function describeAccount(meta: AccountMeta): string {
  return [meta.email, meta.organizationName, meta.subscriptionType, healthText(meta)].filter(Boolean).join(' · ');
}

export function accountLabel(meta: AccountMeta, activeId: string | undefined): string {
  const icon = meta.id === activeId ? '$(check)' : tokenHealth(meta) === 'expired' ? '$(error)' : '$(account)';
  return `${icon} ${meta.label}${meta.locked ? ' $(lock)' : ''}`;
}

const BAR_CELLS = 10;

/** Barra de texto para caber na descrição de um item de árvore. */
export function usageBar(pct: number): string {
  const filled = Math.max(0, Math.min(BAR_CELLS, Math.round(pct / (100 / BAR_CELLS))));
  return '▰'.repeat(filled) + '▱'.repeat(BAR_CELLS - filled);
}

/** "16:10" se for nas próximas 24h, senão "seg 02:00". Datas passadas usam o mesmo formato. */
export function formatReset(ms: number, now = Date.now()): string {
  const time = new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  if (Math.abs(ms - now) < DAY_MS) return `às ${time}`;
  const day = new Date(ms).toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', '');
  return `${day} ${time}`;
}

export function formatAge(ms: number, now = Date.now()): string {
  const min = Math.round((now - ms) / 60000);
  if (min < 1) return 'agora';
  if (min < 60) return `há ${min} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `há ${h} h` : `há ${Math.round(h / 24)} dias`;
}
