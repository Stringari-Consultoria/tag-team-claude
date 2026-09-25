import { existsSync } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

/**
 * Executável do Claude Code. Prefere o binário da extensão oficial, que existe mesmo quando
 * o terminal do usuário roda no host (VS Code Flatpak) e não tem `claude` no PATH.
 */
export function claudeExecutable(): string {
  const ext = vscode.extensions.getExtension('anthropic.claude-code');
  if (ext) {
    const bin = path.join(ext.extensionPath, 'resources', 'native-binary', process.platform === 'win32' ? 'claude.exe' : 'claude');
    if (existsSync(bin)) return bin;
  }
  return 'claude';
}

/** Abre um terminal rodando `claude auth login`, que substitui o login atual sem revogar tokens salvos. */
export function openLoginTerminal(email?: string): vscode.Terminal {
  const args = ['auth', 'login', '--claudeai'];
  if (email) args.push('--email', email);
  const terminal = vscode.window.createTerminal({
    name: 'Claude: adicionar conta',
    shellPath: claudeExecutable(),
    shellArgs: args,
    iconPath: new vscode.ThemeIcon('account'),
  });
  terminal.show();
  return terminal;
}
