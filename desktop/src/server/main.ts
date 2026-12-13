import { configFromEnv, startServer, type RunningServer } from "./index.js";

// The program the container runs: start the server from the environment, stop cleanly when asked.
let running: RunningServer | null = null;
const quit = () => {
  const stop = running?.stop() ?? Promise.resolve();
  void stop.finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
};
process.on("SIGTERM", quit);
process.on("SIGINT", quit);
try {
  running = await startServer(configFromEnv());
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
