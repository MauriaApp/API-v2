/**
 * Resolution of a student's khôlles class/group from their Aurion email,
 * shared by the /colles/group route and the calendar subscription feed.
 * The roster never leaves this module — only the resulting class/group does.
 */

import { getSupabaseAdmin } from "./supabase";

export type ColleGroup = {
    class: string;
    group: string;
};

type ColleStudentRow = {
    class: string;
    group_name: string;
    first_name: string;
    last_name: string;
};

const MIN_PREFIX_LENGTH = 3;

const normalize = (value: string) =>
    value
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase()
        .replace(/[^a-z]/g, "");

// Aurion logins look like "prenom.nom@ecole.com", with the same separator
// for compound names — and nothing marks where the given name ends and the
// surname begins. Compound given names ("mourad-x-y-z.adegnika") and
// multi-segment surnames ("jean.dupont-durand") already hide the surname
// inside the glued remainder, and a student can have both at once
// ("erika-merveille.ndongmo-zebaze" = "Erika Merveille NDONGMO ZEBAZE"),
// where the surname is the last segments glued but not the last one alone.
// Every suffix of the token list is therefore a surname candidate: the full
// glued remainder, every intermediate suffix, and the last segment alone.
const splitEmail = (email: string) => {
    const local = email.split("@")[0] ?? "";
    const parts = local
        .split(/[._-]+/)
        .map(normalize)
        .filter(Boolean);
    const lastNames = [
        ...new Set(
            parts.slice(1).map((_, i) => parts.slice(i + 1).join(""))
        ),
    ];
    return { firstName: parts[0] ?? "", lastNames };
};

const isPrefixOf = (value: string, prefix: string) =>
    prefix.length >= MIN_PREFIX_LENGTH && value.startsWith(prefix);

// Prefix matching exists to survive truncated surnames in Aurion logins, but
// it's also what let a HEI student ("Gaspard Boutillier", reported 2026-09-17)
// get matched to an unrelated CPG classmate: the roster has no idea which
// filière the caller is actually in. `exact` is true whenever the caller
// isn't confirmed CPG (see `confirmedCpg` below) and disables prefix matching
// entirely, so an unconfirmed caller only ever matches a roster row by full
// name.
const matches = (rosterName: string, emailName: string, exact: boolean) =>
    rosterName === emailName ||
    (!exact &&
        (isPrefixOf(rosterName, emailName) ||
            isPrefixOf(emailName, rosterName)));

// Compound given names ("Mourad Olatodou Kpego Unix") only keep their first
// word in the email address.
const givenName = (row: ColleStudentRow) =>
    normalize(row.first_name.split(" ")[0] ?? "");

// Same matching as the old client-side findColleStudent (Webapp
// src/lib/utils/colles.ts before this moved server-side): given name first,
// surname prefix to break ties, exact surname to break ties on ties.
//
// `confirmedCpg` comes from the caller: the Webapp only sets it once Aurion
// grades positively identify the student as CPG1/CPG2 (detectStudentClass).
// Without that confirmation this function requires an exact full-name match
// (no prefix, no given-name-only fallback) — loose enough to be useful for
// the ~50 known CPG students, strict enough that the rest of Junia's several
// thousand students don't get matched to a stranger's khôlles.
function findColleStudent(
    email: string,
    rows: ColleStudentRow[],
    confirmedCpg: boolean
) {
    const { firstName, lastNames } = splitEmail(email);
    if (!firstName) return null;
    if (!confirmedCpg && !lastNames.some(Boolean)) return null;
    // Too short to tell anyone apart (e.g. "louis.s2026@…"): given name only.
    // Only allowed once the caller is confirmed CPG — otherwise a surname is
    // mandatory.
    const useSurname = confirmedCpg
        ? lastNames.some((name) => name.length >= MIN_PREFIX_LENGTH)
        : true;
    const exact = !confirmedCpg;

    // All classes are searched as one roster: homonyms span them (two Louis,
    // two Thomas, two Théophile…), so stopping at the first class with a
    // single candidate would hand a student someone else's colles.
    const surnameMatch = (row: ColleStudentRow) =>
        lastNames.some((name) =>
            matches(normalize(row.last_name), name, exact)
        );

    const candidates = rows.filter(
        (row) =>
            matches(givenName(row), firstName, exact) &&
            (!useSurname || surnameMatch(row))
    );
    if (candidates.length === 1 && candidates[0]) return candidates[0];

    // Still ambiguous: an exact surname beats a mere prefix.
    const exactSurname = candidates.filter((row) =>
        lastNames.some((name) => normalize(row.last_name) === name)
    );
    if (exactSurname.length === 1 && exactSurname[0]) return exactSurname[0];

    return null;
}

/**
 * The class and khôlles group of the student behind `email`, or null when
 * they are not part of the roster. Throws when Supabase itself fails — the
 * caller decides whether that is fatal.
 */
export async function resolveColleGroup(
    email: string,
    confirmedCpg: boolean
): Promise<ColleGroup | null> {
    const supabaseAdmin = getSupabaseAdmin();
    if (!supabaseAdmin) {
        throw new Error(
            "SUPABASE_SERVICE_KEY is not configured — colles_students sits behind RLS and can't be read with the anon key"
        );
    }
    const { data, error } = await supabaseAdmin
        .from("colles_students")
        .select("class, group_name, first_name, last_name");
    if (error) throw error;

    const match = findColleStudent(
        email,
        (data ?? []) as ColleStudentRow[],
        confirmedCpg
    );
    if (!match) {
        return null;
    }
    return { class: match.class, group: match.group_name };
}
