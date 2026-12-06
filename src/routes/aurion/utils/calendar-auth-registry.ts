/**
 * In-memory registry of the calendar subscriptions whose Aurion credentials
 * stopped working (the student changed their Aurion password, so the URL
 * froze the old one). Lets the Webapp show a "your calendar sync is broken"
 * banner via POST /aurion/calendar/status.
 *
 * Memory only, like every Mauria cache: a restart empties it and the next
 * failed poll rebuilds it. Any successful scrape for the email clears the
 * mark, so the banner goes away by itself once the subscription works
 * again.
 */

const failedAuth = new Map<string, number>();

const RETENTION_MS = 24 * 60 * 60 * 1000;

function purgeOld(): void {
    const now = Date.now();
    for (const [email, failedAt] of failedAuth) {
        if (now - failedAt > RETENTION_MS) {
            failedAuth.delete(email);
        }
    }
}

export function markCalendarAuthFailure(email: string): void {
    failedAuth.set(email, Date.now());
    purgeOld();
    let recent = 0;
    for (const failedAt of failedAuth.values()) {
        if (Date.now() - failedAt <= RETENTION_MS) {
            recent++;
        }
    }
    console.warn(
        `[aurion-calendar] certain auth failure marked (${failedAuth.size} in registry, ${recent} in the last 24 h)`
    );
}

export function clearCalendarAuthFailure(email: string): void {
    failedAuth.delete(email);
}

export function isCalendarAuthBroken(email: string): boolean {
    const failedAt = failedAuth.get(email);
    if (failedAt === undefined) {
        return false;
    }
    if (Date.now() - failedAt > RETENTION_MS) {
        failedAuth.delete(email);
        return false;
    }
    return true;
}
