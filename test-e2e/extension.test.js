// Roda dentro de um VS Code de verdade (npm run test:e2e), com CLAUDE_CONFIG_DIR apontando para uma pasta falsa.
const assert = require('assert');
const vscode = require('vscode');

const ID = 'stringariconsultoriaemtecnologia.tag-team-claude';

describe('Tag Team (e2e)', () => {
  before(async () => {
    const ext = vscode.extensions.getExtension(ID);
    assert.ok(ext, 'extension not found');
    await ext.activate();
  });

  it('registers the main commands', async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const c of ['tagTeam.switch', 'tagTeam.toggleLast', 'tagTeam.saveCurrent', 'tagTeam.add', 'tagTeam.lock', 'tagTeam.unlock', 'tagTeam.diagnostics', 'tagTeam.enablePrivateHistory', 'tagTeam.terminateSessions']) {
      assert.ok(commands.includes(c), `missing command ${c}`);
    }
  });

  it('reads the fake login without errors', async () => {
    await vscode.commands.executeCommand('tagTeam.showActive');
    await vscode.commands.executeCommand('tagTeam.refresh');
  });

  it('diagnostics opens a report with masked email and no tokens', async () => {
    await vscode.commands.executeCommand('tagTeam.diagnostics');
    const doc = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
    assert.ok(doc, 'no report opened');
    const text = doc.getText();
    assert.match(text, /Tag Team — diagnostics/);
    assert.match(text, /e•••@example\.com/);
    assert.ok(!text.includes('e2e-access-token'), 'report leaked the access token');
    assert.ok(!text.includes('e2e-refresh-token'), 'report leaked the refresh token');
    assert.match(text, /Keyring \(SecretStorage\) \| store\/get\/delete worked/);
  });
});
