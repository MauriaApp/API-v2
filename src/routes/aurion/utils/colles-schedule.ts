/**
 * Khôlles events for the calendar subscription feed — server-side port of
 * the Webapp's buildCollesLessons (Webapp/src/lib/utils/colles.ts). The
 * schedule is keyed by Paris wall-clock times; the feed runs on Fly (UTC),
 * so every wall-clock time is converted to a real instant, DST included.
 */

import type { CalendarEvent } from "./ics";
import { COLLES_CLASSES } from "./colles-schedule-data";

const COLLE_DURATION_MINUTES = 60;

// French labels, matching the Webapp's fr-FR locale (the feed is French).
const TYPE_LABEL = "Khôlle";
const SUBJECT_LABELS: Record<string, string> = {
    maths: "Maths",
    physics: "Physique",
    english: "Anglais",
    cs: "Info",
    engineering: "SI",
};

// Offset of Europe/Paris (in ms) at the given instant.
function parisOffsetMs(instantMs: number): number {
    const date = new Date(instantMs);
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Europe/Paris",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
    }).formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes): number =>
        Number(parts.find((part) => part.type === type)?.value ?? "0");
    const asUtc = Date.UTC(
        get("year"),
        get("month") - 1,
        get("day"),
        get("hour"),
        get("minute"),
        get("second")
    );
    return asUtc - instantMs;
}

/**
 * A Paris wall-clock time ("2026-12-07" at "17:30") as a UTC instant. The
 * naive reading is first taken as UTC, then corrected by the Paris offset
 * of that moment — one iteration is exact except within the instant of a
 * DST switch itself.
 */
export function parisWallClock(dateISO: string, time: string): number {
    const naive = Date.parse(`${dateISO}T${time}:00Z`);
    return naive - parisOffsetMs(naive);
}

export function toIsoInstant(ms: number): string {
    return new Date(ms).toISOString();
}

/**
 * Every khôlle of the student's class/group, as planning events within
 * [startMs, endMs]. The weekStarts span the whole year, so the full
 * schedule is built and only the window is kept.
 */
export function buildColleEvents(
    className: string,
    group: string,
    startMs: number,
    endMs: number
): CalendarEvent[] {
    const collesClass = COLLES_CLASSES.find((c) => c.label === className);
    if (!collesClass) return [];
    const weeks = collesClass.groups[group] ?? [];

    const events: CalendarEvent[] = [];
    weeks.forEach((codes, weekIndex) => {
        const weekStart = collesClass.weekStarts[weekIndex];
        if (!weekStart) return;

        codes.forEach((code) => {
            const slot = collesClass.slots[code];
            if (!slot) return;

            // weekday 1 = Monday, the week starts on Monday.
            const dayOffset = slot.weekday - 1;
            const day = new Date(`${weekStart}T12:00:00Z`);
            day.setUTCDate(day.getUTCDate() + dayOffset);
            const dayISO = day.toISOString().slice(0, 10);

            const start = parisWallClock(dayISO, slot.start);
            const end = start + COLLE_DURATION_MINUTES * 60_000;
            if (end < startMs || start > endMs) return;

            const subject = SUBJECT_LABELS[slot.subject] ?? slot.subject;
            events.push({
                id: `colle-${collesClass.id}-${group}-${weekIndex + 1}-${code}`,
                // Same newline layout as Aurion lessons, so the title parser
                // splits it the same way.
                title: [
                    slot.room,
                    `Khôlle ${subject}`,
                    TYPE_LABEL,
                    slot.teacher,
                ].join("\n"),
                start: toIsoInstant(start),
                end: toIsoInstant(end),
                allDay: false,
                editable: false,
                className: "est-colle",
            });
        });
    });

    return events;
}
