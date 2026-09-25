import * as os from 'os';
import * as path from 'path';

export interface ClaudePaths {
  /** Pasta de config do Claude Code (~/.claude ou $CLAUDE_CONFIG_DIR). */
  configDir: string;
  /** Tokens OAuth: <configDir>/.credentials.json */
  credentialsFile: string;
  /** Config global que contém `oauthAccount`: ~/.claude.json ou <CLAUDE_CONFIG_DIR>/.claude.json */
  globalConfigFile: string;
}

export function resolveClaudePaths(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): ClaudePaths {
  const customDir = env.CLAUDE_CONFIG_DIR?.trim();
  const configDir = customDir || path.join(home, '.claude');
  return {
    configDir,
    credentialsFile: path.join(configDir, '.credentials.json'),
    globalConfigFile: customDir ? path.join(customDir, '.claude.json') : path.join(home, '.claude.json'),
  };
}
