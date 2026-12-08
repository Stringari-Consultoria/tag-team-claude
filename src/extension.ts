import * as path from 'path';
import * as vscode from 'vscode';
import { ActivityLog } from './core/activity';
import { resetReminderAt, suggestAlternative, thresholdAlerts } from './core/alerts';
import { ClaudeFileFormatError, readClaudeUsageCache } from './core/claudeFiles';
import { createCredentialStore } from './core/credentialStore';
import { EventLog } from './core/eventLog';
import { refreshLockInfo, withClaudeRefreshLock } from './core/claudeLock';
import { runDiagnostics } from './core/diagnostics';
import { withFileLock } from './core/fileLock';
import { KeepAlive } from './core/keepAlive';
import { resolveClaudePaths } from './core/paths';
import { PrivateHistory } from './core/privateHistory';
import { PROJECTS_KEY, ProjectStore } from './core/projects';
import { AccountDirectory, SYNC_ACCOUNTS_KEY } from './core/accountSync';
import { findClaudeProcesses } from './core/processGuard';
import { createProfileIdentifier } from './core/profile';
import { Switcher, type ActiveState } from './core/switcher';
import { createTokenRefresher } from './core/tokenRefresh';
import { createUsageFetcher, UsageCache, windowId } from './core/usage';
import { UsageService } from './core/usageService';
import { capBreach, capNear, CapReleases, hasCaps } from './core/usageCap';
import { decideAutoSwitch, type AutoSwitchMode } from './core/autoSwitch';
import { tokenHealth, Vault, type AccountMeta } from './core/vault';
import { activeIdOf, autoSwitchRanks, capStatusesOf, describeCap, registerCommands, type CommandContext } from './ui/commands';
import { accountLabel, describeAccount, formatCountdown, healthText, locale, usageLabel } from './ui/format';
import { registerProjectCommands } from './ui/projectCommands';
import { projectRoots, ProjectsTreeProvider } from './ui/projectsView';
import { SidebarViewProvider, type SidebarMessage } from './ui/sidebarView';
import { AccountStatusBar } from './ui/statusBar';
import { buildViewModel } from './ui/viewModel';
import { webviewStrings } from './ui/webviewStrings';


const EXTENSION_ID = 'stringariconsultoriaemtecnologia.tag-team-claude';
const REFRESH_DEBOUNCE_MS = 1000;
/** Keychain (macOS) não gera evento de arquivo quando o Claude Code renova o token. */
const KEYCHAIN_POLL_MS = 60 * 1000;
const USAGE_POLL_MS = 2 * 60 * 1000;
/** Uso das contas paradas: a cada 5 min, ou 2 min com a troca automática ligada. */
const INACTIVE_USAGE_MS = 5 * 60 * 1000;
const INACTIVE_USAGE_AUTO_MS = 2 * 60 * 1000;
const KEEPALIVE_INTERVAL_MS = 60 * 60 * 1000;
const KEEPALIVE_FIRST_RUN_MS = 30 * 1000;
const TICK_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
/** Formato inesperado só vira aviso se continuar por este tempo (gravações do Claude Code são instantâneas). */
const FORMAT_WARN_AFTER_MS = 30 * 1000;
/** Atividade mais recente que isso ao abrir = só mais uma janela; não pergunta "quem está usando?". */
const STARTUP_QUIET_MS = 3 * MINUTE_MS;
/** Última interação em qualquer janela do VS Code (globalState é compartilhado entre elas). */
const PRESENCE_KEY = 'tagTeam.lastActivityAt';
const ALERTS_SENT_KEY = 'tagTeam.alertsSent';
const WELCOMED_KEY = 'tagTeam.welcomed';
const DONT_ASK_PROJECT_KEY = 'tagTeam.dontAskProjectAccount';
const CLAUDE_VERSION_KEY = 'tagTeam.lastClaudeCodeVersion';
/** Última troca automática (qualquer janela). */
const LAST_AUTO_SWITCH_KEY = 'tagTeam.lastAutoSwitchAt';
/** Intervalo mínimo entre trocas proativas (modo smart), para não alternar a cada minuto. */
const SMART_COOLDOWN_MS = 20 * 60 * 1000;

function config() {
  return vscode.workspace.getConfiguration('tagTeam');
}

export function activate(context: vscode.ExtensionContext): void {
  const paths = resolveClaudePaths();
  // Settings Sync leva só a lista de contas (sem tokens) e as preferências de projetos.
  context.globalState.setKeysForSync([SYNC_ACCOUNTS_KEY, PROJECTS_KEY]);
  const directory = new AccountDirectory(context.globalState, () => config().get<boolean>('sync.enabled', true));
  const vault = new Vault(context.secrets, context.globalState, directory);
  const output = vscode.window.createOutputChannel('Tag Team', { log: true });
  // Log persistente (sobrevive a reinícios; os logs do VS Code são por sessão). Sem tokens; emails mascarados.
  const eventLog = new EventLog(path.join(context.globalStorageUri.fsPath, 'tag-team.log'));
  const logger = {
    debug: (m: string) => void eventLog.write('debug', m),
    info: (m: string) => (output.info(m), void eventLog.write('info', m)),
    warn: (m: string) => (output.warn(m), void eventLog.write('warn', m)),
    error: (m: string) => (output.error(m), void eventLog.write('error', m)),
  };
  /** Registra uma vez por motivo a cada `ttlMs` (falhas repetidas a cada minuto não enchem o log). */
  const lastLogged = new Map<string, number>();
  const logThrottled = (level: 'debug' | 'warn', key: string, m: string, ttlMs = 30 * 60 * 1000) => {
    const at = lastLogged.get(key);
    if (at !== undefined && Date.now() - at < ttlMs) return;
    lastLogged.set(key, Date.now());
    logger[level](m);
  };
  const tokenRefresher = createTokenRefresher();
  const switcher = new Switcher(paths, vault, {
    credentials: createCredentialStore(paths),
    identify: createProfileIdentifier(),
    // Troca com a trava do Claude Code, e renova antes o token vencido da conta de destino
    // (mesmo endpoint da renovação automática; só com ela ligada).
    refreshLock: (fn) => {
      const started = Date.now();
      return withClaudeRefreshLock(paths.configDir, () => {
        const waited = Date.now() - started;
        if (waited > 300) logger.info(`Waited ${waited} ms for Claude Code's refresh lock before switching`);
        return fn();
      });
    },
    log: (m) => logger.info(m),
    refreshBeforeSwitch: () => (config().get<boolean>('keepAlive.enabled', false) ? tokenRefresher : undefined),
  });
  const usageCache = new UsageCache(context.globalState);
  const capReleases = new CapReleases(context.globalState);
  const usage = new UsageService(vault, usageCache, createUsageFetcher(fetch, 8000, (reason) => logThrottled('warn', `usage:${reason}`, reason)), {
    readClaudeCache: () => readClaudeUsageCache(paths),
    // A troca automática decide com o uso das contas paradas: com ela ligada, lê bem mais seguido.
    inactiveIntervalMs: () => (config().get<string>('autoSwitch.mode', 'off') !== 'off' ? INACTIVE_USAGE_AUTO_MS : INACTIVE_USAGE_MS),
  });
  const activity = new ActivityLog(context.globalState);
  const projects = new ProjectStore(context.globalState, projectRoots);
  const projectsTree = new ProjectsTreeProvider(projects, (email) => vault.list().find((a) => a.email === email)?.label);
  const privateHistory = new PrivateHistory(paths.configDir);
  // globalStorageUri é compartilhado entre as janelas do VS Code: serve de trava entre elas.
  const lockFile = path.join(context.globalStorageUri.fsPath, 'keepalive.lock');
  const autoSwitchLockFile = path.join(context.globalStorageUri.fsPath, 'autoswitch.lock');
  const keepAlive = new KeepAlive(switcher, vault, tokenRefresher, {
    renewBeforeMs: () => config().get<number>('keepAlive.renewDaysBefore', 7) * DAY_MS,
    lock: (fn) => withFileLock(lockFile, fn),
  });
  const statusBar = new AccountStatusBar();
  const sidebar = new SidebarViewProvider(context.extensionUri, (m) => onSidebarMessage(m));

  let lastState: ActiveState | undefined;
  let lastWarned: string | undefined;
  let compatWarned = false;
  /** Desde quando a leitura do login falha com formato inesperado (zera quando volta a funcionar). */
  let formatFailingSince: number | undefined;
  let formatRetry: NodeJS.Timeout | undefined;
  let privateOn = false;
  let promptOpen = false;
  let projectChecked = false;
  let resetTimer: NodeJS.Timeout | undefined;
  let resetTimerAt: number | undefined;
  const warnedExpiry = new Set<string>();

  const usageEnabled = () => config().get<boolean>('usage.enabled', true);
  const activeMeta = (): AccountMeta | undefined => (lastState?.kind === 'ok' ? lastState.meta : undefined);

  function render(): void {
    if (!lastState) return;
    const meta = activeMeta();
    const showInStatus = usageEnabled() && config().get<boolean>('statusBar.showUsage', true);
    statusBar.render(lastState, showInStatus && meta ? usageCache.get(meta.id) : undefined, meta ? capStatusesOf(ctx, meta) : []);
    sidebar.update(
      buildViewModel(lastState, vault.list(), usageCache, usageEnabled(), Date.now(), {
        remote: vault.remote(),
        caps: (m, now) => capStatusesOf(ctx, m, now),
        activity,
        usageUnavailable: (id) => usage.unavailable(id),
        privateHistory: privateOn,
      }),
      { strings: webviewStrings(), locale: locale() },
    );
  }

  const ctx: CommandContext = {
    switcher,
    vault,
    keepAlive,
    privateHistory,
    loginInProgress: false,
    log: (message) => logger.info(message),
    logFile: eventLog.file,
    showLog: () => output.show(),
    diagnostics: () => diagnosticsReport(),
    configDir: paths.configDir,
    usageCache,
    capReleases,
    capMargin: () => Math.max(0, config().get<number>('usageLimit.warnBefore', 10)),
    async refresh(force = false) {
      try {
        if (await vault.applyDirectory().catch((err) => void logger.warn(`Account sync: ${(err as Error).message}`))) {
          logger.info('Applied account changes synced from another machine');
        }
        const state = await switcher.state();
        logStateChange(state);
        lastState = state;
        if (formatFailingSince !== undefined) logger.info('Claude Code login readable again');
        formatFailingSince = undefined;
        compatWarned = false;
        privateOn = privateHistory.supported && (await privateHistory.status()) === 'on';
        render();
        if (!ctx.loginInProgress) {
          warnOnMismatch(state);
          warnOnExpiry(state);
        }
        if (usageEnabled()) {
          void usage
            .refresh(state, force)
            .then(async (changed) => {
              // Outra janela do VS Code pode ter gravado o uso: troca automática e limite são conferidos sempre.
              if (await maybeAutoSwitch()) return;
              await enforceUsageCap();
              if (!changed) return;
              render();
              await onUsageChanged();
            })
            .catch((err) => logger.warn(`Usage refresh failed: ${(err as Error).message}`));
        }
        return state;
      } catch (err) {
        statusBar.renderError(err);
        logger.error(`Reading Claude Code login failed: ${(err as Error).message}`);
        // Uma falha isolada costuma ser o Claude Code no meio de uma gravação: só avisa se persistir.
        formatFailingSince = err instanceof ClaudeFileFormatError ? (formatFailingSince ?? Date.now()) : undefined;
        if (formatFailingSince !== undefined && Date.now() - formatFailingSince >= FORMAT_WARN_AFTER_MS && !compatWarned) {
          compatWarned = true;
          const claudeVersion = vscode.extensions.getExtension('anthropic.claude-code')?.packageJSON?.version ?? '?';
          const diag = vscode.l10n.t('Diagnostics');
          const log = vscode.l10n.t('Show Log');
          void vscode.window
            .showErrorMessage(
              vscode.l10n.t('The Claude Code login format looks different (Claude Code {0}). Tag Team paused switching so nothing gets corrupted. Details: {1}', claudeVersion, (err as Error).message),
              diag,
              log,
            )
            .then((c) => {
              if (c === diag) void vscode.commands.executeCommand('tagTeam.diagnostics');
              if (c === log) output.show();
            });
        }
        // Tenta de novo em alguns segundos para confirmar (ou desfazer) a falha.
        if (formatFailingSince !== undefined && !formatRetry) {
          formatRetry = setTimeout(() => {
            formatRetry = undefined;
            void ctx.refresh();
          }, 5000);
        }
        return undefined;
      }
    },
  };

  /** Registra mudanças de estado do login (ex.: ativa → login trocado), não cada leitura. */
  let lastStateKey: string | undefined;
  function logStateChange(state: ActiveState): void {
    const describe = (st: ActiveState) => {
      switch (st.kind) {
        case 'ok':
          return `active "${st.meta.label}"`;
        case 'unsaved':
          return `unsaved account ${st.snapshot.oauthAccount.emailAddress}`;
        case 'locked':
          return `locked "${st.meta.label}"`;
        case 'mismatch':
          return `mismatch (profile "${st.expected?.label ?? st.profile?.emailAddress ?? '?'}", tokens of "${st.tokenOwner?.label ?? 'unknown'}")`;
        default:
          return 'logged out';
      }
    };
    const key = describe(state);
    if (key === lastStateKey) return;
    logger.info(`Login state: ${lastStateKey ?? 'start'} → ${key}`);
    lastStateKey = key;
  }

  /** Versão do Claude Code instalada; registra quando muda (mudanças de formato costumam vir com ela). */
  function logClaudeVersion(): void {
    const version = vscode.extensions.getExtension('anthropic.claude-code')?.packageJSON?.version as string | undefined;
    const previous = context.globalState.get<string>(CLAUDE_VERSION_KEY);
    if (version === previous) return;
    logger.info(`Claude Code extension ${version ?? 'not installed'}${previous ? ` (was ${previous})` : ''}`);
    void context.globalState.update(CLAUDE_VERSION_KEY, version);
  }

  async function onSidebarMessage(m: SidebarMessage): Promise<void> {
    // Contas remotas (outra máquina) não estão no cofre local: vão direto com o id.
    if (m.type === 'loginRemote' || m.type === 'remoteActions') {
      await vscode.commands.executeCommand(m.type === 'loginRemote' ? 'tagTeam.loginRemote' : 'tagTeam.remoteActions', { id: m.id });
      render();
      return;
    }
    const account = 'id' in m ? vault.find(m.id) : undefined;
    const commands: Record<string, [string, unknown?]> = {
      switch: ['tagTeam.switchTo', account],
      actions: ['tagTeam.accountActions', account],
      login: ['tagTeam.add', account],
      unlock: ['tagTeam.unlock'],
      add: ['tagTeam.add'],
      saveCurrent: ['tagTeam.saveCurrent'],
      repair: ['tagTeam.repair'],
      refresh: ['tagTeam.refresh'],
      closeSessions: ['tagTeam.terminateSessions'],
      releaseCap: ['tagTeam.releaseUsageLimit', account],
      settings: ['workbench.action.openSettings', `@ext:${EXTENSION_ID}`],
    };
    const entry = commands[m.type];
    if (!entry) return;
    if ('id' in m && !account) return void (await ctx.refresh());
    await vscode.commands.executeCommand(entry[0], ...(entry[1] === undefined ? [] : [entry[1]]));
    // Troca cancelada (PIN, confirmação) não muda estado: redesenha para tirar o "carregando".
    render();
  }

  // ---------- avisos de estado ----------

  function warnOnMismatch(state: ActiveState): void {
    if (state.kind !== 'mismatch') {
      lastWarned = undefined;
      return;
    }
    const key = `${state.expected?.id}|${state.tokenOwner?.id}`;
    if (key === lastWarned) return;
    lastWarned = key;
    logger.warn(`Inconsistent login: profile ${state.expected?.label ?? '?'}, tokens of ${state.tokenOwner?.label ?? 'unknown account'}`);
    const fix = vscode.l10n.t('Fix');
    void vscode.window
      .showWarningMessage(vscode.l10n.t('Claude Code: the tokens on disk do not belong to the active account (an open session probably refreshed its token).'), fix)
      .then((choice) => choice && vscode.commands.executeCommand('tagTeam.repair'));
  }

  /**
   * Uma vez por sessão, avisa de contas paradas cujo login está para expirar. Com a renovação
   * automática ligada, só avisa das expiradas (as outras serão renovadas).
   */
  function warnOnExpiry(state: ActiveState): void {
    const activeId = activeIdOf(state);
    const keepAliveOn = config().get<boolean>('keepAlive.enabled', false);
    for (const meta of vault.list()) {
      const health = tokenHealth(meta);
      const key = `${meta.id}|${health}`;
      const relevant = health === 'expired' || (health === 'expiring' && !keepAliveOn);
      if (meta.id === activeId || !relevant || warnedExpiry.has(key)) continue;
      warnedExpiry.add(key);
      const detail =
        health === 'expired' ? vscode.l10n.t('Log in again with that account to use it again.') : vscode.l10n.t('Switch to it and use Claude Code once to renew it.');
      const relogin = vscode.l10n.t('Log in again');
      void vscode.window
        .showWarningMessage(vscode.l10n.t('Tag Team: login of "{0}" {1}. {2}', meta.label, healthText(meta) ?? '', detail), ...(health === 'expired' ? [relogin] : []))
        .then((choice) => choice && vscode.commands.executeCommand('tagTeam.add', meta));
    }
  }

  // ---------- alertas de uso ----------

  function alertsSent(): Set<string> {
    return new Set(context.globalState.get<string[]>(ALERTS_SENT_KEY) ?? []);
  }

  async function markSent(keys: string[]): Promise<void> {
    if (!keys.length) return;
    await context.globalState.update(ALERTS_SENT_KEY, [...alertsSent(), ...keys].slice(-300));
  }

  async function onUsageChanged(): Promise<void> {
    const meta = activeMeta();
    const snap = meta && usageCache.get(meta.id);
    if (!meta || !snap) return;
    const five = snap.windows.fiveHour;
    if (five) await activity.recordPeak(meta.id, five.utilization);
    if (!config().get<boolean>('alerts.enabled', true)) return;

    const thresholds = config().get<number[]>('alerts.thresholds', [80, 95]);
    const { alerts, seen } = thresholdAlerts(meta.id, snap, thresholds, alertsSent());
    await markSent(seen);
    // Janela com limite próprio: os avisos do limite substituem os gerais a partir de "perto".
    const caps = capStatusesOf(ctx, meta);
    const covered = (a: { key: string; threshold: number }) => caps.some((c) => c.key === a.key && !c.released && a.threshold >= c.cap - ctx.capMargin());
    for (const alert of alerts.filter((a) => !covered(a))) {
      const suggestion = suggestAlternative(meta, vault.list(), usageCache);
      const resets = alert.resetsAt ? vscode.l10n.t('Resets in {0}.', formatCountdown(alert.resetsAt)) : '';
      const message = vscode.l10n.t('{0} of "{1}" is at {2}%. {3}', usageLabel(alert.key), meta.label, alert.pct, resets);
      const switchLabel = suggestion ? vscode.l10n.t('Switch to "{0}" ({1}%)', suggestion.account.label, Math.round(suggestion.pct)) : undefined;
      const show = alert.threshold >= 95 ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
      void show(message, ...(switchLabel ? [switchLabel] : [])).then((c) => {
        if (c && suggestion) void vscode.commands.executeCommand('tagTeam.internal.switchToAccount', suggestion.account);
      });
      logger.info(`Usage alert: ${alert.key} ${alert.pct}% (threshold ${alert.threshold}) for "${meta.label}"`);
    }
    scheduleResetReminder(meta, thresholds);
  }

  function scheduleResetReminder(meta: AccountMeta, thresholds: number[]): void {
    const snap = usageCache.get(meta.id);
    const at = config().get<boolean>('alerts.notifyReset', true) && snap ? resetReminderAt(snap, Math.min(...thresholds, 100)) : undefined;
    if (at === resetTimerAt) return;
    clearTimeout(resetTimer);
    resetTimerAt = at;
    if (!at) return;
    resetTimer = setTimeout(
      async () => {
        const key = `reset|${meta.id}|${windowId(at)}`;
        if (alertsSent().has(key)) return;
        await markSent([key]);
        void vscode.window.showInformationMessage(vscode.l10n.t('The 5-hour window of "{0}" is free again.', meta.label));
        void ctx.refresh(true);
      },
      Math.min(at - Date.now() + 5000, 2 ** 31 - 1),
    );
  }

  // ---------- limite de uso por conta ----------

  let enforcing = false;
  /**
   * Conta ativa no limite e sem outra conta para trocar (a troca vem antes, em maybeAutoSwitch): bloqueia.
   * Perto do limite: avisa uma vez por janela.
   */
  async function enforceUsageCap(): Promise<void> {
    const meta = activeMeta();
    if (enforcing || ctx.loginInProgress || !meta || !hasCaps(meta.usageCap)) return;
    enforcing = true;
    try {
      const statuses = capStatusesOf(ctx, meta);
      if (capBreach(statuses)) {
        await vscode.commands.executeCommand('tagTeam.internal.lockForUsageCap', meta);
        return;
      }
      const near = capNear(statuses);
      // Com outra conta disponível, no limite ela troca sozinha (não desloga): o aviso seria ruído.
      if (!near || autoSwitchRanks(ctx, meta).some((r) => !r.ineligible)) return;
      const key = `capNear|${meta.id}|${near.key}|${windowId(near.resetsAt)}|${near.cap}`;
      if (alertsSent().has(key)) return;
      await markSent([key]);
      logger.info(`Usage limit warning: "${meta.label}" ${near.key} at ${Math.round(near.pct)}% of its ${near.cap}% limit`);
      const allow = vscode.l10n.t('Allow more');
      const suggestion = suggestAlternative(meta, vault.list(), usageCache, { triggerPct: 0 });
      const switchLabel = suggestion ? vscode.l10n.t('Switch to "{0}" ({1}%)', suggestion.account.label, Math.round(suggestion.pct)) : undefined;
      void vscode.window
        .showWarningMessage(
          `${vscode.l10n.t('"{0}" is close to the usage limit set for it; at the limit Claude Code is logged out of it.', meta.label)} ${describeCap(near)}`,
          allow,
          ...(switchLabel ? [switchLabel] : []),
        )
        .then((c) => {
          if (c === allow) void vscode.commands.executeCommand('tagTeam.releaseUsageLimit', meta);
          else if (c && suggestion) void vscode.commands.executeCommand('tagTeam.internal.switchToAccount', suggestion.account);
        });
    } finally {
      enforcing = false;
    }
  }

  /**
   * Conta bloqueada pelo limite: volta sozinha quando a janela vira. Se ninguém está usando e ela
   * tem PIN, depois do tempo de bloqueio automático passa a pedir o PIN (como no bloqueio por inatividade).
   */
  async function checkCapLock(): Promise<void> {
    const state = lastState;
    if (state?.kind !== 'locked' || state.reason !== 'usageCap' || ctx.loginInProgress) return;
    const meta = vault.find(state.meta.id);
    if (!meta) return;
    const minutes = config().get<number>('pin.autoLockMinutes', 30);
    const last = lastActivityAt();
    if (meta.locked && minutes > 0 && !isPresent() && last && Date.now() - last >= minutes * MINUTE_MS) {
      await vault.setLockedId(meta.id, 'pin');
      logger.info(`"${meta.label}" stays locked by PIN after ${minutes} min away`);
      await ctx.refresh();
      return;
    }
    if (capBreach(capStatusesOf(ctx, meta))) {
      // Bloqueada porque não havia outra conta; se surgiu uma (janela dela renovou), troca para ela.
      const best = autoSwitchRanks(ctx, meta).find((r) => !r.ineligible);
      if (best) await runAutoSwitch(meta, best.account, 'limit', false);
      return;
    }
    // Outra janela do VS Code pode ter restaurado (ou alguém trocado de conta) desde a última leitura.
    const fresh = await switcher.state();
    if (fresh.kind !== 'locked' || fresh.reason !== 'usageCap' || fresh.meta.id !== meta.id) return void (await ctx.refresh());
    await switcher.switchTo(meta.id);
    logger.info(`Usage window of "${meta.label}" reset; login restored`);
    await ctx.refresh(true);
    void vscode.window.showInformationMessage(vscode.l10n.t('The usage window of "{0}" reset; Claude Code can use it again.', meta.label));
  }

  // ---------- troca automática entre contas da mesma pessoa ----------

  const autoMode = () => config().get<AutoSwitchMode>('autoSwitch.mode', 'off');

  /**
   * Decide e troca se for o caso. True se trocou. A conta que atinge o limite próprio troca para a
   * melhor do ranking mesmo com a troca automática desligada; só é deslogada se não houver outra.
   */
  async function maybeAutoSwitch(): Promise<boolean> {
    const mode = autoMode();
    const meta = activeMeta();
    if (!meta || ctx.loginInProgress || !usageEnabled()) return false;
    const breach = capBreach(capStatusesOf(ctx, meta));
    if (mode === 'off' && !breach) return false;
    const ranks = autoSwitchRanks(ctx, meta);
    const decision = decideAutoSwitch(ranks, mode === 'off' ? 'atLimit' : mode);
    if (!decision) return false;
    const last = context.globalState.get<number>(LAST_AUTO_SWITCH_KEY) ?? 0;
    if (decision.reason === 'expiring' && Date.now() - last < SMART_COOLDOWN_MS) return false;
    // Saindo por causa do limite próprio: as sessões são fechadas, senão continuariam gastando acima dele.
    const minRoom = Math.max(0, config().get<number>('autoSwitch.minRoom', 5));
    const active = ranks.find((r) => r.ineligible === 'active');
    const close = !!breach || (decision.reason === 'limit' && !!active?.rooms.some((r) => r.limit < 100 && r.room < minRoom));
    return runAutoSwitch(meta, decision.target.account, decision.reason, close);
  }

  async function runAutoSwitch(from: AccountMeta, target: AccountMeta, reason: 'limit' | 'expiring', close: boolean): Promise<boolean> {
    // Uma janela do VS Code por vez; quem chega depois vê que a conta já mudou.
    const switched = await withFileLock(autoSwitchLockFile, async () => {
      const fresh = await switcher.state();
      const freshId = fresh.kind === 'ok' || fresh.kind === 'locked' ? fresh.meta.id : undefined;
      if (freshId !== from.id) return false;
      const ok = await vscode.commands.executeCommand<boolean>('tagTeam.internal.autoSwitch', target, from, reason, close);
      if (ok) await context.globalState.update(LAST_AUTO_SWITCH_KEY, Date.now());
      else logThrottled('debug', `autoswitch-skip:${target.id}`, `Auto-switch to "${target.label}" skipped (private history on with open sessions, or switch failed)`);
      return ok;
    });
    return !!switched;
  }

  // ---------- presença: quem está usando, bloqueio automático, tempo de uso ----------

  function lastActivityAt(): number | undefined {
    return context.globalState.get<number>(PRESENCE_KEY);
  }

  function markActivity(): void {
    void context.globalState.update(PRESENCE_KEY, Date.now());
  }

  const isPresent = () => vscode.window.state.focused && (vscode.window.state.active ?? true);

  async function promptWhoIsUsing(): Promise<void> {
    if (promptOpen || ctx.loginInProgress) return;
    const state = lastState ?? (await ctx.refresh());
    if (!state) return;
    const accounts = vault.list();
    if (state.kind !== 'locked' && accounts.length < 2) return;
    promptOpen = true;
    try {
      type Item = vscode.QuickPickItem & { run?: () => Thenable<unknown> };
      const activeId = activeIdOf(state);
      const current = activeId ? vault.find(activeId) : undefined;
      const items: Item[] = [];
      if (state.kind === 'locked') {
        items.push(
          state.reason === 'usageCap'
            ? { label: `$(unlock) ${vscode.l10n.t('Allow "{0}" over its limit', state.meta.label)}`, description: vscode.l10n.t('usage limit reached'), run: () => vscode.commands.executeCommand('tagTeam.unlock') }
            : { label: `$(unlock) ${vscode.l10n.t('Unlock "{0}"', state.meta.label)}`, description: vscode.l10n.t('asks for the PIN'), run: () => vscode.commands.executeCommand('tagTeam.unlock') },
        );
      } else if (current) {
        items.push({ label: `$(check) ${vscode.l10n.t('Continue as "{0}"', current.label)}`, description: current.email });
      }
      items.push({ label: vscode.l10n.t('Other accounts'), kind: vscode.QuickPickItemKind.Separator });
      for (const a of accounts.filter((acc) => acc.id !== activeId)) {
        items.push({ label: accountLabel(a, activeId), description: describeAccount(a), run: () => vscode.commands.executeCommand('tagTeam.internal.switchToAccount', a) });
      }
      items.push({ label: `$(add) ${vscode.l10n.t('Add account…')}`, run: () => vscode.commands.executeCommand('tagTeam.add') });
      const pick = await vscode.window.showQuickPick(items, { title: vscode.l10n.t('Who is using Claude Code?'), placeHolder: vscode.l10n.t('Pick your account (Esc keeps the current one)') });
      await pick?.run?.();
    } finally {
      promptOpen = false;
    }
  }

  /** Volta depois de `awayMs` sem ninguém em nenhuma janela: pergunta quem está usando. */
  function onReturn(awayMs: number): void {
    const askAfter = config().get<number>('askOnReturnMinutes', 20);
    if (lastState?.kind === 'locked' || (askAfter > 0 && awayMs >= askAfter * MINUTE_MS)) void promptWhoIsUsing();
  }

  async function tick(): Promise<void> {
    await checkCapLock().catch((err) => logger.warn(`Usage limit check failed: ${(err as Error).message}`));
    // Conta com limite ou troca automática ligada: lê o uso a cada minuto mesmo com o VS Code em segundo plano (o Claude Code pode estar num terminal).
    if (usageEnabled() && (hasCaps(activeMeta()?.usageCap) || autoMode() !== 'off') && !vscode.window.state.focused) scheduleRefresh();
    if (isPresent()) {
      markActivity();
      const meta = activeMeta();
      if (meta) {
        await activity.addMinutes(meta.id, 1);
        render();
      }
      return;
    }
    // Ninguém mexendo em nenhuma janela há X minutos: bloqueia conta com PIN.
    const minutes = config().get<number>('pin.autoLockMinutes', 30);
    const meta = activeMeta();
    const last = lastActivityAt();
    if (minutes > 0 && meta?.locked && last && Date.now() - last >= minutes * MINUTE_MS) {
      logger.info(`Auto-locking "${meta.label}" after ${minutes} min away`);
      await vscode.commands.executeCommand('tagTeam.internal.lockActive', meta);
    }
  }

  // ---------- conta preferida do projeto ----------

  async function checkProjectAccount(): Promise<void> {
    if (projectChecked || !vscode.workspace.workspaceFolders?.length) return;
    const inspected = config().inspect<string>('preferredAccount');
    // Configuração do workspace tem prioridade; senão, a conta definida na aba Projetos (vale para subpastas).
    const preferred =
      inspected?.workspaceFolderValue ||
      inspected?.workspaceValue ||
      vscode.workspace.workspaceFolders.map((f) => projects.accountFor(f.uri.fsPath)?.email).find(Boolean);
    if (!preferred || context.workspaceState.get<boolean>(DONT_ASK_PROJECT_KEY)) return;
    projectChecked = true;
    const target = vault.list().find((a) => a.email.toLowerCase() === preferred.toLowerCase() || a.label === preferred);
    if (!target) {
      logger.warn(`Project prefers "${preferred}", which is not saved in Tag Team`);
      return;
    }
    if (activeIdOf(lastState ?? { kind: 'loggedOut' }) === target.id) return;
    const switchNow = vscode.l10n.t('Switch');
    const never = vscode.l10n.t("Don't ask for this project");
    const choice = await vscode.window.showInformationMessage(vscode.l10n.t('This project prefers the account "{0}". Switch now?', target.label), switchNow, vscode.l10n.t('Not now'), never);
    if (choice === switchNow) await vscode.commands.executeCommand('tagTeam.internal.switchToAccount', target);
    if (choice === never) await context.workspaceState.update(DONT_ASK_PROJECT_KEY, true);
  }

  // ---------- histórico privado: mantém os links na conta ativa ----------

  let syncedPrivateId: string | undefined;
  async function syncPrivateHistory(): Promise<void> {
    const meta = activeMeta();
    if (!privateOn || !meta || meta.id === syncedPrivateId) return;
    try {
      const owner = await privateHistory.currentSlotOwner(vault.list().map((a) => a.id));
      if (owner !== meta.id) {
        await privateHistory.activate(meta.id);
        logger.info(`Private history now points to "${meta.label}"`);
      }
      syncedPrivateId = meta.id;
    } catch (err) {
      logger.error(`Private history sync failed: ${(err as Error).message}`);
    }
  }

  // ---------- renovação automática ----------

  async function runKeepAlive(): Promise<void> {
    if (!config().get<boolean>('keepAlive.enabled', false)) return;
    try {
      const outcomes = await keepAlive.run();
      for (const o of outcomes) {
        if (o.outcome === 'renewed') logger.info(`Login of "${o.meta.label}" renewed automatically`);
        else if (o.outcome === 'needsLogin') logger.warn(`Server rejected the saved login of "${o.meta.label}"`);
        else logger.warn(`Could not renew "${o.meta.label}": ${o.message}`);
      }
      if (outcomes.length) await ctx.refresh();
    } catch (err) {
      logger.error(`Keep-alive: ${(err as Error).message}`);
    }
  }

  // ---------- diagnóstico ----------

  async function diagnosticsReport(): Promise<string> {
    const state = await switcher.state().catch(() => undefined);
    const active = state && (state.kind === 'ok' || state.kind === 'unsaved') ? state.snapshot : undefined;
    const keys = [
      'openSessionsOnSwitch',
      'askOnStartup',
      'askOnReturnMinutes',
      'pin.autoLockMinutes',
      'usage.enabled',
      'alerts.enabled',
      'alerts.thresholds',
      'usageLimit.warnBefore',
      'autoSwitch.mode',
      'autoSwitch.minRoom',
      'keepAlive.enabled',
      'keepAlive.renewDaysBefore',
      'privateHistory.enabled',
    ];
    const { markdown } = await runDiagnostics({
      paths,
      credentials: switcher.credentials,
      extensionVersion: String(context.extension.packageJSON.version),
      vscodeVersion: vscode.version,
      claudeCodeVersion: vscode.extensions.getExtension('anthropic.claude-code')?.packageJSON?.version,
      probeSecrets: async () => {
        const key = 'tagTeam.diagnostics.probe';
        await context.secrets.store(key, 'ok');
        const ok = (await context.secrets.get(key)) === 'ok';
        await context.secrets.delete(key);
        return ok;
      },
      probeApi: async (name) => {
        const token = active?.credentials.claudeAiOauth.accessToken;
        if (!token) return 'no active login';
        const res = await fetch(`https://api.anthropic.com/api/oauth/${name}`, {
          headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
          signal: AbortSignal.timeout(8000),
        });
        return res.status;
      },
      savedAccounts: vault.list().length,
      activeEmail: active?.oauthAccount.emailAddress,
      openSessions: (await findClaudeProcesses()).length,
      settings: Object.fromEntries(keys.map((k) => [k, config().get(k)])),
      privateHistory: privateHistory.supported ? await privateHistory.status() : 'unsupported',
      refreshLock: await refreshLockInfo(paths.configDir),
      recentEvents: await eventLog.tail(60),
    });
    return markdown;
  }

  // ---------- eventos ----------

  // Login, logout e renovação de token feitos pelo próprio Claude Code mudam estes arquivos.
  let pending: NodeJS.Timeout | undefined;
  const scheduleRefresh = () => {
    clearTimeout(pending);
    pending = setTimeout(() => void ctx.refresh().then(() => syncPrivateHistory()), REFRESH_DEBOUNCE_MS);
  };
  const watchers = [paths.credentialsFile, paths.globalConfigFile].map((file) => {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.dirname(file)), path.basename(file)));
    watcher.onDidChange(scheduleRefresh);
    watcher.onDidCreate(scheduleRefresh);
    watcher.onDidDelete(scheduleRefresh);
    return watcher;
  });

  let wasPresent = isPresent();
  const timers: NodeJS.Timeout[] = [
    setInterval(() => vscode.window.state.focused && scheduleRefresh(), switcher.credentials.needsPolling ? KEYCHAIN_POLL_MS : USAGE_POLL_MS),
    setInterval(() => void tick(), TICK_MS),
    setInterval(() => void runKeepAlive(), KEEPALIVE_INTERVAL_MS),
    setTimeout(() => void runKeepAlive(), KEEPALIVE_FIRST_RUN_MS),
  ];

  context.subscriptions.push(
    output,
    statusBar,
    sidebar,
    vscode.window.registerWebviewViewProvider(SidebarViewProvider.viewId, sidebar),
    projectsTree,
    vscode.window.createTreeView('tagTeam.projectsView', { treeDataProvider: projectsTree, showCollapseAll: true }),
    ...registerProjectCommands(projectsTree, projects, vault),
    ...watchers,
    ...registerCommands(ctx),
    vscode.window.onDidChangeWindowState(() => {
      const present = isPresent();
      if (present && !wasPresent) {
        const last = lastActivityAt();
        markActivity();
        scheduleRefresh();
        if (last) onReturn(Date.now() - last);
      }
      wasPresent = present;
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('tagTeam.projects')) projectsTree.refresh();
      if (e.affectsConfiguration('tagTeam')) void ctx.refresh(true);
    }),
    vscode.extensions.onDidChange(() => logClaudeVersion()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      projectsTree.refresh();
      projectChecked = false;
      void checkProjectAccount();
    }),
    { dispose: () => [...timers, pending, resetTimer, formatRetry].forEach((timer) => clearTimeout(timer)) },
  );

  // Primeira leitura: estado, histórico privado, boas-vindas, "quem está usando?" e conta do projeto.
  const lastBeforeStart = lastActivityAt();
  markActivity();
  void (async () => {
    await ctx.refresh();
    await syncPrivateHistory();
    if (!context.globalState.get<boolean>(WELCOMED_KEY)) {
      await context.globalState.update(WELCOMED_KEY, true);
      if (vault.list().length === 0) {
        void vscode.commands.executeCommand('workbench.action.openWalkthrough', `${EXTENSION_ID}#tagTeam.welcome`, false);
      }
    }
    // Ao abrir o VS Code: pergunta (askOnStartup), mas não ao abrir mais uma janela no meio do trabalho.
    const sinceLast = lastBeforeStart ? Date.now() - lastBeforeStart : Infinity;
    if (config().get<boolean>('askOnStartup', true) && sinceLast > STARTUP_QUIET_MS) void promptWhoIsUsing();
    else onReturn(sinceLast === Infinity ? 0 : sinceLast);
    await checkProjectAccount();
  })();

  logClaudeVersion();
  logger.info(`Tag Team ${context.extension.packageJSON.version} started (${process.platform}${process.env.FLATPAK_ID ? ', Flatpak' : ''})`);
}

export function deactivate(): void {}
