import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LSPClient } from '../lsp-client.js';

type ProcessRecord = {
  role: 'server' | 'wrapper';
  pid: number;
  childPid?: number;
  grandchildPid?: number;
};

type RpcResponse = {
  id: number;
  result?: {
    content?: Array<{ type: string; text: string }>;
  };
  error?: unknown;
};

const TEST_TIMEOUT_MS = 12_000;
const POLL_INTERVAL_MS = 25;
const repositoryRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const entryPath = process.env.CCLSP_TEST_ENTRY_PATH ?? join(repositoryRoot, 'index.ts');
const mcpRuntime = process.env.CCLSP_TEST_RUNTIME ?? process.execPath;
const fixturePath = fileURLToPath(
  new URL('./test-fixtures/mock-language-server.mjs', import.meta.url)
);

let testDirectory = '';
let processLogPath = '';
let sourceFilePath = '';
let trackedChildren: ChildProcess[] = [];
let originalProcessLogPath: string | undefined;

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(
  condition: () => boolean,
  description: string,
  timeoutMilliseconds = 5_000
): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await delay(POLL_INTERVAL_MS);
  }
}

function readProcessRecords(): ProcessRecord[] {
  if (!existsSync(processLogPath)) {
    return [];
  }

  return readFileSync(processLogPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as ProcessRecord];
      } catch {
        return [];
      }
    });
}

function processIds(records: ProcessRecord[]): number[] {
  return [
    ...new Set(
      records.flatMap(({ pid, childPid, grandchildPid }) =>
        [pid, childPid, grandchildPid].filter((value): value is number => value !== undefined)
      )
    ),
  ];
}

function isProcessAlive(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function expectProcessesToExit(records: ProcessRecord[]): Promise<void> {
  const ids = processIds(records);
  await waitFor(
    () => ids.every((processId) => !isProcessAlive(processId)),
    `processes to exit: ${ids.join(', ')}`
  );
}

async function writeConfig(
  mode: 'server' | 'wrapper' | 'fail-initialize',
  restartInterval?: number
): Promise<string> {
  const configPath = join(testDirectory, `cclsp-${mode}.json`);
  const command =
    mode === 'wrapper'
      ? [process.execPath, fixturePath, 'wrapper', 'server']
      : [process.execPath, fixturePath, mode];

  await writeFile(
    configPath,
    JSON.stringify({
      servers: [
        {
          extensions: ['ts'],
          command,
          rootDir: testDirectory,
          ...(restartInterval === undefined ? {} : { restartInterval }),
        },
      ],
    })
  );
  return configPath;
}

function waitForChildExit(
  child: ChildProcess,
  timeoutMilliseconds = 5_000
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timed out waiting for child process ${child.pid} to exit`));
    }, timeoutMilliseconds);

    child.once('exit', (code, signal) => {
      clearTimeout(timeout);
      resolve({ code, signal });
    });
  });
}

function spawnMcp(configPath: string): {
  child: ChildProcess;
  request: (method: string, params: unknown) => Promise<RpcResponse>;
  notify: (method: string, params: unknown) => void;
  stderr: () => string;
} {
  const child = spawn(mcpRuntime, [entryPath], {
    cwd: testDirectory,
    env: {
      ...process.env,
      CCLSP_CONFIG_PATH: configPath,
      CCLSP_TEST_PROCESS_LOG: processLogPath,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  trackedChildren.push(child);

  const responses = new Map<number, RpcResponse>();
  let nextRequestId = 1;
  let stdoutBuffer = '';
  let stderrBuffer = '';

  child.stdout?.on('data', (chunk) => {
    stdoutBuffer += chunk.toString();
    while (stdoutBuffer.includes('\n')) {
      const lineEnd = stdoutBuffer.indexOf('\n');
      const line = stdoutBuffer.slice(0, lineEnd).replace(/\r$/, '');
      stdoutBuffer = stdoutBuffer.slice(lineEnd + 1);
      if (line) {
        const message = JSON.parse(line) as RpcResponse;
        if (message.id !== undefined) {
          responses.set(message.id, message);
        }
      }
    }
  });
  child.stderr?.on('data', (chunk) => {
    stderrBuffer += chunk.toString();
  });

  const send = (message: Record<string, unknown>): void => {
    child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };

  return {
    child,
    request: async (method, params) => {
      const id = nextRequestId++;
      send({ id, method, params });
      await waitFor(
        () => responses.has(id) || child.exitCode !== null || child.signalCode !== null,
        `MCP response ${id}`
      );
      const response = responses.get(id);
      if (!response) {
        throw new Error(`MCP server exited before response ${id}. stderr: ${stderrBuffer}`);
      }
      return response;
    },
    notify: (method, params) => send({ method, params }),
    stderr: () => stderrBuffer,
  };
}

async function initializeMcp(mcp: ReturnType<typeof spawnMcp>): Promise<void> {
  const response = await mcp.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'cclsp-lifecycle-test', version: '1.0.0' },
  });
  expect(response.error).toBeUndefined();
  mcp.notify('notifications/initialized', {});
}

async function activateLanguageServer(mcp: ReturnType<typeof spawnMcp>): Promise<void> {
  const response = await mcp.request('tools/call', {
    name: 'get_hover',
    arguments: {
      file_path: sourceFilePath,
      line: 1,
      character: 1,
    },
  });
  expect(response.error).toBeUndefined();
  expect(response.result?.content?.[0]?.text).toContain('mock hover');
  await waitFor(
    () => readProcessRecords().some(({ role }) => role === 'server'),
    'mock language server startup'
  );
}

describe('cclsp lifecycle integration', () => {
  beforeEach(async () => {
    testDirectory = mkdtempSync(join(tmpdir(), 'cclsp-lifecycle-'));
    processLogPath = join(testDirectory, 'processes.jsonl');
    sourceFilePath = join(testDirectory, 'source.ts');
    await writeFile(sourceFilePath, 'const value = 1;\n');
    trackedChildren = [];
    originalProcessLogPath = process.env.CCLSP_TEST_PROCESS_LOG;
    process.env.CCLSP_TEST_PROCESS_LOG = processLogPath;
  });

  afterEach(async () => {
    for (const child of trackedChildren) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }

    for (const processId of processIds(readProcessRecords()).reverse()) {
      if (isProcessAlive(processId)) {
        try {
          process.kill(processId, 'SIGKILL');
        } catch {
          // The process may exit between the liveness check and signal.
        }
      }
    }

    if (originalProcessLogPath === undefined) {
      Reflect.deleteProperty(process.env, 'CCLSP_TEST_PROCESS_LOG');
    } else {
      process.env.CCLSP_TEST_PROCESS_LOG = originalProcessLogPath;
    }
    rmSync(testDirectory, { recursive: true, force: true });
  });

  describe('LSP process lifecycle', () => {
    for (const mode of ['server', 'wrapper'] as const) {
      it(`starts ${mode} lazily and disposes its complete process tree idempotently`, async () => {
        const client = new LSPClient(await writeConfig(mode));
        expect(readProcessRecords()).toHaveLength(0);

        const hover = await client.hover(sourceFilePath, { line: 0, character: 0 });
        expect(hover?.contents).toBe('mock hover');
        await waitFor(
          () => readProcessRecords().some(({ role }) => role === 'server'),
          `${mode} startup`
        );
        const records = readProcessRecords();

        const firstDispose = client.dispose();
        const secondDispose = client.dispose();
        expect(secondDispose).toBe(firstDispose);
        await Promise.all([firstDispose, secondDispose]);
        await expectProcessesToExit(records);
      });
    }

    it('cleans up the process tree when LSP initialization fails', async () => {
      const client = new LSPClient(await writeConfig('fail-initialize'));

      await expect(client.hover(sourceFilePath, { line: 0, character: 0 })).rejects.toThrow(
        'mock initialize failure'
      );
      const records = readProcessRecords();
      expect(records.some(({ role }) => role === 'server')).toBe(true);
      await expectProcessesToExit(records);
      await client.dispose();
    });

    it('uses complete tree teardown for manual restarts', async () => {
      const client = new LSPClient(await writeConfig('wrapper'));
      await client.hover(sourceFilePath, { line: 0, character: 0 });
      await waitFor(
        () => readProcessRecords().filter(({ role }) => role === 'server').length === 1,
        'first server generation'
      );
      const firstGeneration = readProcessRecords();

      const restart = await client.restartServers(['ts']);
      expect(restart.success).toBe(true);
      await waitFor(
        () => readProcessRecords().filter(({ role }) => role === 'server').length === 2,
        'second server generation'
      );
      await expectProcessesToExit(firstGeneration);

      const allRecords = readProcessRecords();
      const replacementIds = processIds(allRecords).filter(
        (processId) => !processIds(firstGeneration).includes(processId)
      );
      expect(replacementIds.some(isProcessAlive)).toBe(true);

      await client.dispose();
      await expectProcessesToExit(allRecords);
    });

    it(
      'uses complete tree teardown for scheduled restarts',
      async () => {
        const client = new LSPClient(await writeConfig('wrapper', 0.1));
        const serverManager = (client as any).serverManager;
        await client.hover(sourceFilePath, { line: 0, character: 0 });
        await waitFor(
          () => readProcessRecords().filter(({ role }) => role === 'server').length === 1,
          'first scheduled server generation'
        );
        const firstGeneration = readProcessRecords();
        const firstStartTime = [...serverManager.getRunningServers().values()][0]?.startTime;
        expect(firstStartTime).toBeDefined();

        await waitFor(
          () =>
            [...serverManager.getRunningServers().values()].some(
              ({ startTime }) => startTime !== firstStartTime
            ),
          'scheduled replacement server',
          9_000
        );
        await expectProcessesToExit(firstGeneration);

        const allRecords = readProcessRecords();
        await client.dispose();
        await expectProcessesToExit(allRecords);
      },
      TEST_TIMEOUT_MS
    );
  });

  describe('MCP host lifecycle', () => {
    it('shuts down an active language-server tree when stdin reaches EOF', async () => {
      const mcp = spawnMcp(await writeConfig('wrapper'));
      await initializeMcp(mcp);
      await waitFor(() => mcp.stderr().includes('CCLSP Server running on stdio'), 'MCP startup');
      expect(readProcessRecords()).toHaveLength(0);

      await activateLanguageServer(mcp);
      const records = readProcessRecords();
      mcp.child.stdin?.end();

      const exit = await waitForChildExit(mcp.child);
      expect(exit).toEqual({ code: 0, signal: null });
      await expectProcessesToExit(records);
    });

    for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
      it(`shuts down an active language-server tree on ${signal}`, async () => {
        const mcp = spawnMcp(await writeConfig('wrapper'));
        await initializeMcp(mcp);
        await activateLanguageServer(mcp);
        const records = readProcessRecords();

        mcp.child.kill(signal);
        const exit = await waitForChildExit(mcp.child);
        expect(exit).toEqual({ code: 0, signal: null });
        await expectProcessesToExit(records);
      });
    }

    it(
      'does not leave cclsp processes alive across repeated cold EOF disconnects',
      async () => {
        const configPath = join(testDirectory, 'empty-config.json');
        await writeFile(configPath, JSON.stringify({ servers: [] }));

        const cycles = Array.from({ length: 25 }, () => {
          const child = spawn(mcpRuntime, [entryPath], {
            cwd: testDirectory,
            env: { ...process.env, CCLSP_CONFIG_PATH: configPath },
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          trackedChildren.push(child);
          child.stdout?.resume();
          child.stderr?.resume();
          child.stdin?.end();
          return waitForChildExit(child);
        });

        const exits = await Promise.all(cycles);
        expect(exits.every(({ code, signal }) => code === 0 && signal === null)).toBe(true);
        expect(readProcessRecords()).toHaveLength(0);
      },
      TEST_TIMEOUT_MS
    );
  });
});
