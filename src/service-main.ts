import { logger } from "./logger.js";
import { AlreadyRunning, Service } from "./service.js";

/** The background service's own process. Started by the first app that needs it, or at login. */
const service = new Service();
try {
  await service.start();
} catch (err) {
  if (err instanceof AlreadyRunning) process.exit(0);
  logger.error("The companion service could not start", { error: (err as Error).message });
  process.exit(1);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void service.stop(10_000));
await service.stopped;
process.exit(0);
