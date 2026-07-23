import { type ChildProcess, spawn } from 'node:child_process';

const GRACEFUL_REQUEST_TIMEOUT_MS = 750;
const GRACEFUL_EXIT_TIMEOUT_MS = 250;
const TERMINATE_TIMEOUT_MS = 750;
const KILL_TIMEOUT_MS = 250;
const POLL_INTERVAL_MS = 25;

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isPosixProcessGroupAlive(processId: number): boolean {
  try {
    process.kill(-processId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function isProcessTreeAlive(childProcess: ChildProcess, processId: number | undefined): boolean {
  if (processId && process.platform !== 'win32') {
    return isPosixProcessGroupAlive(processId);
  }

  return childProcess.exitCode === null && childProcess.signalCode === null;
}

async function waitForProcessTreeExit(
  childProcess: ChildProcess,
  processId: number | undefined,
  timeoutMilliseconds: number
): Promise<boolean> {
  const deadline = Date.now() + timeoutMilliseconds;

  while (isProcessTreeAlive(childProcess, processId)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(POLL_INTERVAL_MS);
  }

  return true;
}

async function runWindowsTaskkill(processId: number, force: boolean): Promise<void> {
  const args = ['/pid', String(processId), '/t'];
  if (force) {
    args.push('/f');
  }

  await new Promise<void>((resolve) => {
    const taskkill = spawn('taskkill', args, {
      stdio: 'ignore',
      windowsHide: true,
    });
    taskkill.once('error', () => resolve());
    taskkill.once('exit', () => resolve());
  });
}

async function signalProcessTree(
  childProcess: ChildProcess,
  processId: number | undefined,
  signal: NodeJS.Signals
): Promise<void> {
  if (!processId) {
    childProcess.kill(signal);
    return;
  }

  if (process.platform === 'win32') {
    await runWindowsTaskkill(processId, signal === 'SIGKILL');
    return;
  }

  try {
    process.kill(-processId, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw error;
    }
  }
}

async function runGracefulShutdown(shutdown: () => Promise<void>): Promise<void> {
  await Promise.race([shutdown(), delay(GRACEFUL_REQUEST_TIMEOUT_MS)]);
}

/**
 * Stops a spawned language server and every descendant created by command
 * wrappers such as npx, pnpm, or uv.
 */
export async function terminateProcessTree(
  childProcess: ChildProcess,
  gracefulShutdown: () => Promise<void>
): Promise<void> {
  const processId = childProcess.pid;

  try {
    await runGracefulShutdown(gracefulShutdown);
  } catch {
    // A server that does not implement LSP shutdown still needs forced cleanup.
  } finally {
    childProcess.stdin?.end();
  }

  if (processId && process.platform === 'win32') {
    await runWindowsTaskkill(processId, false);
  }

  if (await waitForProcessTreeExit(childProcess, processId, GRACEFUL_EXIT_TIMEOUT_MS)) {
    return;
  }

  await signalProcessTree(childProcess, processId, 'SIGTERM');
  if (await waitForProcessTreeExit(childProcess, processId, TERMINATE_TIMEOUT_MS)) {
    return;
  }

  await signalProcessTree(childProcess, processId, 'SIGKILL');
  await waitForProcessTreeExit(childProcess, processId, KILL_TIMEOUT_MS);
}
