import * as vscode from 'vscode';
import type { ActiveState } from '../core/switcher';
import { hasReset, USAGE_LABELS, type UsageCache, type UsageKey, type UsageWindow } from '../core/usage';
import { accountId, tokenHealth, type AccountMeta, type Vault } from '../core/vault';
import { formatAge, formatDate, formatReset, healthText, usageBar } from './format';

interface UsageRow {
  kind: 'usage';
  accountId: string;
  key: UsageKey;
  window: UsageWindow;
  fetchedAt: number;
  active: boolean;
}

interface InfoRow {
  kind: 'info';
  accountId: string;
  text: string;
}

type Node = AccountMeta | UsageRow | InfoRow;

const USAGE_ORDER: UsageKey[] = ['fiveHour', 'sevenDay', 'sevenDayOpus', 'sevenDaySonnet'];
/** Uso de conta parada mais velho que isso é marcado como desatualizado. */
const STALE_MS = 30 * 60 * 1000;

function isAccount(node: Node): node is AccountMeta {
  return !('kind' in node);
}

function usageColor(pct: number): vscode.ThemeColor | undefined {
  if (pct >= 90) return new vscode.ThemeColor('list.errorForeground');
  if (pct >= 70) return new vscode.ThemeColor('list.warningForeground');
  return undefined;
}

export class AccountsTreeProvider implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private activeId: string | undefined;
  private mismatch = false;
  showUsage = true;

  constructor(
    private readonly vault: Vault,
    private readonly usage: UsageCache,
  ) {}

  update(state: ActiveState | undefined): void {
    this.mismatch = state?.kind === 'mismatch';
    this.activeId =
      state?.kind === 'ok' || state?.kind === 'unsaved'
        ? accountId(state.snapshot.oauthAccount)
        : state?.kind === 'mismatch'
          ? state.expected?.id
          : undefined;
    this.changed.fire();
  }

  /** Só o uso mudou. */
  redraw(): void {
    this.changed.fire();
  }

  getChildren(element?: Node): Node[] {
    if (!element) return this.vault.list();
    if (!isAccount(element) || !this.showUsage) return [];
    const snap = this.usage.get(element.id);
    if (!snap) return [{ kind: 'info', accountId: element.id, text: element.id === this.activeId ? 'Buscando uso…' : 'Uso ainda não lido' }];
    return USAGE_ORDER.filter((k) => snap.windows[k]).map((key) => ({
      kind: 'usage' as const,
      accountId: element.id,
      key,
      window: snap.windows[key]!,
      fetchedAt: snap.fetchedAt,
      active: element.id === this.activeId,
    }));
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (isAccount(node)) return this.accountItem(node);
    if (node.kind === 'info') {
      const item = new vscode.TreeItem(node.text);
      item.id = `${node.accountId}:info`;
      item.iconPath = new vscode.ThemeIcon('info');
      return item;
    }
    return this.usageItem(node);
  }

  private accountItem(meta: AccountMeta): vscode.TreeItem {
    const active = meta.id === this.activeId;
    const health = tokenHealth(meta);
    const item = new vscode.TreeItem(
      meta.label,
      this.showUsage ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
    );
    item.id = meta.id;
    item.description = [meta.email, active && (this.mismatch ? 'login trocado' : 'ativa'), healthText(meta)].filter(Boolean).join(' · ');
    item.contextValue = `account-${active ? 'active' : 'inactive'}${meta.locked ? '-locked' : ''}`;
    item.iconPath =
      active && this.mismatch
        ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'))
        : health === 'expired'
          ? new vscode.ThemeIcon('error', new vscode.ThemeColor('list.errorForeground'))
          : active
            ? new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('charts.green'))
            : health === 'expiring'
              ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'))
              : new vscode.ThemeIcon(meta.locked ? 'lock' : 'account');

    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.appendMarkdown(`**${meta.label}**${meta.locked ? ' $(lock)' : ''}\n\n`);
    tooltip.appendMarkdown(`${meta.email}\n\n`);
    if (meta.organizationName) tooltip.appendMarkdown(`Organização: ${meta.organizationName}\n\n`);
    if (meta.subscriptionType) tooltip.appendMarkdown(`Plano: ${meta.subscriptionType}\n\n`);
    if (meta.needsLogin) {
      tooltip.appendMarkdown('O servidor recusou o login salvo. Faça login de novo com esta conta.\n\n');
    } else if (meta.refreshTokenExpiresAt) {
      tooltip.appendMarkdown(`Login válido até ${formatDate(meta.refreshTokenExpiresAt)}`);
      tooltip.appendMarkdown(active ? ' (o Claude Code renova sozinho)\n\n' : ' (renovado automaticamente antes de expirar)\n\n');
    }
    if (meta.renewedAt) tooltip.appendMarkdown(`Última renovação automática: ${formatDate(meta.renewedAt)}\n\n`);
    tooltip.appendMarkdown(`Atualizada em ${formatDate(meta.savedAt)}`);
    item.tooltip = tooltip;
    return item;
  }

  private usageItem(row: UsageRow): vscode.TreeItem {
    const { window: w } = row;
    const reset = hasReset(w);
    const stale = !row.active && Date.now() - row.fetchedAt > STALE_MS;
    const item = new vscode.TreeItem(USAGE_LABELS[row.key]);
    item.id = `${row.accountId}:${row.key}`;
    const pct = Math.round(w.utilization);
    item.description = reset
      ? `resetou ${formatReset(w.resetsAt!)}${stale ? ` · lido ${formatAge(row.fetchedAt)}` : ''}`
      : [`${usageBar(pct)} ${pct}%`, w.resetsAt && `reseta ${formatReset(w.resetsAt)}`, stale && `lido ${formatAge(row.fetchedAt)}`]
          .filter(Boolean)
          .join(' · ');
    item.iconPath = new vscode.ThemeIcon(
      w.lockedReason ? 'circle-slash' : row.key === 'fiveHour' ? 'clock' : 'calendar',
      reset ? undefined : usageColor(pct),
    );
    item.tooltip = [
      `${USAGE_LABELS[row.key]}: ${reset ? 'janela já resetou' : `${w.utilization.toFixed(1)}% usado`}`,
      w.resetsAt && `Reset: ${formatDate(w.resetsAt)}`,
      w.lockedReason && `Bloqueado: ${w.lockedReason}`,
      `Lido ${formatAge(row.fetchedAt)}`,
    ]
      .filter(Boolean)
      .join('\n');
    return item;
  }

  dispose(): void {
    this.changed.dispose();
  }
}
