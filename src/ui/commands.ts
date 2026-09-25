import * as vscode from 'vscode';
import type { KeepAlive } from '../core/keepAlive';
import { findClaudeProcesses } from '../core/processGuard';
import type { ActiveState, Switcher } from '../core/switcher';
import { MIN_PIN_LENGTH } from '../core/pin';
import { accountId, defaultLabel, tokenHealth, type AccountMeta, type Vault } from '../core/vault';
import { accountLabel, describeAccount, formatDate } from './format';
import { openLoginTerminal } from './loginTerminal';

export interface CommandContext {
  switcher: Switcher;
  vault: Vault;
  keepAlive: KeepAlive;
  log(message: string): void;
  showLog(): void;
  /** Relê o estado e atualiza barra de status e painel; `force` busca o uso na hora. */
  refresh(force?: boolean): Promise<ActiveState | undefined>;
  /** Enquanto true, o controller não avisa sobre login inconsistente (é transitório durante um login). */
  loginInProgress: boolean;
}

interface AccountPick extends vscode.QuickPickItem {
  account?: AccountMeta;
  action?: 'saveCurrent' | 'add';
}

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const LOGIN_POLL_MS = 1500;
const PIN_ATTEMPTS = 3;
const WRONG_PIN_DELAY_MS = 1000;

function activeIdOf(state: ActiveState): string | undefined {
  if (state.kind === 'ok' || state.kind === 'unsaved') return accountId(state.snapshot.oauthAccount);
  return state.kind === 'mismatch' ? state.expected?.id : undefined;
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
    title: 'Salvar conta do Claude Code',
    prompt: `Apelido para ${email}`,
    value,
    validateInput: (v) => (v.trim() ? undefined : 'Informe um apelido'),
  });
}

export function registerCommands(ctx: CommandContext): vscode.Disposable[] {
  const { switcher, vault } = ctx;

  /** Conta vinda do painel lateral (argumento do comando) ou escolhida numa lista. */
  async function pickAccount(placeHolder: string, arg?: AccountMeta): Promise<AccountMeta | undefined> {
    if (arg?.id) return vault.find(arg.id);
    if (vault.list().length === 0) {
      vscode.window.showInformationMessage('Nenhuma conta salva ainda.');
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
        title: `PIN de "${meta.label}"`,
        prompt: attempt === 1 ? `Digite o PIN para ${action}` : `PIN incorreto. Tentativa ${attempt} de ${PIN_ATTEMPTS}`,
        password: true,
        ignoreFocusOut: true,
      });
      if (pin === undefined) return false;
      if (await vault.checkPin(meta.id, pin)) return true;
      await new Promise((r) => setTimeout(r, WRONG_PIN_DELAY_MS));
    }
    vscode.window.showErrorMessage(`PIN incorreto para "${meta.label}".`);
    return false;
  }

  async function askNewPin(meta: AccountMeta): Promise<string | undefined> {
    const pin = await vscode.window.showInputBox({
      title: `Novo PIN para "${meta.label}"`,
      prompt: `Pelo menos ${MIN_PIN_LENGTH} caracteres. Será pedido ao trocar para esta conta, renomear ou remover.`,
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v.length >= MIN_PIN_LENGTH ? undefined : `Use pelo menos ${MIN_PIN_LENGTH} caracteres`),
    });
    if (pin === undefined) return undefined;
    const again = await vscode.window.showInputBox({
      title: `Confirme o PIN de "${meta.label}"`,
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v === pin ? undefined : 'Os PINs não conferem'),
    });
    return again === pin ? pin : undefined;
  }

  async function saveCurrent(): Promise<void> {
    const state = await switcher.state();
    if (state.kind === 'loggedOut') {
      vscode.window.showWarningMessage('Nenhum login do Claude Code encontrado. Use "Tag Team: Adicionar conta".');
      return;
    }
    if (state.kind === 'mismatch') return repair();
    const { oauthAccount } = state.snapshot;
    const current = state.kind === 'ok' ? state.meta.label : defaultLabel(oauthAccount);
    const label = await askLabel(oauthAccount.emailAddress, current);
    if (label === undefined) return;
    const meta = await switcher.saveActive(label.trim());
    await ctx.refresh();
    if (meta) vscode.window.showInformationMessage(`Conta "${meta.label}" salva.`);
  }

  /**
   * Decide o que fazer com sessões abertas conforme `tagTeam.openSessionsOnSwitch`.
   * Retorna 'reload' se a janela deve ser recarregada depois, 'keep' para seguir sem recarregar,
   * ou undefined se o usuário cancelou.
   */
  async function confirmOpenSessions(sessions: number): Promise<'reload' | 'keep' | undefined> {
    const mode = vscode.workspace.getConfiguration('tagTeam').get<string>('openSessionsOnSwitch', 'switch');
    if (sessions === 0 || mode === 'switch') return 'keep';
    if (mode === 'reload') return 'reload';
    const choice = await vscode.window.showWarningMessage(
      `${sessions} sessão(ões) do Claude Code abertas.`,
      {
        modal: true,
        detail:
          'Uma sessão aberta continua com a conta anterior e, ao renovar o token, pode gravá-la de volta. ' +
          'Recarregar a janela reinicia as sessões dos painéis do Claude (as conversas podem ser retomadas). ' +
          'Feche também sessões do `claude` em terminais e em outras janelas.',
      },
      'Trocar e recarregar janela',
      'Trocar sem recarregar',
    );
    if (!choice) return undefined;
    return choice === 'Trocar e recarregar janela' ? 'reload' : 'keep';
  }

  async function doSwitch(target: AccountMeta): Promise<void> {
    const sessions = (await findClaudeProcesses()).length;
    const after = await confirmOpenSessions(sessions);
    if (!after) return;
    const meta = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Trocando para "${target.label}"…` },
      () => switcher.switchTo(target.id),
    );
    await ctx.refresh();
    if (after === 'reload') {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
      return;
    }
    ctx.log(`Troca para "${meta.label}" (${sessions} sessão(ões) aberta(s))`);
    if (sessions === 0) {
      vscode.window.setStatusBarMessage(`$(check) Claude Code agora usa "${meta.label}"`, 5000);
      return;
    }
    const reload = await vscode.window.showInformationMessage(
      `Claude Code agora usa "${meta.label}". ${sessions} sessão(ões) aberta(s) continuam com a conta anterior até serem reiniciadas.`,
      'Recarregar janela',
    );
    if (reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }

  async function switchAccount(): Promise<void> {
    const state = await switcher.state();
    const activeId = activeIdOf(state);
    const items = accountItems(vault, activeId);
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
    if (state.kind === 'unsaved') items.push({ label: '$(save) Salvar conta atual…', action: 'saveCurrent' });
    items.push({ label: '$(add) Adicionar conta…', action: 'add' });

    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Trocar conta do Claude Code' });
    if (!pick) return;
    if (pick.action === 'saveCurrent') return saveCurrent();
    if (pick.action === 'add') return addAccount();
    if (pick.account) await switchToAccount(pick.account, state);
  }

  async function switchToAccount(target: AccountMeta, state?: ActiveState): Promise<void> {
    state ??= await switcher.state();
    if (target.id === activeIdOf(state) && state.kind !== 'mismatch') {
      vscode.window.showInformationMessage(`"${target.label}" já é a conta ativa.`);
      return;
    }
    if (tokenHealth(target) === 'expired') {
      const choice = await vscode.window.showWarningMessage(
        `O login de "${target.label}" expirou em ${formatDate(target.refreshTokenExpiresAt!)}.`,
        { modal: true, detail: 'Trocar para ela deixaria o Claude Code deslogado. Faça login de novo com essa conta.' },
        'Fazer login de novo',
        'Trocar mesmo assim',
      );
      if (!choice) return;
      if (choice === 'Fazer login de novo') {
        if (await unlock(target, 'fazer login de novo')) await addAccount(target.email);
        return;
      }
    }
    if (!(await unlock(target, 'trocar para esta conta'))) return;

    if (state.kind === 'unsaved') {
      const choice = await vscode.window.showWarningMessage(
        'A conta logada agora não está salva. Se trocar, vai precisar fazer login de novo para voltar a ela.',
        { modal: true },
        'Salvar e trocar',
        'Trocar sem salvar',
      );
      if (!choice) return;
      if (choice === 'Salvar e trocar') await switcher.saveActive();
    }
    await doSwitch(target);
  }

  async function addAccount(prefillEmail?: string): Promise<void> {
    const state = await switcher.state();
    if (state.kind === 'mismatch') return repair();
    if (state.kind === 'unsaved') {
      const choice = await vscode.window.showWarningMessage(
        `A conta logada agora (${state.snapshot.oauthAccount.emailAddress}) não está salva e será substituída pelo novo login.`,
        { modal: true },
        'Salvar e continuar',
        'Continuar sem salvar',
      );
      if (!choice) return;
      if (choice === 'Salvar e continuar') await switcher.saveActive();
    }

    const email = await vscode.window.showInputBox({
      title: 'Adicionar conta do Claude Code',
      prompt: 'Email da conta (opcional, só preenche a página de login). Enter para continuar.',
      placeHolder: 'colega@empresa.com',
      value: prefillEmail,
    });
    if (email === undefined) return;

    const previousId = activeIdOf(state);
    ctx.loginInProgress = true;
    let terminal: vscode.Terminal | undefined;
    try {
      terminal = openLoginTerminal(email.trim() || undefined);
      vscode.window.showInformationMessage('Conclua o login no navegador. A conta será salva assim que o login terminar.');
      const result = await waitForLogin(terminal, previousId);
      if (!result) {
        vscode.window.showWarningMessage('Login não concluído.');
        return;
      }
      if (accountId(result.snapshot.oauthAccount) === previousId) {
        vscode.window.showInformationMessage(`Nenhuma conta nova detectada; continua ativa ${result.snapshot.oauthAccount.emailAddress}.`);
        return;
      }
      if (result.kind === 'ok') {
        vscode.window.showInformationMessage(`Conta "${result.meta.label}" já estava salva; tokens atualizados.`);
        return;
      }
      const { oauthAccount } = result.snapshot;
      const label = await askLabel(oauthAccount.emailAddress, defaultLabel(oauthAccount));
      const meta = await switcher.saveActive(label?.trim() || undefined);
      if (meta) vscode.window.showInformationMessage(`Conta "${meta.label}" adicionada e ativa.`);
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
      const closeSub = vscode.window.onDidCloseTerminal((t) => {
        if (t !== terminal) return;
        closed = true;
        void check();
      });
    });
  }

  async function repair(): Promise<void> {
    const state = await switcher.state();
    await ctx.refresh();
    if (state.kind !== 'mismatch') {
      vscode.window.showInformationMessage('O login do Claude Code está consistente.');
      return;
    }
    const options: { title: string; target?: AccountMeta; reload?: boolean }[] = [];
    if (state.expected) {
      options.push({ title: `Restaurar "${state.expected.label}" e recarregar janela`, target: state.expected, reload: true });
      options.push({ title: `Só restaurar "${state.expected.label}"`, target: state.expected });
    }
    if (state.tokenOwner) options.push({ title: `Usar "${state.tokenOwner.label}"`, target: state.tokenOwner });
    options.push({ title: 'Fazer login de novo' });

    const choice = await vscode.window.showWarningMessage(
      'O login do Claude Code está inconsistente.',
      {
        modal: true,
        detail:
          `O perfil é de ${state.expected?.label ?? state.profile?.emailAddress ?? 'uma conta desconhecida'}, ` +
          `mas os tokens em disco são de ${state.tokenOwner ? `"${state.tokenOwner.label}"` : 'outra conta'}. ` +
          'Isso acontece quando uma sessão aberta renova o token depois de uma troca.' +
          (state.tokenOwner ? ' Os tokens novos já foram guardados na conta dona deles.' : ''),
      },
      ...options,
    );
    if (!choice) return;
    if (!choice.target) return addAccount();
    if (!(await unlock(choice.target, 'restaurar esta conta'))) return;
    await switcher.switchTo(choice.target.id);
    await ctx.refresh();
    if (choice.reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }

  async function rename(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount('Qual conta renomear?', arg);
    if (!account || !(await unlock(account, 'renomear'))) return;
    const label = await vscode.window.showInputBox({
      prompt: 'Novo apelido',
      value: account.label,
      validateInput: (v) => (v.trim() ? undefined : 'Informe um apelido'),
    });
    if (label === undefined) return;
    await vault.rename(account.id, label.trim());
    await ctx.refresh();
  }

  async function remove(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount('Qual conta remover do switcher?', arg);
    if (!account || !(await unlock(account, 'remover'))) return;
    const ok = await vscode.window.showWarningMessage(
      `Remover "${account.label}" (${account.email}) do switcher? O login atual do Claude Code não é alterado.`,
      { modal: true },
      'Remover',
    );
    if (!ok) return;
    await vault.remove(account.id);
    await ctx.refresh();
  }

  async function setPin(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount('Definir PIN de qual conta?', arg);
    if (!account || !(await unlock(account, 'trocar o PIN'))) return;
    const pin = await askNewPin(account);
    if (pin === undefined) return;
    await vault.setPin(account.id, pin);
    await ctx.refresh();
    vscode.window.showInformationMessage(`PIN definido para "${account.label}".`);
  }

  async function clearPin(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount('Remover PIN de qual conta?', arg);
    if (!account) return;
    if (!account.locked) {
      vscode.window.showInformationMessage(`"${account.label}" não tem PIN.`);
      return;
    }
    if (!(await unlock(account, 'remover o PIN'))) return;
    await vault.setPin(account.id, undefined);
    await ctx.refresh();
    vscode.window.showInformationMessage(`PIN removido de "${account.label}".`);
  }

  async function renewNow(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount('Renovar o login de qual conta?', arg);
    if (!account) return;
    if (account.id === (await switcher.activeId())) {
      vscode.window.showInformationMessage('A conta ativa é renovada pelo próprio Claude Code.');
      return;
    }
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Renovando login de "${account.label}"…` },
      () => ctx.keepAlive.renewNow(account.id),
    );
    await ctx.refresh();
    if (!result) {
      vscode.window.showWarningMessage('Outra janela do VS Code está renovando agora. Tente de novo em instantes.');
    } else if (result.outcome === 'renewed') {
      ctx.log(`Renovação manual de "${account.label}": ok`);
      vscode.window.showInformationMessage(`Login de "${account.label}" renovado.`);
    } else if (result.outcome === 'needsLogin') {
      ctx.log(`Renovação manual de "${account.label}": servidor recusou`);
      const login = await vscode.window.showWarningMessage(`O servidor recusou o login salvo de "${account.label}".`, 'Fazer login de novo');
      if (login) await addAccount(account.email);
    } else {
      ctx.log(`Renovação manual de "${account.label}": erro ${result.message}`);
      vscode.window.showErrorMessage(`Não foi possível renovar "${account.label}": ${result.message}`);
    }
  }

  /** Menu "⋯" de uma conta no painel lateral. */
  async function accountActions(arg?: AccountMeta): Promise<void> {
    const account = await pickAccount('Qual conta?', arg);
    if (!account) return;
    const active = account.id === (await switcher.activeId());
    const expired = tokenHealth(account) === 'expired';
    type Item = vscode.QuickPickItem & { run: () => Promise<void> };
    const items: Item[] = [
      ...(!active && !expired ? [{ label: '$(arrow-swap) Usar esta conta', run: () => switchToAccount(account) }] : []),
      ...(expired ? [{ label: '$(sign-in) Fazer login de novo', run: () => addAccount(account.email) }] : []),
      { label: '$(edit) Renomear', run: () => rename(account) },
      account.locked
        ? { label: '$(unlock) Remover PIN', run: () => clearPin(account) }
        : { label: '$(lock) Definir PIN', description: 'pede o PIN para trocar, renomear ou remover', run: () => setPin(account) },
      ...(!active && !expired ? [{ label: '$(sync) Renovar login agora', run: () => renewNow(account) }] : []),
      { label: '', kind: vscode.QuickPickItemKind.Separator, run: async () => {} },
      { label: '$(trash) Remover do Tag Team', description: 'não altera o login do Claude Code', run: () => remove(account) },
    ];
    const pick = await vscode.window.showQuickPick(items, { title: `${account.label} · ${account.email}`, placeHolder: 'O que fazer com esta conta?' });
    await pick?.run();
  }

  async function switchToCommand(arg?: AccountMeta): Promise<void> {
    const target = await pickAccount('Trocar para qual conta?', arg);
    if (target) await switchToAccount(target);
  }

  async function showActive(): Promise<void> {
    const state = await switcher.state();
    const text =
      state.kind === 'loggedOut'
        ? 'Claude Code está sem login.'
        : state.kind === 'mismatch'
          ? 'Login inconsistente: rode "Tag Team: Corrigir login".'
          : `Conta ativa: ${state.kind === 'ok' ? state.meta.label : defaultLabel(state.snapshot.oauthAccount)} ` +
            `(${state.snapshot.oauthAccount.emailAddress})${state.kind === 'unsaved' ? ', não salva no switcher' : ''}`;
    vscode.window.showInformationMessage(text);
  }

  // O painel lateral passa o AccountMeta do item; a paleta não passa nada.
  const guarded = (fn: (arg?: AccountMeta) => Promise<void>) => async (arg?: unknown) => {
    try {
      await fn(arg && typeof arg === 'object' && 'id' in arg ? (arg as AccountMeta) : undefined);
    } catch (err) {
      vscode.window.showErrorMessage(`Tag Team: ${(err as Error).message}`);
    }
  };

  return [
    vscode.commands.registerCommand('tagTeam.switch', guarded(switchAccount)),
    vscode.commands.registerCommand('tagTeam.switchTo', guarded(switchToCommand)),
    vscode.commands.registerCommand('tagTeam.add', guarded((arg) => addAccount(arg?.email))),
    vscode.commands.registerCommand('tagTeam.accountActions', guarded(accountActions)),
    vscode.commands.registerCommand('tagTeam.saveCurrent', guarded(saveCurrent)),
    vscode.commands.registerCommand('tagTeam.repair', guarded(repair)),
    vscode.commands.registerCommand('tagTeam.rename', guarded(rename)),
    vscode.commands.registerCommand('tagTeam.remove', guarded(remove)),
    vscode.commands.registerCommand('tagTeam.setPin', guarded(setPin)),
    vscode.commands.registerCommand('tagTeam.clearPin', guarded(clearPin)),
    vscode.commands.registerCommand('tagTeam.showActive', guarded(showActive)),
    vscode.commands.registerCommand('tagTeam.refresh', guarded(async () => void (await ctx.refresh(true)))),
    vscode.commands.registerCommand('tagTeam.renewNow', guarded(renewNow)),
    vscode.commands.registerCommand('tagTeam.showLog', guarded(async () => ctx.showLog())),
  ];
}
