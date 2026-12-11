// cliArgs.ts
export interface RuntimeConfig {
  apiTimeout: number;
  /**
   * Per-attempt timeout for an OAuth token refresh (ms). Kept separate from
   * `apiTimeout`: a token POST is tiny and should fail fast, while API calls
   * may legitimately stream large uploads/downloads for minutes. 0 disables.
   */
  tokenRefreshTimeout: number;
  retryMax: number;
  retryBaseDelay: number;
  disableResources: boolean;
  /**
   * Turns off every tool input that names a path on the server's own disk
   * (src/tools/hostPaths.ts). For a hosted deployment, where the caller is not
   * the person who owns the machine. Team mode denies those paths regardless.
   */
  disableHostFiles: boolean;
  /**
   * Maximum accepted request body on the Streamable HTTP transport (bytes).
   * The SDK's createMcpExpressApp leaves express.json() on body-parser's
   * 100 KiB default, which a bulk sheets/docs batchUpdate exceeds routinely.
   * Ignored by the stdio transport, which has no HTTP layer.
   */
  maxBodyBytes: number;
}

export const RUNTIME_DEFAULTS: Readonly<RuntimeConfig> = {
  apiTimeout: 120_000,
  tokenRefreshTimeout: 15_000,
  retryMax: 3,
  retryBaseDelay: 1_000,
  disableResources: false,
  disableHostFiles: false,
  maxBodyBytes: 4 * 1024 * 1024,
};

const DEFAULTS = RUNTIME_DEFAULTS;

function parseIntOr(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const n = parseInt(value, 10);
  // Allow 0: retryMax=0 disables retries, apiTimeout=0 disables the timeout.
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// Deliberately omits enable/disable: on a negated flag (`--no-resources`) and a
// negated env var (`..._DISABLE_RESOURCES`) those words form a double negative
// (`--no-resources=disabled` reading as "resources enabled"). on/off covers the
// same intent unambiguously under negation.
const TRUTHY = new Set(['1', 'true', 'yes', 'on']);
const FALSY = new Set(['0', 'false', 'no', 'off']);

export function parseBoolEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const v = value.trim().toLowerCase();
  if (TRUTHY.has(v)) return true;
  if (FALSY.has(v)) return false;
  return fallback;
}

export function loadRuntimeConfig(argv: string[] = process.argv.slice(2)): RuntimeConfig {
  const cfg: RuntimeConfig = { ...DEFAULTS };

  // Env vars fallback
  cfg.apiTimeout = parseIntOr(process.env.GOOGLE_DRIVE_MCP_API_TIMEOUT, cfg.apiTimeout);
  cfg.tokenRefreshTimeout = parseIntOr(
    process.env.GOOGLE_DRIVE_MCP_TOKEN_REFRESH_TIMEOUT,
    cfg.tokenRefreshTimeout,
  );
  cfg.retryMax = parseIntOr(process.env.GOOGLE_DRIVE_MCP_RETRY_MAX, cfg.retryMax);
  cfg.retryBaseDelay = parseIntOr(process.env.GOOGLE_DRIVE_MCP_RETRY_BASE_DELAY, cfg.retryBaseDelay);
  cfg.disableResources = parseBoolEnv(process.env.GOOGLE_DRIVE_MCP_DISABLE_RESOURCES, cfg.disableResources);
  cfg.disableHostFiles = parseBoolEnv(process.env.GOOGLE_DRIVE_MCP_DISABLE_HOST_FILES, cfg.disableHostFiles);
  cfg.maxBodyBytes = parseIntOr(process.env.GOOGLE_DRIVE_MCP_MAX_BODY_BYTES, cfg.maxBodyBytes);

  // CLI args override (numeric flags: --key=value; boolean flags: presence)
  for (const arg of argv) {
    if (arg.startsWith('--api-timeout=')) {
      cfg.apiTimeout = parseIntOr(arg.split('=')[1], cfg.apiTimeout);
    } else if (arg.startsWith('--token-refresh-timeout=')) {
      cfg.tokenRefreshTimeout = parseIntOr(arg.split('=')[1], cfg.tokenRefreshTimeout);
    } else if (arg.startsWith('--retry-max=')) {
      cfg.retryMax = parseIntOr(arg.split('=')[1], cfg.retryMax);
    } else if (arg.startsWith('--retry-base-delay=')) {
      cfg.retryBaseDelay = parseIntOr(arg.split('=')[1], cfg.retryBaseDelay);
    } else if (arg.startsWith('--max-body-bytes=')) {
      cfg.maxBodyBytes = parseIntOr(arg.split('=')[1], cfg.maxBodyBytes);
    } else if (arg === '--no-resources') {
      cfg.disableResources = true;
    } else if (arg.startsWith('--no-resources=')) {
      // Bare --no-resources disables; --no-resources=false re-enables (e.g. to
      // override a truthy GOOGLE_DRIVE_MCP_DISABLE_RESOURCES). An unrecognized
      // value falls back to the bare-flag intent (disable).
      cfg.disableResources = parseBoolEnv(arg.split('=')[1], true);
    } else if (arg === '--no-host-files') {
      cfg.disableHostFiles = true;
    } else if (arg.startsWith('--no-host-files=')) {
      // Same shape as --no-resources: the bare flag disables, =false re-enables,
      // and an unrecognized value keeps the bare-flag intent. For this flag that
      // is also the safe side: a typo leaves host files off.
      cfg.disableHostFiles = parseBoolEnv(arg.split('=')[1], true);
    }
  }

  // 0 means "off" for retryMax and apiTimeout, but there is no "off" to express
  // here: express.json({ limit: 0 }) answers every POST with 413, including an
  // empty object. Anything below one byte falls back to the default rather than
  // bricking the HTTP transport. Placed after the CLI loop so a flag is covered
  // as well as the environment variable.
  if (cfg.maxBodyBytes < 1) cfg.maxBodyBytes = DEFAULTS.maxBodyBytes;

  return cfg;
}
