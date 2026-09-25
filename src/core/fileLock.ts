import { promises as fs } from 'fs';
import * as path from 'path';

/**
 * Trava entre processos (várias janelas do VS Code) usando um arquivo criado com O_EXCL.
 * Se outro processo detém a trava, retorna undefined sem executar `fn`.
 * Uma trava mais velha que `staleMs` é de um processo que morreu e é descartada.
 */
export async function withFileLock<T>(file: string, fn: () => Promise<T>, staleMs = 2 * 60 * 1000): Promise<T | undefined> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(file, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const stat = await fs.stat(file).catch(() => undefined);
      if (stat && Date.now() - stat.mtimeMs < staleMs) return undefined;
      await fs.rm(file, { force: true });
      continue;
    }
    try {
      await handle.writeFile(`${process.pid} ${new Date().toISOString()}\n`);
      await handle.close();
      return await fn();
    } finally {
      await fs.rm(file, { force: true });
    }
  }
  return undefined;
}
