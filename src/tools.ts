import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Bridge } from "./types.js";
import type { Session } from "./session.js";
import type { Account, Plan } from "./types.js";
import { flattenHistory, normalizeExport, resolveCurrentValue, writeFieldFor } from "./normalize.js";
import { logger } from "./logger.js";
import { confirmIdFor, fingerprint, PREVIEW_NEXT_STEP, STALE_CONFIRM } from "./confirm.js";
import { listSnapshots, loadSnapshot, saveSnapshot } from "./snapshots.js";
import { registerYnabTools, type YnabToolOptions } from "./ynab-tools.js";

export interface ToolOptions extends YnabToolOptions {
  /**
   * true (MCP server): every write previews first and applies only with the
   * preview's confirm_id. false (CLI): a write without confirm_id applies
   * directly, because the CLI's caller is a person or their own script with
   * its own confirmation step, not an AI agent.
   */
  requireConfirm: boolean;
}

const CONFIRM_ID = z
  .string()
  .optional()
  .describe("Omit to preview. To apply, pass the confirm_id from the preview, after the user approves it.");

function text(content: string) {
  return { content: [{ type: "text" as const, text: content }] };
}

function json(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    structuredContent: value as Record<string, unknown>,
  };
}

function errorResult(message: string) {
  logger.error("Tool error", { message });
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `ERROR: ${message}` }],
  };
}

/** ProjectionLab may reject a wrong key with an error or with `false`. Treat both as a failure. */
export async function checkApiKey(bridge: Bridge, apiKey: string): Promise<void> {
  if ((await bridge.execute("validateApiKey", [{ key: apiKey }])) === false) {
    throw new Error("ProjectionLab did not accept the key. Copy it again from Account Settings > Plugins.");
  }
}

export function assertConnected(bridge: Bridge): void {
  const listenError = bridge.getListenError();
  if (listenError && !bridge.isConnected()) throw listenError;
  if (!bridge.isConnected()) {
    throw new Error(
      "ProjectionLab browser companion is not connected. " +
        "Make sure your browser is open with the companion extension installed and paired. " +
        "`projectionlab-companion status` shows which part is missing."
    );
  }
}

function accountSummary(a: Account) {
  const category = typeof a._category === "string" ? a._category : "unknown";
  const currentValue = resolveCurrentValue(a);
  return {
    id: a.id,
    name: a.name,
    type: a.type ?? "unknown",
    kind: a.kind,
    owner: a.owner,
    category,
    // `balance` kept for backward compatibility with existing consumers
    // (scripts read `currentValue`); `currentValue` is the unambiguous
    // name going forward.
    balance: currentValue,
    currentValue,
  };
}

function planSummary(p: Plan) {
  // Real assumptions live under `plan.variables`.
  const variables = (p.variables as Record<string, unknown> | undefined) ?? {};
  const keyAssumptions: Record<string, unknown> = {};
  for (const key of [
    "investmentReturn",
    "inflation",
    "capGainsTaxRate",
    "filingStatus",
    "wealthTaxRate",
  ]) {
    if (key in variables) keyAssumptions[key] = variables[key];
  }
  return {
    id: p.id,
    name: p.name,
    keyAssumptions: Object.keys(keyAssumptions).length ? keyAssumptions : undefined,
  };
}

export async function refreshExport(bridge: Bridge, session: Session, apiKey: string) {
  const raw = await bridge.execute("exportData", [{ key: apiKey }]);
  session.set(raw);
  return session.get()!;
}

async function requireExport(bridge: Bridge, session: Session, apiKey: string) {
  if (!session.get()) await refreshExport(bridge, session, apiKey);
  return session.get()!;
}

export interface BalanceRow {
  id: string;
  account: string;
  field: "balance" | "value";
  before: number;
  after: number;
  change: number;
}

export function balanceRows(items: Array<{ account: Account; newValue: number }>): BalanceRow[] {
  return items.map(({ account, newValue }) => {
    const before = resolveCurrentValue(account);
    return {
      id: account.id,
      account: account.name,
      field: writeFieldFor(account),
      before,
      after: newValue,
      change: Math.round((newValue - before) * 100) / 100,
    };
  });
}

function balancesConfirmId(rows: BalanceRow[]): string {
  return confirmIdFor("balances", rows.map((r) => [r.id, r.field, r.before, r.after]));
}

/**
 * Write new current values through updateAccountValues (the validated V5 entry
 * point), then re-export and verify each one actually landed. A write that
 * resolves without taking effect is reported as failed, not success.
 */
async function writeBalances(bridge: Bridge, session: Session, apiKey: string, rows: BalanceRow[]) {
  const results: Array<BalanceRow & { status: "success" | "failed"; error?: string }> = [];

  for (const row of rows) {
    try {
      await bridge.execute("updateAccountValues", [{ accountId: row.id, values: { [row.field]: row.after }, key: apiKey }]);
      results.push({ ...row, status: "success" });
    } catch (err) {
      results.push({ ...row, status: "failed", error: (err as Error).message });
    }
  }

  // Verify against a fresh export (never the stale cache).
  session.clear();
  const fresh = await refreshExport(bridge, session, apiKey);
  const byId = new Map(fresh.accounts.map((a) => [a.id, a]));
  for (const r of results) {
    if (r.status !== "success") continue;
    const now = byId.get(r.id);
    const seen = now ? resolveCurrentValue(now) : undefined;
    if (seen === undefined || Math.abs(seen - r.after) > 0.005) {
      r.status = "failed";
      r.error =
        `updateAccountValues resolved but the re-export shows ${seen ?? "no such account"} ` +
        `instead of ${r.after} (field written: ${r.field}). The write did not take effect.`;
    }
  }
  logger.info("Balance write finished", {
    accounts: results.length,
    failed: results.filter((r) => r.status === "failed").length,
  });
  return results;
}

/**
 * Shared preview / confirm / snapshot / write flow for balance changes.
 * `rows` must be computed from a fresh export taken in this call.
 */
async function previewOrApplyBalances(
  bridge: Bridge,
  session: Session,
  apiKey: string,
  options: ToolOptions,
  operation: string,
  rows: BalanceRow[],
  confirmId: string | undefined,
  extra: Record<string, unknown> = {}
) {
  const changed = rows.filter((r) => Math.abs(r.change) > 0.005);
  const id = balancesConfirmId(changed);
  if (changed.length === 0) {
    return json({ preview: !confirmId, changes: [], message: "Every value already matches. Nothing to write.", ...extra });
  }
  if (!confirmId && options.requireConfirm) {
    return json({
      preview: true,
      changes: changed,
      confirm_id: id,
      editsAllowed: bridge.editsAllowed(),
      next: PREVIEW_NEXT_STEP,
      ...extra,
    });
  }
  if (confirmId && confirmId !== id) return errorResult(STALE_CONFIRM);

  const snapshot = saveSnapshot(session.raw, operation);
  const results = await writeBalances(bridge, session, apiKey, changed);
  const failed = results.filter((r) => r.status === "failed");
  return json({
    success: failed.length === 0,
    verified: true,
    applied: results.length - failed.length,
    failed: failed.length,
    results,
    snapshot,
    undo: `rollback with snapshot "${snapshot}" restores the values from before this write.`,
    ...extra,
  });
}

/** Account objects can carry free-text notes with personal detail; never return them. */
function withoutNotes<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (!/notes?$/i.test(k)) out[k] = v;
  return out as T;
}

/** Tools that change ProjectionLab. Applying one holds the write lock from its re-read to its verification. */
const WRITE_TOOLS = new Set(["update_account_balance", "update_account_balances", "update_plan_assumption", "sync_ynab_balances", "rollback"]);
/** Tools that never touch the ProjectionLab tab. */
const OFFLINE_TOOLS = new Set(["list_snapshots", "get_ynab_mapping", "ynab_list_accounts"]);

type AnyHandler = (args: Record<string, unknown>, extra?: unknown) => Promise<unknown>;

/** Registers tools on `server` so each one waits for the link, and writes take turns across apps. */
function coordinated(server: McpServer, bridge: Bridge, requireConfirm: boolean): McpServer {
  const registerTool = (name: string, config: unknown, handler: AnyHandler) => {
    const run: AnyHandler = async (args, extra) => {
      if (!OFFLINE_TOOLS.has(name)) await bridge.settle?.();
      const applies = WRITE_TOOLS.has(name) && (Boolean(args?.confirm_id) || !requireConfirm);
      if (!applies || !bridge.exclusive || !bridge.isConnected()) return handler(args, extra);
      return bridge.exclusive(() => handler(args, extra));
    };
    return (server.registerTool as unknown as (n: string, c: unknown, h: AnyHandler) => unknown).call(server, name, config, run);
  };
  return { registerTool } as unknown as McpServer;
}

export function registerTools(
  target: McpServer,
  bridge: Bridge,
  session: Session,
  apiKey: string,
  options: ToolOptions = { requireConfirm: true }
) {
  const server = coordinated(target, bridge, options.requireConfirm);
  // ── validate_connection ──────────────────────────────────────────────────────
  server.registerTool(
    "validate_connection",
    {
      title: "Validate Connection",
      description:
        "Check that the browser companion is connected and the ProjectionLab API key is valid.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      logger.info("validate_connection called");

      try {
        assertConnected(bridge);
        await checkApiKey(bridge, apiKey);
        const status = bridge.getStatus();
        return json({
          connected: true,
          connectedSince: status.connectedAt,
          editsAllowed: status.allowEdits,
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        return errorResult((err as Error).message);
      }
    }
  );

  // ── export_data ──────────────────────────────────────────────────────────────
  server.registerTool(
    "export_data",
    {
      title: "Export Data",
      description:
        "Export a summary of the current ProjectionLab state: accounts, plans, and settings. Stores the full export in session memory for use by other tools.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      logger.info("export_data called");

      try {
        assertConnected(bridge);
        const data = await refreshExport(bridge, session, apiKey);

        const accounts = session.getAccounts();
        const plans = session.getPlans();

        logger.info("export_data succeeded", {
          accountCount: accounts.length,
          planCount: plans.length,
        });

        return json({
          accounts: accounts.map(accountSummary),
          plans: plans.map(planSummary),
          exportFormat: data.format,
          exportSchema: data.schema,
          exportedAt: data.exportedAt ? new Date(data.exportedAt).toISOString() : session.exportedAt,
        });
      } catch (err) {
        return errorResult(`Export failed: ${(err as Error).message}`);
      }
    }
  );

  // ── list_accounts ────────────────────────────────────────────────────────────
  server.registerTool(
    "list_accounts",
    {
      title: "List Accounts",
      description:
        "List all accounts in Current Finances with their ID, name, type, and balance. Triggers export_data if no session data exists.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      logger.info("list_accounts called");

      try {
        assertConnected(bridge);
        await requireExport(bridge, session, apiKey);
        const accounts = session.getAccounts();
        logger.info("list_accounts succeeded", { count: accounts.length });
        return json({ accounts: accounts.map(accountSummary) });
      } catch (err) {
        return errorResult(`list_accounts failed: ${(err as Error).message}`);
      }
    }
  );

  // ── get_account ──────────────────────────────────────────────────────────────
  server.registerTool(
    "get_account",
    {
      title: "Get Account",
      description:
        "Get full details for an account by name (partial match supported). Returns all fields from the export.",
      inputSchema: {
        account_name: z.string().describe("Account name or partial name to search for"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ account_name }) => {
      logger.info("get_account called", { account_name });

      try {
        assertConnected(bridge);
        await requireExport(bridge, session, apiKey);
        const matches = session.findAccounts(account_name);

        if (matches.length === 0) {
          return errorResult(
            `No account found matching "${account_name}". Use list_accounts to see all available accounts.`
          );
        }

        if (matches.length > 1) {
          return json({
            message: `Multiple accounts match "${account_name}". Please specify more precisely.`,
            matches: matches.map(accountSummary),
          });
        }

        return json({ account: withoutNotes(matches[0]) });
      } catch (err) {
        return errorResult(`get_account failed: ${(err as Error).message}`);
      }
    }
  );

  // ── update_account_balance ───────────────────────────────────────────────────
  server.registerTool(
    "update_account_balance",
    {
      title: "Update Account Balance",
      description:
        "Change the current value of one account in Current Finances (balance for accounts, value for real assets). " +
        "Without confirm_id it only previews the change and returns a confirm_id. With the confirm_id it backs up, " +
        "writes, re-reads, and verifies. Needs \"Allow edits\" on in the companion extension.",
      inputSchema: {
        account_name: z.string().describe("Account name or partial name to match"),
        new_balance: z.number().describe("New current value"),
        confirm_id: CONFIRM_ID,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ account_name, new_balance, confirm_id }) => {
      logger.info("update_account_balance called", { mode: confirm_id ? "apply" : "preview" });
      try {
        assertConnected(bridge);
        session.clear();
        await refreshExport(bridge, session, apiKey);
        const matches = session.findAccounts(account_name);
        if (matches.length === 0) {
          return errorResult(`No account found matching "${account_name}". Use list_accounts to see all available accounts.`);
        }
        if (matches.length > 1) {
          return json({
            message: `Multiple accounts match "${account_name}". Please specify more precisely before updating.`,
            matches: matches.map(accountSummary),
          });
        }
        const rows = balanceRows([{ account: matches[0], newValue: new_balance }]);
        const result = await previewOrApplyBalances(bridge, session, apiKey, options, "update_account_balance", rows, confirm_id);
        // Keep the flat before/after fields existing scripts read.
        const body = (result as { structuredContent?: Record<string, unknown> }).structuredContent;
        if (body && Array.isArray(body.results) && body.results.length === 1) {
          const r = body.results[0] as BalanceRow & { status: string; error?: string };
          if (r.status === "failed") return errorResult(`update_account_balance failed for "${r.account}": ${r.error}`);
          return json({ ...body, account: { id: r.id, name: r.account }, field: r.field, before: r.before, after: r.after });
        }
        return result;
      } catch (err) {
        return errorResult(`update_account_balance failed: ${(err as Error).message}`);
      }
    }
  );

  // ── list_plans ───────────────────────────────────────────────────────────────
  server.registerTool(
    "list_plans",
    {
      title: "List Plans",
      description: "List all Plans (scenarios) with their ID, name, and key assumptions.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      logger.info("list_plans called");

      try {
        assertConnected(bridge);
        await requireExport(bridge, session, apiKey);
        const plans = session.getPlans();
        logger.info("list_plans succeeded", { count: plans.length });
        return json({ plans: plans.map(planSummary) });
      } catch (err) {
        return errorResult(`list_plans failed: ${(err as Error).message}`);
      }
    }
  );

  // ── get_plan_assumptions ─────────────────────────────────────────────────────
  server.registerTool(
    "get_plan_assumptions",
    {
      title: "Get Plan Assumptions",
      description:
        "Get all assumptions for a plan by name (partial match supported). Returns assumptions as a flat key-value list.",
      inputSchema: {
        plan_name: z.string().describe("Plan name or partial name to search for"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ plan_name }) => {
      logger.info("get_plan_assumptions called", { plan_name });

      try {
        assertConnected(bridge);
        await requireExport(bridge, session, apiKey);
        const matches = session.findPlans(plan_name);

        if (matches.length === 0) {
          return errorResult(
            `No plan found matching "${plan_name}". Use list_plans to see all available plans.`
          );
        }

        if (matches.length > 1) {
          return json({
            message: `Multiple plans match "${plan_name}". Please specify more precisely.`,
            matches: matches.map((p) => ({ id: p.id, name: p.name })),
          });
        }

        const plan = matches[0];
        // `plan.assumptions` doesn't exist on the real export: confirmed via
        // a live test that ProjectionLab's actual "assumptions" data (tax
        // strategy, investment return, inflation, withdrawal/drawdown
        // strategy) lives under `plan.variables`. `income`, `expenses`,
        // `assets`, `accounts`, `priorities`, and `notes` are the plan's
        // actual line-item DATA, not assumptions: deliberately excluded
        // here; an earlier version of this fix wrongly spread all of those
        // in too, which is far more (and far more sensitive) than this tool
        // should ever return.
        const variables = plan.variables as Record<string, unknown> | undefined;
        const withdrawalStrategy = plan.withdrawalStrategy as Record<string, unknown> | undefined;
        const assumptions = {
          ...(variables ?? {}),
          ...(withdrawalStrategy ? { withdrawalStrategy } : {}),
        };
        return json({
          plan: { id: plan.id, name: plan.name },
          assumptions,
        });
      } catch (err) {
        return errorResult(`get_plan_assumptions failed: ${(err as Error).message}`);
      }
    }
  );

  // ── get_plan_milestones ──────────────────────────────────────────────────────
  server.registerTool(
    "get_plan_milestones",
    {
      title: "Get Plan Milestones",
      description:
        "Get key life-planning milestones for a plan by name (partial match supported): retirement date, life expectancy, financial independence criteria, and any custom milestones. Distinct from get_plan_assumptions (tax/investment settings).",
      inputSchema: {
        plan_name: z.string().describe("Plan name or partial name to search for"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ plan_name }) => {
      logger.info("get_plan_milestones called", { plan_name });

      try {
        assertConnected(bridge);
        await requireExport(bridge, session, apiKey);
        const matches = session.findPlans(plan_name);

        if (matches.length === 0) {
          return errorResult(
            `No plan found matching "${plan_name}". Use list_plans to see all available plans.`
          );
        }

        if (matches.length > 1) {
          return json({
            message: `Multiple plans match "${plan_name}". Please specify more precisely.`,
            matches: matches.map((p) => ({ id: p.id, name: p.name })),
          });
        }

        const plan = matches[0];
        const rawMilestones = (plan.milestones as Array<Record<string, unknown>> | undefined) ?? [];
        // Only structural/planning fields: icon/color are UI-only cosmetics.
        const milestones = rawMilestones.map((m) => ({
          id: m.id,
          name: m.name,
          criteria: m.criteria,
        }));

        return json({
          plan: { id: plan.id, name: plan.name },
          milestones,
        });
      } catch (err) {
        return errorResult(`get_plan_milestones failed: ${(err as Error).message}`);
      }
    }
  );

  // ── get_plan_expenses ────────────────────────────────────────────────────────
  const FREQUENCY_MULTIPLIER: Record<string, number> = {
    weekly: 52,
    "bi-weekly": 26,
    monthly: 12,
    quarterly: 4,
    "semi-annually": 2,
    yearly: 1,
    once: 0,
  };

  server.registerTool(
    "get_plan_expenses",
    {
      title: "Get Plan Expenses",
      description:
        "Get the planned/assumed expense line items for a plan by name (partial match supported): this is the retirement model's forward-looking spending input, NOT a historical spending record. For real historical spending, use YNAB's transaction tools instead.",
      inputSchema: {
        plan_name: z.string().describe("Plan name or partial name to search for"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ plan_name }) => {
      logger.info("get_plan_expenses called", { plan_name });

      try {
        assertConnected(bridge);
        await requireExport(bridge, session, apiKey);
        const matches = session.findPlans(plan_name);

        if (matches.length === 0) {
          return errorResult(
            `No plan found matching "${plan_name}". Use list_plans to see all available plans.`
          );
        }

        if (matches.length > 1) {
          return json({
            message: `Multiple plans match "${plan_name}". Please specify more precisely.`,
            matches: matches.map((p) => ({ id: p.id, name: p.name })),
          });
        }

        const plan = matches[0];
        const expensesNode = plan.expenses as { events?: Array<Record<string, unknown>> } | undefined;
        const rawEvents = expensesNode?.events ?? [];
        // Deliberately excludes: id, icon, color, key (internal randomization
        // key), yearlyChange (compounding config), taxDeductible, itemized,
        // donationType, and, critically, any `notes` field, since notes on
        // expense/asset entries have contained free-text personal detail
        // (e.g. a home valuation writeup) in this account. Only structural
        // planning fields are surfaced here.
        const expenses = rawEvents.map((e) => {
          const amount = typeof e.amount === "number" ? e.amount : 0;
          const frequency = typeof e.frequency === "string" ? e.frequency : "yearly";
          const multiplier = FREQUENCY_MULTIPLIER[frequency] ?? 1;
          return {
            name: e.name,
            type: e.type,
            spendingType: e.spendingType,
            owner: e.owner,
            amount,
            amountType: e.amountType,
            frequency,
            annualAmount: Math.round(amount * multiplier),
          };
        });
        const totalAnnual = expenses.reduce((sum, e) => sum + e.annualAmount, 0);

        return json({
          plan: { id: plan.id, name: plan.name },
          expenses,
          totalAnnualAmount: totalAnnual,
        });
      } catch (err) {
        return errorResult(`get_plan_expenses failed: ${(err as Error).message}`);
      }
    }
  );

  // ── get_plan_roth_conversions ────────────────────────────────────────────────
  server.registerTool(
    "get_plan_roth_conversions",
    {
      title: "Get Plan Roth Conversions",
      description:
        "Get a plan's automated Roth conversion strategy first, then its fixed per-account settings (partial name match supported). When enabled, the automated strategy overrides fixed settings. Actual per-year conversion amounts are ProjectionLab simulation output, not a schedule in the Plugin API/exportData payload.",
      inputSchema: {
        plan_name: z.string().describe("Plan name or partial name to search for"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ plan_name }) => {
      logger.info("get_plan_roth_conversions called", { plan_name });

      try {
        assertConnected(bridge);
        await requireExport(bridge, session, apiKey);
        const matches = session.findPlans(plan_name);

        if (matches.length === 0) {
          return errorResult(
            `No plan found matching "${plan_name}". Use list_plans to see all available plans.`
          );
        }

        if (matches.length > 1) {
          return json({
            message: `Multiple plans match "${plan_name}". Please specify more precisely.`,
            matches: matches.map((p) => ({ id: p.id, name: p.name })),
          });
        }

        const plan = matches[0];
        const variables = (plan.variables as Record<string, unknown> | undefined) ?? {};
        const rothConversionStrategy =
          (variables.rothConversionStrategy as Record<string, unknown> | undefined) ?? {};
        const taxStrategy = (variables.taxStrategy as Record<string, unknown> | undefined) ?? {};
        const withholding = (variables.withholding as Record<string, unknown> | undefined) ?? {};
        const accountsNode = plan.accounts as { events?: Array<Record<string, unknown>> } | undefined;
        const rawAccounts = accountsNode?.events ?? [];
        const fixedPerAccountSettings = rawAccounts
          .filter((a) => a._rothConversions != null)
          .map((a) => {
            const rc = a._rothConversions as Record<string, unknown>;
            return {
              accountId: a.accountId,
              accountName: a.name,
              amount: rc.amount,
              amountType: rc.amountType,
              start: rc.start,
            };
          });

        return json({
          plan: { id: plan.id, name: plan.name },
          automatedStrategy: {
            enabled: rothConversionStrategy.enabled === true,
            taxStrategy: {
              type: taxStrategy.type,
              bracketRate: taxStrategy.bracketRate,
              incomeThreshold: taxStrategy.incomeThreshold,
              incomeThresholdType: taxStrategy.incomeThresholdType,
              start: taxStrategy.start,
              end: taxStrategy.end,
              irmaaCeiling: taxStrategy.irmaaCeiling,
              acaCeiling: taxStrategy.acaCeiling,
              niitCeiling: taxStrategy.niitCeiling,
            },
            withholding: {
              conversions: withholding.conversions,
            },
            withholdingOnConversionsPct: withholding.conversions,
          },
          fixedPerAccountSettings,
          fixedPerAccountSettingsOverriddenWhenAutomatedStrategyEnabled:
            rothConversionStrategy.enabled === true,
          fixedPerAccountSettingsNote:
            "These fixed settings are overridden whenever automatedStrategy.enabled is true.",
          actualPerYearConversionAmounts: {
            available: false,
            note:
              "ProjectionLab calculates actual per-year conversion amounts as simulation output. They are unavailable through the Plugin API/exportData payload and are not represented by any _rothConversions.data series.",
          },
        });
      } catch (err) {
        return errorResult(`get_plan_roth_conversions failed: ${(err as Error).message}`);
      }
    }
  );

  // ── get_plan_tax_strategy ────────────────────────────────────────────────────
  server.registerTool(
    "get_plan_tax_strategy",
    {
      title: "Get Plan Tax Strategy",
      description:
        "Get the tax-related assumptions for a plan by name (partial match supported): filing status, income/capital-gains/dividend tax treatment, tax-law-change assumptions, and wealth tax settings. A curated subset of get_plan_assumptions focused on tax.",
      inputSchema: {
        plan_name: z.string().describe("Plan name or partial name to search for"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ plan_name }) => {
      logger.info("get_plan_tax_strategy called", { plan_name });

      try {
        assertConnected(bridge);
        await requireExport(bridge, session, apiKey);
        const matches = session.findPlans(plan_name);

        if (matches.length === 0) {
          return errorResult(
            `No plan found matching "${plan_name}". Use list_plans to see all available plans.`
          );
        }

        if (matches.length > 1) {
          return json({
            message: `Multiple plans match "${plan_name}". Please specify more precisely.`,
            matches: matches.map((p) => ({ id: p.id, name: p.name })),
          });
        }

        const plan = matches[0];
        const variables = (plan.variables as Record<string, unknown> | undefined) ?? {};
        const TAX_FIELDS = [
          "filingStatus",
          "taxStrategy",
          "incomeTaxMode",
          "incomeTaxNational",
          "incomeTaxExtra",
          "incomeTaxModifier",
          "capGainsMode",
          "capGainsTaxRate",
          "capGainsTaxablePercent",
          "capGainsTaxAsIncome",
          "capGainsModifier",
          "capGains",
          "dividendTaxMode",
          "dividendTaxRate",
          "dividendTax",
          "bondDividendTaxMode",
          "bondDividendTaxRate",
          "bondDividendTax",
          "localIncomeTaxRate",
          "estimateTaxes",
          "withholding",
          "wealthTaxMode",
          "wealthTaxRate",
          "wealthTaxMetric",
          "wealthTax",
          "tcjaReversion",
          "bbbSaltReversion",
          "bbbSeniorReversion",
          "estate",
        ];
        const taxStrategy: Record<string, unknown> = {};
        for (const field of TAX_FIELDS) {
          if (field in variables) taxStrategy[field] = variables[field];
        }

        return json({
          plan: { id: plan.id, name: plan.name },
          taxStrategy,
        });
      } catch (err) {
        return errorResult(`get_plan_tax_strategy failed: ${(err as Error).message}`);
      }
    }
  );

  // ── update_plan_assumption ───────────────────────────────────────────────────
  server.registerTool(
    "update_plan_assumption",
    {
      title: "Update Plan Assumption",
      description:
        "Change one top-level key in a plan's variables (inflation, returns, and so on). Without confirm_id it only " +
        "previews. ProjectionLab's restorePlans replaces every plan at once, so applying backs up first and refuses " +
        "if any plan changed since the preview. Nested values must be passed whole. Needs \"Allow edits\" on.",
      inputSchema: {
        plan_name: z.string().describe("Plan name or partial name to match"),
        assumption_key: z.string().describe("The plan.variables key to update (must already exist)"),
        new_value: z.unknown().describe("New value for the assumption"),
        confirm_id: CONFIRM_ID,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ plan_name, assumption_key, new_value, confirm_id }) => {
      logger.info("update_plan_assumption called", { assumption_key, mode: confirm_id ? "apply" : "preview" });
      try {
        assertConnected(bridge);
        session.clear();
        await refreshExport(bridge, session, apiKey);

        const matches = session.findPlans(plan_name);
        if (matches.length === 0) {
          return errorResult(`No plan found matching "${plan_name}". Use list_plans to see all available plans.`);
        }
        if (matches.length > 1) {
          return json({
            message: `Multiple plans match "${plan_name}". Please specify more precisely before updating.`,
            matches: matches.map((p) => ({ id: p.id, name: p.name })),
          });
        }

        const plan = matches[0];
        // Assumptions live under plan.variables (there is no plan.assumptions).
        const variables = (plan.variables as Record<string, unknown> | undefined) ?? {};
        if (!(assumption_key in variables)) {
          return errorResult(
            `Assumption key "${assumption_key}" does not exist in plan "${plan.name}". ` +
              `Available keys: ${Object.keys(variables).join(", ")}`
          );
        }

        const before = variables[assumption_key];
        const allPlans = session.getPlans();
        // The id covers every plan, because restorePlans overwrites all of them.
        const id = confirmIdFor("plan", { planId: plan.id, assumption_key, before, new_value, plans: fingerprint(allPlans) });
        const change = { plan: { id: plan.id, name: plan.name }, assumption_key, before, after: new_value };

        if (!confirm_id && options.requireConfirm) {
          return json({ preview: true, ...change, confirm_id: id, editsAllowed: bridge.editsAllowed(), next: PREVIEW_NEXT_STEP });
        }
        if (confirm_id && confirm_id !== id) return errorResult(STALE_CONFIRM);

        const snapshot = saveSnapshot(session.raw, "update_plan_assumption");
        const updatedPlans: Plan[] = allPlans.map((p) =>
          p.id === plan.id ? { ...p, variables: { ...variables, [assumption_key]: new_value } } : p
        );
        await bridge.execute("restorePlans", [updatedPlans, { key: apiKey }]);

        // Verify against a fresh export, same as balance writes.
        session.clear();
        await refreshExport(bridge, session, apiKey);
        const after = (session.getPlans().find((p) => p.id === plan.id)?.variables as Record<string, unknown> | undefined)?.[assumption_key];
        if (JSON.stringify(after) !== JSON.stringify(new_value)) {
          return errorResult(
            `restorePlans resolved but "${assumption_key}" reads back as ${JSON.stringify(after)} ` +
              `instead of ${JSON.stringify(new_value)}. The write did not take effect. Snapshot: ${snapshot}`
          );
        }
        logger.info("update_plan_assumption succeeded", { planId: plan.id, assumption_key });
        return json({ success: true, verified: true, ...change, snapshot, undo: `rollback with snapshot "${snapshot}" and scope "plans".` });
      } catch (err) {
        return errorResult(`update_plan_assumption failed: ${(err as Error).message}`);
      }
    }
  );

  // ── update_account_balances ──────────────────────────────────────────────────
  server.registerTool(
    "update_account_balances",
    {
      title: "Update Account Balances (batch)",
      description:
        "Change several account values in one batch, for example figures you read from statements or from another " +
        "MCP server. Every name must resolve to exactly one account before anything is written. Without confirm_id " +
        "it only previews. For YNAB, prefer preview_ynab_sync, which reads YNAB itself through a saved mapping.",
      inputSchema: {
        updates: z
          .array(
            z.object({
              account_name: z.string().describe("ProjectionLab account name (partial match)"),
              new_balance: z.number().describe("New current value"),
            })
          )
          .min(1)
          .max(100)
          .describe("Account name and new value pairs"),
        confirm_id: CONFIRM_ID,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ updates, confirm_id }) => {
      logger.info("update_account_balances called", { count: updates.length, mode: confirm_id ? "apply" : "preview" });
      try {
        assertConnected(bridge);
        session.clear();
        await refreshExport(bridge, session, apiKey);

        const resolved: Array<{ account: Account; newValue: number }> = [];
        const errors: string[] = [];
        for (const u of updates) {
          const matches = session.findAccounts(u.account_name);
          if (matches.length === 0) errors.push(`No account matches "${u.account_name}"`);
          else if (matches.length > 1) errors.push(`"${u.account_name}" is ambiguous: matches ${matches.map((a) => a.name).join(", ")}`);
          else resolved.push({ account: matches[0], newValue: u.new_balance });
        }
        const ids = resolved.map((r) => r.account.id);
        if (new Set(ids).size !== ids.length) errors.push("Two updates resolve to the same account.");
        if (errors.length > 0) return json({ success: false, message: "Nothing was written.", errors });

        return await previewOrApplyBalances(bridge, session, apiKey, options, "update_account_balances", balanceRows(resolved), confirm_id);
      } catch (err) {
        return errorResult(`update_account_balances failed: ${(err as Error).message}`);
      }
    }
  );

  // ── list_snapshots ───────────────────────────────────────────────────────────
  server.registerTool(
    "list_snapshots",
    {
      title: "List Snapshots",
      description: "List the local backups taken before each write, newest first. Use a name with rollback.",
      inputSchema: { limit: z.number().int().min(1).max(50).optional().describe("How many to list (default 10)") },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit }) => json({ snapshots: listSnapshots().slice(0, limit ?? 10) })
  );

  // ── rollback ─────────────────────────────────────────────────────────────────
  server.registerTool(
    "rollback",
    {
      title: "Roll Back to a Snapshot",
      description:
        "Restore account values and/or plans from a snapshot taken before an earlier write. Without confirm_id it " +
        "previews which accounts and plans would change. Applying takes a fresh snapshot first, so a rollback can " +
        "itself be undone. Plans are restored whole: plans created after the snapshot would be removed, and the " +
        "preview lists them. Needs \"Allow edits\" on.",
      inputSchema: {
        snapshot: z.string().describe("Snapshot name from list_snapshots"),
        scope: z.enum(["accounts", "plans", "both"]).default("accounts").describe("What to restore (default accounts)"),
        confirm_id: CONFIRM_ID,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ snapshot, scope, confirm_id }) => {
      logger.info("rollback called", { scope, mode: confirm_id ? "apply" : "preview" });
      try {
        assertConnected(bridge);
        const target = normalizeExport(loadSnapshot(snapshot));
        session.clear();
        await refreshExport(bridge, session, apiKey);

        const doAccounts = scope !== "plans";
        const doPlans = scope !== "accounts";
        const current = new Map(session.getAccounts().map((a) => [a.id, a]));

        const rows = doAccounts
          ? balanceRows(
              target.accounts
                .filter((a) => current.has(a.id))
                .map((a) => ({ account: current.get(a.id)!, newValue: resolveCurrentValue(a) }))
            ).filter((r) => Math.abs(r.change) > 0.005)
          : [];
        const notInSnapshot = doAccounts
          ? session.getAccounts().filter((a) => !target.accounts.some((t) => t.id === a.id)).map((a) => a.name)
          : [];

        const currentPlans = session.getPlans();
        const planChanges = doPlans
          ? {
              restored: target.plans
                .filter((p) => fingerprint(p) !== fingerprint(currentPlans.find((c) => c.id === p.id)))
                .map((p) => p.name),
              removed: currentPlans.filter((c) => !target.plans.some((p) => p.id === c.id)).map((c) => c.name),
            }
          : { restored: [], removed: [] };

        const planned = {
          snapshot,
          scope,
          accounts: rows.map((r) => [r.id, r.field, r.before, r.after]),
          plans: doPlans ? fingerprint(currentPlans) : null,
        };
        const id = confirmIdFor("rollback", planned);
        const nothing = rows.length === 0 && planChanges.restored.length === 0 && planChanges.removed.length === 0;
        if (nothing) return json({ preview: !confirm_id, message: "Current state already matches the snapshot for this scope." });

        const summary = { snapshot, scope, accountChanges: rows, accountsNotInSnapshot: notInSnapshot, plans: planChanges };
        if (!confirm_id && options.requireConfirm) {
          return json({ preview: true, ...summary, confirm_id: id, editsAllowed: bridge.editsAllowed(), next: PREVIEW_NEXT_STEP });
        }
        if (confirm_id && confirm_id !== id) return errorResult(STALE_CONFIRM);

        const before = saveSnapshot(session.raw, "before_rollback");
        let planError: string | undefined;
        if (doPlans && (planChanges.restored.length || planChanges.removed.length)) {
          try {
            await bridge.execute("restorePlans", [target.plans, { key: apiKey }]);
          } catch (err) {
            planError = (err as Error).message;
          }
        }
        const results = rows.length ? await writeBalances(bridge, session, apiKey, rows) : [];
        return json({
          success: !planError && results.every((r) => r.status === "success"),
          ...summary,
          results,
          planError,
          snapshotBeforeRollback: before,
        });
      } catch (err) {
        return errorResult(`rollback failed: ${(err as Error).message}`);
      }
    }
  );

  registerYnabTools(server, bridge, session, apiKey, options, {
    refreshExport,
    assertConnected,
    previewOrApplyBalances,
    json,
    errorResult,
  });

  // ── get_household ────────────────────────────────────────────────────────────
  server.registerTool(
    "get_household",
    {
      title: "Get Household",
      description:
        "Get the household in Current Finances: people (name, birth year/month, life expectancy), partner status, and location. V5 export only carries children/parents once they are added in ProjectionLab's Household view. Avatar cosmetics are omitted.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      logger.info("get_household called");
      try {
        assertConnected(bridge);
        const data = await requireExport(bridge, session, apiKey);
        return json({ household: data.household, exportFormat: data.format });
      } catch (err) {
        return errorResult(`get_household failed: ${(err as Error).message}`);
      }
    }
  );

  // ── get_account_history ──────────────────────────────────────────────────────
  server.registerTool(
    "get_account_history",
    {
      title: "Get Account History",
      description:
        "Get dated balance history for one account (partial name match) or, with no name, a summary (point count and first/last dates) per account. History is new in ProjectionLab V5; every current-value edit records a point automatically.",
      inputSchema: {
        account_name: z.string().optional().describe("Account name or partial name; omit for a per-account summary"),
        since: z.string().optional().describe("Only points on/after this ISO date (YYYY-MM-DD)"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ account_name, since }) => {
      logger.info("get_account_history called", { account_name, since });
      try {
        assertConnected(bridge);
        const data = await requireExport(bridge, session, apiKey);
        const keep = (pt: { date: string }) => !since || pt.date >= since;

        if (!account_name) {
          return json({
            exportFormat: data.format,
            accounts: data.accounts.map((a) => {
              const pts = (data.accountHistory[a.id] ?? []).filter(keep);
              return {
                id: a.id,
                name: a.name,
                points: pts.length,
                first: pts[0]?.date,
                last: pts[pts.length - 1]?.date,
              };
            }),
          });
        }

        const matches = session.findAccounts(account_name);
        if (matches.length === 0) {
          return errorResult(`No account found matching "${account_name}". Use list_accounts to see all available accounts.`);
        }
        if (matches.length > 1) {
          return json({
            message: `Multiple accounts match "${account_name}". Please specify more precisely.`,
            matches: matches.map(accountSummary),
          });
        }
        const account = matches[0];
        return json({
          account: { id: account.id, name: account.name },
          history: (data.accountHistory[account.id] ?? flattenHistory(undefined)).filter(keep),
        });
      } catch (err) {
        return errorResult(`get_account_history failed: ${(err as Error).message}`);
      }
    }
  );

  // ── describe_plugin_api ──────────────────────────────────────────────────────
  server.registerTool(
    "describe_plugin_api",
    {
      title: "Describe Plugin API",
      description:
        "Introspect the live window.projectionlabPluginAPI: method names, arity, and the API version. Use after a ProjectionLab release to see what changed. Pass include_source to also return each method's (minified) source, which is how V5's write signatures were discovered.",
      inputSchema: {
        include_source: z.boolean().optional().describe("Include each method's source text (default false)"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ include_source }) => {
      logger.info("describe_plugin_api called", { include_source });
      try {
        assertConnected(bridge);
        const raw = (await bridge.execute("__introspect", [])) as {
          apiVersion: unknown;
          methods: Array<{ name: string; type: string; arity: number | null; source: string | null; value: unknown }>;
        };
        return json({
          apiVersion: raw.apiVersion,
          methods: raw.methods.map((m) => ({
            name: m.name,
            type: m.type,
            arity: m.arity,
            value: m.value ?? undefined,
            source: include_source ? m.source : undefined,
          })),
        });
      } catch (err) {
        return errorResult(`describe_plugin_api failed: ${(err as Error).message}`);
      }
    }
  );
}
