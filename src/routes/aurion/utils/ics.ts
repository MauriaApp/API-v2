/**
 * Minimal RFC 5545 (ICS) generator for calendar subscriptions.
 *
 * Hand-made on purpose (no dependency): a subscription feed only needs
 * VEVENTs with stable UIDs, Paris-timezone timestamps and escaped text.
 * UID stability is what makes a modified event replace the old one in
 * calendar apps instead of duplicating itself.
 */

import { createHash } from "crypto";
import { compactCalendarRoom, resolveCalendarRoom } from "./calendar-rooms";

export type CalendarEvent = {
    id: string;
    title: string;
    start: string;
    end: string;
    allDay: boolean;
    editable: boolean;
    className: string;
    /** Verbatim description for synthesized (non-Aurion) events. */
    description?: string;
};

const CRLF = "\r\n";

/** Escape a text value: backslash first, then semicolons, commas, newlines. */
function escapeText(value: string): string {
    return value
        .replace(/\\/g, "\\\\")
        .replace(/;/g, "\\;")
        .replace(/,/g, "\\,")
        .replace(/\r\n/g, "\\n")
        .replace(/\r/g, "\\n")
        .replace(/\n/g, "\\n");
}

/**
 * Fold long content lines at 75 octets, byte-aware so a multibyte character
 * is never cut in half. Continuation lines start with a space.
 */
function foldLine(line: string): string {
    const bytes = Buffer.from(line, "utf8");
    if (bytes.length <= 75) {
        return line;
    }
    const parts: string[] = [];
    let offset = 0;
    let first = true;
    while (offset < bytes.length) {
        const limit = first ? 75 : 74;
        let end = Math.min(offset + limit, bytes.length);
        while (end > offset && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
            end--;
        }
        parts.push(
            (first ? "" : " ") +
                bytes.subarray(offset, end).toString("utf8")
        );
        offset = end;
        first = false;
    }
    return parts.join(CRLF);
}

// Aurion writes offsets as "+0100" (no colon), like the Webapp's parser.
function toDate(iso: string): Date | null {
    const normalized = iso.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
    const date = new Date(normalized);
    return Number.isNaN(date.getTime()) ? null : date;
}

const parisFormatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
});

type ParisParts = {
    date: string; // YYYYMMDD
    time: string; // HHMMSS
};

function toParisParts(date: Date): ParisParts {
    const parts = parisFormatter.formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes): string =>
        parts.find((part) => part.type === type)?.value ?? "00";
    return {
        date: `${get("year")}${get("month")}${get("day")}`,
        time: `${get("hour")}${get("minute")}${get("second")}`,
    };
}

/** All-day dates in Paris, as YYYYMMDD. */
function toParisDay(date: Date): string {
    return toParisParts(date).date;
}

function nextDay(day: string): string {
    const date = new Date(
        `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T12:00:00Z`
    );
    date.setUTCDate(date.getUTCDate() + 1);
    return date.toISOString().slice(0, 10).replace(/-/g, "");
}

// Aurion titles are fixed fields joined by newlines — room, free-text note,
// course, type, (time range), teacher — and any of them can be blank. Same
// parsing logic as the Webapp's parseFromTitle (src/lib/utils/home.ts),
// minus the i18n formatting: the type is anchored right before the time
// range and positions are counted from there.
const timeRange = /^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/;

type ParsedTitle = {
    course: string;
    location: string;
    type: string;
    teacher: string;
    notes: string;
};

function parseTitle(title: string, studentEmail?: string): ParsedTitle {
    const lines = title.split("\n").map((line) => line.trim());
    const timeIndex = lines.findIndex((line) => timeRange.test(line));
    const typeIndex = timeIndex === -1 ? lines.length - 2 : timeIndex - 1;

    if (typeIndex < 2) {
        // Not enough lines to hold the fields: an event the user created
        // himself.
        const filled = lines.filter(Boolean);
        // Resolve the room when the line is one, otherwise keep the raw
        // first line: such an event has no other location to lose.
        const room =
            filled.length > 1
                ? resolveCalendarRoom(filled.slice(0, 1), studentEmail)
                : "";
        return {
            course: filled[1] ?? filled[0] ?? title,
            location: room || (filled[0] ?? ""),
            type: filled[2] ?? "",
            teacher: filled[3] ?? "",
            notes: "",
        };
    }

    const course = lines[typeIndex - 1] ?? "";
    const teacher =
        lines
            .slice(typeIndex + 1)
            .find((line) => line && !timeRange.test(line)) ?? "";
    const leading = lines.slice(0, typeIndex - 1).filter(Boolean);
    const location = resolveCalendarRoom(leading, studentEmail);
    const note = leading.filter((line) => line !== location);

    return {
        course: course || note.join(" "),
        location,
        type: lines[typeIndex] ?? "",
        teacher,
        // Exam instructions and the alphabetical room split Aurion writes
        // above the course name: only kept when a course name exists, since
        // they then stand in for it otherwise.
        notes: course ? note.join("\n") : "",
    };
}

/**
 * What makes two events the same one across scrapes: Aurion regenerates its
 * ids on every schedule load, so a hash of the content is what identifies an
 * event. Also what dedupes an event carried by our history and re-served by
 * Aurion.
 */
export function eventKey(event: CalendarEvent): string {
    return `${event.title}|${event.start}|${event.end}`;
}

/**
 * Stable UID from the event's content. Aurion regenerates its event ids on
 * every schedule load, so its ids cannot identify an event across scrapes —
 * a hash of title + start + end can. A moved or edited event gets a new
 * UID and the old occurrence disappears from the feed, which calendar
 * clients handle as a replacement.
 */
function eventUid(event: CalendarEvent): string {
    return `${createHash("sha1").update(eventKey(event)).digest("hex")}@mauria.fr`;
}

const FEED_HEADERS = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Mauria//Planning Aurion//FR",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:Mauria",
    "X-WR-TIMEZONE:Europe/Paris",
    // Refresh hint for calendar apps, not a contract. Kept low on purpose:
    // the server cache absorbs the polls, and a 12 h hint delayed every new
    // or moved course by half a day in Google Calendar.
    "X-PUBLISHED-TTL:PT1H",
];

const PARIS_VTIMEZONE = [
    "BEGIN:VTIMEZONE",
    "TZID:Europe/Paris",
    "BEGIN:DAYLIGHT",
    "TZOFFSETFROM:+0100",
    "TZOFFSETTO:+0200",
    "TZNAME:CEST",
    "DTSTART:19700329T020000",
    "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
    "END:DAYLIGHT",
    "BEGIN:STANDARD",
    "TZOFFSETFROM:+0200",
    "TZOFFSETTO:+0100",
    "TZNAME:CET",
    "DTSTART:19701025T030000",
    "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
    "END:STANDARD",
    "END:VTIMEZONE",
];

function eventLines(event: CalendarEvent, studentEmail?: string): string[] {
    const start = toDate(event.start);
    const end = toDate(event.end);
    if (!start || !end) {
        return [];
    }

    const lines = ["BEGIN:VEVENT", `UID:${eventUid(event)}`];

    if (event.allDay) {
        const startDay = toParisDay(start);
        const endDay = toParisDay(end);
        lines.push(`DTSTART;VALUE=DATE:${startDay}`);
        // DTEND is exclusive for dates: a same-day end covers one day.
        lines.push(
            `DTEND;VALUE=DATE:${endDay > startDay ? endDay : nextDay(startDay)}`
        );
    } else {
        const startParts = toParisParts(start);
        const endParts = toParisParts(end);
        lines.push(`DTSTART;TZID=Europe/Paris:${startParts.date}T${startParts.time}`);
        lines.push(`DTEND;TZID=Europe/Paris:${endParts.date}T${endParts.time}`);
    }

    // Synthesized events (degraded-state messages) carry their text
    // verbatim: the title is the summary, there is no room or teacher to
    // parse out of it.
    if (event.description !== undefined) {
        lines.push(`SUMMARY:${escapeText(event.title)}`);
        if (event.description) {
            lines.push(`DESCRIPTION:${escapeText(event.description)}`);
        }
        lines.push("END:VEVENT");
        return lines;
    }

    const parsed = parseTitle(event.title, studentEmail);
    const course =
        parsed.course || parsed.type || event.title.split("\n")[0] || "Cours";
    const room = compactCalendarRoom(parsed.location);
    const summary = room && room !== course ? `${room} · ${course}` : course;
    lines.push(`SUMMARY:${escapeText(summary)}`);
    if (parsed.location) {
        lines.push(`LOCATION:${escapeText(parsed.location)}`);
    }
    const description =
        event.description ??
        [[parsed.type, parsed.teacher].filter(Boolean).join(" — "), parsed.notes]
            .filter(Boolean)
            .join("\n\n");
    if (description) {
        lines.push(`DESCRIPTION:${escapeText(description)}`);
    }

    lines.push("END:VEVENT");
    return lines;
}

/** Build the subscription ICS for a window of Aurion planning events. */
export function buildIcs(events: CalendarEvent[], studentEmail?: string): string {
    const lines = [...FEED_HEADERS, ...PARIS_VTIMEZONE];
    for (const event of events) {
        lines.push(...eventLines(event, studentEmail));
    }
    lines.push("END:VCALENDAR");
    return lines.map(foldLine).join(CRLF) + CRLF;
}

/** A one-line all-day event happening today (Paris), for degraded states. */
export function makeMessageEvent(summary: string, description?: string): CalendarEvent {
    const start = toParisDay(new Date());
    const date = `${start.slice(0, 4)}-${start.slice(4, 6)}-${start.slice(6, 8)}`;
    const slug = createHash("sha1").update(summary).digest("hex").slice(0, 12);
    return {
        id: `mauria-${slug}`,
        title: summary,
        start: `${date}T00:00:00+01:00`,
        end: `${date}T00:00:00+01:00`,
        allDay: true,
        editable: false,
        className: "",
        ...(description !== undefined ? { description } : {}),
    };
}

/** An ICS whose single event carries `summary` — valid, but informational. */
export function buildMessageIcs(
    summary: string,
    description?: string
): string {
    return buildIcs([makeMessageEvent(summary, description)]);
}
