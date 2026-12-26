import { ServiceClient } from "./service-client.js";

/**
 * Kept so existing scripts work unchanged: `new BridgeServer(port, apiKey)`,
 * then isConnected() and execute(). It used to listen on the port itself; now
 * it connects through the shared background service, so the arguments are
 * ignored. New code should use ServiceClient.
 */
export class BridgeServer extends ServiceClient {
  constructor(_port?: number, _apiKey?: string) {
    super();
  }
}
