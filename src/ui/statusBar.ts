import * as vscode from 'vscode';
import type { ActiveState } from '../core/switcher';
import { hasReset, type UsageSnapshot, type UsageWindow } from '../core/usage';
import type { CapStatus } from '../core/usageCap';
import { formatCountdown, formatReset } from './format';

/** A partir daqui a barra mostra quanto falta para a janela resetar. */
const COUNTDOWN_PCT = 80;

export class AccountStatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('tagTeam.active', vscode.StatusBarAlignment.Right, 100);

  constructor() {
    this.item.name = vscode.l10n.t('Tag Team: active account');
    this.item.command = 'tagTeam.switch';
    this.item.show();
  }

  /** `usage` só é passado quando o uso deve aparecer; `caps` são os limites da conta ativa. */
  render(state: ActiveState, usage?: UsageSnapshot, caps: CapStatus[] = []): void {
    this.item.backgroundColor = undefined;
    this.item.command = 'tagTeam.switch';

    switch (state.kind) {
      case 'loggedOut':
        this.item.text = `$(account) ${vscode.l10n.t('Claude: logged out')}`;
        this.item.tooltip = vscode.l10n.t('No account logged in to Claude Code. Click to switch or add one.');
        return;
      case 'locked':
        if (state.reason === 'usageCap') {
          this.item.text = `$(lock) ${state.meta.label} · ${vscode.l10n.t('limit reached')}`;
          this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
          this.item.command = 'tagTeam.unlock';
          this.item.tooltip = vscode.l10n.t('"{0}" reached the usage limit set for it and Claude Code was logged out of it. Click to allow more.', state.meta.label);
          return;
        }
        this.item.text = `$(lock) ${state.meta.label}`;
        this.item.command = 'tagTeam.unlock';
        this.item.tooltip = vscode.l10n.t('"{0}" is locked. Click to unlock with the PIN.', state.meta.label);
        return;
      case 'mismatch':
        this.item.text = `$(warning) ${vscode.l10n.t('Claude: login swapped')}`;
        this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        this.item.command = 'tagTeam.repair';
        this.item.tooltip = vscode.l10n.t('The tokens on disk do not belong to the active account (probably an open session refreshed its token). Click to fix.');
        return;
    }

    const { oauthAccount, credentials } = state.snapshot;
    const meta = state.kind === 'ok' ? state.meta : undefined;
    const five = usage?.windows.fiveHour;
    const week = usage?.windows.sevenDay;
    const live = (w: UsageWindow | undefined) => (w && !hasReset(w) ? w.utilization : w ? 0 : undefined);
    const pct = (w: UsageWindow | undefined) => (live(w) === undefined ? undefined : `${Math.round(live(w)!)}%`);
    const countdown = (w: UsageWindow | undefined) =>
      w?.resetsAt && (live(w) ?? 0) >= COUNTDOWN_PCT && !hasReset(w) ? ` (${formatCountdown(w.resetsAt)})` : '';
    const usageText = [five && `5h ${pct(five)}${countdown(five)}`, week && `7d ${pct(week)}${countdown(week)}`].filter(Boolean).join(' · ');
    this.item.text = `$(account) ${meta?.label ?? oauthAccount.displayName ?? oauthAccount.emailAddress}${usageText ? `  $(pulse) ${usageText}` : ''}`;
    // Com limite da conta, as cores avisam em relação a ele.
    const relative = (w: UsageWindow | undefined, key: 'fiveHour' | 'sevenDay') => {
      const c = caps.find((x) => x.key === key && !x.released);
      return c ? ((live(w) ?? 0) / c.cap) * 100 : (live(w) ?? 0);
    };
    const maxPct = Math.max(relative(five, 'fiveHour'), relative(week, 'sevenDay'));
    const capNote = (key: 'fiveHour' | 'sevenDay') => {
      const c = caps.find((x) => x.key === key);
      return c ? ` · ${c.released ? vscode.l10n.t('limit {0}% (allowed over)', c.cap) : vscode.l10n.t('limit {0}%', c.cap)}` : '';
    };
    if (maxPct >= 90) this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    else if (maxPct >= 75) this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    this.item.tooltip = new vscode.MarkdownString(
      [
        `**Claude Code**: ${oauthAccount.emailAddress}`,
        oauthAccount.organizationName && vscode.l10n.t('Organization: {0}', oauthAccount.organizationName),
        credentials.claudeAiOauth.subscriptionType && vscode.l10n.t('Plan: {0}', credentials.claudeAiOauth.subscriptionType),
        five && vscode.l10n.t('Session (5h): {0}{1}', pct(five) ?? '', five.resetsAt ? `, ${vscode.l10n.t('resets {0}', formatReset(five.resetsAt))}` : '') + capNote('fiveHour'),
        week && vscode.l10n.t('Weekly: {0}{1}', pct(week) ?? '', week.resetsAt ? `, ${vscode.l10n.t('resets {0}', formatReset(week.resetsAt))}` : '') + capNote('sevenDay'),
        !meta && `_${vscode.l10n.t('Account not saved in Tag Team')}_`,
        vscode.l10n.t('Click to switch account · Ctrl+Alt+Shift+A switches back'),
      ]
        .filter(Boolean)
        .join('\n\n'),
    );
  }

  renderError(err: unknown): void {
    this.item.text = '$(warning) Tag Team';
    this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    this.item.command = 'tagTeam.diagnostics';
    this.item.tooltip = vscode.l10n.t('Error reading the Claude Code login: {0}. Click for diagnostics.', (err as Error).message);
  }

  dispose(): void {
    this.item.dispose();
  }
}
