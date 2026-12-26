# ProjectionLab 5 field notes

What building against ProjectionLab's Plugin API taught me that the official docs don't say. Everything here was checked against a live account; values are left out.

## The export changed shape in V5

`exportData()` now returns `{ schema, exportedAt, documents: { currentFinances, plans[], settings, accountHistory } }`. V4 returned `{ today, plans[], progress, settings }`. `src/normalize.ts` is the only code that reads the raw shape.

| | V4 | V5 |
| --- | --- | --- |
| Accounts | Four arrays: savings, investments, debts, assets | One id-keyed map, `documents.currentFinances.accounts`, each with `kind`, `type`, `owner`, `order` |
| Current value | `balance` for accounts, `amount` for assets | `balance` for `kind: account`, `value` for `kind: real-asset`. `purchasePrice` and `costBasis` are separate fields. |
| Household | Flat fields on `today` | `currentFinances.household.people.me` / `.spouse` |
| History | None (`restoreProgress`) | `documents.accountHistory[id][year].balance[yyyy-mm-dd]`. Every current-value edit adds a point automatically. |
| Life-expectancy milestones | A date | `{ type: "age", years, precision }`, resolved from the person's birth year |

Account ids, plan ids, and `plan.variables` were unchanged across the migration, so anything keyed by id kept working.

## Plugin API behavior

- `projectionlabPluginAPI.version === 2` identifies V5. The V4 API has no `version` property.
- `updateAccount(id, updates, { key })` throws for any property the account doesn't already have. Writing `balance` to a real asset fails loudly instead of silently doing nothing. `updateAccountValues({ accountId, values, key })` is the validated entry point and is what this project uses.
- Write calls can resolve without the value landing, so every write here re-exports and compares.
- `restorePlans` replaces every plan at once. Any single-plan edit is a whole-collection write.
- `exportData` saves pending edits first and needs a network connection.

## Plan data

- Assumptions live under `plan.variables`. There is no `plan.assumptions`.
- **Roth conversions have two mechanisms, and the per-account one usually isn't in force.** `plan.variables.rothConversionStrategy.enabled` turns on the automated strategy, configured in `plan.variables.taxStrategy` (bracket fill or an income ceiling over a date range). Each account's `_rothConversions` field is a separate, fixed amount. Reading the fixed field while the automated strategy is on gives a badly wrong answer, so `get_plan_roth_conversions` reads the strategy first.
- `plan.variables.showFutureDollars` decides whether the app's charts are in today's dollars. Check it before comparing a chart with plan inputs.
- `notes` fields on accounts, assets, and plan items can hold free text with personal detail. This project leaves them out of tool output.

## What you can't get

Per-year Roth conversion amounts, chance of success, and end-of-plan net worth are simulation output. They aren't in the export. The simulation runs in a web worker and returns its results straight to the charts, and the app's stores keep only configuration. The only ways to get them are scraping the rendered page or reverse-engineering the worker protocol, and both would break with any release, so this project doesn't try. The Roth conversion tool says plainly that the per-year amounts are unavailable, rather than presenting the fixed per-account field as a schedule.
