import type { PinHash } from './pin';
import type { UsageCaps } from './usageCap';
import type { KeyValueStore } from './vault';

/**
 * O que viaja pelo Settings Sync do VS Code: só dados sem segredo. Tokens nunca entram aqui,
 * porque o refresh token é rotacionado a cada uso e duas máquinas com a mesma cópia
 * acabariam invalidando uma à outra (ou tendo a conta inteira revogada).
 */
export interface SyncedAccount {
  id: string;
  label: string;
  email: string;
  organizationName?: string;
  subscriptionType?: string;
  owner?: string;
  /** Limite de uso da conta (vale em todas as máquinas). */
  usageCap?: UsageCaps;
  /** Hash scrypt do PIN (o PIN em si nunca é guardado). */
  pin?: PinHash;
  updatedAt: number;
  /** Marca de remoção, para a remoção chegar nas outras máquinas. */
  removed?: true;
}

export const SYNC_ACCOUNTS_KEY = 'tagTeam.sync.accounts';
/** Marcas de remoção mais velhas que isso são descartadas. */
const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export type SyncFields = Pick<SyncedAccount, 'label' | 'email' | 'organizationName' | 'subscriptionType' | 'owner' | 'usageCap' | 'pin'>;

/** Lista de contas compartilhada entre as máquinas do usuário via Settings Sync. */
export class AccountDirectory {
  constructor(
    private readonly state: KeyValueStore,
    readonly enabled: () => boolean = () => true,
    private readonly now: () => number = Date.now,
  ) {}

  entries(): Record<string, SyncedAccount> {
    return this.state.get<Record<string, SyncedAccount>>(SYNC_ACCOUNTS_KEY) ?? {};
  }

  get(id: string): SyncedAccount | undefined {
    return this.enabled() ? this.entries()[id] : undefined;
  }

  /** Contas que existem na lista sincronizada mas não têm login nesta máquina. */
  remote(localIds: string[]): SyncedAccount[] {
    if (!this.enabled()) return [];
    const local = new Set(localIds);
    return Object.values(this.entries())
      .filter((e) => !e.removed && !local.has(e.id))
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  /** Publica (ou atualiza) a conta; retorna o carimbo usado. */
  async publish(id: string, fields: SyncFields): Promise<number | undefined> {
    if (!this.enabled()) return undefined;
    const updatedAt = this.now();
    await this.write((all) => {
      all[id] = { id, ...stripUndefined(fields), updatedAt };
    });
    return updatedAt;
  }

  async tombstone(id: string): Promise<void> {
    if (!this.enabled()) return;
    const prev = this.entries()[id];
    await this.write((all) => {
      all[id] = { id, label: prev?.label ?? id, email: prev?.email ?? '', updatedAt: this.now(), removed: true };
    });
  }

  private async write(fn: (all: Record<string, SyncedAccount>) => void): Promise<void> {
    const all = { ...this.entries() };
    fn(all);
    const cutoff = this.now() - TOMBSTONE_TTL_MS;
    for (const [id, e] of Object.entries(all)) if (e.removed && e.updatedAt < cutoff) delete all[id];
    await this.state.update(SYNC_ACCOUNTS_KEY, all);
  }
}

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}
