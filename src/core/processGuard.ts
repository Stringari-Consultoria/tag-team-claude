import { promises as fs } from 'fs';
import * as path from 'path';
import { runCommand, type CommandRunner } from './credentialStore';

export interface ClaudeProcess {
  pid: number;
  args: string[];
}

function isClaude(args: string[]): boolean {
  const exe = path.basename(args[0] ?? '').toLowerCase();
  if (exe === 'claude' || exe === 'claude.exe') return true;
  // Instalação via npm: node .../@anthropic-ai/claude-code/cli.js
  return /^node(\.exe)?$/.test(exe) && args.slice(1).some((a) => a.includes('@anthropic-ai/claude-code'));
}

/**
 * Processos do Claude Code visíveis a partir daqui. Linux usa /proc, macOS `ps` e Windows `tasklist`.
 * Em VS Code Flatpak só enxerga processos do sandbox, como os painéis da extensão oficial,
 * e não os terminais rodando no host.
 */
export async function findClaudeProcesses(
  platform: NodeJS.Platform = process.platform,
  selfPid = process.pid,
  run: CommandRunner = runCommand,
): Promise<ClaudeProcess[]> {
  try {
    if (platform === 'linux') return await fromProc('/proc', selfPid);
    if (platform === 'darwin') return parsePs((await run('ps', ['-axo', 'pid=,args='])).stdout, selfPid);
    if (platform === 'win32') return parseTasklist((await run('tasklist', ['/FO', 'CSV', '/NH'])).stdout, selfPid);
  } catch {
    // Sem como listar processos: não bloqueia a troca.
  }
  return [];
}

export async function fromProc(procDir: string, selfPid: number): Promise<ClaudeProcess[]> {
  const entries = await fs.readdir(procDir);
  const found: ClaudeProcess[] = [];
  await Promise.all(
    entries
      .filter((e) => /^\d+$/.test(e) && Number(e) !== selfPid)
      .map(async (e) => {
        try {
          const raw = await fs.readFile(path.join(procDir, e, 'cmdline'), 'utf8');
          const args = raw.split('\0').filter(Boolean);
          if (isClaude(args)) found.push({ pid: Number(e), args });
        } catch {
          // Processo terminou ou sem permissão.
        }
      }),
  );
  return found.sort((a, b) => a.pid - b.pid);
}

/** Saída de `ps -axo pid=,args=`. */
export function parsePs(output: string, selfPid: number): ClaudeProcess[] {
  const found: ClaudeProcess[] = [];
  for (const line of output.split('\n')) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!m || Number(m[1]) === selfPid) continue;
    const command = m[2].trim();
    const args = command.split(/\s+/);
    // Binário em caminho com espaços (ex.: "Application Support"): o executável é tudo antes do primeiro " -flag".
    const exe = command.split(/\s+-/)[0];
    if (isClaude(args) || isClaude([exe])) found.push({ pid: Number(m[1]), args });
  }
  return found;
}

/** Saída de `tasklist /FO CSV /NH`: "Imagem","PID",... Só vê o nome do executável. */
export function parseTasklist(output: string, selfPid: number): ClaudeProcess[] {
  const found: ClaudeProcess[] = [];
  for (const line of output.split(/\r?\n/)) {
    const cols = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    if (cols.length < 2) continue;
    const pid = Number(cols[1]);
    if (cols[0].toLowerCase() === 'claude.exe' && pid !== selfPid) found.push({ pid, args: [cols[0]] });
  }
  return found;
}

/**
 * Encerra sessões do Claude Code (SIGTERM; `taskkill` no Windows). As conversas ficam salvas
 * e podem ser retomadas. Retorna quantas foram encerradas.
 */
export async function terminateClaudeProcesses(
  processes: ClaudeProcess[],
  platform: NodeJS.Platform = process.platform,
  run: CommandRunner = runCommand,
  kill: (pid: number) => void = (pid) => process.kill(pid, 'SIGTERM'),
): Promise<number> {
  let count = 0;
  for (const p of processes) {
    try {
      if (platform === 'win32') {
        const res = await run('taskkill', ['/PID', String(p.pid)]);
        if (res.code === 0) count++;
      } else {
        kill(p.pid);
        count++;
      }
    } catch {
      // Já terminou ou é de outro usuário.
    }
  }
  return count;
}
