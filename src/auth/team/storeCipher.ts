// ---------------------------------------------------------------------------
// Encryption of the Google tokens in team-store.json (AES-256-GCM).
//
// The key comes from outside the store (MCP_TEAM_STORE_KEY), so the file on its
// own — a backup, a volume snapshot, a stray file read — gives no access to any
// member's account. It does not defend against someone who can read this
// process's environment or memory.
//
// Keys are held as KeyObjects, which print no key material when logged.
// ---------------------------------------------------------------------------

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createSecretKey,
  randomBytes,
  type KeyObject,
} from 'crypto';

export const STORE_KEY_ENV = 'MCP_TEAM_STORE_KEY';
export const STORE_PREVIOUS_KEY_ENV = 'MCP_TEAM_STORE_PREVIOUS_KEY';
export const STORE_ALGORITHM = 'aes-256-gcm';

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface TeamStoreKeys {
  /** Everything is written under this key. */
  current: KeyObject;
  /** Only ever read with, so a store can be moved to a new current key. */
  previous?: KeyObject;
}

/** The store is encrypted and cannot be opened with the configured keys. Never
 * treated as corruption: the file is intact, so it must not be replaced. */
export class TeamStoreKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamStoreKeyError';
  }
}

/**
 * Parse a 256-bit key given as 64 hex digits or as base64 / base64url. Anything
 * else is refused, a passphrase included: it would need a slow KDF to be safe.
 * The error names the variable and never echoes its value.
 */
export function parseStoreKey(raw: string, envName: string): KeyObject {
  const value = raw.trim();
  if (/^[0-9a-f]{64}$/i.test(value)) return createSecretKey(Buffer.from(value, 'hex'));
  // 32 bytes are exactly 43 base64 characters plus optional padding. Checked
  // here because Buffer.from skips characters it does not recognize.
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(value)) return createSecretKey(Buffer.from(value, 'base64'));
  throw new Error(
    `Invalid ${envName}: expected a random 32-byte key as base64 or hex. ` +
      'Generate one with: openssl rand -base64 32',
  );
}

/** Public fingerprint of a key. Stored in the file so a wrong key is reported as
 * such, and so a rotation knows which key to read with. */
function fingerprint(key: KeyObject): string {
  return createHmac('sha256', key).update('team-store key id').digest('hex').slice(0, 16);
}

export class TeamStoreCipher {
  /** Fingerprint of the key `seal` uses. */
  readonly keyId: string;
  private readonly current: KeyObject;
  private readonly keys: Map<string, KeyObject>;
  private readonly lastSealed = new Map<string, { plaintext: string; sealed: string }>();

  constructor({ current, previous }: TeamStoreKeys) {
    this.current = current;
    this.keyId = fingerprint(current);
    this.keys = new Map([[this.keyId, current]]);
    if (previous) this.keys.set(fingerprint(previous), previous);
  }

  /** Fingerprints of every key this cipher can open a store with. */
  get keyIds(): string[] {
    return [...this.keys.keys()];
  }

  /**
   * Encrypt under the current key. `context` is authenticated but not stored:
   * the same value has to be given to `open`, which is what stops one member's
   * sealed token from being moved into another member's record.
   *
   * The store rewrites the whole file on every change, so an unchanged value
   * gets its previous ciphertext back. Random GCM nonces are only safe for a
   * bounded number of encryptions per key (2^32), and re-encrypting every token
   * on every write would spend that budget for nothing.
   */
  seal(plaintext: string, context: string): string {
    const last = this.lastSealed.get(context);
    if (last?.plaintext === plaintext) return last.sealed;

    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(STORE_ALGORITHM, this.current, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(context, 'utf8'));
    const sealed = Buffer.concat([
      nonce,
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString('base64');
    this.lastSealed.set(context, { plaintext, sealed });
    return sealed;
  }

  /** Decrypt a value sealed under the key with fingerprint `keyId`. Throws if
   * the value was altered, or was sealed for another context or key. */
  open(sealed: string, context: string, keyId: string): string {
    const key = this.keys.get(keyId);
    if (!key) throw new Error(`no key with id ${keyId}`);
    const data = Buffer.from(sealed, 'base64');
    if (data.length < NONCE_BYTES + TAG_BYTES) throw new Error('sealed value is too short');
    const decipher = createDecipheriv(STORE_ALGORITHM, key, data.subarray(0, NONCE_BYTES), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
    return (
      decipher.update(data.subarray(NONCE_BYTES, data.length - TAG_BYTES), undefined, 'utf8') +
      decipher.final('utf8')
    );
  }
}
