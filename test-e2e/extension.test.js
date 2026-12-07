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
    for (const c of ['tagTeam.switch', 'tagTeam.toggleLast', 'tagTeam.saveCurrent', 'tagTeam.add', 'tagTeam.lock', 'tagTeam.unlock', 'tagTeam.diagnostics', 'tagTeam.enablePrivateHistory', 'tagTeam.terminateSessions', 'tagTeam.setUsageLimit', 'tagTeam.releaseUsageLimit', 'tagTeam.showAutoSwitchRanking']) {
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
    assert.match(text, /## Recent events/);
    assert.match(text, /Login state: start →/);
    assert.ok(!text.includes('e2e@example.com'), 'report leaked an unmasked email');
  });
});

describe('Tag Team projects (e2e)', () => {
  it('registers project commands and shows a configured projects folder', async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const c of ['tagTeam.projects.search', 'tagTeam.projects.addRoot', 'tagTeam.projects.open', 'tagTeam.projects.rename', 'tagTeam.projects.setAccount']) {
      assert.ok(commands.includes(c), `missing command ${c}`);
    }
    const os = require('os');
    const path = require('path');
    const fs = require('fs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tagteam-projects-'));
    fs.mkdirSync(path.join(root, 'clients', 'acme'), { recursive: true });
    await vscode.workspace.getConfiguration('tagTeam').update('projects.roots', [root], vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('tagTeam.projectsView.focus');
    await vscode.commands.executeCommand('tagTeam.projects.refresh');
    assert.deepStrictEqual(vscode.workspace.getConfiguration('tagTeam').get('projects.roots'), [root]);
  });
});
