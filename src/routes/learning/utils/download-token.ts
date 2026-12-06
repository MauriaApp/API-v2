import crypto from "crypto";

/**
 * Short-lived, self-contained download tokens for Junia Learning files,
 * mirroring the Aurion document tokens: the Webapp mints one over POST and
 * hands the resulting GET URL to the browser, which downloads natively
 * (mobile WebViews drop blob downloads).
 *
 * The payload deliberately carries no credentials — only the Moodle file URL
 * and the session key (an HMAC of the credentials, see credential-key.ts) of
 * the student whose cached session must serve it. A Fly machine without that
 * session answers "session expired" and the user relaunches the download from
 * the app, which is cheap: the token lives two minutes.
 */

const TOKEN_TTL_MS = 2 * 60 * 1000;
const KEY_SALT = "mauria-learning-download";

export interface LearningDownloadTokenPayload {
    sessionKey: string;
    url: string;
}

interface SealedPayload extends LearningDownloadTokenPayload {
    exp: number;
}

let cachedKey: Buffer | null = null;

function getKey(): Buffer {
    if (cachedKey) return cachedKey;

    const secret = process.env.DOWNLOAD_SECRET || process.env.SUPABASE_KEY;
    if (!secret) {
        throw new Error(
            "DOWNLOAD_SECRET (or SUPABASE_KEY) must be set to issue download tokens"
        );
    }

    cachedKey = crypto.scryptSync(secret, KEY_SALT, 32);
    return cachedKey;
}

export function createLearningDownloadToken(
    payload: LearningDownloadTokenPayload
): string {
    const sealed: SealedPayload = { ...payload, exp: Date.now() + TOKEN_TTL_MS };
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
    const body = Buffer.concat([
        cipher.update(JSON.stringify(sealed), "utf8"),
        cipher.final(),
    ]);

    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

export function readLearningDownloadToken(
    token: string
): LearningDownloadTokenPayload {
    const raw = Buffer.from(token, "base64url");
    if (raw.length <= 28) throw new Error("Lien de téléchargement invalide");

    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const body = raw.subarray(28);

    let json: string;
    try {
        const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), iv);
        decipher.setAuthTag(tag);
        json = Buffer.concat([
            decipher.update(body),
            decipher.final(),
        ]).toString("utf8");
    } catch {
        throw new Error("Lien de téléchargement invalide");
    }

    const sealed = JSON.parse(json) as SealedPayload;
    if (!sealed.exp || sealed.exp < Date.now()) {
        throw new Error("Lien de téléchargement expiré");
    }

    const { exp: _exp, ...payload } = sealed;
    return payload;
}

export { TOKEN_TTL_MS as LEARNING_TOKEN_TTL_MS };
