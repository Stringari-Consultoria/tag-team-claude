import * as vscode from 'vscode';
import type { ActiveState } from '../core/switcher';
import { hasReset, type UsageSnapshot } from '../core/usage';
import { formatReset } from './format';

export class AccountStatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('tagTeam.active', vscode.StatusBarAlignment.Right, 100);

  constructor() {
    this.item.name = 'Claude: conta ativa';
    this.item.command = 'tagTeam.switch';
    this.item.show();
  }

  /** `usage` só é passado quando o uso deve aparecer. */
  render(state: ActiveState, usage?: UsageSnapshot): void {
    this.item.backgroundColor = undefined;
    this.item.command = 'tagTeam.switch';

    switch (state.kind) {
      case 'loggedOut':
        this.item.text = '$(account) Claude: sem login';
        this.item.tooltip = 'Nenhuma conta logada no Claude Code. Clique para trocar ou adicionar.';
        return;
      case 'mismatch':
        this.item.text = '$(warning) Claude: login trocado';
        this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        this.item.command = 'tagTeam.repair';
        this.item.tooltip =
          `Os tokens em disco não são da conta ${state.expected?.label ?? state.profile?.emailAddress ?? 'do perfil'}` +
          (state.tokenOwner ? ` (são de "${state.tokenOwner.label}", já guardados no switcher)` : '') +
          '. Provavelmente uma sessão antiga renovou o token. Clique para corrigir.';
        return;
    }

    const { oauthAccount, credentials } = state.snapshot;
    const meta = state.kind === 'ok' ? state.meta : undefined;
    const five = usage?.windows.fiveHour;
    const week = usage?.windows.sevenDay;
    const pct = (w: typeof five) => (w && !hasReset(w) ? `${Math.round(w.utilization)}%` : w ? '0%' : undefined);
    const usageText = [five && `5h ${pct(five)}`, week && `7d ${pct(week)}`].filter(Boolean).join(' · ');
    this.item.text = `$(account) ${meta?.label ?? oauthAccount.displayName ?? oauthAccount.emailAddress}${usageText ? `  $(pulse) ${usageText}` : ''}`;
    const maxPct = Math.max(five && !hasReset(five) ? five.utilization : 0, week && !hasReset(week) ? week.utilization : 0);
    if (maxPct >= 90) this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    else if (maxPct >= 75) this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    this.item.tooltip = new vscode.MarkdownString(
      [
        `**Claude Code**: ${oauthAccount.emailAddress}`,
        oauthAccount.organizationName && `Organização: ${oauthAccount.organizationName}`,
        credentials.claudeAiOauth.subscriptionType && `Plano: ${credentials.claudeAiOauth.subscriptionType}`,
        five && `Sessão (5h): ${pct(five)}${five.resetsAt ? `, reseta ${formatReset(five.resetsAt)}` : ''}`,
        week && `Semanal: ${pct(week)}${week.resetsAt ? `, reseta ${formatReset(week.resetsAt)}` : ''}`,
        !meta && '_Conta não salva no switcher_',
        'Clique para trocar de conta',
      ]
        .filter(Boolean)
        .join('\n\n'),
    );
  }

  renderError(err: unknown): void {
    this.item.text = '$(warning) Claude';
    this.item.backgroundColor = undefined;
    this.item.tooltip = `Erro lendo o login do Claude Code: ${(err as Error).message}`;
  }

  dispose(): void {
    this.item.dispose();
  }
}
