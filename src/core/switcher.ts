import { patchOauthAccount, readOauthAccount, type CredentialsFile, type OauthAccount } from './claudeFiles';
import { FileCredentialStore, type CredentialStore } from './credentialStore';
import type { ClaudePaths } from './paths';
import type { IdentifyTokenOwner, TokenOwner } from './profile';
import { accountId, type AccountMeta, type AccountSnapshot, type Vault } from './vault';

export class AccountNotFoundError extends Error {}
export class InconsistentLoginError extends Error {}

/**
 * - loggedOut: sem credenciais.
 * - locked: a extensão tirou o login dos arquivos (bloqueio por inatividade de conta com PIN).
 * - unsaved: login consistente de uma conta que não está no cofre.
 * - ok: login consistente de uma conta salva (snapshot já atualizado).
 * - mismatch: os tokens em disco não são da conta do perfil (`expected`). Acontece quando uma sessão
 *   antiga renova o token depois de uma troca. Se o dono dos tokens estiver no cofre (`tokenOwner`),
 *   os tokens já foram guardados nele.
 */
export type ActiveState =
  | { kind: 'loggedOut' }
  /** Bloqueada por inatividade: sem login nos arquivos do Claude Code; desbloqueia com o PIN. */
  | { kind: 'locked'; meta: AccountMeta }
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
}

export class Switcher {
  private queue: Promise<unknown> = Promise.resolve();
  readonly credentials: CredentialStore;
  private readonly identify?: IdentifyTokenOwner;

  constructor(
    private readonly paths: ClaudePaths,
    private readonly vault: Vault,
    options: SwitcherOptions = {},
  ) {
    this.credentials = options.credentials ?? new FileCredentialStore(paths);
    this.identify = options.identify;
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
      const target = await this.vault.load(id);
      const meta = this.vault.find(id);
      if (!target || !meta) throw new AccountNotFoundError(`Conta ${id} não está salva`);

      // Guarda o token mais recente da conta que está saindo (o Claude Code rotaciona o refresh token).
      const before = await this.reconcile();
      const previousCredentials = await this.credentials.read();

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
  }

  /**
   * Tira o login da conta ativa dos arquivos do Claude Code, mantendo os tokens no cofre.
   * Usado no bloqueio por inatividade; `switchTo` desbloqueia.
   */
  lock(): Promise<AccountMeta | undefined> {
    return this.serialize(async () => {
      const state = await this.reconcile();
      if (state.kind !== 'ok') return undefined;
      await this.credentials.clear();
      await patchOauthAccount(this.paths, undefined);
      await this.vault.setLockedId(state.meta.id);
      return state.meta;
    });
  }

  private async reconcile(): Promise<ActiveState> {
    const [credentials, profile] = await Promise.all([this.credentials.read(), readOauthAccount(this.paths)]);
    const lockedId = this.vault.lockedId();
    const locked = lockedId ? this.vault.find(lockedId) : undefined;

    if (!credentials) {
      if (locked && !profile) return { kind: 'locked', meta: locked };
      return { kind: 'loggedOut' };
    }
    if (!profile) {
      // Tokens sem perfil: uma sessão antiga renovou depois de um bloqueio ou logout local.
      const tokenOwner = await this.captureOrphan(credentials);
      if (locked) {
        // Uma sessão antiga não pode desfazer o bloqueio.
        await this.credentials.clear();
        return { kind: 'locked', meta: locked };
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
