/**
 * Progress of the slow Junia Learning scrapes (enrolment catalogue, course
 * sections), polled by the Webapp while its own request is in flight through
 * GET /learning/progress. Purely advisory: one entry per email, last writer
 * wins, gone when the flow ends — never persisted, never a failure.
 */

export type LearningProgressPhase = "catalogue" | "course";

export interface LearningProgressEntry {
    phase: LearningProgressPhase;
    done: number;
    total: number;
}

const progress = new Map<string, LearningProgressEntry>();

export function setLearningProgress(
    email: string,
    entry: LearningProgressEntry
): void {
    progress.set(email, entry);
}

/** One unit of work finished (a course page, a course section). */
export function bumpLearningProgress(email: string): void {
    const entry = progress.get(email);
    if (entry) {
        entry.done += 1;
    }
}

export function getLearningProgress(
    email: string
): LearningProgressEntry | null {
    return progress.get(email) ?? null;
}

export function clearLearningProgress(email: string): void {
    progress.delete(email);
}
