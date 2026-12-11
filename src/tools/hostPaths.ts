// ---------------------------------------------------------------------------
// Tool arguments that name a path on the server's own filesystem.
//
// Where the server runs for the person who owns the machine (stdio, HTTP on a
// loopback bind), a local path is the caller's own file. Where the caller is
// remote, a server path is never their file, only the operator's (credentials
// and team-store.json included). Two deployments are in that position:
//
//   - team mode, always: the server is a shared service and the caller is a
//     signed-in member;
//   - a hosted single-identity deployment (service account or external token
//     behind a proxy), when its operator sets --no-host-files /
//     GOOGLE_DRIVE_MCP_DISABLE_HOST_FILES. The server cannot tell such a
//     deployment from a personal one by itself, so the operator says so.
//
// There the server refuses every argument listed here, and hides a tool whose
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
   * tool is hidden and refused where server paths are denied. 'hide-args': the
   * tool has another input, so only these arguments are hidden and refused.
   */
  whenDenied: 'hide-tool' | 'hide-args';
  /**
   * 'hide-args' only: the argument that carries the tool's input once the path
   * is gone. The path made it optional; without the path it is required, and
   * the trimmed definition says so.
   */
  remainingInput?: string;
  /** What the caller should use instead. Ends the refusal message. */
  alternative: string;
}

export const HOST_PATH_TOOLS: Readonly<Record<string, HostPathPolicy>> = {
  uploadFile: {
    args: ['localPath'],
    whenDenied: 'hide-args',
    remainingInput: 'contentBase64',
    alternative: 'Send the file content as contentBase64 instead.',
  },
  replaceSlideImage: {
    args: ['localImagePath'],
    whenDenied: 'hide-args',
    remainingInput: 'imageUrl',
    alternative: 'Pass the replacement image as imageUrl instead.',
  },
  insertLocalImage: {
    args: ['localImagePath'],
    whenDenied: 'hide-tool',
    alternative: 'Use insertImageFromUrl with an image URL instead.',
  },
  insertSlidesLocalImage: {
    args: ['localImagePath'],
    whenDenied: 'hide-tool',
    alternative: 'Use insertSlidesImageFromUrl with an image URL instead.',
  },
  uploadPdfWithSplit: {
    args: ['localPath'],
    whenDenied: 'hide-tool',
    alternative: "Use uploadFile with contentBase64 and mimeType 'application/pdf' instead.",
  },
  downloadFile: {
    args: ['localPath'],
    whenDenied: 'hide-tool',
    alternative:
      'To read a file, use readTextFile, getGoogleDocContent or getGoogleSheetContent, ' +
      'or open it from its Drive link.',
  },
};

/** Why server paths are denied on this server. Picks the refusal's wording. */
export type HostPathDenial = 'team-mode' | 'host-files-disabled';

const DENIAL_WORDING: Record<HostPathDenial, { where: string; why: string }> = {
  'team-mode': {
    where: 'in team mode',
    why: 'not on your computer',
  },
  'host-files-disabled': {
    where: 'on this server',
    why: 'and its operator has turned that access off (--no-host-files)',
  },
};

/**
 * The refusal for a call, or null when the call names no server path. A
 * 'hide-tool' tool is refused whatever its arguments, since it cannot do
 * anything without the path.
 */
export function hostPathRefusal(
  toolName: string,
  args: Record<string, unknown>,
  denial: HostPathDenial,
): string | null {
  const policy = HOST_PATH_TOOLS[toolName];
  if (!policy) return null;
  const { where, why } = DENIAL_WORDING[denial];
  if (policy.whenDenied === 'hide-tool') {
    return (
      `${toolName} is not available ${where}: it works with a file on the server's own ` +
      `disk, ${why}. ${policy.alternative}`
    );
  }
  const sent = policy.args.find((arg) => args[arg] !== undefined);
  if (sent === undefined) return null;
  return (
    `${sent} is not available ${where}: it names a file on the server's own disk, ${why}. ` +
    policy.alternative
  );
}

/**
 * The tool definition as a server that denies server paths advertises it: null
 * for a hidden tool, the schema without its server-path arguments (and with
 * the remaining input required) for a trimmed one, and the definition
 * unchanged for every other tool.
 */
export function withoutHostPaths<T extends ToolDefinition>(def: T): T | null {
  const policy = HOST_PATH_TOOLS[def.name];
  if (!policy) return def;
  if (policy.whenDenied === 'hide-tool') return null;

  const schema = def.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
  const properties = { ...(schema.properties ?? {}) };
  for (const arg of policy.args) delete properties[arg];
  const required = (schema.required ?? []).filter((name) => !policy.args.includes(name));
  if (policy.remainingInput && !required.includes(policy.remainingInput)) {
    required.push(policy.remainingInput);
  }
  return { ...def, inputSchema: { ...def.inputSchema, properties, required } };
}
