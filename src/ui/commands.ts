import * as vscode from 'vscode';
import type { KeepAlive } from '../core/keepAlive';
import { MIN_PIN_LENGTH } from '../core/pin';
import type { PrivateHistory } from '../core/privateHistory';
import { clearRefreshLock, LOCK_STALE_MS, refreshLockInfo } from '../core/claudeLock';
import { findClaudeProcesses, terminateClaudeProcesses, type ClaudeProcess } from '../core/processGuard';
import { rankAccounts, type AccountRank, type Ineligible, type WindowRoom } from '../core/autoSwitch';
import type { ActiveState, Switcher } from '../core/switcher';
import type { UsageCache } from '../core/usage';
import { CAP_KEYS, capBreach, capStatuses, hasCaps, normalizeCap, releaseUntil, type CapKey, type CapReleases, type CapStatus, type UsageCaps } from '../core/usageCap';
import { accountId, defaultLabel, tokenHealth, type AccountMeta, type Vault } from '../core/vault';
import { accountLabel, describeAccount, formatCountdown, formatDate, usageLabel } from './format';
import { openLoginTerminal } from './loginTerminal';


export interface CommandContext {
  switcher: Switcher;
  vault: Vault;
  keepAlive: KeepAlive;
  privateHistory: PrivateHistory;
  log(message: string): void;
  showLog(): void;
  /** Relê o estado e atualiza barra de status e painel; `force` busca o uso na hora. */
  refresh(force?: boolean): Promise<ActiveState | undefined>;
  /** Enquanto true, o controller não avisa sobre login inconsistente (é transitório durante um login). */
  loginInProgress: boolean;
  /** Gera o relatório de diagnóstico. */
  diagnostics(): Promise<string>;
  /** Pasta de config do Claude Code (onde fica a trava de renovação). */
  configDir: string;
  /** Arquivo do log persistente. */
  logFile: string;
  /** Último uso conhecido de cada conta. */
  usageCache: UsageCache;
  /** Liberações de uso acima do limite da conta. */
  capReleases: CapReleases;
  /** Quantos pontos antes do limite a conta conta como "perto". */
  capMargin(): number;
}

interface AccountPick extends vscode.QuickPickItem {
  account?: AccountMeta;
  action?: 'saveCurrent' | 'add' | 'loginRemote';
  email?: string;
}

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const LOGIN_POLL_MS = 1500;
const PIN_ATTEMPTS = 3;
const WRONG_PIN_DELAY_MS = 1000;

/** Situação dos limites de uso de uma conta, com o uso guardado e as liberações. */
export function capStatusesOf(ctx: Pick<CommandContext, 'usageCache' | 'capReleases' | 'capMargin'>, meta: AccountMeta, now = Date.now()): CapStatus[] {
  return capStatuses(meta.usageCap, ctx.usageCache.get(meta.id), ctx.capReleases.checker(meta.id, now), ctx.capMargin(), now);
}

/** "Sessão (5h): 82% de 80%, volta em 1h 10m" */
export function describeCap(s: CapStatus, now = Date.now()): string {
  const resets = s.resetsAt && s.resetsAt > now ? ` · ${vscode.l10n.t('resets in {0}', formatCountdown(s.resetsAt, now))}` : '';
  return `${vscode.l10n.t('{0}: {1}% of the {2}% limit', usageLabel(s.key), Math.round(s.pct), s.cap)}${resets}`;
}

/** "5h 80% · Semanal 90%" */
export function describeCaps(caps: UsageCaps | undefined): string | undefined {
  if (!hasCaps(caps)) return undefined;
  return CAP_KEYS.filter((k) => caps[k] !== undefined)
    .map((k) => `${usageLabel(k)} ${caps[k]}%`)
    .join(' · ');
}

/** Ranking da troca automática a partir da conta `active` (teto de cada conta = limite próprio não liberado, ou 100). */
export function autoSwitchRanks(ctx: Pick<CommandContext, 'usageCache' | 'capReleases' | 'capMargin' | 'vault'>, active: AccountMeta, now = Date.now()): AccountRank[] {
  const minRoom = Math.max(0, config().get<number>('autoSwitch.minRoom', 5));
  return rankAccounts(active, ctx.vault.list(), ctx.usageCache, {
    minRoom,
    now,
    limitOf: (meta, key) => {
      const c = capStatusesOf(ctx, meta, now).find((s) => s.key === key);
      return c && !c.released ? c.cap : 100;
    },
  });
}

/** "5h: 40% livre, renova em 1h 10m · Semanal: 60% livre, renova em 2d 3h" */
export function describeRooms(rooms: WindowRoom[], now = Date.now()): string {
  return rooms
    .map((r) => {
      const free = vscode.l10n.t('{0}: {1}% free', usageLabel(r.key), Math.round(r.room));
      return r.resetsAt ? `${free}, ${vscode.l10n.t('renews in {0}', formatCountdown(r.resetsAt, now))}` : free;
    })
    .join(' · ');
}

function ineligibleText(reason: Ineligible): string {
  switch (reason) {
    case 'active':
      return vscode.l10n.t('in use');
    case 'noOwner':
      return vscode.l10n.t('set the owner of the active account to enable auto-switch');
    case 'otherOwner':
      return vscode.l10n.t("another person's account: never used automatically");
    case 'expired':
      return vscode.l10n.t('login expired');
    case 'noUsage':
      return vscode.l10n.t('no usage reading yet');
    case 'full':
      return vscode.l10n.t('no room left');
    case 'pin':
      return vscode.l10n.t('protected by PIN (the active account has none)');
  }
}

export function activeIdOf(state: ActiveState): string | undefined {
  if (state.kind === 'ok' || state.kind === 'unsaved') return accountId(state.snapshot.oauthAccount);
  if (state.kind === 'locked') return state.meta.id;
  return state.kind === 'mismatch' ? state.expected?.id : undefined;
}

function config() {
  return vscode.workspace.getConfiguration('tagTeam');
}

function accountItems(vault: Vault, activeId: string | undefined): AccountPick[] {
  return vault.list().map((a) => ({
    label: accountLabel(a, activeId),
    description: describeAccount(a),
    account: a,
  }));
}

function askLabel(email: string, value: string): Thenable<string | undefined> {
  return vscode.window.showInputBox({
    title: vscode.l10n.t('Save Claude Code account'),
    prompt: vscode.l10n.t('Nickname for {0}', email),
    value,
    validateInput: (v) => (v.trim() ? undefined : vscode.l10n.t('Enter a nickname')),
  });
}

export function registerCommands(ctx: CommandContext): vscode.Disposable[] {
  const { switcher, vault } = ctx;

  /**
   * Encerra sessões e, se não sobrou nenhuma, remove a trava de renovação que uma delas pode ter
   * deixado presa no meio de uma renovação (senão o Claude Code fica ~1 min sem conseguir renovar).
   */
  async function closeSessions(processes: ClaudeProcess[]): Promise<number> {
    const closed = await terminateClaudeProcesses(processes);
    await new Promise((r) => setTimeout(r, 1500));
    if ((await findClaudeProcesses()).length === 0 && (await clearRefreshLock(ctx.configDir))) {
      ctx.log('Removed the Claude Code refresh lock left by a closed session');
    }
    return closed;
  }

  async function releaseRefreshLock(): Promise<void> {
    const info = await refreshLockInfo(ctx.configDir);
    if (!info.exists) {
      vscode.window.showInformationMessage(vscode.l10n.t('The Claude Code login lock is free; nothing to do.'));
      return;
    }
    const seconds = Math.round((info.ageMs ?? 0) / 1000);
    const alive = (await findClaudeProcesses()).length;
    if ((info.ageMs ?? 0) <= LOCK_STALE_MS && alive > 0) {
      const force = vscode.l10n.t('Release anyway');
      const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t('A Claude Code session updated the login lock {0}s ago, so it is probably refreshing right now.', seconds),
        { modal: true, detail: vscode.l10n.t('Releasing it while a refresh is in progress can make two sessions use the same refresh token. Wait a few seconds and try again, or close the sessions first.') },
        force,
      );
      if (!choice) return;
    }
    await clearRefreshLock(ctx.configDir);
    ctx.log(`Released the Claude Code refresh lock (age ${seconds}s, ${alive} session(s) open)`);
    vscode.window.showInformationMessage(vscode.l10n.t('Claude Code login lock released. Retry in Claude Code.'));
  }

  /** Conta vinda do painel lateral (argumento do comando) ou escolhida numa lista. */
  async function pickAccount(placeHolder: string, arg?: AccountMeta): Promise<AccountMeta | undefined> {
    if (arg?.id) return vault.find(arg.id);
    if (vault.list().length === 0) {
      vscode.window.showInformationMessage(vscode.l10n.t('No saved accounts yet.'));
      return undefined;
    }
    const pick = await vscode.window.showQuickPick(accountItems(vault, await switcher.activeId()), { placeHolder });
    return pick?.account;
  }

  /**
   * Pede o PIN se a conta tiver um. É uma trava de conveniência entre pessoas que dividem a máquina,
   * não uma proteção contra quem tem acesso ao usuário do sistema.
   */
  async function unlock(meta: AccountMeta, action: string): Promise<boolean> {
    if (!vault.find(meta.id)?.locked) return true;
    for (let attempt = 1; attempt <= PIN_ATTEMPTS; attempt++) {
      const pin = await vscode.window.showInputBox({
        title: vscode.l10n.t('PIN for "{0}"', meta.label),
        prompt: attempt === 1 ? vscode.l10n.t('Enter the PIN to {0}', action) : vscode.l10n.t('Wrong PIN. Attempt {0} of {1}', attempt, PIN_ATTEMPTS),
        password: true,
        ignoreFocusOut: true,
      });
      if (pin === undefined) return false;
      if (await vault.checkPin(meta.id, pin)) return true;
      await new Promise((r) => setTimeout(r, WRONG_PIN_DELAY_MS));
    }
    vscode.window.showErrorMessage(vscode.l10n.t('Wrong PIN for "{0}".', meta.label));
    return false;
  }

  async function askNewPin(meta: AccountMeta): Promise<string | undefined> {
    const pin = await vscode.window.showInputBox({
      title: vscode.l10n.t('New PIN for "{0}"', meta.label),
      prompt: vscode.l10n.t('At least {0} characters. Asked when switching to this account, renaming or removing it, and to unlock it.', MIN_PIN_LENGTH),
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v.length >= MIN_PIN_LENGTH ? undefined : vscode.l10n.t('Use at least {0} characters', MIN_PIN_LENGTH)),
    });
    if (pin === undefined) return undefined;
    const again = await vscode.window.showInputBox({
      title: vscode.l10n.t('Confirm the PIN for "{0}"', meta.label),
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v === pin ? undefined : vscode.l10n.t("PINs don't match")),
    });
    return again === pin ? pin : undefined;
  }

  async function saveCurrent(): Promise<void> {
    const state = await switcher.state();
    if (state.kind === 'loggedOut' || state.kind === 'locked') {
      vscode.window.showWarningMessage(vscode.l10n.t('No Claude Code login found. Use "Tag Team: Add Account".'));
      return;
    }
    if (state.kind === 'mismatch') return repair();
    const { oauthAccount } = state.snapshot;
    const current = state.kind === 'ok' ? state.meta.label : defaultLabel(oauthAccount);
    const label = await askLabel(oauthAccount.emailAddress, current);
    if (label === undefined) return;
    const meta = await switcher.saveActive(label.trim());
    await syncPrivateHistory(meta?.id);
    await ctx.refresh();
    if (meta) vscode.window.showInformationMessage(vscode.l10n.t('Account "{0}" saved.', meta.label));
  }

  /** Com o histórico privado ligado, aponta o histórico para a conta ativa. */
  async function syncPrivateHistory(id: string | undefined): Promise<void> {
    if (!id || (await ctx.privateHistory.status()) !== 'on') return;
    try {
      await ctx.privateHistory.activate(id);
    } catch (err) {
      vscode.window.showErrorMessage(vscode.l10n.t('Private history: {0}', (err as Error).message));
    }
  }

  type AfterSwitch = 'keep' | 'reload' | 'terminate';

  /**
   * Decide o que fazer com sessões abertas conforme `tagTeam.openSessionsOnSwitch`.
   * Com histórico privado ligado, sessões abertas gravariam no histórico da próxima conta: sempre pergunta.
   */
  async function confirmOpenSessions(sessions: number, privateOn: boolean): Promise<AfterSwitch | undefined> {
    const mode = config().get<string>('openSessionsOnSwitch', 'switch');
    if (sessions === 0) return 'keep';
    if (!privateOn) {
      if (mode === 'switch') return 'keep';
      if (mode === 'reload') return 'reload';
      if (mode === 'terminate') return 'terminate';
    }
    const terminate = vscode.l10n.t('Close sessions and switch');
    const reload = vscode.l10n.t('Switch and reload window');
    const keep = vscode.l10n.t('Switch without closing');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('{0} Claude Code session(s) open.', sessions),
      {
        modal: true,
        detail: privateOn
          ? vscode.l10n.t('Private history is on: open sessions would keep writing their conversation into the next account\'s history. Close them before switching.')
          : vscode.l10n.t('An open session keeps using the previous account and may write it back when it refreshes its token. Closed conversations can be resumed later.'),
      },
      terminate,
      reload,
      keep,
    );
    if (!choice) return undefined;
    return choice === terminate ? 'terminate' : choice === reload ? 'reload' : 'keep';
  }

  async function doSwitch(target: AccountMeta): Promise<void> {
    const processes = await findClaudeProcesses();
    const privateOn = (await ctx.privateHistory.status()) === 'on';
    const after = await confirmOpenSessions(processes.length, privateOn);
    if (!after) return;
    if (after === 'terminate') {
      const closed = await closeSessions(processes);
      ctx.log(`Closed ${closed} Claude Code session(s) before switching`);
    }
    const meta = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Switching to "{0}"…', target.label) },
      () => switcher.switchTo(target.id),
    );
    await syncPrivateHistory(meta.id);
    await ctx.refresh();
    ctx.log(`Switched to "${meta.label}" (${processes.length} open session(s), ${after})`);
    if (after === 'reload') {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
      return;
    }
    if (processes.length === 0 || after === 'terminate') {
      vscode.window.setStatusBarMessage(`$(check) ${vscode.l10n.t('Claude Code now uses "{0}"', meta.label)}`, 5000);
      return;
    }
    const reloadNow = vscode.l10n.t('Reload window');
    const closeNow = vscode.l10n.t('Close sessions');
    const choice = await vscode.window.showInformationMessage(
      vscode.l10n.t('Claude Code now uses "{0}". {1} open session(s) keep the previous account until restarted.', meta.label, processes.length),
      closeNow,
      reloadNow,
    );
    if (choice === reloadNow) await vscode.commands.executeCommand('workbench.action.reloadWindow');
    if (choice === closeNow) await closeSessions(processes);
  }

  async function switchAccount(): Promise<void> {
    const state = await switcher.state();
    const activeId = activeIdOf(state);
    const items = accountItems(vault, activeId);
    const remote = vault.remote();
    if (remote.length) {
      items.push({ label: vscode.l10n.t('Log in on this machine'), kind: vscode.QuickPickItemKind.Separator });
      for (const r of remote) {
        items.push({ label: `$(cloud-download) ${r.label}`, description: [r.email, r.owner].filter(Boolean).join(' · '), action: 'loginRemote', email: r.email });
      }
    }
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    if (state.kind === 'unsaved') items.push({ label: `$(save) ${vscode.l10n.t('Save current account…')}`, action: 'saveCurrent' });
    items.push({ label: `$(add) ${vscode.l10n.t('Add account…')}`, action: 'add' });

    const pick = await vscode.window.showQuickPick(items, { placeHolder: vscode.l10n.t('Switch Claude Code account') });
    if (!pick) return;
    if (pick.action === 'saveCurrent') return saveCurrent();
    if (pick.action === 'add') return addAccount();
    if (pick.action === 'loginRemote') return addAccount(pick.email);
    if (pick.account) await switchToAccount(pick.account, state);
  }

  async function switchToAccount(target: AccountMeta, state?: ActiveState): Promise<void> {
    state ??= await switcher.state();
    // Bloqueada pelo limite: voltar para ela é liberar o uso acima do limite.
    if (state.kind === 'locked' && state.reason === 'usageCap' && state.meta.id === target.id) {
      await allowOverLimit(target);
      return;
    }
    if (target.id === activeIdOf(state) && state.kind !== 'mismatch' && state.kind !== 'locked') {
      vscode.window.showInformationMessage(vscode.l10n.t('"{0}" is already the active account.', target.label));
      return;
    }
    if (tokenHealth(target) === 'expired') {
      const relogin = vscode.l10n.t('Log in again');
      const anyway = vscode.l10n.t('Switch anyway');
      const choice = await vscode.window.showWarningMessage(
        target.refreshTokenExpiresAt && !target.needsLogin
          ? vscode.l10n.t('The login for "{0}" expired on {1}.', target.label, formatDate(target.refreshTokenExpiresAt))
          : vscode.l10n.t('The saved login for "{0}" was rejected by the server.', target.label),
        { modal: true, detail: vscode.l10n.t('Switching to it would leave Claude Code logged out. Log in again with that account.') },
        relogin,
        anyway,
      );
      if (!choice) return;
      if (choice === relogin) {
        if (await unlock(target, vscode.l10n.t('log in again'))) await addAccount(target.email);
        return;
      }
    }
    if (!(await unlock(target, vscode.l10n.t('switch to this account')))) return;
    // Sem liberar, a conta seria bloqueada de novo na próxima leitura de uso.
    if (capBreach(capStatusesOf(ctx, target)) && !(await allowOverLimit(target))) return;

    if (state.kind === 'unsaved') {
      const saveAndSwitch = vscode.l10n.t('Save and switch');
      const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t('The account logged in now is not saved. If you switch, you will need to log in again to come back to it.'),
        { modal: true },
        saveAndSwitch,
        vscode.l10n.t('Switch without saving'),
      );
      if (!choice) return;
      if (choice === saveAndSwitch) await switcher.saveActive();
    }
    await doSwitch(target);
  }

  async function toggleLast(): Promise<void> {
    const previous = vault.previousId();
    const target = previous && vault.find(previous);
    if (!target) {
      // Sem histórico ainda: com duas contas, alterna para a outra; senão abre a lista.
      const activeId = await switcher.activeId();
      const others = vault.list().filter((a) => a.id !== activeId);
      if (others.length === 1) return switchToAccount(others[0]);
      return switchAccount();
    }
    await switchToAccount(target);
  }

  async function addAccount(prefillEmail?: string): Promise<void> {
    const state = await switcher.state();
    if (state.kind === 'mismatch') return repair();
    if (state.kind === 'unsaved') {
      const saveAndContinue = vscode.l10n.t('Save and continue');
      const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t('The account logged in now ({0}) is not saved and will be replaced by the new login.', state.snapshot.oauthAccount.emailAddress),
        { modal: true },
        saveAndContinue,
        vscode.l10n.t('Continue without saving'),
      );
      if (!choice) return;
      if (choice === saveAndContinue) await switcher.saveActive();
    }

    const email = await vscode.window.showInputBox({
      title: vscode.l10n.t('Add Claude Code account'),
      prompt: vscode.l10n.t('Account email (optional, only pre-fills the login page). Press Enter to continue.'),
      placeHolder: vscode.l10n.t('teammate@company.com'),
      value: prefillEmail,
    });
    if (email === undefined) return;

    const previousId = activeIdOf(state);
    ctx.loginInProgress = true;
    let terminal: vscode.Terminal | undefined;
    try {
      terminal = openLoginTerminal(email.trim() || undefined);
      vscode.window.showInformationMessage(vscode.l10n.t('Finish logging in in the browser. The account is saved as soon as the login completes.'));
      const result = await waitForLogin(terminal, previousId);
      if (!result) {
        vscode.window.showWarningMessage(vscode.l10n.t('Login not completed.'));
        return;
      }
      if (accountId(result.snapshot.oauthAccount) === previousId) {
        vscode.window.showInformationMessage(vscode.l10n.t('No new account detected; {0} is still active.', result.snapshot.oauthAccount.emailAddress));
        return;
      }
      if (result.kind === 'ok') {
        await syncPrivateHistory(result.meta.id);
        vscode.window.showInformationMessage(vscode.l10n.t('Account "{0}" was already saved; tokens updated.', result.meta.label));
        return;
      }
      const { oauthAccount } = result.snapshot;
      // Conta já salva em outra máquina: apelido, dono e PIN vêm da lista sincronizada.
      const synced = vault.syncedEntry(accountId(oauthAccount));
      const label = synced ? undefined : await askLabel(oauthAccount.emailAddress, defaultLabel(oauthAccount));
      const meta = await switcher.saveActive(label?.trim() || undefined);
      await syncPrivateHistory(meta?.id);
      if (meta) {
        vscode.window.showInformationMessage(
          synced
            ? vscode.l10n.t('"{0}" is now logged in on this machine too.', meta.label)
            : vscode.l10n.t('Account "{0}" added and active.', meta.label),
        );
      }
    } finally {
      ctx.loginInProgress = false;
      terminal?.dispose();
      await ctx.refresh();
    }
  }

  /** Espera o login terminar: um estado consistente de uma conta diferente da anterior. */
  function waitForLogin(terminal: vscode.Terminal, previousId: string | undefined) {
    type Done = Extract<ActiveState, { kind: 'ok' | 'unsaved' }>;
    return new Promise<Done | undefined>((resolve) => {
      let closed = false;
      let finished = false;
      const finish = (value: Done | undefined) => {
        if (finished) return;
        finished = true;
        clearInterval(timer);
        clearTimeout(timeout);
        closeSub.dispose();
        resolve(value);
      };
      const check = async () => {
        const state = await switcher.state().catch(() => undefined);
        const done = state && (state.kind === 'ok' || state.kind === 'unsaved') ? state : undefined;
        if (done && accountId(done.snapshot.oauthAccount) !== previousId) return finish(done);
        if (closed) finish(done);
      };
      const timer = setInterval(check, LOGIN_POLL_MS);
      const timeout = setTimeout(() => finish(undefined), LOGIN_TIMEOUT_MS);
      const closeSub = vscode.window.onDidCloseTerminal((term) => {
        if (term !== terminal) return;
        closed = true;
        void check();
      });
    });
  }

  async function repair(): Promise<void> {
    const state = await switcher.state();
    await ctx.refresh();
    if (state.kind !== 'mismatch') {
      vscode.window.showInformationMessage(vscode.l10n.t('The Claude Code login is consistent.'));
      return;
    }
    const options: { title: string; target?: AccountMeta; reload?: boolean }[] = [];
    if (state.expected) {
      options.push({ title: vscode.l10n.t('Restore "{0}" and reload window', state.expected.label), target: state.expected, reload: true });
      options.push({ title: vscode.l10n.t('Only restore "{0}"', state.expected.label), target: state.expected });
    }
    if (state.tokenOwner) options.push({ title: vscode.l10n.t('Use "{0}"', state.tokenOwner.label), target: state.tokenOwner });
    options.push({ title: vscode.l10n.t('Log in again') });

    const who = state.expected?.label ?? state.profile?.emailAddress ?? vscode.l10n.t('an unknown account');
    const owner = state.tokenOwner ? `"${state.tokenOwner.label}"` : vscode.l10n.t('another account');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('The Claude Code login is inconsistent.'),
      {
        modal: true,
        detail:
          vscode.l10n.t('The profile belongs to {0}, but the tokens on disk belong to {1}. This happens when an open session refreshes its token after a switch.', who, owner) +
          (state.tokenOwner ? ' ' + vscode.l10n.t('The new tokens were already saved to the account they belong to.') : ''),
      },
      ...options,
    );
    if (!choice) return;
    if (!choice.target) return addAccount();
    if (!(await unlock(choice.target, vscode.l10n.t('restore this account')))) return;
    await switcher.switchTo(choice.target.id);
    await syncPrivateHistory(choice.target.id);
    await ctx.refresh();
    if (choice.reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }

  async function rename(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount(vscode.l10n.t('Which account to rename?'), arg);
    if (!account || !(await unlock(account, vscode.l10n.t('rename')))) return;
    const label = await vscode.window.showInputBox({
      prompt: vscode.l10n.t('New nickname'),
      value: account.label,
      validateInput: (v) => (v.trim() ? undefined : vscode.l10n.t('Enter a nickname')),
    });
    if (label === undefined) return;
    await vault.rename(account.id, label.trim());
    await ctx.refresh();
  }

  async function setOwner(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount(vscode.l10n.t('Whose account is it?'), arg);
    if (!account || !(await unlock(account, vscode.l10n.t('change the owner')))) return;
    const known = [...new Set(vault.list().map((a) => a.owner).filter((o): o is string => !!o))];
    const owner = await vscode.window.showInputBox({
      title: vscode.l10n.t('Person who owns "{0}"', account.label),
      prompt: vscode.l10n.t('When this account hits its limit, Tag Team only suggests other accounts of the same person. Known: {0}', known.join(', ') || '—'),
      value: account.owner ?? '',
      placeHolder: vscode.l10n.t('e.g. Gabriel'),
    });
    if (owner === undefined) return;
    await vault.updateMeta(account.id, { owner: owner.trim() || undefined });
    await ctx.refresh();
  }

  async function remove(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount(vscode.l10n.t('Which account to remove from Tag Team?'), arg);
    if (!account || !(await unlock(account, vscode.l10n.t('remove')))) return;
    const syncOn = config().get<boolean>('sync.enabled', true);
    const here = vscode.l10n.t('Only from this machine');
    const everywhere = vscode.l10n.t('From all my machines');
    const removeLabel = vscode.l10n.t('Remove');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('Remove "{0}" ({1}) from Tag Team? The current Claude Code login is not changed.', account.label, account.email),
      {
        modal: true,
        detail: syncOn
          ? vscode.l10n.t('"Only from this machine" deletes the login saved here; the account stays listed to log in again. "From all my machines" also removes it from Settings Sync, and from every machine that syncs.')
          : undefined,
      },
      ...(syncOn ? [here, everywhere] : [removeLabel]),
    );
    if (!choice) return;
    await vault.remove(account.id, choice !== here);
    await ctx.refresh();
  }

  /** Conta da lista sincronizada que ainda não tem login nesta máquina. */
  async function remoteActions(arg?: { id?: string }): Promise<void> {
    const entry = arg?.id ? vault.remote().find((r) => r.id === arg.id) : undefined;
    if (!entry) return;
    const login = vscode.l10n.t('Log in on this machine');
    const forget = vscode.l10n.t('Remove from all my machines');
    const pick = await vscode.window.showQuickPick([`$(sign-in) ${login}`, `$(trash) ${forget}`], { title: `${entry.label} · ${entry.email}` });
    if (!pick) return;
    if (pick.endsWith(login)) return addAccount(entry.email);
    await vault.forgetRemote(entry.id);
    await ctx.refresh();
  }

  async function setPin(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount(vscode.l10n.t('Set the PIN for which account?'), arg);
    if (!account || !(await unlock(account, vscode.l10n.t('change the PIN')))) return;
    const pin = await askNewPin(account);
    if (pin === undefined) return;
    await vault.setPin(account.id, pin);
    await ctx.refresh();
    const minutes = config().get<number>('pin.autoLockMinutes', 30);
    vscode.window.showInformationMessage(
      minutes > 0
        ? vscode.l10n.t('PIN set for "{0}". It locks automatically after {1} minutes away from VS Code.', account.label, minutes)
        : vscode.l10n.t('PIN set for "{0}".', account.label),
    );
  }

  async function clearPin(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount(vscode.l10n.t('Remove the PIN from which account?'), arg);
    if (!account) return;
    if (!account.locked) {
      vscode.window.showInformationMessage(vscode.l10n.t('"{0}" has no PIN.', account.label));
      return;
    }
    if (!(await unlock(account, vscode.l10n.t('remove the PIN')))) return;
    await vault.setPin(account.id, undefined);
    await ctx.refresh();
    vscode.window.showInformationMessage(vscode.l10n.t('PIN removed from "{0}".', account.label));
  }

  async function lockNow(): Promise<void> {
    const state = await switcher.state();
    if (state.kind !== 'ok') {
      vscode.window.showInformationMessage(vscode.l10n.t('No saved account is active to lock.'));
      return;
    }
    if (!state.meta.locked) {
      const setPinLabel = vscode.l10n.t('Set PIN');
      const choice = await vscode.window.showInformationMessage(vscode.l10n.t('Set a PIN for "{0}" first; unlocking asks for it.', state.meta.label), setPinLabel);
      if (choice) await setPin(state.meta);
      return;
    }
    await lockActive(state.meta);
  }

  /** Bloqueia a conta ativa (também usado pelo bloqueio automático). */
  async function lockActive(meta: AccountMeta): Promise<void> {
    await switcher.lock();
    ctx.log(`Locked "${meta.label}"`);
    await ctx.refresh();
  }

  async function unlockCommand(): Promise<void> {
    const state = await switcher.state();
    if (state.kind !== 'locked') {
      vscode.window.showInformationMessage(vscode.l10n.t('No account is locked.'));
      return;
    }
    if (state.reason === 'usageCap') {
      await allowOverLimit(state.meta);
      return;
    }
    if (!(await unlock(state.meta, vscode.l10n.t('unlock')))) return;
    if (capBreach(capStatusesOf(ctx, state.meta)) && !(await allowOverLimit(state.meta))) return;
    await switcher.switchTo(state.meta.id);
    await syncPrivateHistory(state.meta.id);
    ctx.log(`Unlocked "${state.meta.label}"`);
    await ctx.refresh();
  }

  // ---------- limite de uso por conta ----------

  async function setUsageLimit(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount(vscode.l10n.t('Set the usage limit of which account?'), arg);
    if (!account) return;
    const current: UsageCaps = { ...vault.find(account.id)?.usageCap };
    type Item = vscode.QuickPickItem & { key: CapKey };
    const items: Item[] = CAP_KEYS.map((key) => ({
      key,
      label: usageLabel(key),
      description: current[key] !== undefined ? vscode.l10n.t('limit {0}%', current[key]) : vscode.l10n.t('no limit'),
    }));
    const pick = await vscode.window.showQuickPick(items, {
      title: vscode.l10n.t('Usage limit of "{0}"', account.label),
      placeHolder: vscode.l10n.t('Which window? When the account reaches its limit, Claude Code is logged out of it.'),
    });
    if (!pick) return;
    const parse = (v: string) => normalizeCap(Number(v.trim().replace('%', '')));
    const value = await vscode.window.showInputBox({
      title: vscode.l10n.t('{0} limit of "{1}"', usageLabel(pick.key), account.label),
      prompt: vscode.l10n.t(
        'Percentage of the plan limit this account may use (1–99). When reached, Claude Code is logged out of it and its sessions are closed until the window resets or someone allows more. Leave empty for no limit.',
      ),
      value: current[pick.key]?.toString() ?? '',
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() === '' || parse(v) !== undefined ? undefined : vscode.l10n.t('Enter a number from 1 to 99, or leave it empty')),
    });
    if (value === undefined) return;
    const cap = value.trim() === '' ? undefined : parse(value);
    if (cap === undefined) delete current[pick.key];
    else current[pick.key] = cap;
    await vault.updateMeta(account.id, { usageCap: hasCaps(current) ? current : undefined });
    // Limite novo vale na hora, mesmo que alguém tenha liberado antes.
    await ctx.capReleases.clear(account.id);
    ctx.log(`Usage limit of "${account.label}": ${describeCaps(current) ?? 'none'}`);
    await ctx.refresh(true);
    if (cap === undefined) {
      vscode.window.showInformationMessage(vscode.l10n.t('"{0}" has no {1} limit now.', account.label, usageLabel(pick.key)));
      return;
    }
    vscode.window.showInformationMessage(vscode.l10n.t('"{0}" may use up to {1}% of the {2} window. Tag Team warns {3} points before.', account.label, cap, usageLabel(pick.key), ctx.capMargin()));
    if (!config().get<boolean>('usage.enabled', true)) {
      vscode.window.showWarningMessage(vscode.l10n.t('Usage limits need the "tagTeam.usage.enabled" setting on.'));
    }
  }

  async function releaseUsageLimit(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount(vscode.l10n.t('Allow which account to go over its usage limit?'), arg);
    if (account) await allowOverLimit(account);
  }

  /**
   * Libera o uso acima do limite até a janela virar (sem PIN, por escolha do dono da conta).
   * Se a conta estava bloqueada pelo limite, devolve o login ao Claude Code. True se liberou.
   */
  async function allowOverLimit(account: AccountMeta): Promise<boolean> {
    const meta = vault.find(account.id) ?? account;
    const state = await switcher.state();
    const capLocked = state.kind === 'locked' && state.reason === 'usageCap' && state.meta.id === meta.id;
    const statuses = capStatusesOf(ctx, meta).filter((s) => !s.released);
    // Libera as janelas perto/acima do limite; se nenhuma está, as que têm limite.
    const pressing = statuses.filter((s) => s.level !== 'ok');
    const targets = pressing.length ? pressing : statuses;
    if (!targets.length && !capLocked) {
      vscode.window.showInformationMessage(
        hasCaps(meta.usageCap)
          ? vscode.l10n.t('"{0}" is already allowed over its limit until the window resets.', meta.label)
          : vscode.l10n.t('"{0}" has no usage limit.', meta.label),
      );
      return hasCaps(meta.usageCap);
    }
    if (targets.length) {
      const allow = vscode.l10n.t('Allow more');
      const reached = targets.some((s) => s.level === 'reached');
      const choice = await vscode.window.showWarningMessage(
        reached ? vscode.l10n.t('"{0}" reached the usage limit set for it.', meta.label) : vscode.l10n.t('Allow "{0}" to use more than its limit?', meta.label),
        {
          modal: true,
          detail: `${targets.map((s) => describeCap(s)).join('\n')}\n\n${vscode.l10n.t('Allowing more lets it use the plan up to 100% until the window resets; then the limit applies again.')}`,
        },
        allow,
      );
      if (choice !== allow) return false;
      for (const s of targets) await ctx.capReleases.release(meta.id, s.key, releaseUntil(s.key, s.resetsAt));
      ctx.log(`Allowed "${meta.label}" over its usage limit: ${targets.map((s) => `${s.key} ${Math.round(s.pct)}%/${s.cap}%`).join(', ')}`);
    }
    if (capLocked) {
      await switcher.switchTo(meta.id);
      await syncPrivateHistory(meta.id);
      ctx.log(`Restored the login of "${meta.label}" after allowing more usage`);
      vscode.window.setStatusBarMessage(`$(check) ${vscode.l10n.t('Claude Code now uses "{0}"', meta.label)}`, 5000);
    }
    await ctx.refresh();
    return true;
  }

  /** Conta ativa estourou o limite: tira o login do Claude Code e fecha as sessões. */
  async function lockForUsageCap(meta: AccountMeta): Promise<void> {
    const breach = capBreach(capStatusesOf(ctx, meta));
    if (!breach) return;
    const processes = await findClaudeProcesses();
    // Só uma janela do VS Code consegue bloquear (nas outras a conta já não está ativa): ela avisa.
    const locked = await switcher.lock('usageCap');
    if (!locked || locked.id !== meta.id) return;
    const closed = processes.length ? await closeSessions(processes) : 0;
    // Uma sessão encerrada pode gravar o login de volta ao sair: bloqueia de novo se voltou.
    const after = await switcher.state();
    if (after.kind === 'ok' && after.meta.id === meta.id) await switcher.lock('usageCap');
    ctx.log(`Locked "${meta.label}": ${breach.key} at ${Math.round(breach.pct)}% reached its ${breach.cap}% limit; closed ${closed} session(s)`);
    await ctx.refresh();
    // Sem conta para trocar (a troca pelo ranking vem antes do bloqueio): diz por quê.
    const others = autoSwitchRanks(ctx, meta).filter((r) => r.ineligible !== 'active');
    const noOwner = others.length > 0 && others.every((r) => r.ineligible === 'noOwner' || r.ineligible === 'otherOwner');
    const why = noOwner
      ? vscode.l10n.t('To switch to another of your accounts instead of logging out, give them the same owner (⋯ → Set owner).')
      : others.length
        ? vscode.l10n.t('No other account has room left right now.')
        : '';
    const allow = vscode.l10n.t('Allow more');
    const other = vscode.l10n.t('Switch account');
    const owner = vscode.l10n.t('Set owner');
    // Sem await: a notificação pode ficar aberta por muito tempo e o controller não deve esperar por ela.
    void vscode.window
      .showWarningMessage(
        [vscode.l10n.t('"{0}" reached its usage limit and Claude Code was logged out of it ({1} session(s) closed).', meta.label, closed), describeCap(breach), why].filter(Boolean).join(' '),
        allow,
        other,
        ...(noOwner ? [owner] : []),
      )
      .then((choice) => {
        if (choice === allow) void guarded(async () => void (await allowOverLimit(meta)))();
        if (choice === other) void guarded(switchAccount)();
        if (choice === owner) void guarded(async () => setOwner(meta))();
      });
  }

  // ---------- troca automática ----------

  /**
   * Troca sem perguntar. Sessões abertas continuam na conta anterior (escolha do usuário), exceto
   * quando ela estourou o limite próprio (`close`): aí são fechadas, senão continuariam gastando acima dele.
   * Com histórico privado ligado e sessões abertas, não troca (elas gravariam no histórico da outra conta).
   */
  async function autoSwitchTo(target: AccountMeta, from: AccountMeta, reason: 'limit' | 'expiring', close: boolean): Promise<boolean> {
    const processes = await findClaudeProcesses();
    if (processes.length && !close && (await ctx.privateHistory.status()) === 'on') return false;
    if (close && processes.length) await closeSessions(processes);
    const meta = await switcher.switchTo(target.id);
    await syncPrivateHistory(meta.id);
    await ctx.refresh();
    const rank = autoSwitchRanks(ctx, from).find((r) => r.account.id === meta.id);
    const rooms = rank?.rooms.length ? ` (${describeRooms(rank.rooms)})` : '';
    ctx.log(`Auto-switch (${reason}) from "${from.label}" to "${meta.label}"; ${processes.length} open session(s), ${close ? 'closed' : 'kept'}`);
    const why =
      reason === 'limit'
        ? vscode.l10n.t('Auto-switch: "{0}" ran out of room, so Claude Code now uses "{1}"{2}.', from.label, meta.label, rooms)
        : vscode.l10n.t('Auto-switch: Claude Code now uses "{0}", whose capacity renews sooner{1}.', meta.label, rooms);
    const kept = processes.length && !close ? ` ${vscode.l10n.t('{0} open session(s) keep using "{1}" until restarted.', processes.length, from.label)}` : '';
    const back = vscode.l10n.t('Switch back');
    const ranking = vscode.l10n.t('Show ranking');
    void vscode.window.showInformationMessage(why + kept, back, ranking).then((c) => {
      if (c === back) void guarded(async () => switchToAccount(from))();
      if (c === ranking) void guarded(showAutoSwitchRanking)();
    });
    return true;
  }

  /** Mostra como a troca automática ordena as contas agora, e permite trocar para uma delas. */
  async function showAutoSwitchRanking(): Promise<void> {
    const state = await switcher.state();
    const active = state.kind === 'ok' || state.kind === 'locked' ? state.meta : undefined;
    if (!active) {
      vscode.window.showInformationMessage(vscode.l10n.t('No saved account is active.'));
      return;
    }
    const mode = config().get<string>('autoSwitch.mode', 'off');
    type Item = vscode.QuickPickItem & { account?: AccountMeta };
    const items: Item[] = autoSwitchRanks(ctx, active).map((r, i) => ({
      label: `${r.ineligible ? (r.ineligible === 'active' ? '$(check)' : '$(circle-slash)') : `$(arrow-right) ${i + 1}.`} ${r.account.label}`,
      description: r.rooms.length ? vscode.l10n.t('score {0}', Math.round(r.score)) : undefined,
      detail: [r.rooms.length ? describeRooms(r.rooms) : '', r.ineligible ? ineligibleText(r.ineligible) : ''].filter(Boolean).join(' — '),
      account: r.ineligible || r.account.id === active.id ? undefined : r.account,
    }));
    const pick = await vscode.window.showQuickPick(items, {
      title: vscode.l10n.t('Auto-switch ranking (mode: {0})', mode),
      placeHolder: vscode.l10n.t('Accounts whose free capacity renews sooner come first. Pick one to switch to it now.'),
      matchOnDetail: true,
    });
    if (pick?.account) await switchToAccount(pick.account);
  }

  async function terminateSessions(): Promise<void> {
    const processes = await findClaudeProcesses();
    if (processes.length === 0) {
      vscode.window.showInformationMessage(vscode.l10n.t('No Claude Code sessions are open.'));
      return;
    }
    const closeLabel = vscode.l10n.t('Close sessions');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('Close {0} Claude Code session(s)?', processes.length),
      { modal: true, detail: vscode.l10n.t('Conversations are saved and can be resumed with /resume. This includes Claude panels in other VS Code windows.') },
      closeLabel,
    );
    if (!choice) return;
    const closed = await closeSessions(processes);
    ctx.log(`Closed ${closed} Claude Code session(s)`);
    vscode.window.setStatusBarMessage(`$(check) ${vscode.l10n.t('{0} session(s) closed', closed)}`, 5000);
  }

  async function renewNow(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount(vscode.l10n.t('Renew the login of which account?'), arg);
    if (!account) return;
    if (account.id === (await switcher.activeId())) {
      vscode.window.showInformationMessage(vscode.l10n.t('The active account is renewed by Claude Code itself.'));
      return;
    }
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Renewing login of "{0}"…', account.label) },
      () => ctx.keepAlive.renewNow(account.id),
    );
    await ctx.refresh();
    if (!result) {
      vscode.window.showWarningMessage(vscode.l10n.t('Another VS Code window is renewing right now. Try again in a moment.'));
    } else if (result.outcome === 'renewed') {
      ctx.log(`Manual renewal of "${account.label}": ok`);
      vscode.window.showInformationMessage(vscode.l10n.t('Login of "{0}" renewed.', account.label));
    } else if (result.outcome === 'needsLogin') {
      ctx.log(`Manual renewal of "${account.label}": rejected by server`);
      const relogin = vscode.l10n.t('Log in again');
      const login = await vscode.window.showWarningMessage(vscode.l10n.t('The server rejected the saved login of "{0}".', account.label), relogin);
      if (login) await addAccount(account.email);
    } else {
      ctx.log(`Manual renewal of "${account.label}": error ${result.message}`);
      vscode.window.showErrorMessage(vscode.l10n.t('Could not renew "{0}": {1}', account.label, result.message ?? ''));
    }
  }

  async function setProjectAccount(arg?: AccountMeta): Promise<void> {
    if (!vscode.workspace.workspaceFolders?.length) {
      vscode.window.showInformationMessage(vscode.l10n.t('Open a folder or workspace first.'));
      return;
    }
    const account = await pickAccount(vscode.l10n.t('Which account should this project use?'), arg);
    if (!account) return;
    await config().update('preferredAccount', account.email, vscode.ConfigurationTarget.Workspace);
    vscode.window.showInformationMessage(vscode.l10n.t('This project now prefers "{0}". Tag Team suggests switching when you open it.', account.label));
  }

  async function clearProjectAccount(): Promise<void> {
    await config().update('preferredAccount', undefined, vscode.ConfigurationTarget.Workspace);
    vscode.window.showInformationMessage(vscode.l10n.t('This project no longer has a preferred account.'));
  }

  async function enablePrivateHistory(): Promise<void> {
    const ph = ctx.privateHistory;
    if (!ph.supported) {
      vscode.window.showWarningMessage(vscode.l10n.t('Private history is not supported on Windows yet.'));
      return;
    }
    if ((await ph.status()) === 'on') {
      vscode.window.showInformationMessage(vscode.l10n.t('Private history is already on.'));
      return;
    }
    const state = await switcher.state();
    if (state.kind !== 'ok') {
      vscode.window.showWarningMessage(vscode.l10n.t('Save the current account first: the existing history becomes that account\'s.'));
      return;
    }
    const processes = await findClaudeProcesses();
    const enable = vscode.l10n.t('Turn on');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('Turn on private history per account?'),
      {
        modal: true,
        detail:
          vscode.l10n.t('Conversations (/resume), prompt history, checkpoints, plans and todos become separate per account. Your current history ({0}) becomes the history of "{1}". Other accounts start empty.', '~/.claude/projects, history.jsonl…', state.meta.label) +
          (processes.length ? '\n\n' + vscode.l10n.t('{0} open session(s) will be closed first.', processes.length) : '') +
          '\n\n' + vscode.l10n.t('Nothing is deleted: turning it off brings this history back.'),
      },
      enable,
    );
    if (!choice) return;
    if (processes.length) await closeSessions(processes);
    await ph.enable(state.meta.id);
    await config().update('privateHistory.enabled', true, vscode.ConfigurationTarget.Global);
    ctx.log(`Private history enabled; current history assigned to "${state.meta.label}"`);
    vscode.window.showInformationMessage(vscode.l10n.t('Private history is on. Each account now has its own conversations.'));
  }

  async function disablePrivateHistory(): Promise<void> {
    const ph = ctx.privateHistory;
    if ((await ph.status()) === 'off') {
      await config().update('privateHistory.enabled', false, vscode.ConfigurationTarget.Global);
      vscode.window.showInformationMessage(vscode.l10n.t('Private history is already off.'));
      return;
    }
    const owner = await ph.currentSlotOwner(vault.list().map((a) => a.id));
    if (!owner) {
      vscode.window.showErrorMessage(vscode.l10n.t('Could not tell whose history is active; nothing was changed. See "Tag Team: Diagnostics".'));
      return;
    }
    const meta = vault.find(owner);
    const disable = vscode.l10n.t('Turn off');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('Turn off private history?'),
      {
        modal: true,
        detail: vscode.l10n.t('The history of "{0}" goes back to ~/.claude and is shared again. The other accounts\' histories stay stored in {1}.', meta?.label ?? owner, ph.storeDir),
      },
      disable,
    );
    if (!choice) return;
    const processes = await findClaudeProcesses();
    if (processes.length) await closeSessions(processes);
    await ph.disable(owner);
    await config().update('privateHistory.enabled', false, vscode.ConfigurationTarget.Global);
    ctx.log(`Private history disabled; "${meta?.label ?? owner}" history restored`);
  }

  async function diagnostics(): Promise<void> {
    const markdown = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Running diagnostics…') },
      () => ctx.diagnostics(),
    );
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: markdown });
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  /** Menu "⋯" de uma conta no painel lateral. */
  async function accountActions(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount(vscode.l10n.t('Which account?'), arg);
    if (!account) return;
    const active = account.id === (await switcher.activeId());
    const expired = tokenHealth(account) === 'expired';
    type Item = vscode.QuickPickItem & { run: () => Promise<void> };
    const separator: Item = { label: '', kind: vscode.QuickPickItemKind.Separator, run: async () => {} };
    const items: Item[] = [
      ...(!active && !expired ? [{ label: `$(arrow-swap) ${vscode.l10n.t('Use this account')}`, run: () => switchToAccount(account) }] : []),
      ...(expired ? [{ label: `$(sign-in) ${vscode.l10n.t('Log in again')}`, run: () => addAccount(account.email) }] : []),
      ...(active && account.locked ? [{ label: `$(lock) ${vscode.l10n.t('Lock now')}`, run: () => lockActive(account) }] : []),
      { label: `$(edit) ${vscode.l10n.t('Rename')}`, run: () => rename(account) },
      { label: `$(person) ${vscode.l10n.t('Set owner')}`, description: account.owner, run: () => setOwner(account) },
      { label: `$(dashboard) ${vscode.l10n.t('Usage limit…')}`, description: describeCaps(account.usageCap) ?? vscode.l10n.t('no limit'), run: () => setUsageLimit(account) },
      ...(capStatusesOf(ctx, account).some((s) => s.level !== 'ok' && !s.released)
        ? [{ label: `$(unlock) ${vscode.l10n.t('Allow more than the limit')}`, description: vscode.l10n.t('until the window resets'), run: () => releaseUsageLimit(account) }]
        : []),
      account.locked
        ? { label: `$(unlock) ${vscode.l10n.t('Remove PIN')}`, run: () => clearPin(account) }
        : { label: `$(lock) ${vscode.l10n.t('Set PIN')}`, description: vscode.l10n.t('asked to switch, rename, remove and unlock'), run: () => setPin(account) },
      ...(vscode.workspace.workspaceFolders?.length
        ? [{ label: `$(folder) ${vscode.l10n.t('Use in this project')}`, description: vscode.l10n.t('suggests this account when the project opens'), run: () => setProjectAccount(account) }]
        : []),
      ...(!active && !expired ? [{ label: `$(sync) ${vscode.l10n.t('Renew login now')}`, run: () => renewNow(account) }] : []),
      separator,
      { label: `$(trash) ${vscode.l10n.t('Remove from Tag Team')}`, description: vscode.l10n.t("doesn't change the Claude Code login"), run: () => remove(account) },
    ];
    const pick = await vscode.window.showQuickPick(items, { title: `${account.label} · ${account.email}`, placeHolder: vscode.l10n.t('What do you want to do with this account?') });
    await pick?.run();
  }

  async function switchToCommand(arg?: AccountMeta): Promise<void> {
    const target = await pickAccount(vscode.l10n.t('Switch to which account?'), arg);
    if (target) await switchToAccount(target);
  }

  async function showActive(): Promise<void> {
    const state = await switcher.state();
    const text =
      state.kind === 'loggedOut'
        ? vscode.l10n.t('Claude Code is logged out.')
        : state.kind === 'locked'
          ? vscode.l10n.t('"{0}" is locked.', state.meta.label)
          : state.kind === 'mismatch'
            ? vscode.l10n.t('Inconsistent login: run "Tag Team: Fix Login".')
            : state.kind === 'ok'
              ? vscode.l10n.t('Active account: {0} ({1})', state.meta.label, state.snapshot.oauthAccount.emailAddress)
              : vscode.l10n.t('Active account: {0} ({1}), not saved in Tag Team', defaultLabel(state.snapshot.oauthAccount), state.snapshot.oauthAccount.emailAddress);
    vscode.window.showInformationMessage(text);
  }

  // O painel lateral passa o AccountMeta do item; a paleta não passa nada.
  const guarded = (fn: (arg?: AccountMeta) => Promise<void>) => async (arg?: unknown) => {
    try {
      await fn(arg && typeof arg === 'object' && 'id' in arg ? (arg as AccountMeta) : undefined);
    } catch (err) {
      ctx.log(`Error: ${(err as Error).stack ?? err}`);
      vscode.window.showErrorMessage(`Tag Team: ${(err as Error).message}`);
    }
  };

  return [
    vscode.commands.registerCommand('tagTeam.switch', guarded(switchAccount)),
    vscode.commands.registerCommand('tagTeam.switchTo', guarded(switchToCommand)),
    vscode.commands.registerCommand('tagTeam.toggleLast', guarded(toggleLast)),
    vscode.commands.registerCommand('tagTeam.add', guarded((arg) => addAccount(arg?.email))),
    vscode.commands.registerCommand('tagTeam.accountActions', guarded(accountActions)),
    vscode.commands.registerCommand('tagTeam.loginRemote', async (arg?: { id?: string }) => {
      const entry = arg?.id ? vault.remote().find((r) => r.id === arg.id) : undefined;
      if (entry) await guarded(() => addAccount(entry.email))();
    }),
    vscode.commands.registerCommand('tagTeam.remoteActions', async (arg?: { id?: string }) => {
      try {
        await remoteActions(arg);
      } catch (err) {
        vscode.window.showErrorMessage(`Tag Team: ${(err as Error).message}`);
      }
    }),
    vscode.commands.registerCommand('tagTeam.saveCurrent', guarded(saveCurrent)),
    vscode.commands.registerCommand('tagTeam.repair', guarded(repair)),
    vscode.commands.registerCommand('tagTeam.rename', guarded(rename)),
    vscode.commands.registerCommand('tagTeam.setOwner', guarded(setOwner)),
    vscode.commands.registerCommand('tagTeam.remove', guarded(remove)),
    vscode.commands.registerCommand('tagTeam.setPin', guarded(setPin)),
    vscode.commands.registerCommand('tagTeam.clearPin', guarded(clearPin)),
    vscode.commands.registerCommand('tagTeam.lock', guarded(lockNow)),
    vscode.commands.registerCommand('tagTeam.unlock', guarded(unlockCommand)),
    vscode.commands.registerCommand('tagTeam.terminateSessions', guarded(terminateSessions)),
    vscode.commands.registerCommand('tagTeam.releaseRefreshLock', guarded(releaseRefreshLock)),
    vscode.commands.registerCommand('tagTeam.setProjectAccount', guarded(setProjectAccount)),
    vscode.commands.registerCommand('tagTeam.clearProjectAccount', guarded(clearProjectAccount)),
    vscode.commands.registerCommand('tagTeam.enablePrivateHistory', guarded(enablePrivateHistory)),
    vscode.commands.registerCommand('tagTeam.disablePrivateHistory', guarded(disablePrivateHistory)),
    vscode.commands.registerCommand('tagTeam.diagnostics', guarded(diagnostics)),
    vscode.commands.registerCommand('tagTeam.showActive', guarded(showActive)),
    vscode.commands.registerCommand('tagTeam.refresh', guarded(async () => void (await ctx.refresh(true)))),
    vscode.commands.registerCommand('tagTeam.renewNow', guarded(renewNow)),
    vscode.commands.registerCommand('tagTeam.showLog', guarded(async () => ctx.showLog())),
    vscode.commands.registerCommand('tagTeam.openLogFile', guarded(async () => {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(ctx.logFile)).then(undefined, () => undefined);
      if (!doc) {
        vscode.window.showInformationMessage(vscode.l10n.t('The Tag Team log is still empty.'));
        return;
      }
      await vscode.window.showTextDocument(doc, { preview: false });
    })),
    // Usado pelo bloqueio automático do controller.
    vscode.commands.registerCommand('tagTeam.internal.lockActive', guarded(async (meta) => meta && lockActive(meta))),
    vscode.commands.registerCommand('tagTeam.internal.switchToAccount', guarded(async (meta) => meta && switchToAccount(meta))),
    vscode.commands.registerCommand('tagTeam.setUsageLimit', guarded(setUsageLimit)),
    vscode.commands.registerCommand('tagTeam.showAutoSwitchRanking', guarded(showAutoSwitchRanking)),
    // Usado pelo controller; retorna true se trocou.
    vscode.commands.registerCommand('tagTeam.internal.autoSwitch', async (target: AccountMeta, from: AccountMeta, reason: 'limit' | 'expiring', close: boolean) => {
      try {
        return await autoSwitchTo(target, from, reason, close);
      } catch (err) {
        ctx.log(`Auto-switch to "${target?.label}" failed: ${(err as Error).message}`);
        return false;
      }
    }),
    vscode.commands.registerCommand('tagTeam.releaseUsageLimit', guarded(releaseUsageLimit)),
    // Usado pelo controller quando a conta ativa atinge o limite.
    vscode.commands.registerCommand('tagTeam.internal.lockForUsageCap', guarded(async (meta) => meta && lockForUsageCap(meta))),
  ];
}
