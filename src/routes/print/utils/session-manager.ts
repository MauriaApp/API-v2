import got from "got";
import type { Got } from "got";
import { CookieJar } from "tough-cookie";
import {
    getCachedSession,
    invalidateSession,
    storeSession,
} from "./session-cache";
import { credentialKey } from "../../../utils/credential-key";
import { hashEmail } from "../../aurion/utils/calendar-crypto";

export const PRINT_BASE = "https://print.junia.com/end-user/ui";

/**
 * SafeQ answered with its explicit wrong-credentials redirect (`?error`). It is
 * the only certain sign that the credentials themselves are bad — every other
 * login failure (timeout, 5xx, firewall page) stays ambiguous and must not be
 * reported as invalid credentials.
 */
export class PrintAuthError extends Error {
    constructor() {
        super("Identifiants d'impression invalides");
        this.name = "PrintAuthError";
    }
}

type LoginOptions = {
    /** Log in for real even when a cached session exists. */
    force?: boolean;
};

export class PrintSessionManager {
    private email = "";
    /**
     * Cache key of this session: an HMAC of the credentials, never the email
     * alone (see src/utils/credential-key.ts). Derived on login and kept only
     * for the lifetime of the request.
     */
    private sessionKey = "";
    private cookieJar = new CookieJar();
    private _client?: Got | undefined;

    /**
     * Built lazily so login() can bind the client to the right cookie jar
     * (fresh or cached) before the first request is made.
     *
     * The timeout is not optional: Junia's firewall blackholes banned callers
     * instead of refusing them, so without it a request hangs until the socket
     * dies (~40 s) and the page in the webapp never finishes loading.
     */
    public get client(): Got {
        this._client ??= got.extend({
            cookieJar: this.cookieJar,
            https: { rejectUnauthorized: false },
            timeout: { connect: 10_000, request: 20_000 },
            headers: {
                "User-Agent":
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0",
                Connection: "keep-alive",
            },
            followRedirect: false,
            throwHttpErrors: false,
        });
        return this._client;
    }

    /**
     * Log in to SafeQ, or adopt the cached session for this email when one is
     * still valid. Returns true when a cached session was reused — the
     * password is then not sent to SafeQ at all.
     */
    async login(
        email: string,
        password: string,
        options?: LoginOptions
    ): Promise<boolean> {
        this.email = email;
        this.sessionKey = credentialKey(email, password);

        if (!options?.force) {
            const cached = getCachedSession(this.sessionKey);
            if (cached) {
                this.adoptJar(cached);
                console.log(`[print-session] cache hit (${hashEmail(email)})`);
                return true;
            }
        }

        await this.freshLogin(email, password);
        return false;
    }

    /**
     * Run a print flow, retrying once from a fresh login if a cached session
     * turns out to be stale (SafeQ restart, revoked session…). A stale session
     * makes SafeQ answer with the login page, which surfaces as an error inside
     * the flow — so any error on a cached session is worth one fresh retry.
     */
    async run<T>(
        email: string,
        password: string,
        flow: () => Promise<T>
    ): Promise<T> {
        const fromCache = await this.login(email, password);
        try {
            return await flow();
        } catch (error) {
            if (!fromCache) {
                throw error;
            }
            console.warn(
                `[print-session] cached session failed (${hashEmail(email)}), retrying with a fresh login`
            );
            invalidateSession(this.sessionKey);
            await this.login(email, password, { force: true });
            return await flow();
        }
    }

    /** Create a fresh SafeQ session and cache its cookie jar. */
    private async freshLogin(email: string, password: string): Promise<void> {
        this.adoptJar(new CookieJar());

        const page = await this.client.get(`${PRINT_BASE}/login`);
        const csrf = page.body.match(/name="_csrf"[^>]*value="([^"]+)"/)?.[1];
        if (!csrf) {
            throw new Error("Token CSRF de connexion introuvable");
        }

        const response = await this.client.post(
            `${PRINT_BASE}/j_spring_security_check`,
            {
                body: new URLSearchParams({
                    username: email,
                    password,
                    _csrf: csrf,
                }).toString(),
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                },
            }
        );

        if (response.statusCode !== 302) {
            throw new Error(`Login échoué, code HTTP ${response.statusCode}`);
        }

        // SafeQ answers 302 both ways: a rejected login redirects back to the
        // login page with `?error`, an accepted one to the dashboard. Relying
        // on the presence of a Set-Cookie header instead would call a rejected
        // login a success.
        const location = String(response.headers.location ?? "");
        if (location.includes("error") || location.includes("/login")) {
            throw new PrintAuthError();
        }

        storeSession(this.sessionKey, this.cookieJar);
        console.log(`[print-session] cache miss, fresh login (${hashEmail(email)})`);
    }

    /** Point the client at `cookieJar` and drop the current got instance. */
    private adoptJar(cookieJar: CookieJar): void {
        this.cookieJar = cookieJar;
        this._client = undefined;
    }
}
