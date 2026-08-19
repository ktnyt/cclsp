import type { LSPMessage } from './types.js';

/** JSON-RPC 2.0 reserved error code for an unrecognised method. */
const METHOD_NOT_FOUND = -32601;

/** Options controlling how unrecognised server requests are treated. */
export interface ClientResponseOptions {
  /**
   * Reply to an unrecognised request with MethodNotFound. Off by default: a
   * server that gets no reply today keeps getting none, so existing setups are
   * unaffected by this change.
   */
  rejectUnhandled?: boolean;
}

/**
 * Build the response owed to a request the SERVER sent to the client.
 *
 * LSP requires a response to every request, and a server is entitled to block
 * until it arrives. TypeScript 7's native LSP (`tsc --lsp --stdio`) sends
 * `client/registerCapability` immediately after `initialized` and waits for the
 * reply, so leaving it unanswered stalls every later request until it times
 * out. `typescript-language-server` never sends one, which is why this went
 * unnoticed.
 *
 * The capability requests below are always answered: a server that sends one
 * is already waiting on the reply, so answering can only unblock it. Anything
 * unrecognised is left alone unless `rejectUnhandled` is set.
 *
 * Returns `undefined` for anything that is not a request (no `id`), and for an
 * unrecognised request when `rejectUnhandled` is not set. The caller should
 * send nothing in that case.
 */
export function buildClientResponse(
  message: LSPMessage,
  options: ClientResponseOptions = {}
): LSPMessage | undefined {
  const id = message.id;
  if (id === undefined) return undefined;

  switch (message.method) {
    // Dynamic (un)registration and progress creation: accepting is a no-op for
    // us, since we act on the notifications themselves rather than a registry.
    case 'client/registerCapability':
    case 'client/unregisterCapability':
    case 'window/workDoneProgress/create':
      return { jsonrpc: '2.0', id, result: null };

    // One settings entry per requested item; null means "no configuration".
    case 'workspace/configuration': {
      const items = (message.params as { items?: unknown[] } | undefined)?.items ?? [];
      return { jsonrpc: '2.0', id, result: items.map(() => null) };
    }

    default:
      if (!options.rejectUnhandled) return undefined;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: METHOD_NOT_FOUND, message: `Unhandled request: ${message.method}` },
      };
  }
}
