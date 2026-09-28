import { promises as fs } from 'fs';
import * as path from 'path';
import type { KeyValueStore } from './vault';

/** Pastas que nunca são projetos nem valem a pena abrir na árvore. */
export const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  '.cache',
  '.idea',
  '.vscode-test',
  'coverage',
]);

/** Arquivos que indicam o tipo do projeto (o primeiro encontrado vira o ícone). */
const MARKERS: [string, ProjectKind][] = [
  ['.git', 'git'],
  ['package.json', 'node'],
  ['pyproject.toml', 'python'],
  ['requirements.txt', 'python'],
  ['Cargo.toml', 'rust'],
  ['go.mod', 'go'],
  ['composer.json', 'php'],
  ['pubspec.yaml', 'dart'],
  ['pom.xml', 'java'],
  ['build.gradle', 'java'],
  ['Gemfile', 'ruby'],
  ['CLAUDE.md', 'claude'],
];

export type ProjectKind = 'git' | 'node' | 'python' | 'rust' | 'go' | 'php' | 'dart' | 'java' | 'ruby' | 'claude';

export interface FolderEntry {
  name: string;
  path: string;
  /** Tipos detectados, na ordem de MARKERS. */
  kinds: ProjectKind[];
  /** Tem subpastas visíveis (para a árvore saber se é expansível). */
  hasChildren: boolean;
}

async function readdirSafe(dir: string) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function visibleDir(name: string, isDir: boolean): boolean {
  return isDir && !name.startsWith('.') && !IGNORED_DIRS.has(name);
}

/** Descreve uma pasta: tipos detectados e se tem subpastas. */
export async function describeFolder(dir: string): Promise<FolderEntry> {
  const entries = await readdirSafe(dir);
  const names = new Set(entries.map((e) => e.name));
  const kinds = [...new Set(MARKERS.filter(([file]) => names.has(file)).map(([, kind]) => kind))];
  const hasChildren = entries.some((e) => visibleDir(e.name, e.isDirectory() || e.isSymbolicLink()));
  return { name: path.basename(dir), path: dir, kinds, hasChildren };
}

/** Subpastas de `dir`, ignorando ocultas e pastas de build/dependências, em ordem alfabética. */
export async function listFolders(dir: string): Promise<FolderEntry[]> {
  const entries = await readdirSafe(dir);
  const dirs = entries.filter((e) => visibleDir(e.name, e.isDirectory() || e.isSymbolicLink()));
  const described = await Promise.all(
    dirs.map(async (e) => {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        const st = await fs.stat(full).catch(() => undefined);
        if (!st?.isDirectory()) return undefined;
      }
      return describeFolder(full);
    }),
  );
  return described.filter((d): d is FolderEntry => !!d).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
}

/** Branch atual de um repositório git (ou o commit curto, se destacado). Suporta `.git` como arquivo (worktree/submódulo). */
export async function gitBranch(dir: string): Promise<string | undefined> {
  let gitDir = path.join(dir, '.git');
  const st = await fs.stat(gitDir).catch(() => undefined);
  if (!st) return undefined;
  if (st.isFile()) {
    const ref = (await fs.readFile(gitDir, 'utf8').catch(() => '')).match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    if (!ref) return undefined;
    gitDir = path.resolve(dir, ref);
  }
  const head = (await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8').catch(() => '')).trim();
  const branch = head.match(/^ref:\s*refs\/heads\/(.+)$/)?.[1];
  if (branch) return branch;
  return /^[0-9a-f]{7,}$/.test(head) ? head.slice(0, 7) : undefined;
}

export interface ScannedProject extends FolderEntry {
  /** Caminho relativo à raiz, com "/" (para exibir e buscar). */
  relative: string;
  root: string;
}

/**
 * Todas as pastas até `maxDepth` níveis abaixo das raízes, para a busca rápida.
 * Não entra em pastas ignoradas nem ocultas; para em `limit` resultados.
 */
export async function scanProjects(roots: string[], maxDepth = 3, limit = 2000): Promise<ScannedProject[]> {
  const out: ScannedProject[] = [];
  async function walk(root: string, dir: string, depth: number): Promise<void> {
    if (depth > maxDepth || out.length >= limit) return;
    for (const entry of await listFolders(dir)) {
      if (out.length >= limit) return;
      out.push({ ...entry, root, relative: path.relative(root, entry.path).split(path.sep).join('/') });
      if (entry.hasChildren) await walk(root, entry.path, depth + 1);
    }
  }
  for (const root of roots) await walk(root, root, 1);
  return out;
}

const KEY = 'tagTeam.projects';

interface ProjectsState {
  aliases: Record<string, string>;
  hidden: string[];
  favorites: string[];
  /** Conta (email) que cada pasta prefere; vale também para as subpastas. */
  accounts: Record<string, string>;
}

function normalize(p: string): string {
  return path.resolve(p);
}

/** Preferências dos projetos por caminho: nomes, ocultos, favoritos e conta. Fica no globalState. */
export class ProjectStore {
  constructor(private readonly state: KeyValueStore) {}

  private read(): ProjectsState {
    const s = this.state.get<Partial<ProjectsState>>(KEY) ?? {};
    return { aliases: s.aliases ?? {}, hidden: s.hidden ?? [], favorites: s.favorites ?? [], accounts: s.accounts ?? {} };
  }

  private async write(fn: (s: ProjectsState) => void): Promise<void> {
    const s = this.read();
    fn(s);
    await this.state.update(KEY, s);
  }

  alias(p: string): string | undefined {
    return this.read().aliases[normalize(p)];
  }

  /** Nome para exibir: o apelido, ou o nome da pasta. */
  displayName(p: string): string {
    return this.alias(p) ?? path.basename(p);
  }

  async setAlias(p: string, alias: string | undefined): Promise<void> {
    await this.write((s) => {
      const key = normalize(p);
      if (alias?.trim() && alias.trim() !== path.basename(key)) s.aliases[key] = alias.trim();
      else delete s.aliases[key];
    });
  }

  isHidden(p: string): boolean {
    return this.read().hidden.includes(normalize(p));
  }

  async setHidden(p: string, hidden: boolean): Promise<void> {
    await this.write((s) => {
      const key = normalize(p);
      s.hidden = s.hidden.filter((h) => h !== key);
      if (hidden) s.hidden.push(key);
    });
  }

  favorites(): string[] {
    return this.read().favorites;
  }

  isFavorite(p: string): boolean {
    return this.read().favorites.includes(normalize(p));
  }

  async setFavorite(p: string, favorite: boolean): Promise<void> {
    await this.write((s) => {
      const key = normalize(p);
      s.favorites = s.favorites.filter((f) => f !== key);
      if (favorite) s.favorites.push(key);
    });
  }

  /** Conta definida exatamente nesta pasta. */
  ownAccount(p: string): string | undefined {
    return this.read().accounts[normalize(p)];
  }

  /** Conta da pasta ou da pasta-mãe mais próxima (ex.: clients/imex-medical vale para os repos dentro). */
  accountFor(p: string): { email: string; from: string } | undefined {
    const accounts = this.read().accounts;
    let dir = normalize(p);
    for (;;) {
      if (accounts[dir]) return { email: accounts[dir], from: dir };
      const parent = path.dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
  }

  async setAccount(p: string, email: string | undefined): Promise<void> {
    await this.write((s) => {
      const key = normalize(p);
      if (email) s.accounts[key] = email;
      else delete s.accounts[key];
    });
  }
}
