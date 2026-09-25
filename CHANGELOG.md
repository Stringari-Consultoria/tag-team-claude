# Changelog

## 0.6.0
- Renamed to **Tag Team — Account Switcher for Claude Code**. Command and setting IDs moved from `claudeAccounts.*` to `tagTeam.*`.
- Keep-alive is now opt-in (`tagTeam.keepAlive.enabled`, off by default) and marked experimental.
- Marketplace icon and metadata.

## 0.5.0
- 5-hour and weekly usage limits per account in the sidebar and status bar.
- Switching no longer asks about open sessions by default (`tagTeam.openSessionsOnSwitch`).
- Automatic renewal of idle accounts' logins, with a cross-window lock, plus **Renovar login agora** (renew login now).

## 0.4.0
- macOS (Keychain) and Windows support.

## 0.3.0
- Sidebar, per-account PIN, login expiry warnings.

## 0.2.0
- Add account via `claude auth login`, stale-session detection and repair, open-session warning.

## 0.1.0
- Save, switch, rename and remove accounts; status bar.
