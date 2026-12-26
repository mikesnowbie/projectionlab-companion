import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Bridge } from "./types.js";
import type { Session } from "./session.js";
import type { Account, NormalizedExport } from "./types.js";
import type { BalanceRow, ToolOptions } from "./tools.js";
import { balanceRows } from "./tools.js";
import { logger } from "./logger.js";
import { requireSecret } from "./secrets.js";
import { resolveCurrentValue } from "./normalize.js";
import {
  listAccounts,
  listBudgets,
  loadMapping,
  mappingPath,
  mappingProblems,
  resolveBudgetId,
  saveMapping,
  suggestMapping,
  syncTargets,
  type Fetch,
  type MappingEntry,
  type YnabAccount,
} from "./ynab.js";

type Result = { [x: string]: unknown; content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

export interface YnabToolHelpers {
  refreshExport(bridge: Bridge, session: Session, apiKey: string): Promise<NormalizedExport>;
  assertConnected(bridge: Bridge): void;
  previewOrApplyBalances(
    bridge: Bridge,
    session: Session,
    apiKey: string,
    options: ToolOptions,
    operation: string,
    rows: BalanceRow[],
    confirmId: string | undefined,
    extra?: Record<string, unknown>
  ): Promise<Result>;
  json(value: unknown): Result;
  errorResult(message: string): Result;
}

export interface YnabToolOptions {
  /** Test hooks: replace the network and the token lookup. */
  ynabFetch?: Fetch;
  ynabToken?: () => string;
}

export function plSummary(a: Account) {
  return { id: a.id, name: a.name, type: a.type, category: a._category, currentValue: resolveCurrentValue(a) };
}

export function registerYnabTools(
  server: McpServer,
  bridge: Bridge,
  session: Session,
  apiKey: string,
  options: ToolOptions & YnabToolOptions,
  h: YnabToolHelpers
) {
  const token = () => (options.ynabToken ?? (() => requireSecret("ynab")))();
  const fetchImpl = options.ynabFetch ?? fetch;
  const budgetFor = (explicit?: string) =>
    resolveBudgetId(token(), explicit ?? loadMapping()?.budgetId ?? process.env.YNAB_BUDGET_ID ?? "last-used", fetchImpl);

  async function freshPlAccounts(): Promise<Account[]> {
    h.assertConnected(bridge);
    session.clear();
    return (await h.refreshExport(bridge, session, apiKey)).accounts;
  }

  // ── ynab_list_accounts ───────────────────────────────────────────────────────
  server.registerTool(
    "ynab_list_accounts",
    {
      title: "List YNAB Accounts",
      description:
        "Read open accounts and their current balances from YNAB (read-only). With no budget_id it uses the budget " +
        "in the saved mapping, else the most recently changed budget, and also lists the budgets you can choose from.",
      inputSchema: { budget_id: z.string().optional().describe("YNAB budget id (default: mapping's, else the most recently changed)") },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ budget_id }) => {
      logger.info("ynab_list_accounts called");
      try {
        const t = token();
        const budgetId = await budgetFor(budget_id);
        const [accounts, budgets] = await Promise.all([listAccounts(t, budgetId, fetchImpl), budget_id ? Promise.resolve(undefined) : listBudgets(t, fetchImpl)]);
        return h.json({ budgetId, budgets, accounts });
      } catch (err) {
        return h.errorResult(`ynab_list_accounts failed: ${(err as Error).message}`);
      }
    }
  );

  // ── suggest_ynab_mapping ─────────────────────────────────────────────────────
  server.registerTool(
    "suggest_ynab_mapping",
    {
      title: "Suggest YNAB Mapping",
      description:
        "Propose which YNAB account feeds which ProjectionLab account, by name similarity. Saves nothing: show the " +
        "proposals to the user, let them correct them, then call set_ynab_mapping with what they approve.",
      inputSchema: { budget_id: z.string().optional().describe("YNAB budget id (default: mapping's, else the most recently changed)") },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ budget_id }) => {
      logger.info("suggest_ynab_mapping called");
      try {
        const budgetId = await budgetFor(budget_id);
        const ynab = await listAccounts(token(), budgetId, fetchImpl);
        const pl = await freshPlAccounts();
        const suggestions = suggestMapping(ynab, pl);
        const used = new Set(suggestions.map((s) => s.ynabAccountId));
        return h.json({
          budgetId,
          suggestions,
          ynabWithoutSuggestion: ynab.filter((a) => !used.has(a.id)).map((a) => ({ id: a.id, name: a.name, type: a.type })),
          projectionlabAccounts: pl.map(plSummary),
          next: "Nothing was saved. Confirm or correct these pairs with the user, then call set_ynab_mapping.",
        });
      } catch (err) {
        return h.errorResult(`suggest_ynab_mapping failed: ${(err as Error).message}`);
      }
    }
  );

  // ── set_ynab_mapping ─────────────────────────────────────────────────────────
  server.registerTool(
    "set_ynab_mapping",
    {
      title: "Save YNAB Mapping",
      description:
        "Save which YNAB accounts feed which ProjectionLab accounts, by id (so renames never break it). Several YNAB " +
        "accounts may feed one ProjectionLab account; their balances are added. Writes only a local file, never " +
        "ProjectionLab. Replaces the saved mapping unless merge is true.",
      inputSchema: {
        entries: z
          .array(z.object({ ynab_account_id: z.string(), projectionlab_account_id: z.string() }))
          .min(1)
          .max(200),
        budget_id: z.string().optional().describe("YNAB budget id (default: mapping's, else the most recently changed)"),
        merge: z.boolean().optional().describe("Add to the saved mapping instead of replacing it"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ entries, budget_id, merge }) => {
      logger.info("set_ynab_mapping called", { count: entries.length, merge: merge === true });
      try {
        const budgetId = await budgetFor(budget_id);
        const ynab = await listAccounts(token(), budgetId, fetchImpl);
        const pl = await freshPlAccounts();
        const yById = new Map(ynab.map((a) => [a.id, a]));
        const pById = new Map(pl.map((a) => [a.id, a]));
        const incoming: MappingEntry[] = entries.map((e) => ({
          ynabAccountId: e.ynab_account_id,
          ynabName: yById.get(e.ynab_account_id)?.name,
          projectionlabAccountId: e.projectionlab_account_id,
          projectionlabName: pById.get(e.projectionlab_account_id)?.name,
        }));
        const existing = merge ? loadMapping()?.entries ?? [] : [];
        const combined = [...existing.filter((e) => !incoming.some((i) => i.ynabAccountId === e.ynabAccountId)), ...incoming];
        const problems = mappingProblems(combined, ynab, pl);
        if (problems.length) return h.json({ saved: false, problems });
        saveMapping({ version: 1, budgetId, entries: combined });
        return h.json({ saved: true, file: mappingPath(), budgetId, entries: combined });
      } catch (err) {
        return h.errorResult(`set_ynab_mapping failed: ${(err as Error).message}`);
      }
    }
  );

  // ── get_ynab_mapping ─────────────────────────────────────────────────────────
  server.registerTool(
    "get_ynab_mapping",
    {
      title: "Show YNAB Mapping",
      description: "Show the saved YNAB to ProjectionLab mapping. Reads only the local file.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const mapping = loadMapping();
        return h.json(mapping ? { file: mappingPath(), ...mapping } : { file: mappingPath(), mapping: null, next: "Run suggest_ynab_mapping to start one." });
      } catch (err) {
        return h.errorResult(`get_ynab_mapping failed: ${(err as Error).message}`);
      }
    }
  );

  // ── sync_ynab_balances ───────────────────────────────────────────────────────
  server.registerTool(
    "sync_ynab_balances",
    {
      title: "Sync Balances from YNAB",
      description:
        "Read current balances from YNAB for every mapped account and bring the matching ProjectionLab accounts up to " +
        "date. Without confirm_id it previews each account's before, after, and change, plus YNAB accounts that are " +
        "not mapped. With the confirm_id it backs up, writes, and verifies. If YNAB or ProjectionLab changed since " +
        "the preview, it refuses and asks for a new preview. Needs \"Allow edits\" on in the companion extension.",
      inputSchema: {
        confirm_id: z.string().optional().describe("Omit to preview. To apply, pass the confirm_id from the preview after the user approves it."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ confirm_id }) => {
      logger.info("sync_ynab_balances called", { mode: confirm_id ? "apply" : "preview" });
      try {
        const mapping = loadMapping();
        if (!mapping || mapping.entries.length === 0) {
          return h.errorResult("No YNAB mapping is saved yet. Run suggest_ynab_mapping, then set_ynab_mapping.");
        }
        const ynab: YnabAccount[] = await listAccounts(token(), await budgetFor(mapping.budgetId), fetchImpl);
        const pl = await freshPlAccounts();
        const problems = mappingProblems(mapping.entries, ynab, pl);
        if (problems.length) return h.json({ success: false, message: "Fix the mapping first. Nothing was written.", problems });

        const targets = syncTargets(mapping, ynab, pl);
        const rows = balanceRows(targets.map((t) => ({ account: t.account, newValue: t.newValue })));
        const mapped = new Set(mapping.entries.map((e) => e.ynabAccountId));
        const extra = {
          ynabBudgetId: mapping.budgetId,
          sources: targets.map((t) => ({ projectionlabAccount: t.account.name, ynab: t.sources, note: t.note })),
          unmappedYnabAccounts: ynab.filter((a) => !mapped.has(a.id)).map((a) => a.name),
        };
        return await h.previewOrApplyBalances(bridge, session, apiKey, options, "sync_ynab_balances", rows, confirm_id, extra);
      } catch (err) {
        return h.errorResult(`sync_ynab_balances failed: ${(err as Error).message}`);
      }
    }
  );
}
