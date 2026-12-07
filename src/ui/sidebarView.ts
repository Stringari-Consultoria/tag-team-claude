import * as crypto from 'crypto';
import * as vscode from 'vscode';
import type { ViewModel } from './viewModel';

/** Mensagens que o webview manda para a extensão. */
export type SidebarMessage =
  | { type: 'ready' }
  | { type: 'switch'; id: string }
  | { type: 'actions'; id: string }
  | { type: 'login'; id: string }
  | { type: 'unlock' }
  | { type: 'loginRemote'; id: string }
  | { type: 'remoteActions'; id: string }
  | { type: 'closeSessions' }
  | { type: 'releaseCap'; id: string }
  | { type: 'add' }
  | { type: 'saveCurrent' }
  | { type: 'repair' }
  | { type: 'refresh' }
  | { type: 'settings' };

export class SidebarViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  /**
   * Não reutilize 'tagTeam.list': até a 0.6 esse ID era uma TreeView, e janelas com o manifesto
   * antigo em memória mostravam "nenhum provedor de dados" em vez do painel.
   */
  static readonly viewId = 'tagTeam.accountsView';
  private view: vscode.WebviewView | undefined;
  private model: ViewModel | undefined;
  private extras: { strings: Record<string, string>; locale: string } | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onMessage: (message: SidebarMessage) => void | Promise<void>,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    this.disposables.push(
      view.webview.onDidReceiveMessage((m: SidebarMessage) => {
        if (m.type === 'ready') return this.post();
        return this.onMessage(m);
      }),
      view.onDidChangeVisibility(() => view.visible && this.post()),
      view.onDidDispose(() => (this.view = undefined)),
    );
  }

  update(model: ViewModel, extras: { strings: Record<string, string>; locale: string }): void {
    this.model = model;
    this.extras = extras;
    this.post();
  }

  private post(): void {
    if (this.view?.visible && this.model) void this.view.webview.postMessage({ type: 'model', model: this.model, ...this.extras });
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'sidebar.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'sidebar.js'));
    return `<!DOCTYPE html>
<html lang="${vscode.env.language}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${css}">
  <title>Tag Team</title>
</head>
<body>
  <main id="app" aria-live="polite"></main>
  <script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}
