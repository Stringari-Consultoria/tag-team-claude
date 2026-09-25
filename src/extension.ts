import * as path from 'path';
import * as vscode from 'vscode';
import { readClaudeUsageCache } from './core/claudeFiles';
import { createCredentialStore } from './core/credentialStore';
import { withFileLock } from './core/fileLock';
import { KeepAlive } from './core/keepAlive';
import { resolveClaudePaths } from './core/paths';
import { createProfileIdentifier } from './core/profile';
import { Switcher, type ActiveState } from './core/switcher';
import { createTokenRefresher } from './core/tokenRefresh';
import { createUsageFetcher, UsageCache } from './core/usage';
import { UsageService } from './core/usageService';
import { accountId, tokenHealth, Vault } from './core/vault';
import { AccountsTreeProvider } from './ui/accountsView';
import { registerCommands, type CommandContext } from './ui/commands';
import { healthText } from './ui/format';
import { AccountStatusBar } from './ui/statusBar';

const REFRESH_DEBOUNCE_MS = 1000;
/** Keychain (macOS) não gera evento de arquivo quando o Claude Code renova o token. */
const KEYCHAIN_POLL_MS = 60 * 1000;
const USAGE_POLL_MS = 2 * 60 * 1000;
const KEEPALIVE_INTERVAL_MS = 60 * 60 * 1000;
const KEEPALIVE_FIRST_RUN_MS = 30 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function config() {
  return vscode.workspace.getConfiguration('tagTeam');
}

export function activate(context: vscode.ExtensionContext): void {
  const paths = resolveClaudePaths();
  const vault = new Vault(context.secrets, context.globalState);
  const switcher = new Switcher(paths, vault, { credentials: createCredentialStore(paths), identify: createProfileIdentifier() });
  const usageCache = new UsageCache(context.globalState);
  const usage = new UsageService(vault, usageCache, createUsageFetcher(), { readClaudeCache: () => readClaudeUsageCache(paths) });
  // globalStorageUri é compartilhado entre as janelas do VS Code: serve de trava entre elas.
  const lockFile = path.join(context.globalStorageUri.fsPath, 'keepalive.lock');
  const keepAlive = new KeepAlive(switcher, vault, createTokenRefresher(), {
    renewBeforeMs: () => config().get<number>('keepAlive.renewDaysBefore', 7) * DAY_MS,
    lock: (fn) => withFileLock(lockFile, fn),
  });
  const output = vscode.window.createOutputChannel('Tag Team', { log: true });
  const statusBar = new AccountStatusBar();
  const tree = new AccountsTreeProvider(vault, usageCache);
  let lastState: ActiveState | undefined;
  let lastWarned: string | undefined;
  const warnedExpiry = new Set<string>();

  const usageEnabled = () => config().get<boolean>('usage.enabled', true);

  function render(): void {
    if (!lastState) return;
    const activeId = lastState.kind === 'ok' ? lastState.meta.id : undefined;
    const showInStatus = usageEnabled() && config().get<boolean>('statusBar.showUsage', true);
    statusBar.render(lastState, showInStatus && activeId ? usageCache.get(activeId) : undefined);
    tree.showUsage = usageEnabled();
  }

  const ctx: CommandContext = {
    switcher,
    vault,
    keepAlive,
    loginInProgress: false,
    log: (message) => output.info(message),
    showLog: () => output.show(),
    async refresh(force = false) {
      try {
        const state = await switcher.state();
        lastState = state;
        render();
        tree.update(state);
        if (!ctx.loginInProgress) {
          warnOnMismatch(state);
          warnOnExpiry(state);
        }
        if (usageEnabled()) {
          void usage
            .refresh(state, force)
            .then((changed) => {
              if (!changed) return;
              render();
              tree.redraw();
            })
            .catch((err) => output.warn(`Erro lendo uso: ${(err as Error).message}`));
        }
        return state;
      } catch (err) {
        statusBar.renderError(err);
        tree.update(undefined);
        return undefined;
      }
    },
  };

  function warnOnMismatch(state: ActiveState): void {
    if (state.kind !== 'mismatch') {
      lastWarned = undefined;
      return;
    }
    const key = `${state.expected?.id}|${state.tokenOwner?.id}`;
    if (key === lastWarned) return;
    lastWarned = key;
    output.warn(`Login inconsistente: perfil ${state.expected?.label ?? '?'}, tokens de ${state.tokenOwner?.label ?? 'conta desconhecida'}`);
    void vscode.window
      .showWarningMessage(
        'Claude Code: os tokens em disco não são da conta ativa (provavelmente uma sessão antiga renovou o token).',
        'Corrigir',
      )
      .then((choice) => choice && vscode.commands.executeCommand('tagTeam.repair'));
  }

  /**
   * Uma vez por sessão, avisa de contas paradas cujo login está para expirar. Com a renovação
   * automática ligada, só avisa das expiradas (as outras serão renovadas).
   */
  function warnOnExpiry(state: ActiveState): void {
    const activeId = state.kind === 'ok' || state.kind === 'unsaved' ? accountId(state.snapshot.oauthAccount) : undefined;
    const keepAliveOn = config().get<boolean>('keepAlive.enabled', false);
    for (const meta of vault.list()) {
      const health = tokenHealth(meta);
      const key = `${meta.id}|${health}`;
      const relevant = health === 'expired' || (health === 'expiring' && !keepAliveOn);
      if (meta.id === activeId || !relevant || warnedExpiry.has(key)) continue;
      warnedExpiry.add(key);
      const detail =
        health === 'expired'
          ? 'Faça login de novo com essa conta para voltar a usá-la.'
          : 'Troque para ela e use o Claude Code uma vez para renovar.';
      void vscode.window
        .showWarningMessage(`Tag Team: login de "${meta.label}" ${healthText(meta)}. ${detail}`, ...(health === 'expired' ? ['Fazer login de novo'] : []))
        .then((choice) => choice && vscode.commands.executeCommand('tagTeam.add'));
    }
  }

  async function runKeepAlive(): Promise<void> {
    if (!config().get<boolean>('keepAlive.enabled', false)) return;
    try {
      const outcomes = await keepAlive.run();
      for (const o of outcomes) {
        if (o.outcome === 'renewed') output.info(`Login de "${o.meta.label}" renovado automaticamente`);
        else if (o.outcome === 'needsLogin') output.warn(`Servidor recusou o login salvo de "${o.meta.label}"`);
        else output.warn(`Falha ao renovar "${o.meta.label}": ${o.message}`);
      }
      if (outcomes.length) await ctx.refresh();
    } catch (err) {
      output.error(`Renovação automática: ${(err as Error).message}`);
    }
  }

  // Login, logout e renovação de token feitos pelo próprio Claude Code mudam estes arquivos.
  let pending: NodeJS.Timeout | undefined;
  const scheduleRefresh = () => {
    clearTimeout(pending);
    pending = setTimeout(() => void ctx.refresh(), REFRESH_DEBOUNCE_MS);
  };
  const watchers = [paths.credentialsFile, paths.globalConfigFile].map((file) => {
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(path.dirname(file)), path.basename(file)),
    );
    watcher.onDidChange(scheduleRefresh);
    watcher.onDidCreate(scheduleRefresh);
    watcher.onDidDelete(scheduleRefresh);
    return watcher;
  });

  const timers: NodeJS.Timeout[] = [
    setInterval(() => vscode.window.state.focused && scheduleRefresh(), switcher.credentials.needsPolling ? KEYCHAIN_POLL_MS : USAGE_POLL_MS),
    setInterval(() => void runKeepAlive(), KEEPALIVE_INTERVAL_MS),
    setTimeout(() => void runKeepAlive(), KEEPALIVE_FIRST_RUN_MS),
  ];

  context.subscriptions.push(
    output,
    statusBar,
    tree,
    vscode.window.createTreeView('tagTeam.list', { treeDataProvider: tree, showCollapseAll: true }),
    ...watchers,
    ...registerCommands(ctx),
    vscode.window.onDidChangeWindowState((s) => s.focused && scheduleRefresh()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('tagTeam')) void ctx.refresh(true);
    }),
    { dispose: () => [...timers, pending].forEach((t) => clearTimeout(t)) },
  );

  void ctx.refresh();
}

export function deactivate(): void {}
