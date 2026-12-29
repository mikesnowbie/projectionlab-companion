# Edge Add-ons listing

Live at [Companion for ProjectionLab](https://microsoftedge.microsoft.com/addons/detail/companion-for-projectionl/jpnngemacbibcickehgllhghhfgnlbdg).

Text and answers for Partner Center. Images are in `assets/`.

## Properties

- **Category:** Productivity
- **Privacy policy:** https://mikesnowbie.github.io/projectionlab-companion/privacy
- **Website:** https://mikesnowbie.github.io/projectionlab-companion/
- **Support:** https://github.com/mikesnowbie/projectionlab-companion/issues
- **Mature content:** No

## Description

> Connect your AI apps to ProjectionLab, on your own computer.
>
> REQUIRES A COMPANION PROGRAM. This extension works with projectionlab-companion, a free, open source program you install on the same computer (it needs Node.js). Without it, you can try the screens with sample data, but nothing connects to your accounts. You also need a ProjectionLab account with plugins turned on.
>
> Once set up, you can:
>
> - Ask about your plan in an AI app that supports local MCP servers: assumptions, milestones, expenses, taxes, and accounts.
> - Let the app make changes. They are off until you turn on "Allow edits", and each one is previewed and backed up first.
> - If you use YNAB, match your accounts once and bring your ProjectionLab balances up to date from the popup. No AI is involved in this part.
>
> Your data:
>
> - The extension works only in your ProjectionLab tab and talks only to the program on your computer.
> - The developer has no server and collects nothing. No analytics, no ads.
> - If you connect an AI app, that app's provider receives what it reads, under its own privacy policy.
> - A backup is saved on your computer before every change.
>
> Setup steps: https://mikesnowbie.github.io/projectionlab-companion/setup
>
> Independent project. Not affiliated with or endorsed by ProjectionLab or YNAB.

**Search terms:** ProjectionLab, MCP, financial planning, retirement planning, YNAB, FIRE, AI assistant

**Images:** `assets/store-logo-300.png`, then the three in `assets/store/` in order.

## Privacy page

Each text box allows 1,000 characters.

**Single purpose:** Connect the user's ProjectionLab tab to the companion program on the same computer, so the user's own apps can read and, with permission, update their plan.

| Permission | Why |
| --- | --- |
| `storage` | Saves the pairing code, port, and "Allow edits" setting, and shows connection status in the popup. |
| `scripting` | Calls ProjectionLab's Plugin API, which exists only inside the ProjectionLab page. |
| `alarms` | Reconnects to the companion program after the browser suspends the extension. |
| `https://app.projectionlab.com/*` | The only site the extension works on. |

**Remote code:** No. All code is in the package. The companion program can send only the names of a fixed list of allowed calls, with data.

**Data:** Tick personally identifiable, financial, and authentication information. The extension handles personal and financial information (the user's ProjectionLab data, which includes household names and birth dates) and authentication information (the pairing code, and the user's ProjectionLab key passing through to ProjectionLab's own page). It goes only between the ProjectionLab tab and the program on the same computer. It isn't sold, isn't used for anything unrelated, and isn't used for credit decisions.

## Notes for certification

> No account is needed to review the extension's screens:
>
> 1. Click the extension's icon, then "Try it with sample data".
> 2. Click "Sync from YNAB" to see a preview, then "Apply 5 changes to ProjectionLab". This changes only the sample.
> 3. Click "Map accounts" to see the mapping page.
> 4. Click "Leave sample mode" to return.
>
> To test the connection to the companion program (Node.js 26 or newer required; no ProjectionLab account needed for this part):
>
> 1. Run `npm install -g projectionlab-companion`.
> 2. Run `projectionlab-companion pairing-code` and copy the code.
> 3. Run `projectionlab-companion service start`.
> 4. In the popup, open Connection, paste the code, and click "Save connection". The status changes to connected.
> 5. When finished, run `projectionlab-companion uninstall`.
>
> Reading a real plan needs a ProjectionLab account with plugins turned on.
