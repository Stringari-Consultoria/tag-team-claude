import { promises as fs } from 'fs';
import * as path from 'path';

/**
 * Trava que o Claude Code usa para renovar o token OAuth (proper-lockfile): a pasta
 * `<configDir>/.oauth_refresh.lock`. Quem segura atualiza o mtime a cada 5 s; parada há mais de
 * 60 s ela é considerada abandonada. Em VS Code Flatpak o Claude Code não consegue provar que o
 * dono morreu (PIDs de sandbox e host não se enxergam), então uma trava abandonada bloqueia as
 * renovações por até 1 minuto ("another Claude Code process is refreshing it").
 */
export const LOCK_STALE_MS = 60_000;
const LOCK_UPDATE_MS = 5_000;

export function refreshLockPath(configDir: string): string {
  return path.join(configDir, '.oauth_refresh.lock');
}

/** Trava antiga (`<configDir real>.lock`) que o Claude Code também segura. */
async function legacyLockPath(configDir: string): Promise<string> {
  const real = await fs.realpath(configDir).catch(() => configDir);
  return `${real}.lock`;
}

export interface LockInfo {
  exists: boolean;
  ageMs?: number;
}

export async function refreshLockInfo(configDir: string, now = Date.now()): Promise<LockInfo> {
  const st = await fs.stat(refreshLockPath(configDir)).catch(() => undefined);
  return st ? { exists: true, ageMs: Math.max(0, now - st.mtimeMs) } : { exists: false };
}

/** Remove a trava (e a antiga) — só chame quando nenhum processo do Claude Code estiver vivo ou ela estiver abandonada. */
export async function clearRefreshLock(configDir: string): Promise<boolean> {
  const info = await refreshLockInfo(configDir);
  await fs.rm(refreshLockPath(configDir), { recursive: true, force: true });
  const legacy = await legacyLockPath(configDir);
  const legacySt = await fs.stat(legacy).catch(() => undefined);
  if (legacySt?.isDirectory()) await fs.rm(legacy, { recursive: true, force: true });
  return info.exists;
}

export class ClaudeLockBusyError extends Error {}

/**
 * Executa `fn` segurando a trava de renovação do Claude Code, para que nenhuma sessão renove o
 * token enquanto os arquivos de login são trocados (e para não trocar no meio de uma renovação).
 * Espera até `timeoutMs` por uma trava viva; uma abandonada (> 60 s sem atualizar) é descartada.
 */
export async function withClaudeRefreshLock<T>(
  configDir: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<T> {
  const lock = refreshLockPath(configDir);
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  await fs.mkdir(configDir, { recursive: true });
  for (;;) {
    try {
      await fs.mkdir(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const info = await refreshLockInfo(configDir);
      if (info.exists && (info.ageMs ?? 0) > LOCK_STALE_MS) {
        await fs.rm(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new ClaudeLockBusyError('A Claude Code session is refreshing its login right now; try switching again in a moment.');
      await new Promise((r) => setTimeout(r, options.pollMs ?? 500));
    }
  }
  // Mantém a trava "viva" como o Claude Code faz, caso a operação demore.
  const keepAlive = setInterval(() => {
    const t = new Date();
    void fs.utimes(lock, t, t).catch(() => undefined);
  }, LOCK_UPDATE_MS);
  try {
    return await fn();
  } finally {
    clearInterval(keepAlive);
    await fs.rm(lock, { recursive: true, force: true });
  }
}
