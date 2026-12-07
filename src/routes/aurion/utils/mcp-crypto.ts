/**
 * Encryption of the MCP connection payload.
 *
 * Same shape as the calendar subscription (`calendar-crypto.ts`): AES-256-GCM
 * (authenticated), encoded as base64url(iv ‖ tag ‖ ciphertext), nonce derived
 * from the plaintext so the same credentials always give the same URL, and no
 * server-side storage — decrypting the blob is all it takes to serve a
 * request. The model to copy for the key was `documents/download-token.ts`
 * (a per-surface key), not the calendar one.
 *
 * Two differences from the calendar payload, both deliberate:
 *
 *  - **Its own key.** `MCP_ENC_KEY` (plus `MCP_ENC_KEY_OLD`, decrypt-only) is
 *    read here and nowhere else, so a subscription URL already in the wild
 *    cannot be replayed as an MCP token. Rotating one key leaves the other
 *    alive.
 *  - **A `scope` field inside the plaintext.** Not exported: it only ever
 *    guards the decrypt side. An MCP blob decrypted by the calendar route is
 *    refused there, and a calendar blob here, even if an operator sets both
 *    keys to the same bytes.
 *
 * What this does NOT do is make the URL secret: whoever holds it authenticates
 * as the student. The encryption keeps the identity out of logs, screenshots
 * and the Webapp storage, nothing more.
 */

import { createCipheriv, createDecipheriv, createHmac } from "crypto";
import { hashEmail, normalizeEmail } from "./calendar-crypto";

/**
 * The identity inside an MCP URL. The scope is not part of this type: callers
 * never choose it, `encryptMcpPayload` stamps it.
 */
export type McpPayload = {
    email: string;
    password: string;
};

/** The blob cannot be decrypted into an MCP payload — corrupted or wrong key. */
export class McpPayloadError extends Error {
    constructor() {
        super("Charge de connexion MCP illisible");
        this.name = "McpPayloadError";
    }
}

/** Binds a blob to this surface. Any other value is refused on decrypt. */
const SCOPE = "mcp";

const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;

/**
 * Distinct from the calendar's domain string: the same credentials must give
 * one calendar URL and one MCP URL, not the same bytes.
 */
const IV_DOMAIN = "mauria-mcp-iv";

let key: Buffer | null = null;

/**
 * Keys accepted on decrypt but never used on encrypt: `MCP_ENC_KEY_OLD`,
 * comma-separated. Rotating the current key would otherwise invalidate every
 * connection URL already pasted into an AI client, since nothing server-side
 * can re-encrypt them.
 */
const previousKeys: Buffer[] = [];

function decodeKey(raw: string): Buffer | null {
    const decoded = Buffer.from(raw, "base64");
    return decoded.length === KEY_LENGTH ? decoded : null;
}

// Boot check: .env is loaded by src/utils/env.ts before any route module is
// imported, so the key is already visible here. A missing or malformed key
// must not crash the whole API, but the MCP routes then refuse to work with a
// clear error.
(function loadKey(): void {
    const raw = process.env.MCP_ENC_KEY;
    const decoded = raw ? decodeKey(raw) : null;
    if (!decoded) {
        console.error(
            `[aurion-mcp] MCP_ENC_KEY is ${raw ? `not ${KEY_LENGTH} bytes of base64` : "not set"} — MCP connection URLs are disabled`
        );
    } else {
        key = decoded;
    }

    for (const entry of (process.env.MCP_ENC_KEY_OLD ?? "").split(",")) {
        if (!entry.trim()) {
            continue;
        }
        const old = decodeKey(entry.trim());
        if (!old) {
            console.error(
                `[aurion-mcp] MCP_ENC_KEY_OLD holds a key that is not ${KEY_LENGTH} bytes of base64 — ignored`
            );
            continue;
        }
        previousKeys.push(old);
    }
    if (previousKeys.length > 0) {
        console.log(
            `[aurion-mcp] ${previousKeys.length} previous key(s) accepted for decryption only`
        );
    }
})();

/** Whether the encryption key is present and usable. */
export function isMcpKeyAvailable(): boolean {
    return key !== null;
}

/**
 * Nonce derived from the plaintext, like the calendar payload: a link the
 * student lost must be recomputable from the same credentials, otherwise
 * generating it again would hand out a second URL for the same account.
 *
 * Safe for GCM: the nonce only repeats with an identical plaintext, which
 * encrypts to identical bytes and reveals nothing new. A different field
 * order or a different password yields a different plaintext, hence a
 * different nonce.
 */
function deriveIv(plaintext: string): Buffer {
    if (!key) {
        throw new McpPayloadError();
    }
    return createHmac("sha256", key)
        .update(IV_DOMAIN)
        .update(plaintext)
        .digest()
        .subarray(0, IV_LENGTH);
}

/**
 * Encrypt a payload into a URL fragment. Same credentials always yield the
 * exact same URL: the plaintext is rebuilt here with a fixed field order, so
 * nothing a caller's object literal does can perturb the nonce.
 */
export function encryptMcpPayload(payload: McpPayload): string {
    if (!key) {
        throw new McpPayloadError();
    }
    const plaintext = JSON.stringify({
        scope: SCOPE,
        email: normalizeEmail(payload.email),
        password: payload.password,
    });
    const iv = deriveIv(plaintext);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ciphertext]).toString("base64url");
}

/**
 * Try one key against the blob. Returns null when the key is not the right
 * one, when what it opens is not an MCP payload, so the caller can move on to
 * the next key of the ring.
 */
function decryptWith(candidate: Buffer, raw: Buffer): McpPayload | null {
    const iv = raw.subarray(0, IV_LENGTH);
    const tag = raw.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
    const ciphertext = raw.subarray(IV_LENGTH + TAG_LENGTH);

    let decrypted: string;
    try {
        const decipher = createDecipheriv("aes-256-gcm", candidate, iv);
        decipher.setAuthTag(tag);
        decrypted = Buffer.concat([
            decipher.update(ciphertext),
            decipher.final(),
        ]).toString("utf8");
    } catch {
        return null;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(decrypted);
    } catch {
        return null;
    }
    if (typeof parsed !== "object" || parsed === null) {
        return null;
    }
    const { scope, email, password } = parsed as Record<string, unknown>;
    // A payload sealed for another surface decrypts fine but is not ours.
    if (scope !== SCOPE) {
        return null;
    }
    if (typeof email !== "string" || !email) {
        return null;
    }
    if (typeof password !== "string" || !password) {
        return null;
    }
    return { email, password };
}

/**
 * Decrypt a URL fragment back into a payload. Any failure — wrong length,
 * every key of the ring refused, tampered ciphertext, wrong scope, malformed
 * JSON, missing fields — is an `McpPayloadError`, which the caller turns into
 * its own answer (404 for an unknown blob, an auth failure for a live one).
 */
export function decryptMcpPayload(blob: string): McpPayload {
    const candidates = key ? [key, ...previousKeys] : previousKeys;
    if (candidates.length === 0) {
        throw new McpPayloadError();
    }
    const raw = Buffer.from(blob, "base64url");
    if (raw.length <= IV_LENGTH + TAG_LENGTH) {
        throw new McpPayloadError();
    }
    for (const candidate of candidates) {
        const payload = decryptWith(candidate, raw);
        if (payload) {
            return payload;
        }
    }
    throw new McpPayloadError();
}

/**
 * Re-exported so the MCP routes have a single crypto import: an identity must
 * canonicalise and hash identically whichever URL carries it.
 */
export { hashEmail, normalizeEmail };
