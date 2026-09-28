import * as path from 'path';
import * as vscode from 'vscode';
import { scanProjects, type ProjectStore } from '../core/projects';
import type { Vault } from '../core/vault';
import { projectRoots, type ProjectNode, type ProjectsTreeProvider } from './projectsView';

function config() {
  return vscode.workspace.getConfiguration('tagTeam');
}

async function setRoots(roots: string[]): Promise<void> {
  await config().update('projects.roots', [...new Set(roots)], vscode.ConfigurationTarget.Global);
}

/** Abre a pasta; `newWindow` indefinido segue a configuração `tagTeam.projects.openInNewWindow`. */
async function openFolder(folder: string, newWindow?: boolean): Promise<void> {
  const forceNewWindow = newWindow ?? config().get<boolean>('projects.openInNewWindow', false);
  const current = (vscode.workspace.workspaceFolders ?? []).map((f) => path.resolve(f.uri.fsPath));
  if (!forceNewWindow && current.length === 1 && current[0] === path.resolve(folder)) {
    vscode.window.showInformationMessage(vscode.l10n.t('This project is already open in this window.'));
    return;
  }
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow });
}

export function registerProjectCommands(tree: ProjectsTreeProvider, store: ProjectStore, vault: Vault): vscode.Disposable[] {
  /** Nó da árvore (menu de contexto) ou, pela paleta, pergunta qual projeto. */
  async function target(node?: ProjectNode): Promise<string | undefined> {
    if (node?.path) return node.path;
    return (await pickProject(vscode.l10n.t('Which project?')))?.path;
  }

  async function pickProject(placeHolder: string): Promise<{ path: string } | undefined> {
    const roots = projectRoots();
    if (!roots.length) {
      const add = vscode.l10n.t('Choose folder');
      const choice = await vscode.window.showInformationMessage(vscode.l10n.t('Add the folder where you keep your projects first.'), add);
      if (choice) await addRoot();
      return undefined;
    }
    type Item = vscode.QuickPickItem & { path: string };
    const newWindowButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('empty-window'), tooltip: vscode.l10n.t('Open in new window') };
    const qp = vscode.window.createQuickPick<Item>();
    qp.placeholder = placeHolder;
    qp.matchOnDescription = true;
    qp.busy = true;
    qp.show();
    const depth = config().get<number>('projects.searchDepth', 3);
    // Esconde a pasta oculta e tudo que está dentro dela.
    const hiddenOrInside = (p: { root: string; relative: string }) =>
      p.relative.split('/').some((_, i, parts) => store.isHidden(path.join(p.root, ...parts.slice(0, i + 1))));
    const found = (await scanProjects(roots, depth)).filter((p) => !hiddenOrInside(p));
    const favorites = new Set(store.favorites());
    qp.items = found
      .map((p) => ({
        label: `${favorites.has(p.path) ? '$(star-full)' : p.kinds.includes('git') ? '$(repo)' : '$(folder)'} ${store.displayName(p.path)}`,
        description: p.relative,
        path: p.path,
        buttons: [newWindowButton],
      }))
      .sort((a, b) => Number(favorites.has(b.path)) - Number(favorites.has(a.path)));
    qp.busy = false;
    return new Promise((resolve) => {
      qp.onDidTriggerItemButton(async (e) => {
        qp.hide();
        await openFolder(e.item.path, true);
        resolve(undefined);
      });
      qp.onDidAccept(() => {
        const pick = qp.selectedItems[0];
        qp.hide();
        resolve(pick);
      });
      qp.onDidHide(() => {
        resolve(undefined);
        qp.dispose();
      });
    });
  }

  async function addRoot(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: vscode.l10n.t('Use as projects folder'),
      title: vscode.l10n.t('Folder where you keep your projects'),
    });
    if (!picked?.[0]) return;
    await setRoots([...projectRoots(), path.resolve(picked[0].fsPath)]);
    tree.refresh();
  }

  async function removeRoot(node?: ProjectNode): Promise<void> {
    const roots = projectRoots();
    const root = node?.isRoot ? node.path : (await vscode.window.showQuickPick(roots, { placeHolder: vscode.l10n.t('Which projects folder to remove from the list?') }));
    if (!root) return;
    await setRoots(roots.filter((r) => r !== path.resolve(root)));
    tree.refresh();
  }

  async function rename(node?: ProjectNode): Promise<void> {
    const folder = await target(node);
    if (!folder) return;
    const name = await vscode.window.showInputBox({
      title: vscode.l10n.t('Project name'),
      prompt: vscode.l10n.t('Only changes how it shows in Tag Team; the folder is not renamed. Leave empty to use the folder name ({0}).', path.basename(folder)),
      value: store.displayName(folder),
    });
    if (name === undefined) return;
    await store.setAlias(folder, name);
    tree.refresh();
  }

  async function setAccount(node?: ProjectNode): Promise<void> {
    const folder = await target(node);
    if (!folder) return;
    const accounts = vault.list();
    if (!accounts.length) {
      vscode.window.showInformationMessage(vscode.l10n.t('No saved accounts yet.'));
      return;
    }
    const current = store.ownAccount(folder);
    type Item = vscode.QuickPickItem & { email?: string };
    const items: Item[] = [
      ...accounts.map((a) => ({ label: `${a.email === current ? '$(check)' : '$(account)'} ${a.label}`, description: a.email, email: a.email })),
      ...(current ? [{ label: '', kind: vscode.QuickPickItemKind.Separator }, { label: `$(close) ${vscode.l10n.t('No preferred account')}` }] : []),
    ];
    const pick = await vscode.window.showQuickPick(items, {
      title: vscode.l10n.t('Claude account for "{0}"', store.displayName(folder)),
      placeHolder: vscode.l10n.t('When this project (or a folder inside it) is opened, Tag Team suggests switching to this account'),
    });
    if (!pick) return;
    await store.setAccount(folder, pick.email);
    tree.refresh();
  }

  const setContextShowHidden = () => vscode.commands.executeCommand('setContext', 'tagTeam.projects.showHidden', tree.showHidden);

  const withTarget = (fn: (folder: string, node?: ProjectNode) => Thenable<unknown>) => async (node?: ProjectNode) => {
    try {
      const folder = await target(node);
      if (folder) await fn(folder, node);
    } catch (err) {
      vscode.window.showErrorMessage(`Tag Team: ${(err as Error).message}`);
    }
  };
  const guarded = (fn: (node?: ProjectNode) => Thenable<unknown>) => async (node?: ProjectNode) => {
    try {
      await fn(node);
    } catch (err) {
      vscode.window.showErrorMessage(`Tag Team: ${(err as Error).message}`);
    }
  };

  void setContextShowHidden();

  return [
    vscode.commands.registerCommand('tagTeam.projects.search', guarded(async () => {
      const pick = await pickProject(vscode.l10n.t('Open project (Enter) — the window button opens in a new window'));
      if (pick) await openFolder(pick.path);
    })),
    vscode.commands.registerCommand('tagTeam.projects.addRoot', guarded(addRoot)),
    vscode.commands.registerCommand('tagTeam.projects.removeRoot', guarded(removeRoot)),
    vscode.commands.registerCommand('tagTeam.projects.refresh', () => tree.refresh()),
    vscode.commands.registerCommand('tagTeam.projects.open', withTarget((f) => openFolder(f, false))),
    vscode.commands.registerCommand('tagTeam.projects.openNewWindow', withTarget((f) => openFolder(f, true))),
    vscode.commands.registerCommand('tagTeam.projects.addToWorkspace', withTarget(async (f) => {
      const n = vscode.workspace.workspaceFolders?.length ?? 0;
      vscode.workspace.updateWorkspaceFolders(n, 0, { uri: vscode.Uri.file(f), name: store.alias(f) });
    })),
    vscode.commands.registerCommand('tagTeam.projects.rename', guarded(rename)),
    vscode.commands.registerCommand('tagTeam.projects.favorite', withTarget(async (f) => {
      await store.setFavorite(f, true);
      tree.refresh();
    })),
    vscode.commands.registerCommand('tagTeam.projects.unfavorite', withTarget(async (f) => {
      await store.setFavorite(f, false);
      tree.refresh();
    })),
    vscode.commands.registerCommand('tagTeam.projects.hide', withTarget(async (f) => {
      await store.setHidden(f, true);
      tree.refresh();
    })),
    vscode.commands.registerCommand('tagTeam.projects.unhide', withTarget(async (f) => {
      await store.setHidden(f, false);
      tree.refresh();
    })),
    vscode.commands.registerCommand('tagTeam.projects.showHidden', async () => {
      tree.showHidden = true;
      await setContextShowHidden();
      tree.refresh();
    }),
    vscode.commands.registerCommand('tagTeam.projects.hideHidden', async () => {
      tree.showHidden = false;
      await setContextShowHidden();
      tree.refresh();
    }),
    vscode.commands.registerCommand('tagTeam.projects.setAccount', guarded(setAccount)),
    vscode.commands.registerCommand('tagTeam.projects.revealInOS', withTarget((f) => vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(f)))),
    vscode.commands.registerCommand('tagTeam.projects.openTerminal', withTarget(async (f) => {
      vscode.window.createTerminal({ name: store.displayName(f), cwd: f }).show();
    })),
    vscode.commands.registerCommand('tagTeam.projects.copyPath', withTarget(async (f) => {
      await vscode.env.clipboard.writeText(f);
      vscode.window.setStatusBarMessage(`$(copy) ${f}`, 3000);
    })),
  ];
}
