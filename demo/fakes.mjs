// Invented data and stand-ins for ProjectionLab and YNAB, shared by the tests and the demo.

/** Stands in for BridgeServer + extension + ProjectionLab tab. */
export class FakeBridge {
  constructor(raw, apiKey) {
    this.raw = raw;
    this.apiKey = apiKey;
    this.calls = [];
    this.dropWrites = false;
    this.allowEdits = true;
  }
  isConnected() { return true; }
  getListenError() { return null; }
  editsAllowed() { return this.allowEdits; }
  getStatus() { return { connected: true, allowEdits: this.allowEdits }; }
  async execute(method, args) {
    this.calls.push(method);
    const docs = this.raw.documents;
    if (method === "exportData") return structuredClone(this.raw);
    if (method === "validateApiKey") return args[0].key === this.apiKey;
    if (!this.allowEdits) throw new Error('Edits are turned off in the companion extension.');
    if (method === "updateAccountValues") {
      const { accountId, values, key } = args[0];
      if (key !== this.apiKey) throw new Error("bad key");
      if (!this.dropWrites) Object.assign(docs.currentFinances.accounts[accountId], values);
      return null;
    }
    if (method === "restorePlans") {
      docs.plans = structuredClone(args[0]);
      return null;
    }
    throw new Error(`unexpected ${method}`);
  }
}

const account = (id, type, name, amount, kind = "account") => [
  id,
  { id, kind, type, name, order: 0, [kind === "real-asset" ? "value" : "balance"]: amount },
];

export function demoExport() {
  return {
    schema: 1,
    exportedAt: 4102444800000, // 2100-01-01
    documents: {
      currentFinances: {
        accounts: Object.fromEntries([
          account("checking", "checking", "Everyday Checking", 3200),
          account("rainy", "savings", "Rainy Day Fund", 15000),
          account("brokerage", "taxable", "Index Fund Brokerage", 42000),
          account("retire", "401k", "Example 401(k)", 88000),
          account("house", "real-estate", "Imaginary House", 300000, "real-asset"),
          account("card", "credit-card", "Travel Card", 640),
          account("loan", "loan", "Car Loan", 9100),
        ]),
      },
      plans: [],
      settings: {},
      accountHistory: {},
    },
  };
}

const ynab = (id, name, type, dollars) => ({ id, name, type, on_budget: true, balance: dollars * 1000, closed: false, deleted: false });

export function demoYnabAccounts() {
  return [
    ynab("y-checking", "Everyday Checking", "checking", 2875.4),
    ynab("y-rainy", "Rainy Day Fund", "savings", 12500),
    ynab("y-vacation", "Vacation Savings", "savings", 3150),
    ynab("y-brokerage", "Index Brokerage", "otherAsset", 43310.25),
    ynab("y-card", "Travel Card", "creditCard", -512.86),
    ynab("y-loan", "Car Loan", "autoLoan", -8840),
    ynab("y-cash", "Wallet Cash", "cash", 60),
  ];
}

export function fakeYnab({ token, budgets, accounts }) {
  return async (url, init) => {
    const reply = (status, data) => new Response(JSON.stringify({ data }), { status });
    if (init.headers.Authorization !== `Bearer ${token}`) return reply(401);
    const { pathname } = new URL(url);
    if (pathname === "/v1/budgets") return reply(200, { budgets });
    if (/^\/v1\/budgets\/[^/]+\/accounts$/.test(pathname)) return reply(200, { accounts: accounts() });
    return reply(404);
  };
}
