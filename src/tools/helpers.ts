import { resolve } from 'node:path';
import type { Location } from '../lsp/types.js';
import { uriToPath } from '../utils.js';
import type { ToolResult } from './registry.js';

export function resolvePath(filePath: string): string {
  return resolve(filePath);
}

export function formatLocations(locations: Location[]): string {
  return locations
    .map((loc) => {
      const filePath = formatLocationUri(loc.uri);
      const { start } = loc.range;
      return `${filePath}:${start.line + 1}:${start.character + 1}`;
    })
    .join('\n');
}

export function formatLocationUri(uri: string): string {
  try {
    return uriToPath(uri);
  } catch {
    return uri;
  }
}

export function textResult(text: string): ToolResult {
  return {
    content: [{ type: 'text', text }],
  };
}

export function withWarning(warning: string | undefined, text: string): string {
  return warning ? `${warning}\n\n${text}` : text;
}
