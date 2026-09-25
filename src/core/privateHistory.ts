import * as crypto from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';

/** O que o Claude Code guarda de pessoal em ~/.claude: conversas, histórico de prompts, checkpoints, planos e tarefas. */
export const PRIVATE_ITEMS: { name: string; dir: boolean }[] = [
  { name: 'projects', dir: true },
  { name: 'history.jsonl', dir: false },
  { name: 'file-history', dir: true },
  { name: 'plans', dir: true },
  { name: 'todos', dir: true },
];

export class PrivateHistoryError extends Error {}

export type PrivateHistoryStatus = 'off' | 'on' | 'partial';

async function lstat(p: string) {
  return fs.lstat(p).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
}

/**
 * Histórico separado por conta. Cada item de PRIVATE_ITEMS vira um link simbólico para
 * `<configDir>/.tagteam/private/<conta>/<item>`, e a troca de conta só repõe os links.
 * Nada é apagado: ligar move os dados atuais para a conta ativa, desligar os traz de volta.
 */
export class PrivateHistory {
  readonly storeDir: string;

  constructor(
    private readonly configDir: string,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    this.storeDir = path.join(configDir, '.tagteam', 'private');
  }

  get supported(): boolean {
    // Links simbólicos no Windows exigem modo desenvolvedor ou admin.
    return this.platform !== 'win32';
  }

  slot(accountId: string): string {
    return path.join(this.storeDir, crypto.createHash('sha256').update(accountId).digest('hex').slice(0, 16));
  }

  async status(): Promise<PrivateHistoryStatus> {
    let links = 0;
    for (const item of PRIVATE_ITEMS) {
      const st = await lstat(path.join(this.configDir, item.name));
      if (st?.isSymbolicLink()) links++;
    }
    return links === 0 ? 'off' : links === PRIVATE_ITEMS.length ? 'on' : 'partial';
  }

  /** Conta cujos dados os links apontam agora, entre as passadas. */
  async currentSlotOwner(accountIds: string[]): Promise<string | undefined> {
    const target = await fs.readlink(path.join(this.configDir, PRIVATE_ITEMS[0].name)).catch(() => undefined);
    if (!target) return undefined;
    return accountIds.find((id) => path.resolve(this.configDir, target) === path.join(this.slot(id), PRIVATE_ITEMS[0].name));
  }

  /** Liga: o histórico atual passa a ser da conta `ownerId`. */
  async enable(ownerId: string): Promise<void> {
    this.assertSupported();
    const slot = this.slot(ownerId);
    await fs.mkdir(slot, { recursive: true });
    for (const item of PRIVATE_ITEMS) {
      const live = path.join(this.configDir, item.name);
      const stored = path.join(slot, item.name);
      const st = await lstat(live);
      if (st?.isSymbolicLink()) continue;
      if (st) {
        if (await lstat(stored)) throw new PrivateHistoryError(`${stored} já existe; nada foi movido para não misturar históricos`);
        await fs.rename(live, stored);
      }
      await this.ensure(stored, item.dir);
      await this.pointTo(live, stored);
    }
  }

  /** Troca: os links passam a apontar para os dados de `accountId` (criados vazios na primeira vez). */
  async activate(accountId: string): Promise<void> {
    this.assertSupported();
    const slot = this.slot(accountId);
    await fs.mkdir(slot, { recursive: true });
    for (const item of PRIVATE_ITEMS) {
      const live = path.join(this.configDir, item.name);
      const st = await lstat(live);
      if (st && !st.isSymbolicLink()) {
        throw new PrivateHistoryError(`${live} não é um link do Tag Team; desligue e ligue o histórico privado de novo`);
      }
      const stored = path.join(slot, item.name);
      await this.ensure(stored, item.dir);
      await this.pointTo(live, stored);
    }
  }

  /** Desliga: os dados de `ownerId` voltam para o lugar. Os das outras contas ficam guardados em storeDir. */
  async disable(ownerId: string): Promise<void> {
    const slot = this.slot(ownerId);
    for (const item of PRIVATE_ITEMS) {
      const live = path.join(this.configDir, item.name);
      const st = await lstat(live);
      if (!st?.isSymbolicLink()) continue;
      await fs.unlink(live);
      const stored = path.join(slot, item.name);
      if (await lstat(stored)) await fs.rename(stored, live);
    }
  }

  private async ensure(p: string, dir: boolean): Promise<void> {
    if (await lstat(p)) return;
    if (dir) await fs.mkdir(p, { recursive: true });
    else await fs.writeFile(p, '', { mode: 0o600 });
  }

  /** Troca atômica: cria o link novo ao lado e renomeia por cima do antigo. */
  private async pointTo(live: string, target: string): Promise<void> {
    const tmp = `${live}.tagteam-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    await fs.symlink(target, tmp);
    try {
      await fs.rename(tmp, live);
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
  }

  private assertSupported(): void {
    if (!this.supported) throw new PrivateHistoryError('Histórico privado ainda não é suportado no Windows');
  }
}
