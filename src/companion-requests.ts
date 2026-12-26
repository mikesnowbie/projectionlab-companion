import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandler } from "./extension-bridge.js";
import type { Bridge } from "./types.js";
import { Session } from "./session.js";
import { assertConnected, refreshExport, registerTools } from "./tools.js";
import { plSummary, type YnabToolOptions } from "./ynab-tools.js";
import { requireSecret } from "./secrets.js";
import { STALE_CONFIRM } from "./confirm.js";
import { logger } from "./logger.js";
import { listAccounts, listBudgets, loadMapping, newestBudget, suggestMapping } from "./ynab.js";

/**
 * Answers the extension's popup and mapping page, so YNAB sync works with no
 * AI in the middle. Saving and syncing run the same tool handlers the MCP
 * server uses, with the same preview, stale check, snapshot, and
 * verification, so there is one write path to trust.
 */
type Handler = (args: Record<string, unknown>) => Promise<{
  isError?: boolean;
  content: { text: string }[];
  structuredContent?: Record<string, unknown>;
}>;

const ID = /^[\w:.-]{1,128}$/;
const MAX_ENTRIES = 200;

function idParam(value: unknown, what: string): string {
  if (typeof value !== "string" || !ID.test(value)) throw new Error(`Bad ${what}.`);
  return value;
}

export function createRequestHandler(bridge: Bridge, apiKey: string, options: YnabToolOptions = {}): RequestHandler {
  const session = new Session();
  const tools: Record<string, Handler> = {};
  const recorder = { registerTool: (name: string, _config: unknown, handler: Handler) => void (tools[name] = handler) };
  registerTools(recorder as unknown as McpServer, bridge, session, apiKey, { requireConfirm: true, ...options });

  const token = options.ynabToken ?? (() => requireSecret("ynab"));
  const fetchImpl = options.ynabFetch ?? fetch;

  async function runTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const r = await tools[name](args);
    if (r.isError) {
      // Tool errors are written for an assistant; drop the prefix for a person.
      const message = r.content.map((c) => c.text).join("\n").replace(/^ERROR: (\w+ failed: )?/, "");
      throw new Error(message === STALE_CONFIRM ? "YNAB or ProjectionLab changed since this preview. Nothing was written. Preview again." : message);
    }
    return r.structuredContent ?? {};
  }

  async function load(params: Record<string, unknown>) {
    const t = token();
    const mapping = loadMapping();
    const budgets = await listBudgets(t, fetchImpl);
    const wanted =
      params.budgetId === undefined ? mapping?.budgetId ?? process.env.YNAB_BUDGET_ID : idParam(params.budgetId, "budget id");
    const budgetId = (budgets.find((b) => b.id === wanted) ?? newestBudget(budgets)).id;
    const ynabAccounts = await listAccounts(t, budgetId, fetchImpl);
    assertConnected(bridge);
    const { accounts } = await refreshExport(bridge, session, apiKey);
    return {
      budgets: budgets.map(({ id, name }) => ({ id, name })),
      budgetId,
      ynabAccounts,
      projectionlabAccounts: accounts.map(plSummary),
      mapping: mapping && { budgetId: mapping.budgetId === "last-used" ? budgetId : mapping.budgetId, entries: mapping.entries },
      suggestions: suggestMapping(ynabAccounts, accounts).map(({ ynabAccountId, projectionlabAccountId }) => ({
        ynabAccountId,
        projectionlabAccountId,
      })),
    };
  }

  async function save(params: Record<string, unknown>) {
    const budget_id = idParam(params.budgetId, "budget id");
    if (!Array.isArray(params.entries) || params.entries.length > MAX_ENTRIES) throw new Error("Bad mapping.");
    const entries = params.entries.map((e) => ({
      ynab_account_id: idParam(e?.ynabAccountId, "YNAB account id"),
      projectionlab_account_id: idParam(e?.projectionlabAccountId, "ProjectionLab account id"),
    }));
    const { saved, problems } = await runTool("set_ynab_mapping", { budget_id, entries });
    return { saved, problems };
  }

  async function sync(confirmId?: string) {
    if (!loadMapping()?.entries.length) return { needsMapping: true };
    return runTool("sync_ynab_balances", confirmId ? { confirm_id: confirmId } : {});
  }

  const run: RequestHandler = async (op, params) => {
    logger.info("Extension request", { op });
    switch (op) {
      case "ynab.load":
        return load(params);
      case "ynab.save":
        return save(params);
      case "ynab.preview":
        return sync();
      case "ynab.apply":
        // Checked here because a missing id would otherwise mean "preview".
        return sync(idParam(params.confirmId, "confirmation"));
    }
  };

  // One at a time: requests share a session, and a sync must not have its
  // export swapped out underneath it by a second click.
  let queue: Promise<unknown> = Promise.resolve();
  return (op, params) => {
    const result = queue.then(() => run(op, params)).catch((err) => {
      throw new Error(String((err as Error).message ?? err).split(apiKey).join("[REDACTED]"));
    });
    queue = result.catch(() => undefined);
    return result;
  };
}
