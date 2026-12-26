# Plan: one shared server, a store install, and 1.0.0

Written 2026-12-26, before the work.

## Goal

Someone can install the extension from Edge Add-ons, run one setup command, and use ProjectionLab from any AI app that can start a local MCP server. No cloning, no building, and no tie to one AI vendor.

The MCP connection to ProjectionLab is the product. YNAB sync is an extra.

## The problem

Every AI app starts its own copy of the server, and each copy tries to own the one port the extension connects to. The first copy wins. A second AI app, a script, or a popup sync with no AI app open can't reach ProjectionLab. An installer alone wouldn't fix that.

## Design

```
AI apps (stdio MCP)     scripts (CLI)     existing code (BridgeServer)
        \                    |                    /
         +---- owner-only local socket ----------+
                            |
             background service (one per user) ------> YNAB (read-only)
                            |  paired WebSocket on 127.0.0.1
                            v
              extension -> ProjectionLab tab
```

- **The service owns only the connection to the extension,** plus the popup's four requests. The MCP server and CLI keep their existing tool code and reach the extension through the service. Previews, snapshots, and verification don't change.
- **Clients connect over a Unix socket** in the config folder with owner-only permissions (a named pipe on Windows), and also prove they hold the pairing code. Browsers can't open either kind.
- **The service doesn't lend out keys.** A client sends its own ProjectionLab key with each call, as today. The service reads keys only to answer the popup.
- **It starts when needed.** Any client starts it if it isn't running. Setup can also start it at login, so the popup works with no AI app open.
- **One writer at a time.** A client holds a short lock while it applies a change, so two AI apps can't interleave writes.
- **Versions must match.** A newer client asks an older service to finish its work and restart.

### Existing scripts keep working

Scripts already call `dist/cli.js` and import `BridgeServer` from `dist/bridge.js`. Some also check that port 3741 is free before each call, and stop if it isn't. So:

- The service uses a new default port, not 3741.
- `dist/cli.js` keeps its commands, output, and exit codes, but no longer listens on a port itself.
- `new BridgeServer(port, apiKey)` with `isConnected()` and `execute()` still works, and connects through the service.

## Setup, as the user sees it

1. Add Companion for ProjectionLab from Edge Add-ons.
2. Install Node.js if needed, then run `npm install -g projectionlab-companion` and `projectionlab-companion setup`.
3. Setup asks for the ProjectionLab key, and the YNAB token if wanted, without showing them. It stores them in the system's credential store, offers to start at login, and shows the pairing code.
4. Paste the pairing code into the extension.
5. Setup prints the settings to paste into each AI app. It never edits another app's files.

## Units

Each unit ends with the tests passing.

### 1. Shared service
- Split the extension connection into a service. Add a client with the same methods as today's bridge.
- Start on demand, single instance, write lock, version check, clean shutdown.
- **Tests:** two clients at once; a client starting while the service is down; service restart mid-call; stale socket file; wrong pairing code; two clients writing at once; port 3741 stays free; the old `BridgeServer` and CLI contracts.

### 2. One command
- `projectionlab-companion` with `setup`, `status`, `mcp`, `call <tool>`, `pairing-code`, `service start|stop|install|uninstall`.
- `status` says in plain words which link is broken: service, extension, tab, key, or YNAB.
- Credential storage on Windows (DPAPI), next to the macOS Keychain and Linux Secret Service. Environment variables still win, so `op run` keeps working.
- Uninstall removes the login item and, if the user agrees, the stored keys and snapshots.

### 3. AI app support
- Test each app before the README names it. Candidates: Claude Desktop, Claude Code, Codex, and ChatGPT's desktop app.
- Apps that can only reach servers on the public internet are listed as unsupported. This service is never exposed to the network.

### 4. Extension for the store
- Icons, clearer first-run screen, new default port.
- "Try it with sample data", so a store reviewer or a curious user can see the mapping and sync screens with no accounts and no server. Sample mode can't reach ProjectionLab.
- Store text, screenshots at 1280 x 800, a reason for each permission, and notes for reviewers. The description says plainly that a companion program is needed.

### 5. Website and pipeline
- A GitHub Pages site built from this repo: setup help, privacy policy, and support contact.
- Workflows: tests on macOS, Windows, and Linux for every change; a release that builds the extension zip and npm package from one version number; a manual step that submits the zip to Edge. Actions are pinned, with the least permissions each job needs.

### 6. Documentation and review
- README rewritten around the store install. Building from source moves to a contributor section.
- Security review extended to the service, the local socket, start at login, and credential storage.

## Not doing in 1.0

- **A double-click installer.** It needs paid code signing to avoid security warnings.
- **Remote access,** including tunnels for web-only AI apps.
- **Other extension stores.** Other Chromium browsers can load the extension from the release zip.
