// ---------------------------------------------------------------------------
// Tool arguments that name a path on the server's own filesystem.
//
// On a personal install (stdio, single-user HTTP) the server runs on the
// caller's machine, so a local path is the caller's own file. In team mode the
// server is a shared service and the caller is a remote member: a server path
// is never their file, only the operator's (team-store.json included). Team
// mode therefore refuses every argument listed here, and hides a tool whose
// path is its only input.
//
// test/schema/host-paths.test.ts fails when a tool takes a path-like argument
// that is not listed here, so a new tool cannot slip through unclassified.
// ---------------------------------------------------------------------------

import type { ToolDefinition } from '../types.js';

export interface HostPathPolicy {
  /** Arguments whose value is a path on the server's filesystem. */
  args: readonly string[];
  /**
   * 'hide-tool': the path is the tool's only source or destination, so the
   * tool is hidden and refused in team mode. 'hide-args': the tool has another
   * input, so only these arguments are hidden and refused.
   */
  teamMode: 'hide-tool' | 'hide-args';
  /** What a team member should use instead. Ends the refusal message. */
  alternative: string;
}

export const HOST_PATH_TOOLS: Readonly<Record<string, HostPathPolicy>> = {
  uploadFile: {
    args: ['localPath'],
    teamMode: 'hide-args',
    alternative: 'Send the file content as contentBase64 instead.',
  },
  replaceSlideImage: {
    args: ['localImagePath'],
    teamMode: 'hide-args',
    alternative: 'Pass the replacement image as imageUrl instead.',
  },
  insertLocalImage: {
    args: ['localImagePath'],
    teamMode: 'hide-tool',
    alternative: 'Use insertImageFromUrl with an image URL instead.',
  },
  insertSlidesLocalImage: {
    args: ['localImagePath'],
    teamMode: 'hide-tool',
    alternative: 'Use insertSlidesImageFromUrl with an image URL instead.',
  },
  uploadPdfWithSplit: {
    args: ['localPath'],
    teamMode: 'hide-tool',
    alternative: "Use uploadFile with contentBase64 and mimeType 'application/pdf' instead.",
  },
  downloadFile: {
    args: ['localPath'],
    teamMode: 'hide-tool',
    alternative:
      'To read a file, use readTextFile, getGoogleDocContent or getGoogleSheetContent, ' +
      'or open it from its Drive link.',
  },
};

/**
 * The team-mode refusal for a call, or null when the call names no server
 * path. A 'hide-tool' tool is refused whatever its arguments, since it cannot
 * do anything without the path.
 */
export function teamModeRefusal(toolName: string, args: Record<string, unknown>): string | null {
  const policy = HOST_PATH_TOOLS[toolName];
  if (!policy) return null;
  if (policy.teamMode === 'hide-tool') {
    return (
      `${toolName} is not available in team mode: it works with a file on the server's own ` +
      `disk, not on your computer. ${policy.alternative}`
    );
  }
  const sent = policy.args.find((arg) => args[arg] !== undefined);
  if (sent === undefined) return null;
  return (
    `${sent} is not available in team mode: it names a file on the server's own disk, not on ` +
    `your computer. ${policy.alternative}`
  );
}

/**
 * The tool definition as team mode advertises it: null for a hidden tool, the
 * schema without its server-path arguments for a trimmed one, and the
 * definition unchanged for every other tool.
 */
export function teamModeToolDefinition<T extends ToolDefinition>(def: T): T | null {
  const policy = HOST_PATH_TOOLS[def.name];
  if (!policy) return def;
  if (policy.teamMode === 'hide-tool') return null;

  const schema = def.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
  const properties = { ...(schema.properties ?? {}) };
  for (const arg of policy.args) delete properties[arg];
  const inputSchema: Record<string, unknown> = { ...def.inputSchema, properties };
  if (Array.isArray(schema.required)) {
    inputSchema.required = schema.required.filter((name) => !policy.args.includes(name));
  }
  return { ...def, inputSchema };
}
