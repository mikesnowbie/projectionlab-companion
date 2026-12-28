# ProjectionLab alternatives: is this project distinct?

Surveyed 2026-12-10. Sources: npm search, GitHub repository and code search, the official MCP registry, the Chrome Web Store, Edge Add-ons, ProjectionLab's Plugin API docs, and ProjectionLab's terms. Smithery and Glama returned errors and were not checked.

> This is the survey as written before 1.0.0, and it is why 1.0.0 looks the way it does. The entries for this project describe the version before that work. [What changed since](#update-2026-12-26-ynabs-official-mcp-server-and-ynabs-api-terms) is at the end.

## Short answer

**Mostly a repeat.** One project, [Backroads4Me/projectionlab-mcp](https://github.com/Backroads4Me/projectionlab-mcp), uses the same architecture as this one (a stdio MCP server, a WebSocket on 127.0.0.1, and a Manifest V3 extension that calls the Plugin API inside the signed-in tab). It's further along on every axis that matters to a user: it's on npm and in the Chrome and Firefox stores, it's read-only by default, it previews and backs up writes, and it had been updated two days before this survey. It also holds the npm name `projectionlab-mcp`.

What this project has that the others don't is narrow: a YNAB-to-ProjectionLab balance sync tool designed to sit next to a YNAB MCP, a few focused plan readers (Roth conversions, tax strategy, plan expenses), and a 1Password `op run` setup. The one open store gap is that nobody has an MCP bridge in Edge Add-ons. Edge users can still install Backroads4Me's extension from the Chrome Web Store, though, so that gap matters little to users.

## How ProjectionLab can be reached

ProjectionLab has no REST or server API. Its only supported automation surface is `window.projectionlabPluginAPI`, a JavaScript object inside the signed-in web app. Every call takes the Plugin API key, and plugins must be turned on in Account Settings. So every tool below picks one of four ways to get code into that tab:

1. **Companion extension.** A browser extension runs in the user's own tab and relays calls from a local server. This project and Backroads4Me use it.
2. **Headless browser.** A server drives its own Chromium or Firefox through Playwright or Selenium, signed in once. pvulgaris, aelzeiny, and ChristopherJMiller use it.
3. **Generated script.** The server writes JavaScript and a separate browser automation MCP runs it. mormubis uses it.
4. **Export file only.** The server edits a downloaded export and never touches the live app. nguyening uses it.

Plugin API facts that matter here (from [the docs](https://app.projectionlab.com/docs/) and [the PluginAPI type](https://app.projectionlab.com/docs/types/PluginAPI.html)):

- `version` is the contract version. V5 reports `2`, and an absent `version` means the legacy V4 API.
- Reads: `exportData`, `getAccounts`, `validateApiKey`.
- Writes: `updateAccountValues`, `updateAccount`, `restoreCurrentFinances`, `restorePlans` (replaces every plan), and `restoreSettings`. `restoreProgress` was removed in V5 and always rejects.
- The docs say never to put a real key or an exported profile in an issue, log, or shared sample. They give no guidance on key storage.

## MCP servers

| Project | How it reaches ProjectionLab | Read / write | API key handling | Distribution | Last activity |
| --- | --- | --- | --- | --- | --- |
| **This project** | Unpacked MV3 extension in the user's tab, WebSocket to 127.0.0.1 | Read (17 tools), write balances and plan assumptions with re-read verification, generic Plugin API passthrough | Env var (1Password `op run` or a plain `.env`); the extension stores it too and authenticates with SHA-256 of the key | Local only, no remote, unpacked extension | 2026-11-20 |
| [Backroads4Me/projectionlab-mcp](https://github.com/Backroads4Me/projectionlab-mcp) | MV3 extension (service worker plus MAIN-world scripting) in the user's tab, WebSocket to 127.0.0.1. A zero-install console snippet is a read-only fallback | Read; writes are off until a switch in the extension turns them on, previewed first, snapshotted for undo, refused on conflicting edits, verified after | Key stays local; separate auto-generated WebSocket token file with owner-only permissions; checks the Origin header | npm `projectionlab-mcp` 1.8.0 with provenance, Chrome Web Store (104 users), Firefox Add-ons; MIT; 11 stars | 2026-12-10 (release 2026-12-08) |
| [pvulgaris/projectionlab-mcp](https://github.com/pvulgaris/projectionlab-mcp) | Headless Playwright Chromium, launchd daemon on 127.0.0.1:7301 shared by every MCP host | Read; account balance and cost basis writes with auto-snapshot and rollback; scenario create and delete | Key file with `chmod 600`; browser cookies persist in a profile directory | git clone only; MIT; 4 stars | 2026-06-20 |
| [mormubis/projectionlab-mcp](https://github.com/mormubis/projectionlab-mcp) | Generates JavaScript that another browser automation MCP runs | Export, snapshot, restore; FIRE knowledge base | Key lives only in the browser's `sessionStorage`; the server never sees it | npm `@mormubis/projectionlab-mcp` 0.3.4 with provenance; MIT; 16 stars | 2026-08-08 |
| [ChristopherJMiller/projectionlab-mcp](https://github.com/ChristopherJMiller/projectionlab-mcp) | Rust, Selenium-driven Firefox and GeckoDriver | Every Plugin API v2 method plus higher-level tools | Read from the settings page after a manual login | Source and Nix flake; no license; 0 stars | 2026-11-26 |
| [aelzeiny/ProjectionLab-CLI-MCP](https://github.com/aelzeiny/ProjectionLab-CLI-MCP) | Headless Playwright, CLI and MCP | Broad typed read and write, raw `restore*` tools, report export to CSV, JSON, PDF | Config-based | Source; no license; 1 star | 2026-09-15 |
| [nguyening/projectionlab-mcp](https://github.com/nguyening/projectionlab-mcp) | Export JSON file on disk, no live connection | Read and write the file; user re-imports | No key needed | npm `@nguyening/projectionlab-mcp` 1.5.1 (also repackaged as `@iflow-mcp/...`); no license file; 7 stars | 2026-01-20 (code) |

The official MCP registry returned no ProjectionLab servers. PulseMCP and LobeHub list pvulgaris, mormubis, and ChristopherJMiller.

## Browser extensions

| Extension | Store | What it does | Reaches ProjectionLab | Last updated |
| --- | --- | --- | --- | --- |
| MCP Bridge for ProjectionLab (Backroads4Me) | Chrome Web Store, Firefox Add-ons | The companion for Backroads4Me's server; edits off by default | Plugin API in the user's tab | 2026-12-07, v1.7.0 |
| ProjectionLab Account Sync (Alex Stout) | Chrome Web Store, **Edge Add-ons** (the only ProjectionLab result there) | Reads Vanguard and Alight pages and pushes balances | Plugin API | 2026-05-06, v0.8.0 |
| YNAB -> ProjectionLab Sync | Chrome Web Store (893 users, 4.8 stars) | Maps YNAB accounts, previews, then syncs balances | YNAB API plus Plugin API | 2026-12-02, v1.5 |
| Chrysalis (Monarch to ProjectionLab) | Chrome Web Store | One-click Monarch balance sync; its repo calls itself an official plugin partner | Plugin API | 2026-11 (repo) |
| Others: Sheets, Actual Budget, Lunch Money, Liquid Budget, Quicken, Monarch bridges | Chrome, some Firefox | Balance sync from one source | Plugin API | Various |
| [cahenesy/projectionlab-assistant](https://github.com/cahenesy/projectionlab-assistant) | Not published (unpacked) | Side-panel chatbot that calls an LLM directly with your own LLM key | Plugin API | 2026-02-25 |

Only Backroads4Me's extension mentions MCP or AI assistants. No ProjectionLab MCP bridge is listed in Edge Add-ons.

## ProjectionLab's own position

- ProjectionLab publishes no MCP server or AI integration of its own. The V5 docs tell "AI tools" to update their prompts and tool schemas for the new export shape, so it expects third-party AI tools.
- The pages checked name no official partners. `projectionlab.com/plugins` and `/integrations` return 404, and `docs.projectionlab.com` did not resolve.
- [Terms](https://projectionlab.com/terms) (updated 2026-08-07): section 9.3 says plugins come from independent third-party developers and ProjectionLab isn't responsible for them. Section 3.2 bars access "through any unapproved interface" and using the platform "in your own product or services offering." The Plugin API is the approved interface, and a free, open-source tool that each user runs on their own account matches what the existing extensions already do. Nothing in the terms speaks to publishing an extension that uses the Plugin API. This is a reading of the terms, not legal advice.

## Where this project stands

| Axis | This project | Best alternative |
| --- | --- | --- |
| Architecture | Extension plus local WebSocket | Same (Backroads4Me) |
| Installs without developer mode | No | Yes: npm and the Chrome and Firefox stores (Backroads4Me) |
| Write safety | Re-read verification; no preview, undo, or edit switch | Edit switch enforced in the browser, preview, snapshot and undo, conflict refusal, verification (Backroads4Me) |
| Bridge security | 127.0.0.1 bind, secret derived from the API key, no Origin check, generic passthrough of any method | Separate random token, Origin allowlist, method allowlist when edits are off (Backroads4Me) |
| YNAB balance workflow | `sync_ynab_balances`, built to pair with a YNAB MCP | A store extension does YNAB sync without an AI (YNAB -> ProjectionLab Sync) |
| Focused plan readers | Roth conversions, tax strategy, milestones, expenses, household, account history | Backroads4Me and pvulgaris cover most of these |
| Secrets | 1Password `op run` documented; plain `.env` | Key file with `chmod 600` (pvulgaris); key only in the browser (mormubis) |
| Edge Add-ons listing | Planned | None exists |

## Conclusion

On the date of this survey, this project was mostly a repeat of Backroads4Me's, with weaker write safety. It is worth having as a separate project only for what it does differently: YNAB balance sync with a saved mapping, next to the assistant tools.

That led to three decisions for 1.0.0, planned in [docs/plans/](../plans/2026-12-10-companion-1.0-plan.md):

1. Close the safety gaps first: previews, undo, an edit switch, and a hardened bridge.
2. Build the YNAB sync in, instead of relying on a separate YNAB server.
3. Use a different name, and point people who want the broadest general-purpose server to Backroads4Me.

## Update (2026-12-26): YNAB's official MCP server, and YNAB's API terms

**The official server.** YNAB now runs [its own MCP server](https://support.ynab.com/en_us/mcp-S1wvNaXAMe) for Claude, ChatGPT, and Gemini. It signs in with OAuth, offers read-only or read and write access, and covers accounts, categories, transactions, and targets. It knows nothing about ProjectionLab. Pairing it with a ProjectionLab MCP server gives an assistant both sides, but the assistant then has to match accounts, add balances, and flip debt signs itself each time. So "reads YNAB" no longer sets this project apart. The saved mapping, the sync that needs no AI, and the write safety do.

The table above describes this project before 1.0.0. Since then it has gained an edit switch, previews, conflict refusal, snapshots and rollback, a random pairing code with mutual proof, an origin check, a method allowlist, and a mapping page with popup sync.

**YNAB's [API terms](https://api.ynab.com/#terms), as they apply here:**

| Term | Reading |
| --- | --- |
| The API may not be used to copy or duplicate YNAB's own products | The sync into ProjectionLab duplicates nothing YNAB offers. `ynab_list_accounts` does overlap: the official server has a tool that lists accounts and balances. |
| MCP servers that connect AI assistants to YNAB data won't be approved as OAuth applications | This project has no OAuth application and needs no approval. The policy still shows how YNAB reads the term above. |
| Personal access tokens are for the account owner's own use | Each person creates and uses their own token on their own computer. Nobody else receives it. The terms don't directly address published tools that work this way. |
| No suggestion of endorsement; "YNAB" in a name only after "for"; a standard notice | "YNAB" isn't in the project or extension name. The notice is in the README and belongs in the store listing. |

**Decision (2026-12-26):** keep `ynab_list_accounts`, with the overlap known. It stays read-only and limited to account names, types, and balances.

This is a reading of the terms, not legal advice. YNAB can end API access at any time.
