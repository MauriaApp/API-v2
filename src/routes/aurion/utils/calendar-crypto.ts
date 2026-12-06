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
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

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

// Boot check: .env is loaded by src/utils/env.ts before any route module
// is imported, so the key is already visible here. A missing or malformed
// key must not crash the whole API (every other route works fine without
// it) but the calendar routes then refuse to work with a clear error.
(function loadKey(): void {
    const raw = process.env.CALENDAR_ENC_KEY;
    if (!raw) {
        console.error(
            "[aurion-calendar] CALENDAR_ENC_KEY is not set — calendar subscription routes are disabled"
        );
        return;
    }
    try {
        const decoded = Buffer.from(raw, "base64");
        if (decoded.length !== KEY_LENGTH) {
            console.error(
                `[aurion-calendar] CALENDAR_ENC_KEY must decode to ${KEY_LENGTH} bytes, got ${decoded.length} — calendar subscription routes are disabled`
            );
            return;
        }
        key = decoded;
    } catch {
        console.error(
            "[aurion-calendar] CALENDAR_ENC_KEY is not valid base64 — calendar subscription routes are disabled"
        );
    }
})();

/** Whether the encryption key is present and usable. */
export function isCalendarKeyAvailable(): boolean {
    return key !== null;
}

/**
 * Encrypt a payload into the URL fragment. The IV is random per call — a URL
 * is generated once and then lives forever, so IV reuse is not a concern.
 */
export function encryptCalendarPayload(payload: CalendarPayload): string {
    if (!key) {
        throw new CalendarPayloadError();
    }
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify(payload), "utf8"),
        cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ciphertext]).toString("base64url");
}

/**
 * Decrypt a URL fragment back into a payload. Any failure — wrong length,
 * wrong key, tampered ciphertext, malformed JSON, missing fields — is a
 * `CalendarPayloadError`, which the route turns into a silent 404.
 */
export function decryptCalendarPayload(blob: string): CalendarPayload {
    if (!key) {
        throw new CalendarPayloadError();
    }
    const raw = Buffer.from(blob, "base64url");
    if (raw.length <= IV_LENGTH + TAG_LENGTH) {
        throw new CalendarPayloadError();
    }
    const iv = raw.subarray(0, IV_LENGTH);
    const tag = raw.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
    const ciphertext = raw.subarray(IV_LENGTH + TAG_LENGTH);

    let decrypted: string;
    try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAuthTag(tag);
        decrypted = Buffer.concat([
            decipher.update(ciphertext),
            decipher.final(),
        ]).toString("utf8");
    } catch {
        throw new CalendarPayloadError();
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(decrypted);
    } catch {
        throw new CalendarPayloadError();
    }
    if (typeof parsed !== "object" || parsed === null) {
        throw new CalendarPayloadError();
    }
    const { email, password } = parsed as Record<string, unknown>;
    if (typeof email !== "string" || !email) {
        throw new CalendarPayloadError();
    }
    if (typeof password !== "string" || !password) {
        throw new CalendarPayloadError();
    }
    return { email, password };
}

/** Stable short hash of an email, for logs that must not carry the identity. */
export function hashEmail(email: string): string {
    return createHash("sha256").update(email).digest("hex").slice(0, 12);
}
