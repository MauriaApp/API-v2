/**
 * Name matching for the MCP tools that accept a name the caller was given
 * earlier — a Moodle folder, an Aurion document.
 *
 * A model that read `S8 - Réseau` in a listing will retype `s8 reseau` two
 * calls later, and exact bytes are not what it is good at. Case, accents,
 * apostrophes and separators are therefore dropped on both sides before
 * comparing; nothing else is: `TP1` and `TP2` must stay distinct.
 */

export function fold(value: string): string {
    return value
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase()
        .replace(/[’‘]/g, "'")
        .replace(/[\s_-]+/g, " ")
        .trim();
}
