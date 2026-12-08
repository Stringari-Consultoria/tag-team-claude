# Changelog

## 0.11.1
- **At its usage cap, an account now switches instead of logging out:** Claude Code moves to the best-ranked account of the same owner, even with `tagTeam.autoSwitch.mode` off. Open sessions are closed, because otherwise they would keep spending above the cap. The account is logged out only when no other account is available. The notice then says why, for example when the accounts have no owner set, with a **Set owner** button.
- **Fix:** the "close to the usage limit" notice, and the 80%/95% alerts, could repeat every couple of minutes for the same window. The usage API returns the window's reset time with a few milliseconds of jitter between reads, so it is now rounded to the minute.
- **Fix:** a Claude Code session closed at the cap could write the login back as it exited. Tag Team now checks and locks again.

## 0.11.0
- **Usage cap per account:** set how much of the plan an account may use, per window (5-hour session and/or weekly, 1–99%), from **Usage limit…** in the account's ⋯ menu or the **Set Usage Limit for an Account** command. The cap syncs to your other machines like the nickname and owner.
  - A few points before the cap (`tagTeam.usageLimit.warnBefore`, default 10), Tag Team warns with an **Allow more** button.
  - At the cap, Claude Code is logged out of the account and its open sessions are closed. The account shows as "limit reached" until the window resets (the login comes back by itself), someone clicks **Allow more**, or another account is picked.
  - **Allow more** does not ask for the PIN and lasts until the window resets. Switching to an account that is over its cap asks to allow more first.
  - Bars show a mark at the cap, and their colors are relative to it.
- **Auto-switch between your own accounts** (`tagTeam.autoSwitch.mode`, off by default). Only accounts with the same owner as the active one are used, never other people's.
  - `atLimit`: when the active account has less than `tagTeam.autoSwitch.minRoom` points left (default 5) in the 5-hour or weekly window (or under its own cap), Claude Code switches to the best-ranked account.
  - `smart`: also switches ahead of time when another account has clearly more capacity about to renew (at most every 20 minutes).
  - Ranking: free room in each window × the share of that window already passed. Room that is lost on renewal soon comes first, for the 5-hour and the weekly windows alike.
  - Open sessions keep the previous account until restarted. They are closed only when it passed its own usage cap. With private history on and sessions open, Tag Team does not switch by itself.
  - When an account is locked at its cap and another account becomes available, Tag Team switches to it.
  - New command **Show Auto-Switch Ranking**.
- Usage of idle accounts is read more often: every 5 minutes (was 10), and every 2 minutes with auto-switch on, so the ranking works with fresher numbers.

## 0.10.4
- **Persistent log:** Tag Team now keeps a log file that survives VS Code restarts (`tag-team.log` in its global storage, rotated at 1 MB). Emails are masked, and anything that looks like a token is removed before writing. It records:
  - login state changes (active, swapped, locked, logged out);
  - each switch, including the wait for Claude Code's refresh lock and the pre-switch token renewal;
  - usage API failures, with the HTTP status;
  - Claude Code version changes;
  - for format errors, the file's structure (field names and types, never values).
- **Diagnostics** now includes the last 60 log events. New command **Open Full Log**.

## 0.10.3
- **Fix for Claude Code 2.1.299+:** Tag Team could stop switching with "The Claude Code login format looks different". Three changes:
  - On macOS, the Keychain item can now come back from `security` hex-encoded, which happens when the stored data has non-printable characters. It is decoded.
  - Claude Code now keeps MCP OAuth tokens (`mcpOAuth`) in the same credentials file or Keychain item. When that is all it contains, Tag Team treats it as "no Claude login" instead of a format error.
  - Reading a file while Claude Code is writing it is retried, and the format warning only appears if the problem lasts more than 30 seconds. It now names the file and the reason, never the content.

## 0.10.2
- **Fix:** after switching accounts, Claude Code could fail with "Failed to refresh OAuth token: another Claude Code process is refreshing it". Three changes:
  - Tag Team now switches while holding Claude Code's own refresh lock (`.oauth_refresh.lock`), briefly, so no session refreshes in the middle of a switch and a switch never happens mid-refresh.
  - With keep-alive on, the target account's expired access token is renewed before switching, so open sessions don't all race to refresh it.
  - After **Close Claude Code Sessions**, a lock left behind by a session killed mid-refresh is removed. In Flatpak VS Code, Claude Code can't prove the holder is gone, so such a lock blocked refreshes for up to a minute.
- New command **Release Claude Login Lock**, and the lock state is now included in **Diagnostics**.

## 0.10.1
- **Fix:** usage bars in the sidebar were always full, and avatars had no color. The webview's Content Security Policy drops inline `style` attributes, so the bar width and avatar hue are now applied from script.

## 0.10.0
- **Sync across your machines (Settings Sync):** the account list (nickname, email, owner and PIN hash) and project preferences now sync. Tokens never sync, because refresh tokens rotate and a shared copy would log both machines out. Each machine logs in to an account once.
- **Log in on this machine:** accounts saved on another machine show up in the sidebar and in the account picker. After signing in, their nickname, owner and PIN are applied automatically.
- **Removing an account** asks whether to remove it only from this machine (it stays listed so you can sign in again) or from all your machines.
- **Portable project keys:** project preferences are stored relative to the projects folder (e.g. `@Development/clients/acme`), so they work on machines where the folder lives somewhere else. Existing preferences are converted automatically.
- New setting `tagTeam.sync.enabled` (default on).
- **Fix:** reset countdowns could show "1h 60m".
- **Fix:** the PIN lock icon was cut off next to long account names.

## 0.9.0
- **Projects tab:** point Tag Team at the folder where you keep your projects (e.g. `~/Development`), and every folder inside becomes a project in a navigable tree. Each project shows its type (git repo with current branch, Node, Python…).
- Open a project here, in a new window, or add it to the workspace. You can also rename how it shows (the folder itself is not renamed), add it to favorites, hide it, open a terminal there, reveal it in the file manager, or copy its path.
- **Open Project…** (Ctrl+Alt+P / ⌘⌥P) searches every project under your folders.
- **Claude account per project:** a folder can prefer a Claude account, and it also applies to the folders inside it (e.g. `clients/acme` covers every repo in it). Opening the project suggests switching to that account.

## 0.8.1
- Fix: after updating from 0.6, the sidebar could show "There is no data provider registered…" (or "No saved accounts") even though the accounts were saved. The webview now uses a new view ID, so VS Code can't mix it up with the tree view from 0.6. No data was lost.

## 0.8.0
- **"Who is using Claude Code?"** prompt when VS Code opens and after time away (`tagTeam.askOnStartup`, `tagTeam.askOnReturnMinutes`).
- **Keyboard shortcuts:** Ctrl+Alt+A opens the account list, and Ctrl+Alt+Shift+A switches back to the previous account.
- **Usage alerts** at configurable thresholds, a notice when the 5-hour window frees up, and a countdown in the status bar above 80%.
- **Suggestions within the same person:** when an account hits its limit, Tag Team suggests another account of the same owner (new **Set owner** action).
- **PIN auto-lock** after time away from every VS Code window, plus **Lock now** and **Unlock**.
- **Private history per account** (opt-in): conversations, prompt history, checkpoints, plans and todos are kept separate. Nothing is deleted, and turning it off restores the history.
- **Close Claude Code sessions** from the sidebar or when switching (`openSessionsOnSwitch: terminate`).
- **Per-project preferred account** (`tagTeam.preferredAccount`).
- **Time used per account** over the last 7 days, shown in the sidebar.
- **Diagnostics** report with no tokens and masked emails, and a clear warning if Claude Code's file format changes.
- **English UI** with a pt-BR translation, and a **Get started** walkthrough.
- **CI:** unit tests on Linux, macOS and Windows, plus end-to-end tests in a real VS Code, all required before publishing.

## 0.7.0
- New sidebar: the active account is shown as a card with large 5h/weekly usage bars and live reset countdowns. Other accounts get compact cards with mini bars, a PIN lock icon, login expiry, a **Use** button and a **⋯** actions menu.
- Banners for a swapped login (with **Fix**), an unsaved active account (with **Save**) and expired logins (with **Log in again**).
- Empty state with "Save current account" and "Add account".
- Follows the VS Code theme (light, dark and high contrast) and respects reduced motion.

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
