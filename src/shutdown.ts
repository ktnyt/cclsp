import { logger } from './logger.js';

/** Anything holding resources that must be released before exit. */
export interface Disposable {
  dispose(): void;
}

/**
 * The parts of `process` this module touches, named structurally so tests can
 * pass a fake.
 */
export interface ShutdownProcess {
  on(event: string, listener: () => void): unknown;
  stdin: { on(event: string, listener: () => void): unknown };
  exit(code?: number): unknown;
}

/** Signals that mean "stop now". */
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * stdin reaching EOF means the MCP client has gone away and nothing further can
 * arrive.
 */
const STDIN_CLOSED = ['end', 'close'] as const;

/**
 * Exit cleanly when the MCP client disconnects or we are signalled, releasing
 * the LSP servers we spawned.
 *
 * The stdio half matters as much as the signals. An MCP client that exits
 * simply closes its end of the pipe, often without signalling us, and
 * `StdioServerTransport` subscribes only to stdin's `data` and `error` events —
 * never `end` or `close` — so `Server.onclose` does not fire on EOF. Without
 * this, cclsp keeps running after its client is gone, and every LSP server it
 * spawned stays resident with it. Long-lived language servers are not cheap
 * (pylsp holds a few hundred MB), so across repeated client invocations the
 * orphans accumulate until the machine is under real memory pressure.
 *
 * Returns the shutdown function, so a caller can trigger the same path itself.
 */
export function installShutdownHandlers(
  client: Disposable,
  proc: ShutdownProcess = process
): (code?: number) => void {
  let shuttingDown = false;

  const shutdown = (code = 0): void => {
    // Signals can arrive together, and stdin emits both `end` and `close`.
    if (shuttingDown) return;
    shuttingDown = true;
    // Exiting is the point. `ServerManager.dispose()` kills each child without a
    // guard, and `kill()` can throw (EPERM on a process we no longer own), so a
    // failed disposal must not leave us running — that is the orphan leak this
    // module exists to close.
    try {
      client.dispose();
    } catch (error) {
      logger.error(`Failed to dispose LSP servers during shutdown: ${error}\n`);
    } finally {
      proc.exit(code);
    }
  };

  for (const signal of SIGNALS) {
    proc.on(signal, () => shutdown(0));
  }
  for (const event of STDIN_CLOSED) {
    proc.stdin.on(event, () => shutdown(0));
  }

  return shutdown;
}
