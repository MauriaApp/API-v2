// Aurion's location block can contain notes or an alphabetical exam-room
// assignment. These formats are also recognized by Webapp's exam-rooms.ts.
const ROOM_RANGE_ARROW =
    /^(?:de\s+)?(.+?)\s+[àa]\s+(.+?)\s*(?:--+>|->|→|=>)\s*(.+)$/i;
const ROOM_RANGE_COLON =
    /^(?:[Dd]e\s+)?([A-ZÀ-ÖØ-Þ][A-ZÀ-ÖØ-Þ'’ -]*(?:\s+[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'’-]+)?)\s+à\s+([A-ZÀ-ÖØ-Þ][A-ZÀ-ÖØ-Þ'’ -]*(?:\s+[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'’-]+)?)\s*:\s*(.+)$/;
const NAME_BOUND = /^[A-Za-zÀ-ÖØ-öø-ÿ'’ -]+$/;
const PLACE_START =
    /^(?:[A-Z]{2,3}\s+)?(?:\d{2,4}[A-Za-z]{0,2}|(?:[A-Za-z]{1,4}\d{1,4}|[A-Za-z]{1,4}\s\d{2,4})[A-Za-z]{0,2}|salle|amphi|amphith[ée]âtre|labo|campus|b[âa]timent|atelier|halle|distanciel|visio|theia|classlab)\b/i;
const KNOWN_VENUE =
    /\b(?:ozanam|palais\s+rameau|espace\s+projet|coworking|la\s+halle|classlab|ccg|jnd|edf|marie-?h\s?olla|food\s?lab)\b/i;
const EXTRA_TIME =
    /^(?:(?:salle|horaire)\s+(?:tt|tiers[\s-]*temps)\b|(?:tt|tiers[\s-]*temps)\s*:)/i;
const INSTRUCTION =
    /^(?:aucun\s+documents?\b|tous\s+documents?\b|documents?\s+(?:autoris|interdit)|calculatrice\b|examen\s+sur\b|pensez\s+[àa]\b|ordinateur\b|sans\s+documents?\b|interdiction\b|note\s*:|consigne)/i;

const normalizeName = (name: string): string =>
    name.normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[-'’.]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();

const isRoomLabel = (line: string): boolean => {
    if (EXTRA_TIME.test(line) || INSTRUCTION.test(line)) return false;
    const label = line.replace(/_+/g, " ");
    return PLACE_START.test(label) || KNOWN_VENUE.test(label);
};

export function resolveCalendarRoom(lines: string[], studentEmail?: string): string {
    const ranges = lines.flatMap((line) => {
        const match = ROOM_RANGE_ARROW.exec(line) ?? ROOM_RANGE_COLON.exec(line);
        if (!match) return [];
        const from = match[1]?.trim() ?? "";
        const to = match[2]?.trim() ?? "";
        const room = match[3]?.trim() ?? "";
        return NAME_BOUND.test(from) && NAME_BOUND.test(to) && isRoomLabel(room)
            ? [{ from, to, room }]
            : [];
    });

    if (ranges.length > 0) {
        const login = studentEmail?.split("@")[0] ?? "";
        const dot = login.indexOf(".");
        const last = dot > 0 ? normalizeName(login.slice(dot + 1).replace(/\d+$/, "")) : "";
        const full = `${last} ${normalizeName(login.slice(0, dot))}`.trim();
        const keyFor = (bound: string) => {
            if (bound.length === 1) return last.slice(0, 1);
            return /[a-zà-öø-ÿ]/.test(bound) ? full : last;
        };
        const matchingRooms = last
            ? new Set(ranges.filter(({ from, to }) => {
                const start = normalizeName(from);
                const end = normalizeName(to);
                const upperKey = keyFor(to);
                return keyFor(from) >= start && (upperKey <= end || upperKey.startsWith(`${end} `));
            }).map(({ room }) => room))
            : new Set<string>();

        if (matchingRooms.size === 1) return [...matchingRooms].join("");
        return [...new Set(ranges.map(({ room }) => room))].join(" / ");
    }

    return lines.find(isRoomLabel) ?? "";
}

/** Put the useful part first in calendar titles with limited display space. */
export function compactCalendarRoom(location: string): string {
    const rooms = location.split(" / ").map((label) => {
        const [room = "", campus] = label.split(",").map((part) => part.trim());
        const shortRoom = (room.split(" - ")[0] ?? "").replace(/^salle\s+/i, "");
        const campusCode = campus && /^[A-Z][A-Z0-9]{1,5}$/i.test(campus);
        const hasRoomCode = /^salle\s+/i.test(room) || /^[A-Z]?\d{2,4}[A-Z]?$/i.test(shortRoom);
        const compact = campusCode && hasRoomCode &&
            !shortRoom.toUpperCase().startsWith(campus.toUpperCase())
            ? `${campus} ${shortRoom}`
            : shortRoom;
        return compact.replace(/_\d+[A-Za-z]+.*$/, "").replace(/_/g, " ").trim();
    });
    return [...new Set(rooms.filter(Boolean))].join(" / ");
}
