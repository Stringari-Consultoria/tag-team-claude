# Tag Team — Account Switcher for Claude Code

Share one machine, keep separate Claude Code logins. Save each person's account once, then hand the machine over with a single click: switch from the status bar or the sidebar. Only the login changes. Settings, plugins, MCP servers, skills and history in `~/.claude` stay shared.

> **Not affiliated with Anthropic.** "Claude" and "Claude Code" are trademarks of Anthropic, PBC. This extension manages the login files that Claude Code already stores on your machine.
>
> The UI is currently in Brazilian Portuguese.

## Features

- **One-click switching** from the status bar or the **Tag Team** sidebar.
- **Add an account** without logging anyone out. The extension runs `claude auth login` and saves the new account when the browser login finishes.
- **Usage limits per account:** the 5-hour session window and the weekly window (plus weekly Opus/Sonnet when your plan has them), with reset times. The status bar changes color at 75% and 90%.
- **Stale-session protection:** after a switch, a Claude Code session that is still open may refresh its token and overwrite the new login. Tag Team detects this, keeps the refreshed token with the account it belongs to, and offers a one-click repair.
- **Login expiry tracking:** idle accounts show when their login will expire.
- **Optional keep-alive (experimental, off by default):** renews idle accounts' logins before they expire.
- **Optional PIN per account,** so nobody switches into your account by accident.

## Getting started

1. With your account logged in to Claude Code, run **Tag Team: Salvar conta atual** (save current account).
2. For a teammate, run **Tag Team: Adicionar conta** (add account). They sign in in the browser, and the account is saved.
3. Click the account in the status bar, or use the sidebar, to switch.

Don't use `/logout` to switch: it can revoke the saved token on the server.

## How it works

- **What an account is:** the file `~/.claude/.credentials.json` (or the macOS Keychain item `Claude Code-credentials`) plus the `oauthAccount` field of `~/.claude.json`. `CLAUDE_CONFIG_DIR` is respected.
- **Where tokens are kept:** in VS Code's SecretStorage (your OS keyring). In `~/.claude.json` only `oauthAccount` is modified, and a backup of the previous state is kept in `~/.claude.json.switcher-bak`.
- **Token rotation:** Claude Code rotates refresh tokens. Tag Team updates the saved snapshot of the active account whenever the files change.
- **Identifying accounts:** to tell same-organization accounts apart, and to read usage limits, Tag Team calls `api.anthropic.com/api/oauth/profile` and `/api/oauth/usage`. These are the same endpoints Claude Code uses.

### Keep-alive (experimental)

Refresh tokens last about 30 days. The active account is refreshed by Claude Code itself. With `tagTeam.keepAlive.enabled` on, Tag Team checks every hour and renews idle accounts that are within 7 days of expiring (`tagTeam.keepAlive.renewDaysBefore`).

- A file lock stops two VS Code windows from renewing the same account at the same time.
- Renewal uses Claude Code's own OAuth endpoint and client ID. **That is not a public API, and Anthropic may consider it unauthorized use.** Enable it at your own risk.

## Settings

| Setting | Default | |
|---|---|---|
| `tagTeam.openSessionsOnSwitch` | `switch` | What to do with open Claude Code sessions when switching: `switch`, `ask` or `reload` |
| `tagTeam.usage.enabled` | `true` | Show usage limits in the sidebar and status bar |
| `tagTeam.statusBar.showUsage` | `true` | Show 5h/weekly usage next to the account name |
| `tagTeam.keepAlive.enabled` | `false` | Experimental: renew idle accounts before they expire |
| `tagTeam.keepAlive.renewDaysBefore` | `7` | Days before expiry to renew |

## Platforms

| | Tokens | Open-session detection | Tested |
|---|---|---|---|
| Linux | `~/.claude/.credentials.json` | `/proc` | yes (incl. Flatpak VS Code) |
| Windows | `%USERPROFILE%\.claude\.credentials.json` | `tasklist` (`claude.exe` only) | no |
| macOS | Keychain, falling back to the file | `ps` | no |

## Security notes

- **PIN:** the PIN is a convenience lock for people sharing a machine. It does not protect against someone using the same OS user, because the tokens stay in the keyring and in `~/.claude`.
- **Network:** the extension only talks to `api.anthropic.com`, plus `platform.claude.com` when keep-alive is on. It has no telemetry.

## Development

```sh
npm install
npm test          # unit tests (vitest)
npm run package   # typecheck + tests + .vsix
```

Releases are published by GitHub Actions on every push to `main` whose `package.json` version is not on the Marketplace yet:

```sh
npm version patch --no-git-tag-version   # bump version
git commit -am "Release 0.6.1" && git push
# CI tests, publishes to the Marketplace, tags vX.Y.Z and attaches the .vsix to a GitHub Release
```
