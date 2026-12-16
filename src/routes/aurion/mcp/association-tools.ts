/**
 * Association directory over MCP.
 *
 * The one tool that does not read the student's own data: this is the public
 * directory Mauria already shows in its own page, the same rows for everyone.
 * It is therefore cacheable across users and costs nothing to expose.
 *
 * The matching is deliberately loose and OR-shaped: the caller passes several
 * words to widen a search ("sport", "basket", "ballon"), and an association is
 * kept as soon as one of them appears in its name or its description. Case,
 * accents, separators and a trailing plural are ignored — a model retyping
 * "Basket-Ball" as "basket ball" must find it. `unmatchedKeywords` says which
 * words found nothing, so the caller can try a synonym instead of concluding
 * that no such association exists.
 */

import { fold } from "../../../utils/match-name";
import { getAssos } from "../../supa-data/associations";
import { McpToolError } from "./errors";

/** The directory changes a few times a year at most. */
const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_RESULTS = 50;
const MAX_KEYWORDS = 12;

interface Association {
    name: string;
    description: string;
    contact: string;
    image?: string;
}

let cache: { expires: number; value: Association[] } | null = null;

/** Cached copy of the directory: shared, not per student. */
async function associations(): Promise<Association[]> {
    if (cache && cache.expires > Date.now()) {
        return cache.value;
    }
    const value = (await getAssos()) as Association[];
    cache = { expires: Date.now() + CACHE_TTL_MS, value };
    return value;
}

/** `sports` and `sport` are the same word for a search box. */
function stem(word: string): string {
    return word.length > 4 && word.endsWith("s") ? word.slice(0, -1) : word;
}

/**
 * Substring first, then word-level comparison on the stem: `sport` has to be
 * found in `sports`, which substring matching alone misses.
 */
function containsSomewhere(text: string, needle: string): boolean {
    const haystack = fold(text);
    if (haystack.includes(needle)) {
        return true;
    }
    const wanted = stem(needle);
    return haystack
        .split(/[\s,.;:!?()"'«»/\\]+/)
        .some((word) => word.length > 0 && stem(word) === wanted);
}

export async function findAssociations(
    args: Record<string, unknown>
): Promise<unknown> {
    const raw = Array.isArray(args.keywords)
        ? args.keywords.filter(
              (entry): entry is string => typeof entry === "string"
          )
        : [];
    const keywords = [...new Set(raw.map((keyword) => keyword.trim()).filter(Boolean))]
        .slice(0, MAX_KEYWORDS)
        .map(fold);
    if (keywords.length === 0) {
        throw new McpToolError(
            "`keywords` doit contenir au moins un mot (nom, thème, activité : « basket », « musique », « humanitaire »)."
        );
    }

    const directory = await associations();
    const matchedKeywords = new Set<string>();
    let found = 0;
    const matches: Array<{ name: string; matched: string[] }> = [];

    for (const association of directory) {
        const haystack = `${association.name} ${association.description}`;
        const hits = keywords.filter((keyword) =>
            containsSomewhere(haystack, keyword)
        );
        if (hits.length === 0) {
            continue;
        }
        for (const hit of hits) {
            matchedKeywords.add(hit);
        }
        found += 1;
        if (matches.length < MAX_RESULTS) {
            matches.push({ name: association.name, matched: hits });
        }
    }

    const unmatchedKeywords = keywords.filter(
        (keyword) => !matchedKeywords.has(keyword)
    );

    return {
        keywords,
        total: directory.length,
        count: matches.length,
        truncated: found > matches.length,
        matches,
        ...(unmatchedKeywords.length > 0 ? { unmatchedKeywords } : {}),
        ...(matches.length === 0
            ? {
                  note: "Aucune association ne correspond. Le répertoire est public et couvre les assos du campus : essayer un synonyme ou un thème plus large (« sport », « culture », « solidaire ») plutôt que de conclure qu'il n'y en a pas.",
                  hint: "Pour la description et le contact d'une association, appeler campus_get_association avec son nom.",
              }
            : {}),
    };
}

/**
 * One association, in full. The search tool only hands out names — a directory
 * of sixty descriptions would flood a context for a question that usually wants
 * two of them.
 */
export async function getAssociation(
    args: Record<string, unknown>
): Promise<unknown> {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (!name) {
        throw new McpToolError(
            "`name` est requis, exactement tel que renvoyé par `campus_find_associations`."
        );
    }

    const directory = await associations();
    const target = fold(name);
    const exact = directory.filter((asso) => fold(asso.name) === target);
    const matches =
        exact.length > 0
            ? exact
            : directory.filter((asso) => fold(asso.name).startsWith(target));

    if (matches.length === 1) {
        const asso = matches[0] as Association;
        return {
            name: asso.name,
            description: asso.description,
            contact: asso.contact,
            // Avatars are either an uploaded URL or generated from Instagram;
            // anything else (a data URL) would be megabytes in the context.
            ...(/^https?:\/\//.test(asso.image ?? "")
                ? { imageUrl: asso.image }
                : {}),
        };
    }

    if (matches.length > 1) {
        throw new McpToolError(
            `« ${name} » est ambigu : ${matches
                .slice(0, 6)
                .map((asso) => asso.name)
                .join(", ")}. Envoyer le nom complet.`
        );
    }
    throw new McpToolError(
        `Aucune association nommée « ${name} ». Utiliser campus_find_associations avec des mots-clés pour retrouver le nom exact.`
    );
}
