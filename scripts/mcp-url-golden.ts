/**
 * Guard for the MCP connection URLs, wired into `npm run build` next to the
 * calendar one so a deploy stops instead of invalidating every link already
 * pasted into ChatGPT, Claude or Le Chat.
 *
 * A connection URL is a pure function of (email, password, MCP_ENC_KEY): the
 * nonce is derived from the plaintext, so the bytes pinned below are a
 * contract. Change the derivation, the IV domain string, the `scope` value,
 * the JSON field names or their order, the iv ‖ tag ‖ ciphertext layout, or
 * the key, and every URL handed to a student dies — nothing server-side can
 * re-issue them.
 *
 *   npx ts-node -T scripts/mcp-url-golden.ts
 */

// Both keys are set to the same bytes on purpose: the scope check must refuse
// a calendar payload even when the two surfaces were configured identically.
const FIXED_KEY = Buffer.alloc(32, 2).toString("base64");

process.env.MCP_ENC_KEY = FIXED_KEY;
process.env.CALENDAR_ENC_KEY = FIXED_KEY;
delete process.env.MCP_ENC_KEY_OLD;
delete process.env.CALENDAR_ENC_KEY_OLD;

// Loaded after the keys are set: the modules read them when imported.
const { encryptMcpPayload, decryptMcpPayload } = require("../src/routes/aurion/utils/mcp-crypto");
const { encryptCalendarPayload, decryptCalendarPayload } = require("../src/routes/aurion/utils/calendar-crypto");

const PAYLOAD = { email: "Golden@junia.com", password: "golden-password" };

/** Pinned with the current format. A mismatch means every live URL moved. */
const GOLDEN_BLOB =
    "o7B43Df5an1_9ulWY2XJntaEwTVePaDylZQ3Xa9v9YV7Sd7PGkSFLY8piAShkLO3scfKPm6g6293A1uJCeZ2KF_3lkadqGIMgvN-M4SJ2z_5AApqjv7SjiaSAdWE0FglXNUd";

const failures: string[] = [];

const blob = encryptMcpPayload(PAYLOAD);
if (blob !== GOLDEN_BLOB) {
    failures.push(
        `the URL for a fixed set of credentials changed\n` +
            `      expected ${GOLDEN_BLOB}\n` +
            `      got      ${blob}\n` +
            `    Every connection URL already given to a student just stopped working. ` +
            `If the new format is intended and no URL was distributed yet, pin it by ` +
            `updating GOLDEN_BLOB; otherwise restore the old derivation.`
    );
}
if (encryptMcpPayload(PAYLOAD) !== blob) {
    failures.push(
        "encryption is not deterministic any more — a link that is lost can no longer be recomputed"
    );
}

const decoded = decryptMcpPayload(blob);
if (
    decoded.email !== "golden@junia.com" ||
    decoded.password !== PAYLOAD.password
) {
    failures.push(`round-trip returned ${JSON.stringify(decoded)}`);
}

// The two surfaces must not accept each other's blobs: an ICS URL distributed
// since 2025 must never open grades, and a connection URL must never be read
// as a subscription. Both are checked because both directions are one bug away.
let calendarBlob = "";
try {
    calendarBlob = encryptCalendarPayload(PAYLOAD);
} catch (error) {
    failures.push(`the calendar payload no longer encrypts: ${error}`);
}
if (calendarBlob) {
    let acceptedAsMcp = false;
    try {
        decryptMcpPayload(calendarBlob);
        acceptedAsMcp = true;
    } catch {
        // Expected: the scope field is missing.
    }
    if (acceptedAsMcp) {
        failures.push(
            "a calendar subscription URL is accepted as an MCP connection URL — a link already in the wild would now open a student's grades"
        );
    }

    let acceptedAsCalendar = false;
    try {
        decryptCalendarPayload(blob);
        acceptedAsCalendar = true;
    } catch {
        // Expected: the scope field says "mcp".
    }
    if (acceptedAsCalendar) {
        failures.push(
            "an MCP connection URL is accepted as a calendar subscription — the scope check in calendar-crypto.ts is gone"
        );
    }
}

/**
 * A fresh copy of the crypto module. The key and the ring are read at import
 * time, so reloading is how this script simulates a restart — a deploy, a
 * crash, a machine move.
 */
function loadModule() {
    const path = require.resolve("../src/routes/aurion/utils/mcp-crypto");
    delete require.cache[path];
    return require(path);
}

// A restart must hand the same URL back: a student who lost the link gets it
// recomputed, not a second one pointing at the same account.
const afterRestart = loadModule();
if (afterRestart.encryptMcpPayload(PAYLOAD) !== blob) {
    failures.push(
        "a restart changed the URL — the key or the nonce now depends on process state, so a lost link can no longer be recomputed"
    );
}

// Nor may the URL move because the app logged out and back in: decrypting an
// existing blob (which is what a live request does) must not perturb the
// next encryption.
decryptMcpPayload(blob);
decryptMcpPayload(blob);
if (afterRestart.encryptMcpPayload(PAYLOAD) !== blob) {
    failures.push(
        "a logout/login cycle changed the URL — encryption is not stateless"
    );
}

// Rotation: new URLs move to the new key, but every link already pasted into
// a client must keep working through MCP_ENC_KEY_OLD.
const ROTATED_KEY = Buffer.alloc(32, 3).toString("base64");
process.env.MCP_ENC_KEY = ROTATED_KEY;
process.env.MCP_ENC_KEY_OLD = FIXED_KEY;
const afterRotation = loadModule();

let rotatedUrlStillDecrypts = true;
try {
    if (afterRotation.decryptMcpPayload(blob).password !== PAYLOAD.password) {
        rotatedUrlStillDecrypts = false;
    }
} catch {
    rotatedUrlStillDecrypts = false;
}
if (!rotatedUrlStillDecrypts) {
    failures.push(
        "a URL issued before a key rotation no longer decrypts — MCP_ENC_KEY_OLD is not honoured, so every existing connection broke"
    );
}
if (afterRotation.encryptMcpPayload(PAYLOAD) === blob) {
    failures.push(
        "rotation did not change new URLs — the rotated key is not the one encrypting"
    );
}

if (failures.length > 0) {
    console.error("[mcp-url-golden] FAILED");
    for (const failure of failures) {
        console.error(`  - ${failure}`);
    }
    process.exit(1);
}

console.log(
    "[mcp-url-golden] ok: format unchanged, stable across restarts and logins, survives a key rotation, calendar and MCP blobs stay separate"
);
