import * as vscode from 'vscode';
import type { UsageKey } from '../core/usage';
import { tokenHealth, type AccountMeta } from '../core/vault';

const DAY_MS = 24 * 60 * 60 * 1000;

export function locale(): string {
  return vscode.env.language || 'en';
}

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' });
}

/** Texto curto sobre a validade do login, ou undefined se estiver tudo bem. */
export function healthText(meta: AccountMeta, now = Date.now()): string | undefined {
  switch (tokenHealth(meta, now)) {
    case 'expired':
      return vscode.l10n.t('login expired');
    case 'expiring': {
      const days = Math.ceil((meta.refreshTokenExpiresAt! - now) / DAY_MS);
      return days <= 1 ? vscode.l10n.t('expires in less than a day') : vscode.l10n.t('expires in {0} days', days);
    }
    default:
      return undefined;
  }
}

export function describeAccount(meta: AccountMeta): string {
  return [meta.email, meta.owner, meta.organizationName, meta.subscriptionType, healthText(meta)].filter(Boolean).join(' · ');
}

export function accountLabel(meta: AccountMeta, activeId: string | undefined): string {
  const icon = meta.id === activeId ? '$(check)' : tokenHealth(meta) === 'expired' ? '$(error)' : '$(account)';
  return `${icon} ${meta.label}${meta.locked ? ' $(lock)' : ''}`;
}

/** "at 16:10" within 24h, otherwise "Mon 02:00". */
export function formatReset(ms: number, now = Date.now()): string {
  const time = new Date(ms).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  if (Math.abs(ms - now) < DAY_MS) return vscode.l10n.t('at {0}', time);
  const day = new Date(ms).toLocaleDateString(locale(), { weekday: 'short' }).replace('.', '');
  return `${day} ${time}`;
}

/** "1h 10m", "3d 9h", "12m" */
export function formatCountdown(ms: number, now = Date.now()): string {
  let diff = Math.max(0, ms - now);
  const d = Math.floor(diff / DAY_MS);
  diff -= d * DAY_MS;
  const h = Math.floor(diff / 3600000);
  diff -= h * 3600000;
  const m = Math.max(1, Math.round(diff / 60000));
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m`;
}

export function usageLabel(key: UsageKey): string {
  switch (key) {
    case 'fiveHour':
      return vscode.l10n.t('Session (5h)');
    case 'sevenDay':
      return vscode.l10n.t('Weekly');
    case 'sevenDayOpus':
      return vscode.l10n.t('Weekly Opus');
    case 'sevenDaySonnet':
      return vscode.l10n.t('Weekly Sonnet');
  }
}
