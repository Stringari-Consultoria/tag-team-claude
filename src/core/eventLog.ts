import { promises as fs } from 'fs';
import * as path from 'path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Remove de uma linha de log o que não pode ir para um diagnóstico compartilhado: emails
 * (mascarados), tokens da Anthropic e qualquer sequência longa de hex/base64 (provável segredo).
 */
export function sanitizeLogLine(text: string): string {
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, '[token]')
    .replace(/\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1•••@$2')
    .replace(/(?<![A-Za-z0-9])[A-Za-z0-9+/_=-]{40,}(?![A-Za-z0-9])/g, '[redacted]');
}

/**
 * Log persistente em arquivo (sobrevive a reinícios do VS Code, ao contrário dos logs de sessão),
 * com rotação: ao passar de `maxBytes`, o atual vira `.1` (o anterior é descartado).
 */
export class EventLog {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    readonly file: string,
    private readonly maxBytes = 1_000_000,
    private readonly now: () => Date = () => new Date(),
  ) {}

  write(level: LogLevel, message: string): Promise<void> {
    const line = `${this.now().toISOString()} [${level}] ${sanitizeLogLine(message).replace(/\r?\n/g, ' ⏎ ')}\n`;
    this.queue = this.queue.then(() => this.append(line)).catch(() => undefined);
    return this.queue;
  }

  /** Últimas `n` linhas (incluindo o arquivo rotacionado, se preciso). */
  async tail(n: number): Promise<string[]> {
    await this.queue;
    const read = (f: string) => fs.readFile(f, 'utf8').then((t) => t.split('\n').filter(Boolean), () => [] as string[]);
    const current = await read(this.file);
    if (current.length >= n) return current.slice(-n);
    const previous = await read(`${this.file}.1`);
    return [...previous, ...current].slice(-n);
  }

  private async append(line: string): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const size = (await fs.stat(this.file).catch(() => undefined))?.size ?? 0;
    if (size + line.length > this.maxBytes) await fs.rename(this.file, `${this.file}.1`).catch(() => undefined);
    await fs.appendFile(this.file, line, { mode: 0o600 });
  }
}

/** Estrutura de um valor JSON (nomes e tipos dos campos), sem nenhum valor — seguro para logs. */
export function describeShape(value: unknown, depth = 0): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value !== 'object') return typeof value;
  if (depth >= 2) return 'object';
  const entries = Object.entries(value as Record<string, unknown>)
    .slice(0, 20)
    .map(([k, v]) => `${/^[\w.-]{1,40}$/.test(k) ? k : '?'}:${describeShape(v, depth + 1)}`);
  return `{${entries.join(', ')}}`;
}
