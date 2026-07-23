import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const fixturePath = fileURLToPath(import.meta.url);
const processLogPath = process.env.CCLSP_TEST_PROCESS_LOG;
const mode = process.argv[2] ?? 'server';

function logProcess(record) {
  if (processLogPath) {
    appendFileSync(processLogPath, `${JSON.stringify(record)}\n`);
  }
}

if (mode === 'wrapper') {
  const childMode = process.argv[3] ?? 'server';
  const server = spawn(process.execPath, [fixturePath, childMode], {
    env: process.env,
    stdio: ['inherit', 'inherit', 'inherit'],
  });

  logProcess({ role: 'wrapper', pid: process.pid, childPid: server.pid });
  server.once('exit', (code) => process.exit(code ?? 0));
} else {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], {
    stdio: 'ignore',
  });
  logProcess({ role: 'server', pid: process.pid, grandchildPid: grandchild.pid });

  let input = Buffer.alloc(0);

  function send(message) {
    const content = JSON.stringify(message);
    process.stdout.write(`Content-Length: ${Buffer.byteLength(content)}\r\n\r\n${content}`);
  }

  function handleMessage(message) {
    if (message.method === 'initialize' && message.id !== undefined) {
      if (mode === 'fail-initialize') {
        send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32_000, message: 'mock initialize failure' },
        });
        return;
      }

      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          capabilities: {
            hoverProvider: true,
            textDocumentSync: 1,
          },
        },
      });
      return;
    }

    if (message.method === 'initialized') {
      send({ jsonrpc: '2.0', method: 'initialized', params: {} });
      return;
    }

    if (message.method === 'shutdown' && message.id !== undefined) {
      send({ jsonrpc: '2.0', id: message.id, result: null });
      return;
    }

    if (message.method === 'exit') {
      process.exit(0);
    }

    if (message.method === 'textDocument/hover' && message.id !== undefined) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { contents: 'mock hover' },
      });
      return;
    }

    if (message.id !== undefined) {
      send({ jsonrpc: '2.0', id: message.id, result: null });
    }
  }

  process.stdin.on('data', (chunk) => {
    input = Buffer.concat([input, chunk]);

    while (true) {
      const headerEnd = input.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        return;
      }

      const header = input.subarray(0, headerEnd).toString();
      const contentLength = Number.parseInt(header.match(/Content-Length: (\d+)/)?.[1] ?? '', 10);
      const messageStart = headerEnd + 4;
      if (!Number.isFinite(contentLength) || input.length < messageStart + contentLength) {
        return;
      }

      const body = input.subarray(messageStart, messageStart + contentLength).toString();
      input = input.subarray(messageStart + contentLength);
      handleMessage(JSON.parse(body));
    }
  });
}
