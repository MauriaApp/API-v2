/**
 * Guard for the calendar subscription URLs, wired into `npm run build` so a
 * deploy stops instead of invalidating every subscription in the wild.
 *
 * A subscription URL is a pure function of (email, password, CALENDAR_ENC_KEY):
 * the nonce is derived from the plaintext, so the bytes pinned below are a
 * contract. Change the derivation, the JSON field names or their order, the
 * iv ‖ tag ‖ ciphertext layout, or the key, and every URL already handed to a
 * user dies — nothing server-side can re-issue them.
 *
 *   npx ts-node -T scripts/calendar-url-golden.ts
 */

const FIXED_KEY = Buffer.alloc(32, 1).toString("base64");

process.env.CALENDAR_ENC_KEY = FIXED_KEY;
delete process.env.CALENDAR_ENC_KEY_OLD;

// Loaded after the key is set: the module reads it when it is imported.
const { encryptCalendarPayload, decryptCalendarPayload } = require("../src/routes/aurion/utils/calendar-crypto");

const PAYLOAD = { email: "Golden@junia.com", password: "golden-password" };

/** Pinned with the current format. A mismatch means every live URL moved. */
const GOLDEN_BLOB =
    "cW4_mcigG2JjuspbKtLZxqIAwl-UGYCCCiT0alKuPxud3qghM3yM1P_avVU4vCigGp0mIEhcDHgsF5KyR-cBypjupZkOfOOHaitWomwQqyzbcw6aHw";

/** Generated with the old random nonce: these must keep decrypting. */
const LEGACY_BLOB =
    "AAECAwQFBgcICQoLxlD1NU_O_Enoy-Zcn626fcCE8EtBl2pbxEiAq0wNrc3urB5knPBrYx6nGqyD91zBIaS11hXhKIptOGjxlG6t8zeEI1Ap0ROnuQ";

const failures: string[] = [];

const blob = encryptCalendarPayload(PAYLOAD);
if (blob !== GOLDEN_BLOB) {
    failures.push(
        `the URL for a fixed set of credentials changed\n` +
            `      expected ${GOLDEN_BLOB}\n` +
            `      got      ${blob}\n` +
            `    Every subscription URL already handed to a user just stopped working. ` +
            `If the new format is intended and no URL was distributed yet, pin it by ` +
            `updating GOLDEN_BLOB; otherwise restore the old derivation.`
    );
}
if (encryptCalendarPayload(PAYLOAD) !== blob) {
    failures.push(
        "encryption is not deterministic any more — a URL that is lost can no longer be recomputed"
    );
}

const decoded = decryptCalendarPayload(blob);
if (
    decoded.email !== "golden@junia.com" ||
    decoded.password !== PAYLOAD.password
) {
    failures.push(`round-trip returned ${JSON.stringify(decoded)}`);
}

let legacy = null;
try {
    legacy = decryptCalendarPayload(LEGACY_BLOB);
} catch {
    // Reported below, with a message that says what it breaks.
}
if (!legacy || legacy.password !== PAYLOAD.password) {
    failures.push(
        "a URL generated before the deterministic nonce no longer decrypts — the users who received one are cut off"
    );
}

if (failures.length > 0) {
    console.error("[calendar-url-golden] FAILED");
    for (const failure of failures) {
        console.error(`  - ${failure}`);
    }
    process.exit(1);
}

console.log(
    "[calendar-url-golden] ok: URL format unchanged, old URLs still readable"
);
