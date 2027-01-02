# projectionlab-companion

Connect your AI apps to [ProjectionLab](https://projectionlab.com), on your own computer.

Ask about your plan in the AI app you already use, and let it make changes if you turn that on. This is a local [MCP](https://modelcontextprotocol.io) server and a small browser extension. It isn't tied to one AI company: any app that can start a local MCP server can use it, several at once, and so can your own scripts.

> "What does my Retire Early plan assume for inflation and returns?"
> "Is my Roth conversion strategy bracket-based or income-based, and through what year?"
> "Set inflation to 3% in my main plan."

If you use YNAB, there's an extra: match your accounts once, then bring ProjectionLab's balances up to date from the extension's popup. That part needs no AI.

| Preview, then apply | Match YNAB accounts once |
| --- | --- |
| ![Popup listing each account's balance now, its YNAB balance, and the change](docs/images/popup.png) | ![Mapping page with a dropdown of YNAB accounts for each ProjectionLab account](docs/images/mapping.png) |

*Invented data.*

Independent project. Not affiliated with or endorsed by ProjectionLab or YNAB. See [Notices](#notices).

## Setup

You need a ProjectionLab account with plugins turned on (Account Settings, then Plugins) and [Node.js](https://nodejs.org) 26 or newer.

**1. Install the extension.** In Microsoft Edge, get [Companion for ProjectionLab](https://microsoftedge.microsoft.com/addons/detail/companion-for-projectionl/jpnngemacbibcickehgllhghhfgnlbdg) from Edge Add-ons. In Chrome, download the extension's zip from the [latest release](https://github.com/mikesnowbie/projectionlab-companion/releases), unzip it, open the browser's extensions page, turn on Developer mode, and choose Load unpacked.

**2. Install the companion program and run setup.**

```bash
npm install -g projectionlab-companion
```

```bash
projectionlab-companion setup
```

Setup asks for your ProjectionLab key and, if you want balance syncing, a YNAB token. It saves them in your system's credential store and offers to start the background service when you log in.

**3. Pair them.** Setup shows a code. Paste it into the extension's popup, under Connection.

**4. Connect your AI apps.** Setup prints the settings for each one. `projectionlab-companion apps` shows them again.

Then open ProjectionLab in a tab and ask: "Check my ProjectionLab connection."

If something isn't working, `projectionlab-companion status` checks each part and says what to fix. If your browser has put the ProjectionLab tab to sleep, the extension brings it to the front of its window to wake it.

| AI app | Status |
| --- | --- |
| Claude Desktop | Tested |
| Claude Code | Tested |
| ChatGPT desktop | Tested, in local tasks |
| Codex CLI | Tested |
| Other apps that start local (stdio) MCP servers | Should work; not tested yet |
| Web-only AI apps | Not supported. They can't reach your computer, and this never opens itself to the internet. |

Developed and tested on macOS. The automated tests also pass on Windows and Linux, but nobody has used it hands-on there yet, so please [report problems](https://github.com/mikesnowbie/projectionlab-companion/issues).

## Why this one

Several ProjectionLab MCP servers exist (see [docs/research/alternatives.md](docs/research/alternatives.md)). For the widest feature set, look at [Backroads4Me/projectionlab-mcp](https://github.com/Backroads4Me/projectionlab-mcp). This one concentrates on:

- **Sharing one connection.** AI apps, scripts, and the popup all work at the same time, and changes take turns.
- **Careful writes.** Every change is previewed, backed up, refused if anything changed since the preview, and checked afterward. It can be rolled back.
- **A secured local connection.** The extension and the program prove themselves to each other every time ([docs/security.md](docs/security.md)).
- **The parts of a plan that are easy to misread,** such as which of ProjectionLab's two Roth conversion settings is in force ([docs/projectionlab-v5-notes.md](docs/projectionlab-v5-notes.md)).
- **Balance syncing without an AI in the middle.** The mapping is saved by account id, and tested code does the sums.

## Safety

- **Read-only until you say otherwise.** Writes need "Allow edits" turned on in the extension popup. It's off by default, and the browser enforces it, not the server.
- **Preview, then confirm.** Every write first returns a preview and a `confirm_id`. The assistant is told to show you the preview and wait for your OK before it calls again with that id. The server can require the preview, but it can't make an assistant show it to you, so keep your AI app's own approval prompts on. If ProjectionLab or YNAB changed in the meantime, the id no longer matches and nothing is written.
- **Undo.** A snapshot is saved before every write. `rollback` restores balances or plans from any snapshot, after its own preview.
- **No silent overwrites.** ProjectionLab's `restorePlans` replaces every plan, so plan edits refuse to run if any plan changed since the preview.
- **Verified writes.** After writing, the server re-reads ProjectionLab and reports any value that didn't land as failed.
- **A locked-down local bridge.** The extension and server pair with a random code and prove it to each other on every connection. Web pages can't connect, and only an allowlisted set of Plugin API methods can run.

Details: [docs/security.md](docs/security.md).

## How it works

```
AI apps (MCP)     your scripts
      \               /
   background service, one per user ---- HTTPS, read-only ----> YNAB (optional)
             |  paired connection inside your computer
             v
     browser extension
             |  one allowed call at a time
             v
   your signed-in ProjectionLab tab
```

ProjectionLab has no server API. Its Plugin API exists only inside the signed-in web app, so the extension runs each allowed call in your own tab. There's no second browser and no second login.

## YNAB sync

1. Create a token in YNAB (Account Settings, then Developer Settings) and run `projectionlab-companion setup`, or `projectionlab-companion key set ynab`.
2. In the popup, choose **Map accounts**, check the suggested pairs, and save.
3. Choose **Sync from YNAB** to see each change. Turn on "Allow edits" and choose **Apply**.

An AI app can do the same with the tools below. Both use one saved mapping.

- Several YNAB accounts can feed one ProjectionLab account. Their balances are added together.
- YNAB records cards and loans as negative numbers. For ProjectionLab debt accounts the sign is flipped, so debts stay positive.
- The mapping is saved by account id, so renaming an account in either app doesn't break it.
- Only accounts you map are touched. The preview lists YNAB accounts you haven't mapped.

## Tools

| Tool | What it does |
| --- | --- |
| `validate_connection` | Checks the extension is connected and the key works; reports whether edits are allowed |
| `export_data` | Summary of accounts, plans, and key assumptions |
| `list_accounts`, `get_account` | Current Finances accounts (notes are never returned) |
| `get_account_history` | Dated balance history for one account, or a summary for all |
| `get_household` | People, birth years, life expectancy, location |
| `list_plans` | Plans (scenarios) |
| `get_plan_assumptions` | A plan's assumptions (its `variables`) |
| `get_plan_milestones` | Retirement, life expectancy, and custom milestones |
| `get_plan_expenses` | Planned expense items (inputs, not spending history) |
| `get_plan_roth_conversions` | The automated strategy first, then fixed per-account settings |
| `get_plan_tax_strategy` | Filing status, tax treatment, and tax-law assumptions |
| `describe_plugin_api` | The live Plugin API's methods and version, for when ProjectionLab changes |
| `update_account_balance` | Preview, then change one account's value |
| `update_account_balances` | Preview, then change several (for figures from statements or other tools) |
| `update_plan_assumption` | Preview, then change one plan variable, refusing if any plan changed |
| `ynab_list_accounts` | Open YNAB accounts and balances (read-only) |
| `suggest_ynab_mapping` | Proposed YNAB to ProjectionLab pairs, by name; saves nothing |
| `set_ynab_mapping`, `get_ynab_mapping` | Save or show the mapping (a local file) |
| `sync_ynab_balances` | Preview, then bring every mapped account up to date from YNAB |
| `list_snapshots`, `rollback` | Backups taken before each write, and restoring from one |

## Scripts

Every tool also runs from the command line, alongside your AI apps:

```bash
projectionlab-companion call list_accounts
```

```bash
projectionlab-companion call update_account_balance '{"account_name":"Example Brokerage","new_balance":125000}'
```

Results are JSON on standard output. This applies changes directly, because its caller is you or your own script. "Allow edits" still applies.

## Keys and settings

Keys are looked up in the environment first, then the system credential store (macOS Keychain, Windows DPAPI, or the Linux Secret Service), then a `.env` file in the config folder.

With 1Password, put references in an env file and start the server through `op run`. Use full paths, because desktop apps often can't find programs by name:

```
op run --env-file /path/to/companion.env -- /path/to/node /path/to/projectionlab-companion/dist/main.js mcp
```

The popup works on its own, so it needs its key in the credential store. Run `op run --env-file /path/to/companion.env -- projectionlab-companion setup` and it offers to save a copy.

| Variable | Purpose |
| --- | --- |
| `PROJECTIONLAB_API_KEY` | ProjectionLab key, instead of the stored one |
| `YNAB_ACCESS_TOKEN` | YNAB token, instead of the stored one |
| `YNAB_BUDGET_ID` | YNAB budget to use until a mapping saves one |
| `PROJECTIONLAB_COMPANION_HOME` | Another config folder (default `~/.config/projectionlab-companion`) |
| `LOG_LEVEL` | `debug` for more detail. Logs never include balances or keys. |

To use another port, run `projectionlab-companion setup --port <number>` and enter the same number in the popup. `projectionlab-companion uninstall` removes everything setup created.

## Working on it

```bash
npm install
```

```bash
npm test
```

To use a copy you built while the npm version stays installed, run it only through `npm run dev:companion`. It gets its own settings folder, port (31742), pairing code, saved keys, and background service, and it never starts at login. Started any other way, a build shares the installed copy's service, and the higher version takes it over.

```bash
npm run dev:companion -- build
```

```bash
npm run dev:companion -- key set projectionlab
```

```bash
npm run dev:companion -- pairing-code
```

Load the `extension/` folder unpacked in a separate browser profile, paste the code, and set its Port to 31742. To add the copy to Claude Code for this folder only, run `claude mcp add projectionlab-dev -- node "$PWD/scripts/dev.mjs" mcp`. Run `build` again after changing the code, then restart Claude Code. Both copies reach the same ProjectionLab account if you sign in to it in both profiles, so leave edits off in the development extension unless you are testing them.

`npm run demo` shows the extension's screens on invented data. `npm run package` builds the extension zip and the npm package. The website and privacy policy are in [site/](site/).

## How it was built

I built this with AI coding agents (Claude Code), directing the work and judging it by behavior, tests, and architecture rather than writing every line myself. It started as a helper for my own finance scripts and became a standalone tool in stages:

1. **Bridge first.** ProjectionLab's API lives only in the browser, so the first version was a Tampermonkey userscript relaying calls from a local server. A scoped Manifest V3 extension replaced it.
2. **ProjectionLab 5.** When V5 changed the export format, the agent mapped old fields to new against a live account, and every account read back identical to the old format. All format knowledge then moved into one module (`src/normalize.ts`).
3. **Research before publishing.** A survey of the ProjectionLab MCP servers and extensions I could find ([docs/research/alternatives.md](docs/research/alternatives.md)) showed where others were ahead (write safety, store distribution) and where this tool was different (YNAB sync).
4. **Security review and hardening.** The review found that the extension trusted whatever answered on its port and would run any Plugin API method. Pairing, mutual proofs, an allowlist, the edit switch, previews, and snapshots followed, each with tests ([docs/security.md](docs/security.md)).
5. **Taking the AI out of the middle.** Account mapping first worked only through the assistant. Matching accounts is a dropdown job, not a conversation, so the mapping page and popup sync replaced that as the main path, reusing the assistant's write code.
6. **Any AI app, one install.** Each AI app used to start its own server, and only one could hold the connection. One shared background service now serves every app, script, and the popup, and a setup command replaced building from source.
7. **A live test.** Using it on real accounts turned up what the tests had missed: setup questions that vanished from the screen, a key saved twice after a double paste, and a silent wait when the browser had put the tab to sleep. Each fix came with a test.

The work toward 1.0 was planned before it was built ([docs/plans/](docs/plans/)). The tests use synthetic data only. `npm run demo` shows the popup and mapping page on invented data, with no accounts connected.

## Notices

This tool reads YNAB with a personal access token that you create for your own account. It never writes to YNAB. It reads account names and balances to set up the mapping and copy balances into ProjectionLab, and an assistant you connect can see them through the YNAB tools. To ask an assistant about your YNAB plan itself, use YNAB's official MCP server.

We are not affiliated, associated, or in any way officially connected with YNAB or any of its subsidiaries or affiliates. The official YNAB website can be found at https://www.ynab.com. The names YNAB and You Need A Budget, as well as related names, tradenames, marks, trademarks, emblems, and images are registered trademarks of YNAB.

## License

[GPL-3.0](LICENSE).
