export interface PluginKeyParam {
  key: string;
}

export type AccountCategory = "savings" | "investment" | "debt" | "asset";

export interface Account {
  id: string;
  name: string;
  type?: string;
  /** "account", "real-asset", or "debt": the kind of Current Finances entry. */
  kind?: string;
  /** "me" | "spouse" | "joint". */
  owner?: string;
  /** Display order within Current Finances. */
  order?: number;
  balance?: number;
  value?: number;
  _category?: AccountCategory;
  [key: string]: unknown;
}

export interface Plan {
  id: string;
  name: string;
  [key: string]: unknown;
}

export interface HouseholdPerson {
  id?: string;
  name?: string;
  birthYear?: number;
  birthMonth?: number;
  lifeExpectancy?: number;
  [key: string]: unknown;
}

export interface Household {
  partnerStatus?: string;
  people: { me?: HouseholdPerson; spouse?: HouseholdPerson; [key: string]: HouseholdPerson | undefined };
  location?: Record<string, unknown>;
}

export interface HistoryPoint {
  date: string;
  balance: number;
}

/**
 * What exportData() returns in ProjectionLab 5:
 *   { schema, exportedAt, documents: { currentFinances, plans[], settings, accountHistory } }
 *
 * Only `normalizeExport()` (normalize.ts) is allowed to look at this shape;
 * everything else works on NormalizedExport.
 */
export type RawExport = Record<string, unknown>;

export interface NormalizedExport {
  format: "v5-documents";
  /** Export schema number. */
  schema?: number;
  /** Epoch ms the export was produced. */
  exportedAt?: number;
  accounts: Account[];
  plans: Plan[];
  household: Household;
  /** Per-account balance history, keyed by account id . */
  accountHistory: Record<string, HistoryPoint[]>;
  settings: Record<string, unknown>;
}

export interface BridgeCommand {
  id: string;
  command: string;
  args: unknown[];
}

export interface BridgeMessage {
  id: string;
  result?: unknown;
  error?: string;
}

export interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

export interface ConnectionStatus {
  connected: boolean;
  connectedAt?: Date;
  remoteAddress?: string;
}

/** What the tools need from the link to ProjectionLab, whoever provides it. */
export interface Bridge {
  isConnected(): boolean;
  /** Non-null when the link cannot come up without the user's help. */
  getListenError(): Error | null;
  editsAllowed(): boolean;
  getStatus(): ConnectionStatus & { allowEdits: boolean };
  execute(command: string, args?: unknown[]): Promise<unknown>;
  /** Wait briefly for the link to settle after startup. */
  settle?(): Promise<void>;
  /** Run a whole change while no other app can write. */
  exclusive?<T>(work: () => Promise<T>): Promise<T>;
}
