/**
 * In-memory registry of the interactive Junia Learning logins in flight.
 *
 * A login is a two-phase conversation with the user: `start` drives the
 * Microsoft credentials post and the A2F push, then the Webapp polls
 * `status` while the user approves the notification. The attempt keeps the
 * ests flow (cookies, tokens, auth session) between the calls; it never
 * stores credentials. Attempts expire on their own after a few minutes —
 * Microsoft kills the auth session well before that.
 */

import { randomUUID } from "crypto";
import { credentialKey } from "../../../utils/credential-key";
import {
    LearningLoginError,
    MicrosoftLoginFlow,
} from "./ms-login-flow";
import { storeLearningSession } from "./learning-session-cache";

export type LearningLoginAttemptState =
    /** Waiting for the user to approve the A2F. */
    | "pending"
    /** Session established, data requests can go. */
    | "approved"
    /** Denied, expired or failed — the modal shows the error. */
    | "failed";

export interface LearningLoginAttemptStatus {
    state: LearningLoginAttemptState;
    /** The number-matching code to display, when Microsoft sent one. */
    code: string | null;
    error: string | null;
}

interface Attempt {
    id: string;
    email: string;
    /** Digest of the credentials: the key its Moodle session is cached under. */
    key: string;
    flow: MicrosoftLoginFlow;
    code: string | null;
    state: LearningLoginAttemptState;
    error: string | null;
    /** Serializes concurrent status polls into a single EndAuth call. */
    polling: Promise<"pending" | "approved"> | null;
    createdAt: number;
}

/** Microsoft's auth session lives a couple of minutes at most. */
const ATTEMPT_TTL_MS = 5 * 60 * 1000;

const attempts = new Map<string, Attempt>();

function purgeExpired(): void {
    const now = Date.now();
    for (const [id, attempt] of attempts) {
        if (now - attempt.createdAt > ATTEMPT_TTL_MS) {
            attempts.delete(id);
        }
    }
}

export class LearningLoginAttemptError extends Error {
    constructor(message: string, public readonly reason: string) {
        super(message);
        this.name = "LearningLoginAttemptError";
    }
}

/**
 * Drive a login up to the A2F prompt and register the attempt. Returns the
 * attempt id and the code to display; the state is `approved` right away
 * when the account has no A2F (or a cached session already exists).
 */
export async function startLearningLogin(
    email: string,
    password: string
): Promise<LearningLoginAttemptStatus & { attemptId: string }> {
    purgeExpired();
    const flow = new MicrosoftLoginFlow();
    const attempt: Attempt = {
        id: randomUUID(),
        email,
        key: credentialKey(email, password),
        flow,
        code: null,
        state: "pending",
        error: null,
        polling: null,
        createdAt: Date.now(),
    };
    try {
        const { mfaCode, moodleState } = await flow.begin(email, password);
        if (mfaCode === null && moodleState) {
            // No A2F: the login completed on its own.
            storeLearningSession(attempt.key, flow.cookieJar, moodleState);
            attempt.state = "approved";
            attempts.set(attempt.id, attempt);
            return { attemptId: attempt.id, state: "approved", code: null, error: null };
        }
        attempt.code = mfaCode;
        attempts.set(attempt.id, attempt);
        return {
            attemptId: attempt.id,
            state: "pending",
            code: mfaCode,
            error: null,
        };
    } catch (error) {
        if (error instanceof LearningLoginError) {
            throw new LearningLoginAttemptError(error.message, error.reason);
        }
        throw error;
    }
}

/**
 * One A2F poll for an attempt. On approval, finishes the OIDC round trip and
 * stores the Moodle session under the attempt's email.
 */
export async function pollLearningLogin(
    attemptId: string
): Promise<LearningLoginAttemptStatus> {
    purgeExpired();
    const attempt = attempts.get(attemptId);
    if (!attempt) {
        return {
            state: "failed",
            code: null,
            error: "Tentative de connexion expirée, relancez la connexion",
        };
    }
    if (attempt.state !== "pending") {
        return {
            state: attempt.state,
            code: attempt.code,
            error: attempt.error,
        };
    }

    attempt.polling ??= attempt.flow.poll().finally(() => {
        attempt.polling = null;
    });
    try {
        const result = await attempt.polling;
        if (result === "pending") {
            return {
                state: "pending",
                code: attempt.code,
                error: null,
            };
        }
        const moodleState = await attempt.flow.complete();
        storeLearningSession(attempt.key, attempt.flow.cookieJar, moodleState);
        attempt.state = "approved";
        return { state: "approved", code: attempt.code, error: null };
    } catch (error) {
        attempt.state = "failed";
        attempt.error =
            error instanceof Error ? error.message : "Erreur inconnue";
        return { state: "failed", code: attempt.code, error: attempt.error };
    }
}

/** Drop a failed attempt — a retry starts a fresh flow. */
export function clearLearningLoginAttempt(attemptId: string): void {
    attempts.delete(attemptId);
}
