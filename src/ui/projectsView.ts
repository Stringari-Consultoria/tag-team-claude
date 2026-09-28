import * as path from 'path';
import * as vscode from 'vscode';
import { describeFolder, gitBranch, listFolders, type FolderEntry, type ProjectKind, type ProjectStore } from '../core/projects';

export interface ProjectNode {
  kind: 'favorites' | 'folder';
  path: string;
  entry?: FolderEntry;
  isRoot?: boolean;
  /** Item dentro do grupo "Favoritos" (id diferente do mesmo item na árvore). */
  inFavorites?: boolean;
}

const ICONS: Partial<Record<ProjectKind, string>> = {
  git: 'repo',
  node: 'package',
  claude: 'sparkle',
};

export function projectRoots(): string[] {
  return vscode.workspace
    .getConfiguration('tagTeam')
    .get<string[]>('projects.roots', [])
    .filter((r) => typeof r === 'string' && r.trim())
    .map((r) => path.resolve(r.replace(/^~(?=$|[\\/])/, process.env.HOME ?? '~')));
}

/** Pastas abertas nesta janela, para marcar "aberto" na árvore. */
function openFolders(): Set<string> {
  return new Set((vscode.workspace.workspaceFolders ?? []).map((f) => path.resolve(f.uri.fsPath)));
}

export class ProjectsTreeProvider implements vscode.TreeDataProvider<ProjectNode>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<ProjectNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  showHidden = false;

  constructor(
    private readonly store: ProjectStore,
    /** Apelido da conta Claude pelo email, para mostrar a conta preferida. */
    private readonly accountLabel: (email: string) => string | undefined,
  ) {}

  refresh(): void {
    this.changed.fire(undefined);
  }

  async getChildren(node?: ProjectNode): Promise<ProjectNode[]> {
    if (!node) {
      const favorites = this.store.favorites();
      const roots = projectRoots().map((p) => ({ kind: 'folder' as const, path: p, isRoot: true }));
      return favorites.length ? [{ kind: 'favorites', path: '' }, ...roots] : roots;
    }
    if (node.kind === 'favorites') {
      const favorites = await Promise.all(this.store.favorites().map((p) => describeFolder(p)));
      return favorites
        .sort((a, b) => this.store.displayName(a.path).localeCompare(this.store.displayName(b.path)))
        .map((entry) => ({ kind: 'folder', path: entry.path, entry, inFavorites: true }));
    }
    const children = await listFolders(node.path);
    return children
      .filter((c) => this.showHidden || !this.store.isHidden(c.path))
      .map((entry) => ({ kind: 'folder', path: entry.path, entry }));
  }

  async getTreeItem(node: ProjectNode): Promise<vscode.TreeItem> {
    if (node.kind === 'favorites') {
      const item = new vscode.TreeItem(vscode.l10n.t('Favorites'), vscode.TreeItemCollapsibleState.Expanded);
      item.id = 'favorites';
      item.iconPath = new vscode.ThemeIcon('star-full');
      item.contextValue = 'favoritesGroup';
      return item;
    }

    const entry = node.entry ?? (await describeFolder(node.path));
    const alias = this.store.alias(node.path);
    const branch = entry.kinds.includes('git') ? await gitBranch(node.path) : undefined;
    const account = this.store.ownAccount(node.path);
    const inherited = !account ? this.store.accountFor(node.path) : undefined;
    const isOpen = openFolders().has(path.resolve(node.path));
    const hidden = this.store.isHidden(node.path);
    const favorite = this.store.isFavorite(node.path);

    const collapsible = node.isRoot
      ? vscode.TreeItemCollapsibleState.Expanded
      : entry.hasChildren
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(this.store.displayName(node.path), collapsible);
    item.id = `${node.inFavorites ? 'fav:' : ''}${node.path}`;
    item.resourceUri = vscode.Uri.file(node.path);
    item.description = [
      isOpen && `● ${vscode.l10n.t('open')}`,
      alias && entry.name,
      branch && `⎇ ${branch}`,
      // A descrição não renderiza codicons; o emoji identifica a conta Claude preferida.
      account && `👤 ${this.accountLabel(account) ?? account}`,
      hidden && vscode.l10n.t('(hidden)'),
    ]
      .filter(Boolean)
      .join(' · ');
    const icon = node.isRoot
      ? 'root-folder'
      : (entry.kinds.map((k) => ICONS[k]).find(Boolean) ?? (entry.kinds.length ? 'file-code' : entry.hasChildren ? 'folder-library' : 'folder'));
    item.iconPath = new vscode.ThemeIcon(icon, isOpen ? new vscode.ThemeColor('charts.green') : undefined);
    item.contextValue = ['project', node.isRoot && 'root', favorite ? 'fav' : 'nofav', hidden ? 'hidden' : 'visible', alias && 'alias', account && 'account']
      .filter(Boolean)
      .join(';');

    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.appendMarkdown(`**${this.store.displayName(node.path)}**${alias ? ` (${entry.name})` : ''}\n\n`);
    tooltip.appendMarkdown(`\`${node.path}\`\n\n`);
    if (entry.kinds.length) tooltip.appendMarkdown(`${vscode.l10n.t('Detected: {0}', entry.kinds.join(', '))}\n\n`);
    if (branch) tooltip.appendMarkdown(`$(git-branch) ${branch}\n\n`);
    if (account) tooltip.appendMarkdown(`$(account) ${vscode.l10n.t('Claude account: {0}', this.accountLabel(account) ?? account)}\n\n`);
    else if (inherited) tooltip.appendMarkdown(`$(account) ${vscode.l10n.t('Claude account: {0} (from {1})', this.accountLabel(inherited.email) ?? inherited.email, this.store.displayName(inherited.from))}\n\n`);
    tooltip.appendMarkdown(vscode.l10n.t('Use the buttons to open here or in a new window; right-click for more.'));
    item.tooltip = tooltip;
    return item;
  }

  dispose(): void {
    this.changed.dispose();
  }
}
