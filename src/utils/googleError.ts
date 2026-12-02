// Reads the parts of a failed Google API call that are safe to show a caller or
// write to a log: the HTTP status and the error body Google returned. A gaxios
// error also carries the request config (headers, body), which this never reads.

export interface GoogleErrorBody {
  code?: number;
  message?: string;
  /** Canonical status, e.g. PERMISSION_DENIED. Not every API sends it. */
  status?: string;
  errors?: Array<{ reason?: string }>;
  details?: Array<{
    '@type'?: string;
    reason?: string;
    metadata?: { activationUrl?: string };
    links?: Array<{ url?: string }>;
  }>;
}

/** The `error` object of a Google API error response, or undefined. */
export function googleErrorBody(err: unknown): GoogleErrorBody | undefined {
  let data = (err as { response?: { data?: unknown } })?.response?.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return undefined;
    }
  }
  const body = (data as { error?: unknown } | undefined)?.error;
  return body && typeof body === 'object' ? (body as GoogleErrorBody) : undefined;
}

/** The HTTP status of a failed call, or undefined for a timeout or transport failure. */
export function googleHttpStatus(err: unknown): number | undefined {
  const e = err as { status?: unknown; response?: { status?: unknown } };
  for (const v of [e?.response?.status, e?.status]) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return undefined;
}

const MAX_MESSAGE_LENGTH = 200;

/**
 * One line for an error reply, e.g.
 * `HTTP 403 PERMISSION_DENIED (forbidden): The caller does not have permission`.
 * Only the status, Google's canonical status and reason, and the first line of
 * the message (at most 200 characters, as createGoogleDoc already trims it) are
 * used. A failure without an HTTP status (a timeout or a network error) gives
 * its string code, if it has one, and its message.
 */
export function describeGoogleError(err: unknown): string {
  const body = googleErrorBody(err);
  const status = googleHttpStatus(err);
  const reason =
    body?.errors?.find((e) => typeof e.reason === 'string')?.reason ??
    body?.details?.find((d) => typeof d.reason === 'string')?.reason;
  const rawMessage =
    body?.message ?? (err instanceof Error ? err.message : undefined) ?? String(err ?? 'unknown error');
  const message = String(rawMessage).split('\n')[0].slice(0, MAX_MESSAGE_LENGTH) || 'unknown error';

  const head: string[] = [];
  if (status !== undefined) {
    head.push(`HTTP ${status}`);
    if (typeof body?.status === 'string') head.push(body.status);
    if (reason) head.push(`(${reason})`);
  } else {
    const code = (err as { code?: unknown })?.code;
    if (typeof code === 'string' && code.length > 0) head.push(code);
  }
  return head.length > 0 ? `${head.join(' ')}: ${message}` : message;
}

/**
 * True when Google answered with a 4xx: it refused the request, so a create
 * made nothing. A timeout, a transport failure or a 5xx leaves the outcome
 * unknown, since the request may have been applied before the failure.
 */
export function isGoogleRefusal(err: unknown): boolean {
  const status = googleHttpStatus(err);
  return status !== undefined && status >= 400 && status < 500;
}

/**
 * The reply for a failed `files.create` of a new file (`what` is e.g.
 * "Google Sheet"). A refusal created nothing; any other failure may have
 * created the file, so the caller is told to look before retrying.
 */
export function describeCreateFailure(what: string, err: unknown): string {
  const outcome = isGoogleRefusal(err)
    ? 'Google refused the request, so no file was created.'
    : 'the creation outcome is uncertain. Check the destination before retrying.';
  return `${what} creation failed; ${outcome}\nReason: ${describeGoogleError(err)}`;
}
