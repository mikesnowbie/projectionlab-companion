// Plugin API methods the companion will run, and the requests its own popup and
// mapping page may send to the server. Keep identical to READ_METHODS,
// WRITE_METHODS, and REQUEST_OPS in src/protocol.ts (a test checks).
export const PROTOCOL_VERSION = 1;
export const REQUIRED_API_VERSION = 2;
// Must match DEFAULT_PORT in src/settings.ts.
export const DEFAULT_PORT = 31741;
export const READ_METHODS = ["exportData", "getAccounts", "validateApiKey", "__introspect"];
export const WRITE_METHODS = ["updateAccountValues", "restorePlans"];
export const REQUEST_OPS = ["ynab.load", "ynab.save", "ynab.preview", "ynab.apply"];
