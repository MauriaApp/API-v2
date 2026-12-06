/**
 * "Calendrier des devoirs surveillés CPGE 2" (2026/2027) — server-side port
 * of the Webapp's DS schedule (Webapp/src/lib/data/ds.ts) and of
 * resolveDsLessons (Webapp/src/lib/utils/ds.ts). CPG2 MPI and PSI only: the
 * Aurion planning shows a generic "DS selon planning" on Fridays, which this
 * table replaces with the real subject and hours in the calendar feed.
 */

import type { CalendarEvent } from "./ics";
import { toIsoInstant, parisWallClock } from "./colles-schedule";

export type DsExam = {
    /** "yyyy-MM-dd" */
    date: string;
    /** "HH:mm", local time */
    start: string;
    end: string;
    /** Free label as printed on the schedule ("Physique 1", "Oraux maths"…) */
    subject: string;
};

const DS_ROOM = "IC2 C854";

const MPI_DS_2026: DsExam[] = [
    { date: "2026-09-11", start: "13:30", end: "15:30", subject: "Fr-Ph lecture" },
    { date: "2026-09-18", start: "13:30", end: "17:30", subject: "Info 1" },
    { date: "2026-09-25", start: "13:30", end: "17:30", subject: "Maths 1" },
    { date: "2026-10-02", start: "13:30", end: "17:30", subject: "Physique 1" },
    { date: "2026-10-09", start: "13:30", end: "17:30", subject: "Info 2" },
    { date: "2026-10-16", start: "08:00", end: "12:00", subject: "Fr-Ph 1" },
    { date: "2026-10-16", start: "13:30", end: "15:30", subject: "Anglais 1" },
    { date: "2026-11-06", start: "13:30", end: "17:30", subject: "Maths 2" },
    { date: "2026-11-13", start: "13:30", end: "17:30", subject: "Physique 2" },
    { date: "2026-11-20", start: "13:30", end: "17:30", subject: "Info 3" },
    { date: "2026-11-27", start: "13:30", end: "17:30", subject: "Maths 3" },
    { date: "2026-12-04", start: "13:30", end: "17:30", subject: "Physique 3" },
    { date: "2026-12-11", start: "13:30", end: "17:30", subject: "Oraux maths" },
    { date: "2026-12-14", start: "08:00", end: "12:00", subject: "Maths" },
    { date: "2026-12-15", start: "08:00", end: "12:00", subject: "Physique" },
    { date: "2026-12-15", start: "13:30", end: "16:30", subject: "Anglais" },
    { date: "2026-12-16", start: "08:00", end: "12:00", subject: "Fr-Ph" },
    { date: "2026-12-16", start: "13:30", end: "15:30", subject: "LV2" },
    { date: "2026-12-17", start: "08:00", end: "12:00", subject: "Info" },
];

const PSI_DS_2026: DsExam[] = [
    { date: "2026-09-11", start: "13:30", end: "15:30", subject: "Fr-Ph lecture" },
    { date: "2026-09-25", start: "13:30", end: "16:30", subject: "Maths 1" },
    { date: "2026-10-02", start: "13:30", end: "15:30", subject: "Physique 1" },
    { date: "2026-10-09", start: "13:30", end: "15:30", subject: "SI 1" },
    { date: "2026-10-16", start: "08:00", end: "12:00", subject: "Fr-Ph 1" },
    { date: "2026-10-16", start: "13:30", end: "15:30", subject: "Anglais 1" },
    { date: "2026-11-06", start: "13:30", end: "16:30", subject: "Maths 2" },
    { date: "2026-11-13", start: "13:30", end: "15:30", subject: "Physique 2" },
    { date: "2026-11-20", start: "13:30", end: "15:30", subject: "SI 2" },
    { date: "2026-11-27", start: "13:30", end: "16:30", subject: "Maths 3" },
    { date: "2026-12-04", start: "13:30", end: "15:30", subject: "Physique 3" },
    { date: "2026-12-11", start: "13:30", end: "17:30", subject: "Oraux maths" },
    { date: "2026-12-14", start: "08:00", end: "12:00", subject: "Physique" },
    { date: "2026-12-15", start: "08:00", end: "12:00", subject: "Maths" },
    { date: "2026-12-15", start: "13:30", end: "16:30", subject: "Anglais" },
    { date: "2026-12-16", start: "08:00", end: "12:00", subject: "Fr-Ph" },
    { date: "2026-12-16", start: "13:30", end: "15:30", subject: "LV2" },
    { date: "2026-12-17", start: "08:00", end: "11:00", subject: "SI" },
];

/** Keyed by the class label returned by the roster resolution. */
const DS_BY_CLASS: Record<string, { room: string; exams: DsExam[] }> = {
    MPI: { room: DS_ROOM, exams: MPI_DS_2026 },
    PSI: { room: DS_ROOM, exams: PSI_DS_2026 },
};

// What Aurion shows on every DS day until the real subject is published.
const PLACEHOLDER = /DS selon planning/i;

/**
 * Swap the generic "DS selon planning" lessons of a CPG2 MPI/PSI planning
 * for the real DS of that day (subject, hours, room) from the hardcoded
 * schedule. Only days Aurion already flags with the placeholder are
 * touched, so a DS Aurion publishes itself is never duplicated. Any other
 * class, or a placeholder on a day the schedule doesn't know, is left as
 * is.
 */
export function resolveDsEvents(
    events: CalendarEvent[],
    className: string | null | undefined
): CalendarEvent[] {
    const schedule = className ? DS_BY_CLASS[className] : undefined;
    if (!schedule) return events;

    const replaced = new Set<string>();
    const kept = events.filter((event) => {
        if (!PLACEHOLDER.test(event.title)) return true;
        const day = event.start.slice(0, 10);
        if (!schedule.exams.some((exam) => exam.date === day)) return true;
        replaced.add(day);
        return false;
    });
    if (replaced.size === 0) return events;

    const type = "DS_SURV";
    const exams = schedule.exams
        .filter((exam) => replaced.has(exam.date))
        .map<CalendarEvent>((exam) => ({
            id: `ds-${className}-${exam.date}-${exam.start}`,
            // Same newline layout as Aurion lessons, so the title parser
            // splits it the same way.
            title: [schedule.room, exam.subject, type, ""].join("\n"),
            start: toIsoInstant(parisWallClock(exam.date, exam.start)),
            end: toIsoInstant(parisWallClock(exam.date, exam.end)),
            allDay: false,
            editable: false,
            className: type,
        }));

    return [...kept, ...exams];
}
