/**
 * Encryption of the calendar subscription payload.
 *
 * Calendar apps can only do a plain GET on a URL — no JSON body, so no
 * email/password like every other route. The whole identity therefore lives
 * inside the URL, as an encrypted payload: AES-256-GCM (authenticated),
 * encoded as base64url(iv ‖ tag ‖ ciphertext), a few dozen characters.
 *
 * The key (32 bytes) lives only in the `CALENDAR_ENC_KEY` Fly secret, never
 * in the repo, so logs and the user's settings screen only ever see an
 * unreadable blob. URLs are permanent: there is no expiry and no server-side
 * storage — decrypting the blob is all it takes to serve a subscription.
 * A rotation is survivable: the keys listed in `CALENDAR_ENC_KEY_OLD` still
 * decrypt, they just never encrypt.
 */

import {
    createCipheriv,
    createDecipheriv,
    createHash,
    createHmac,
} from "crypto";

export type CalendarPayload = {
    email: string;
    password: string;
};

/** The blob cannot be decrypted into a payload — corrupted or wrong key. */
export class CalendarPayloadError extends Error {
    constructor() {
        super("Charge de souscription calendrier illisible");
        this.name = "CalendarPayloadError";
    }
}

const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;

let key: Buffer | null = null;

/**
 * Keys accepted on decrypt but never used on encrypt: `CALENDAR_ENC_KEY_OLD`,
 * comma-separated. Rotating the current key would otherwise invalidate every
 * URL already handed out, since nothing server-side can re-encrypt them.
 */
const previousKeys: Buffer[] = [];

function decodeKey(raw: string): Buffer | null {
    const decoded = Buffer.from(raw, "base64");
    return decoded.length === KEY_LENGTH ? decoded : null;
}

// Boot check: .env is loaded by src/utils/env.ts before any route module
// is imported, so the key is already visible here. A missing or malformed
// key must not crash the whole API (every other route works fine without
// it) but the calendar routes then refuse to work with a clear error.
(function loadKey(): void {
    const raw = process.env.CALENDAR_ENC_KEY;
    const decoded = raw ? decodeKey(raw) : null;
    if (!decoded) {
        console.error(
            `[aurion-calendar] CALENDAR_ENC_KEY is ${raw ? `not ${KEY_LENGTH} bytes of base64` : "not set"} — calendar subscription routes are disabled`
        );
    } else {
        key = decoded;
    }

    for (const entry of (process.env.CALENDAR_ENC_KEY_OLD ?? "").split(",")) {
        if (!entry.trim()) {
            continue;
        }
        const old = decodeKey(entry.trim());
        if (!old) {
            console.error(
                `[aurion-calendar] CALENDAR_ENC_KEY_OLD holds a key that is not ${KEY_LENGTH} bytes of base64 — ignored`
            );
            continue;
        }
        previousKeys.push(old);
    }
    if (previousKeys.length > 0) {
        console.log(
            `[aurion-calendar] ${previousKeys.length} previous key(s) accepted for decryption only`
        );
    }
})();

/** Whether the encryption key is present and usable. */
export function isCalendarKeyAvailable(): boolean {
    return key !== null;
}

/**
 * Nonce derived from the plaintext, so the same credentials always produce
 * the same URL. A subscription must be a function of (email, password, key)
 * alone: with a random nonce it was not recomputable, so a user who lost the
 * copy the Webapp stored (logout, another device) generated a second URL and
 * ended up with a duplicated calendar.
 *
 * Safe for GCM: the nonce only repeats with an identical plaintext, which
 * encrypts to identical bytes and reveals nothing new. A new password yields
 * a new plaintext, hence a new nonce — GCM only forbids reusing a nonce with
 * two different plaintexts.
 */
function deriveIv(plaintext: string): Buffer {
    if (!key) {
        throw new CalendarPayloadError();
    }
    return createHmac("sha256", key)
        .update("mauria-calendar-iv")
        .update(plaintext)
        .digest()
        .subarray(0, IV_LENGTH);
}

/**
 * Emails are canonicalised before they enter the payload. The address is part
 * of the plaintext, hence of the nonce, so `Louis@junia.com` and
 * `louis@junia.com` would otherwise give one account two different URLs. The
 * password is left exactly as typed.
 */
export function normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
}

/**
 * Encrypt a payload into the URL fragment. Same credentials always yield the
 * exact same URL: the plaintext is rebuilt here with a fixed field order, so
 * nothing a caller's object literal does can perturb the nonce.
 */
export function encryptCalendarPayload(payload: CalendarPayload): string {
    if (!key) {
        throw new CalendarPayloadError();
    }
    const plaintext = JSON.stringify({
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
 * one, or when what it opens is not a usable payload, so the caller can move
 * on to the next key of the ring.
 */
function decryptWith(candidate: Buffer, raw: Buffer): CalendarPayload | null {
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
    // A payload sealed for another surface decrypts fine but is not a
    // subscription: its `scope` says so. Blobs issued before the MCP surface
    // existed carry no scope at all, and must keep decrypting — hence
    // `undefined` passes.
    if (scope !== undefined && scope !== "calendar") {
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
 * every key of the ring refused, tampered ciphertext, malformed JSON, missing
 * fields — is a `CalendarPayloadError`, which the route turns into a silent
 * 404.
 */
export function decryptCalendarPayload(blob: string): CalendarPayload {
    const candidates = key ? [key, ...previousKeys] : previousKeys;
    if (candidates.length === 0) {
        throw new CalendarPayloadError();
    }
    const raw = Buffer.from(blob, "base64url");
    if (raw.length <= IV_LENGTH + TAG_LENGTH) {
        throw new CalendarPayloadError();
    }
    for (const candidate of candidates) {
        const payload = decryptWith(candidate, raw);
        if (payload) {
            return payload;
        }
    }
    throw new CalendarPayloadError();
}

/** Stable short hash of an email, for logs that must not carry the identity. */
export function hashEmail(email: string): string {
    return createHash("sha256").update(email).digest("hex").slice(0, 12);
}
