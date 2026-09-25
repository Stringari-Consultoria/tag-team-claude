import { defineConfig } from 'vitest/config';

// Testes de unidade; os de ponta a ponta (test-e2e/) rodam dentro do VS Code via @vscode/test-cli.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'] },
});
