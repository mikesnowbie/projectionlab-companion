# Security review: local bridge and companion extension

Reviewed and fixed 2026-12-10, release 1.0.0. Updated 2026-12-26 for the shared background service, setup, and popup sync. Tests are in `test/service.test.mjs`, `test/setup.test.mjs`, `test/bridge.test.mjs`, `test/tools.test.mjs`, and `test/extension-sync.test.mjs`.

## What is being protected

ProjectionLab holds a household's whole financial plan: balances, income, expenses, ages, and free-text notes. The Plugin API is the only supported way in, and it lives inside the signed-in browser tab. Any program that can call it with the API key can read the plan, overwrite balances, or replace every plan with `restorePlans`. The YNAB token can read every YNAB transaction.

## Threat model

| Who | Can | In scope |
| --- | --- | --- |
| Any website open in the browser | Open a WebSocket to `127.0.0.1:<port>`; send `fetch` to localhost | Yes |
| A local program that starts before the server | Bind the bridge port and wait for the extension | Yes |
| Scripts on the ProjectionLab page itself (the app, its analytics) | Read anything placed in the page's JavaScript context | Yes |
| The AI assistant driving the MCP tools | Call any tool, with any arguments, possibly from injected instructions | Yes |
| Malware running as the same user | Read the config dir and the keychain | No: it already has the user's files |

## Findings and fixes

| # | Finding (before 1.0.0) | Risk | Fix |
| --- | --- | --- | --- |
| 1 | The extension sent `SHA-256(apiKey)` as a static secret, from the page's own JavaScript context. | Page scripts could read the secret and the API key, and a recorded handshake could be replayed against a later server. | A random 256-bit pairing code, created on first run and stored owner-only (`0600`). Each connection uses fresh nonces from both sides and HMAC-SHA256 proofs, so nothing replayable crosses the socket and the code itself never does. |
| 2 | Only the server checked the client. The extension ran commands from whatever answered on the port. | A program squatting the port could drive ProjectionLab with the user's key, including `restorePlans`. | Mutual authentication: the server must prove it holds the pairing code before the extension accepts any command. A failed proof blocks the extension until its settings change. |
| 3 | No `Origin` check. | Websites could reach the handshake and probe it. | Connections are accepted only from `127.0.0.1` with an extension origin (`chrome-extension://`, `moz-extension://`) or no origin (local scripts, which still need the code). Web origins get HTTP 403 before any WebSocket opens. `PROJECTIONLAB_EXTENSION_ID` pins one extension id. |
| 4 | The extension was a generic passthrough: any own method of the Plugin API could be called by name. | An injected or mistaken request could call `restoreSettings`, `restoreCurrentFinances`, or any future destructive method. | An allowlist, enforced on both sides: reads (`exportData`, `getAccounts`, `validateApiKey`, introspection) and two writes (`updateAccountValues`, `restorePlans`). Everything else is refused before it reaches the page. |
| 5 | No user control over writes. | An AI agent, or instructions injected into its context, could change the plan without the user noticing. | An "Allow edits" switch in the extension popup, off by default, checked in the browser on every write where the server cannot change it. Every MCP write tool previews first and applies only with the preview's `confirm_id`. |
| 6 | `update_plan_assumption` called `restorePlans` (which replaces every plan) with no conflict check. | An edit made in the app after the server's read would be silently overwritten. | The `confirm_id` hashes the change and the current state of every plan. Applying re-reads first and refuses if anything changed. |
| 7 | No backup before writes. | A wrong write could only be fixed by hand. | A snapshot of the full export is saved before every write (`0600`, secrets redacted, last 50 kept). `rollback` restores account values and/or plans, after a preview, and snapshots first so a rollback can be undone. |
| 8 | Unlimited failed handshakes; unlimited pre-auth message size. | Log flooding; memory pressure from a hostile client. | 5 failed handshakes in 60 seconds lock the bridge for 60 seconds. Pre-auth messages over 4 KB close the socket. Total message size is capped at 128 MB. The extension also limits itself to 120 calls a minute. |
| 9 | A `/health` HTTP endpoint answered any caller. | A website could detect that the tool is installed. | Removed. Every HTTP request gets 404. |
| 10 | Logs recorded account balances before and after each write. | Financial data in plain log files. | Logs record tool names, counts, and outcomes only. |
| 11 | The extension stored the ProjectionLab API key. | One more copy of the key, in browser storage. | The extension stores only the pairing code. The server sends the key with each call, which is how the Plugin API expects it. |
| 12 | Error text from the page was passed through unbounded. | Large or unexpected content in error messages. | Errors are truncated (500 characters in the extension, 1,000 on the server). |

## Shared background service (added 2026-12-26)

One long-lived process per user now owns the connection to the extension. AI apps, scripts, and the popup all go through it. What that adds, and what limits it:

- **A local socket.** Clients connect over a Unix socket in the config folder, readable only by the user, or a named pipe on Windows. Web pages can open neither. Nothing listens on the network beyond `127.0.0.1`.
- **Proof on both sides.** A client and the service each prove they hold the pairing code before anything else is sent. A program that takes over the socket's name gets no key; a test covers this. On Windows this check is the main protection, because named pipes are open to other local users by default.
- **No borrowed keys.** Each call carries its caller's own ProjectionLab key. The service reads the stored keys only to answer the popup, and never returns them. It ignores keys in the environment of whichever app started it.
- **Changes take turns.** A write holds a lock from its re-read to its verification. The lock is released if its holder exits, or after five minutes.
- **An interrupted write is reported as uncertain,** not as failed or finished.
- **Start at login is optional** and per user: a LaunchAgent, a systemd user unit, or a Windows Run entry. None needs administrator rights, and `uninstall` removes them.
- **Sample mode** answers from invented data inside the extension. While it's on, the popup and mapping page can't send anything to the background worker.

## Mapping page and popup sync (added 2026-12-26)

Before this, only the server could ask for things. Now the extension's own screens can too, which adds a path in the other direction. What limits it:

- **A fixed list of four requests:** load the mapping data, save a mapping, preview a sync, apply a sync. Both sides check the list. None can run a Plugin API method by name, and none returns the ProjectionLab key, the YNAB token, or the pairing code.
- **Same handshake.** Requests are accepted only on a paired, verified connection. They are limited to 64 KB and 60 a minute, ids are checked for shape, and they run one at a time.
- **Extension pages only.** The background worker ignores messages from any sender whose id or address isn't the extension's own. There are no content scripts.
- **One write path.** Apply runs the same code as the assistant's `sync_ynab_balances`: it needs the preview's confirmation, re-reads both sides, refuses if anything changed, saves a snapshot, and verifies. "Allow edits" still applies.
- **Names are text.** Account names reach the page as text, never as HTML.
- **Little is kept.** The browser keeps only the time and counts of the last sync, or its error message, for that browser session. The mapping stays in the server's config folder.

The popup shows balances on screen, as ProjectionLab itself does.

## Secrets

- The ProjectionLab key and YNAB token are read from the environment (`op run`), the system credential store, or a `.env` file, in that order (`src/secrets.ts`). Setup passes them to the credential store over standard input, so they never appear in shell history or process arguments. An unresolved `op://` reference is refused rather than used as a key.
- AI app settings never hold a key: setup prints only a command and paths.
- Files are owner-only (`0600`) on macOS and Linux. Windows has no such modes, so there they rely on the user profile folder's own permissions.
- The YNAB client makes GET requests only, and its errors never include the token.
- Snapshots redact any field named like a key or token. Tool output drops free-text `notes` fields on accounts.

## Accepted risks

- **An assistant could apply a change without showing you the preview.** The server requires the preview step and tells the assistant to wait for your OK, but it can't see your conversation. "Allow edits", the AI app's own approval prompts, and `rollback` are the limits.
- **Same-user malware** can read the pairing code and the keychain entries. Out of scope: it can already read the user's files and browser profile.
- **The API key enters the ProjectionLab page** on each call, because the Plugin API requires it there. ProjectionLab's own page already has the key.
- **The CLI applies writes without a preview** (`requireConfirm: false`), because its caller is a person or their own script with its own confirmation step. The extension's "Allow edits" switch still applies.
- **Plan conflict window:** the plan check and `restorePlans` run as two calls a few milliseconds apart. An edit saved in that gap could still be overwritten; the snapshot taken just before covers it.
- **`chrome.alarms` can't fire more often than every 30 seconds,** so after the browser suspends the service worker, reconnecting can take up to 30 seconds.
