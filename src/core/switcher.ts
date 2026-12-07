import { patchOauthAccount, readOauthAccount, type CredentialsFile, type OauthAccount } from './claudeFiles';
import { FileCredentialStore, type CredentialStore } from './credentialStore';
import type { ClaudePaths } from './paths';
import type { IdentifyTokenOwner, TokenOwner } from './profile';
import type { RefreshTokens } from './tokenRefresh';
import { accountId, type AccountMeta, type AccountSnapshot, type LockReason, type Vault } from './vault';

export class AccountNotFoundError extends Error {}
export class InconsistentLoginError extends Error {}

/**
 * - loggedOut: sem credenciais.
 * - locked: a extensão tirou o login dos arquivos (inatividade de conta com PIN, ou limite de uso atingido).
 * - unsaved: login consistente de uma conta que não está no cofre.
 * - ok: login consistente de uma conta salva (snapshot já atualizado).
 * - mismatch: os tokens em disco não são da conta do perfil (`expected`). Acontece quando uma sessão
 *   antiga renova o token depois de uma troca. Se o dono dos tokens estiver no cofre (`tokenOwner`),
 *   os tokens já foram guardados nele.
 */
export type ActiveState =
  | { kind: 'loggedOut' }
  /** Sem login nos arquivos do Claude Code. `pin`: desbloqueia com o PIN; `usageCap`: liberando o uso acima do limite. */
  | { kind: 'locked'; meta: AccountMeta; reason: LockReason }
  | { kind: 'unsaved'; snapshot: AccountSnapshot }
  | { kind: 'ok'; meta: AccountMeta; snapshot: AccountSnapshot }
  | { kind: 'mismatch'; profile?: OauthAccount; expected?: AccountMeta; tokenOwner?: AccountMeta };

function sameTokens(a: CredentialsFile, b: CredentialsFile): boolean {
  return a.claudeAiOauth.accessToken === b.claudeAiOauth.accessToken && a.claudeAiOauth.refreshToken === b.claudeAiOauth.refreshToken;
}

export interface SwitcherOptions {
  /** Onde ficam os tokens; padrão é o arquivo .credentials.json. */
  credentials?: CredentialStore;
  /** Descobre o dono de um token (API de perfil); sem ele, contas da mesma organização não se distinguem. */
  identify?: IdentifyTokenOwner;
  /**
   * Executa a troca segurando a trava de renovação do Claude Code (`.oauth_refresh.lock`), para
   * nenhuma sessão renovar no meio da troca. Padrão: sem trava.
   */
  refreshLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * Renovador usado antes da troca quando o access token da conta de destino venceu (ou vai vencer),
   * para as sessões abertas não disputarem a renovação logo depois. undefined = não renovar.
   */
  refreshBeforeSwitch?: () => RefreshTokens | undefined;
  /** Registro de eventos (sem segredos). */
  log?: (message: string) => void;
}

/** Access token vencendo em menos que isso é renovado antes da troca. */
const PRE_SWITCH_REFRESH_MARGIN_MS = 5 * 60 * 1000;

export class TargetLoginRejectedError extends Error {}

export class Switcher {
  private queue: Promise<unknown> = Promise.resolve();
  readonly credentials: CredentialStore;
  private readonly identify?: IdentifyTokenOwner;
  private readonly refreshLock: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly refreshBeforeSwitch?: () => RefreshTokens | undefined;
  private readonly log: (message: string) => void;

  constructor(
    private readonly paths: ClaudePaths,
    private readonly vault: Vault,
    options: SwitcherOptions = {},
  ) {
    this.credentials = options.credentials ?? new FileCredentialStore(paths);
    this.identify = options.identify;
    this.refreshLock = options.refreshLock ?? ((fn) => fn());
    this.refreshBeforeSwitch = options.refreshBeforeSwitch;
    this.log = options.log ?? (() => {});
  }

  async activeId(): Promise<string | undefined> {
    const account = await readOauthAccount(this.paths);
    return account && accountId(account);
  }

  /** Lê o login atual, atualiza o snapshot da conta ativa e detecta tokens trocados. */
  state(): Promise<ActiveState> {
    return this.serialize(() => this.reconcile());
  }

  /** Salva (ou renomeia) a conta logada agora. */
  saveActive(label?: string): Promise<AccountMeta | undefined> {
    return this.serialize(async () => {
      const state = await this.reconcile();
      if (state.kind === 'loggedOut' || state.kind === 'locked') return undefined;
      if (state.kind === 'mismatch') {
        throw new InconsistentLoginError('Os tokens em disco não pertencem à conta do perfil. Troque para uma conta salva ou faça login de novo.');
      }
      return this.vault.save(state.snapshot, label);
    });
  }

  switchTo(id: string): Promise<AccountMeta> {
    return this.serialize(async () => {
      if (!(await this.vault.load(id)) || !this.vault.find(id)) throw new AccountNotFoundError(`Conta ${id} não está salva`);
      // Rede fora da trava: as sessões do Claude esperam só ~7 s por ela antes de desistirem.
      let before = await this.reconcile();
      const target = await this.freshTarget(id);
      // Com a trava do Claude Code: nenhuma sessão renova (nem grava tokens) enquanto os arquivos trocam.
      return this.refreshLock(async () => {
        const previousCredentials = await this.credentials.read();
        // Uma sessão renovou entre a leitura e a trava: guarda o token novo da conta que está saindo.
        if (before.kind === 'ok' && previousCredentials && !sameTokens(previousCredentials, before.snapshot.credentials)) {
          before = await this.reconcile();
        }
        const meta = this.vault.find(id)!;

        await this.credentials.write(target.credentials);
        try {
          await patchOauthAccount(this.paths, target.oauthAccount);
        } catch (err) {
          // Não deixa tokens de uma conta com o perfil de outra.
          if (previousCredentials) await this.credentials.write(previousCredentials);
          else await this.credentials.clear();
          throw err;
        }
        const leftId = before.kind === 'ok' || before.kind === 'locked' ? before.meta.id : undefined;
        if (leftId && leftId !== id) await this.vault.setPreviousId(leftId);
        await this.vault.setLockedId(undefined);
        return meta;
      });
    });
  }

  /**
   * Snapshot da conta de destino, com o access token renovado se já venceu ou está para vencer:
   * senão, logo depois da troca, todas as sessões abertas tentariam renovar ao mesmo tempo.
   * Falha de rede segue com o token antigo; refresh token recusado aborta a troca.
   */
  private async freshTarget(id: string): Promise<AccountSnapshot> {
    const target = (await this.vault.load(id))!;
    const refresh = this.refreshBeforeSwitch?.();
    const expiresAt = target.credentials.claudeAiOauth.expiresAt;
    if (!refresh || expiresAt === undefined || expiresAt - Date.now() > PRE_SWITCH_REFRESH_MARGIN_MS) return target;
    const label = this.vault.find(id)?.label ?? id;
    const minutes = Math.round((expiresAt - Date.now()) / 60000);
    this.log(`Target "${label}" access token ${minutes < 0 ? `expired ${-minutes} min ago` : `expires in ${minutes} min`}; renewing before switch`);
    const result = await refresh(target.credentials);
    this.log(`Pre-switch renewal of "${label}": ${result.kind}${result.kind === 'error' ? ` (${result.message})` : result.kind === 'invalid' ? ` (HTTP ${result.status})` : ''}`);
    if (result.kind === 'ok') {
      const renewed = { credentials: result.credentials, oauthAccount: target.oauthAccount };
      await this.vault.save(renewed);
      return renewed;
    }
    if (result.kind === 'invalid') {
      await this.vault.updateMeta(id, { needsLogin: true });
      throw new TargetLoginRejectedError(`O servidor recusou o login salvo de "${this.vault.find(id)?.label ?? id}"; faça login de novo com essa conta.`);
    }
    return target;
  }

  /**
   * Tira o login da conta ativa dos arquivos do Claude Code, mantendo os tokens no cofre.
   * Usado no bloqueio por inatividade e no limite de uso; `switchTo` desbloqueia.
   */
  lock(reason: LockReason = 'pin'): Promise<AccountMeta | undefined> {
    return this.serialize(async () => {
      const state = await this.reconcile();
      if (state.kind !== 'ok') return undefined;
      await this.credentials.clear();
      await patchOauthAccount(this.paths, undefined);
      await this.vault.setLockedId(state.meta.id, reason);
      return state.meta;
    });
  }

  private async reconcile(): Promise<ActiveState> {
    const [credentials, profile] = await Promise.all([this.credentials.read(), readOauthAccount(this.paths)]);
    const lockedId = this.vault.lockedId();
    const locked = lockedId ? this.vault.find(lockedId) : undefined;

    if (!credentials) {
      if (locked && !profile) return { kind: 'locked', meta: locked, reason: this.vault.lockReason() };
      return { kind: 'loggedOut' };
    }
    if (!profile) {
      // Tokens sem perfil: uma sessão antiga renovou depois de um bloqueio ou logout local.
      const tokenOwner = await this.captureOrphan(credentials);
      if (locked) {
        // Uma sessão antiga não pode desfazer o bloqueio.
        await this.credentials.clear();
        return { kind: 'locked', meta: locked, reason: this.vault.lockReason() };
      }
      return { kind: 'mismatch', tokenOwner };
    }
    if (locked) await this.vault.setLockedId(undefined);

    const id = accountId(profile);
    const expected = this.vault.find(id);
    const snapshot: AccountSnapshot = { credentials, oauthAccount: profile };
    const saved = expected && (await this.vault.load(id));
    if (saved && sameTokens(saved.credentials, credentials)) return { kind: 'ok', meta: expected, snapshot };

    const owner = await this.foreignOwner(credentials, profile);
    if (!owner) {
      if (!expected) return { kind: 'unsaved', snapshot };
      return { kind: 'ok', meta: await this.vault.save(snapshot), snapshot };
    }

    const tokenOwner = this.findOwner(owner);
    if (tokenOwner) {
      const ownerSnapshot = await this.vault.load(tokenOwner.id);
      if (ownerSnapshot) await this.vault.save({ credentials, oauthAccount: ownerSnapshot.oauthAccount });
    }
    return { kind: 'mismatch', profile, expected, tokenOwner };
  }

  /** Guarda tokens sem perfil na conta dona deles, se der para identificá-la. */
  private async captureOrphan(credentials: CredentialsFile): Promise<AccountMeta | undefined> {
    let owner: AccountMeta | undefined;
    const org = credentials.organizationUuid;
    if (typeof org === 'string') owner = this.findOwner({ organizationUuid: org });
    if (!owner) {
      const identified = await this.identify?.(credentials);
      if (identified) owner = this.findOwner(identified);
    }
    const snapshot = owner && (await this.vault.load(owner.id));
    if (!owner || !snapshot) return undefined;
    if (!sameTokens(snapshot.credentials, credentials)) await this.vault.save({ credentials, oauthAccount: snapshot.oauthAccount });
    return owner;
  }

  /** Dono dos tokens quando ele não é a conta do perfil; undefined se for a mesma conta ou não der para saber. */
  private async foreignOwner(credentials: CredentialsFile, profile: OauthAccount): Promise<Partial<TokenOwner> | undefined> {
    const credOrg = credentials.organizationUuid;
    if (typeof credOrg === 'string' && profile.organizationUuid && credOrg !== profile.organizationUuid) {
      return { organizationUuid: credOrg };
    }
    // Contas da mesma organização só se distinguem pela API. Sem resposta, assume a mesma conta.
    const owner = await this.identify?.(credentials);
    if (owner && (owner.accountUuid !== profile.accountUuid || owner.organizationUuid !== (profile.organizationUuid ?? owner.organizationUuid))) {
      return owner;
    }
    return undefined;
  }

  private findOwner(owner: Partial<TokenOwner>): AccountMeta | undefined {
    if (owner.accountUuid) return this.vault.find(`${owner.accountUuid}:${owner.organizationUuid ?? ''}`);
    const candidates = this.vault.list().filter((a) => a.id.endsWith(`:${owner.organizationUuid}`));
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  /** Executa `task` sem intercalar com trocas e reconciliações desta janela. */
  exclusive<T>(task: () => Promise<T>): Promise<T> {
    return this.serialize(task);
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
