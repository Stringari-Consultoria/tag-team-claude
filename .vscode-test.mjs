import { defineConfig } from '@vscode/test-cli';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Pasta do Claude falsa: a extensão sob teste nunca toca num login real.
const claudeDir = mkdtempSync(join(tmpdir(), 'tagteam-e2e-'));
mkdirSync(claudeDir, { recursive: true });
writeFileSync(
  join(claudeDir, '.credentials.json'),
  JSON.stringify({
    claudeAiOauth: { accessToken: 'e2e-access-token', refreshToken: 'e2e-refresh-token', expiresAt: Date.now() + 3600e3, subscriptionType: 'pro' },
    organizationUuid: 'org-e2e',
  }),
);
writeFileSync(
  join(claudeDir, '.claude.json'),
  JSON.stringify({ oauthAccount: { accountUuid: 'uuid-e2e', emailAddress: 'e2e@example.com', organizationUuid: 'org-e2e', displayName: 'E2E' } }),
);

export default defineConfig({
  files: 'test-e2e/**/*.test.js',
  version: 'stable',
  // Sem keyring no CI: SecretStorage usa armazenamento básico.
  launchArgs: ['--disable-extensions', '--password-store=basic'],
  env: { CLAUDE_CONFIG_DIR: claudeDir },
  mocha: { ui: 'bdd', timeout: 60000 },
});
