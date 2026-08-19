import { describe, expect, it, jest } from 'bun:test';
import { installShutdownHandlers } from './shutdown.js';
import type { ShutdownProcess } from './shutdown.js';

/** A stand-in for `process` that records handlers so tests can fire them. */
function createFakeProcess() {
  const signalHandlers = new Map<string, Array<() => void>>();
  const stdinHandlers = new Map<string, Array<() => void>>();
  const exit = jest.fn();

  const record = (map: Map<string, Array<() => void>>, event: string, listener: () => void) => {
    const existing = map.get(event) ?? [];
    existing.push(listener);
    map.set(event, existing);
  };

  const proc: ShutdownProcess = {
    on(event: string, listener: () => void) {
      record(signalHandlers, event, listener);
      return proc;
    },
    stdin: {
      on(event: string, listener: () => void) {
        record(stdinHandlers, event, listener);
        return proc.stdin;
      },
    },
    exit,
  };

  return {
    proc,
    exit,
    fireSignal: (event: string) => {
      for (const handler of signalHandlers.get(event) ?? []) handler();
    },
    fireStdin: (event: string) => {
      for (const handler of stdinHandlers.get(event) ?? []) handler();
    },
    hasSignal: (event: string) => signalHandlers.has(event),
    hasStdin: (event: string) => stdinHandlers.has(event),
  };
}

describe('installShutdownHandlers', () => {
  it('subscribes to the termination signals', () => {
    const fake = createFakeProcess();
    installShutdownHandlers({ dispose: jest.fn() }, fake.proc);

    expect(fake.hasSignal('SIGINT')).toBe(true);
    expect(fake.hasSignal('SIGTERM')).toBe(true);
    expect(fake.hasSignal('SIGHUP')).toBe(true);
  });

  // The regression: an MCP client that exits closes the pipe without
  // signalling, and StdioServerTransport never surfaces EOF.
  it('disposes and exits when stdin ends', () => {
    const fake = createFakeProcess();
    const dispose = jest.fn();
    installShutdownHandlers({ dispose }, fake.proc);

    expect(fake.hasStdin('end')).toBe(true);
    fake.fireStdin('end');

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fake.exit).toHaveBeenCalledWith(0);
  });

  it('disposes and exits when stdin closes', () => {
    const fake = createFakeProcess();
    const dispose = jest.fn();
    installShutdownHandlers({ dispose }, fake.proc);

    fake.fireStdin('close');

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fake.exit).toHaveBeenCalledWith(0);
  });

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'])('disposes and exits on %s', (signal) => {
    const fake = createFakeProcess();
    const dispose = jest.fn();
    installShutdownHandlers({ dispose }, fake.proc);

    fake.fireSignal(signal);

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fake.exit).toHaveBeenCalledWith(0);
  });

  // stdin emits both 'end' and 'close', and signals can race each other.
  it('disposes once even when several shutdown triggers fire', () => {
    const fake = createFakeProcess();
    const dispose = jest.fn();
    installShutdownHandlers({ dispose }, fake.proc);

    fake.fireStdin('end');
    fake.fireStdin('close');
    fake.fireSignal('SIGTERM');

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fake.exit).toHaveBeenCalledTimes(1);
  });

  // Disposal kills child processes, which can fail; exiting anyway is the whole
  // point of the handler.
  it('still exits when disposal throws', () => {
    const fake = createFakeProcess();
    const dispose = jest.fn(() => {
      throw new Error('kill EPERM');
    });
    installShutdownHandlers({ dispose }, fake.proc);

    fake.fireStdin('end');

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fake.exit).toHaveBeenCalledWith(0);
  });

  it('returns a shutdown function that follows the same path', () => {
    const fake = createFakeProcess();
    const dispose = jest.fn();
    const shutdown = installShutdownHandlers({ dispose }, fake.proc);

    shutdown(1);

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fake.exit).toHaveBeenCalledWith(1);
  });
});
