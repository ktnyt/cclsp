import { describe, expect, it } from 'bun:test';
import { buildClientResponse } from './client-requests.js';
import type { LSPMessage } from './types.js';

describe('buildClientResponse', () => {
  it('returns undefined for notifications, which need no response', () => {
    const notification: LSPMessage = {
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: { uri: 'file:///a.ts', diagnostics: [] },
    };

    expect(buildClientResponse(notification)).toBeUndefined();
  });

  // TypeScript 7's native LSP sends this right after `initialized` and blocks
  // on the reply, stalling every later request until it times out.
  it('accepts client/registerCapability', () => {
    const request: LSPMessage = {
      jsonrpc: '2.0',
      id: 'ts1',
      method: 'client/registerCapability',
      params: { registrations: [{ id: 'x', method: 'workspace/didChangeConfiguration' }] },
    };

    expect(buildClientResponse(request)).toEqual({ jsonrpc: '2.0', id: 'ts1', result: null });
  });

  it('accepts client/unregisterCapability', () => {
    const request: LSPMessage = {
      jsonrpc: '2.0',
      id: 2,
      method: 'client/unregisterCapability',
      params: { unregisterations: [] },
    };

    expect(buildClientResponse(request)).toEqual({ jsonrpc: '2.0', id: 2, result: null });
  });

  it('accepts window/workDoneProgress/create', () => {
    const request: LSPMessage = {
      jsonrpc: '2.0',
      id: 3,
      method: 'window/workDoneProgress/create',
      params: { token: 'progress-token' },
    };

    expect(buildClientResponse(request)).toEqual({ jsonrpc: '2.0', id: 3, result: null });
  });

  it('answers workspace/configuration with one null per requested item', () => {
    const request: LSPMessage = {
      jsonrpc: '2.0',
      id: 4,
      method: 'workspace/configuration',
      params: { items: [{ section: 'typescript' }, { section: 'javascript' }] },
    };

    expect(buildClientResponse(request)).toEqual({
      jsonrpc: '2.0',
      id: 4,
      result: [null, null],
    });
  });

  it('answers workspace/configuration with an empty array when no items are requested', () => {
    const request: LSPMessage = {
      jsonrpc: '2.0',
      id: 5,
      method: 'workspace/configuration',
      params: {},
    };

    expect(buildClientResponse(request)).toEqual({ jsonrpc: '2.0', id: 5, result: [] });
  });

  it('leaves an unrecognised request alone by default, as before', () => {
    const request: LSPMessage = {
      jsonrpc: '2.0',
      id: 6,
      method: 'window/showMessageRequest',
      params: {},
    };

    expect(buildClientResponse(request)).toBeUndefined();
  });

  it('rejects an unrecognised request with MethodNotFound when opted in', () => {
    const request: LSPMessage = {
      jsonrpc: '2.0',
      id: 6,
      method: 'window/showMessageRequest',
      params: {},
    };

    const response = buildClientResponse(request, { rejectUnhandled: true });

    expect(response?.id).toBe(6);
    expect(response?.error?.code).toBe(-32601);
    expect(response?.result).toBeUndefined();
  });

  it('answers known capability requests regardless of the opt-in', () => {
    const request: LSPMessage = {
      jsonrpc: '2.0',
      id: 7,
      method: 'client/registerCapability',
      params: {},
    };

    expect(buildClientResponse(request, { rejectUnhandled: false })).toEqual({
      jsonrpc: '2.0',
      id: 7,
      result: null,
    });
  });

  it('responds to a request whose id is 0', () => {
    const request: LSPMessage = {
      jsonrpc: '2.0',
      id: 0,
      method: 'client/registerCapability',
      params: {},
    };

    expect(buildClientResponse(request)).toEqual({ jsonrpc: '2.0', id: 0, result: null });
  });
});
