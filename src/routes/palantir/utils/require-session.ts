import {
    AurionAuthError,
    SessionManager,
} from "../../aurion/utils/session-manager";

/**
 * Palantir's read routes demanded credentials in their schema and never
 * checked them: the whole index — rooms, groups, and through the lesson titles
 * the teacher names that /palantir/people reserves to admins — was served to
 * anyone who knew the route. Before answering, adopt the caller's cached
 * Aurion session or log in for real.
 *
 * Returns null when the session is good, or the response to send instead.
 */
export async function verifyAurionSession(
    email: string,
    password: string
): Promise<{ status: number; error: string } | null> {
    try {
        await new SessionManager().login(email, password);
        return null;
    } catch (error) {
        if (error instanceof AurionAuthError) {
            return { status: 401, error: "Identifiants Aurion invalides" };
        }
        return { status: 502, error: "Aurion injoignable" };
    }
}
