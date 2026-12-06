/**
 * Progress of the slow Junia Learning scrapes (enrolment catalogue, course
 * sections), polled by the Webapp while its own request is in flight through
 * POST /learning/progress. Purely advisory: one entry per session key (an HMAC
 * of the credentials, see src/utils/credential-key.ts), last writer wins, gone
 * when the flow ends — never persisted, never a failure.
 */

export type LearningProgressPhase = "catalogue" | "course";

export interface LearningProgressEntry {
    phase: LearningProgressPhase;
    done: number;
    total: number;
}

const progress = new Map<string, LearningProgressEntry>();

export function setLearningProgress(
    key: string,
    entry: LearningProgressEntry
): void {
    progress.set(key, entry);
}

/** One unit of work finished (a course page, a course section). */
export function bumpLearningProgress(key: string): void {
    const entry = progress.get(key);
    if (entry) {
        entry.done += 1;
    }
}

export function getLearningProgress(
    key: string
): LearningProgressEntry | null {
    return progress.get(key) ?? null;
}

export function clearLearningProgress(key: string): void {
    progress.delete(key);
}
