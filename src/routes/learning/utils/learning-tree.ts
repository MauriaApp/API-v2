/**
 * Paths over the Junia Learning catalogue: `JUNIA/S8/Cloud/Chapitre 1/notes.pdf`.
 *
 * Moodle identifies everything by numeric ids or by opaque `mod/...` URLs, and
 * an assistant re-deriving those from a page it just read is exactly the kind
 * of state a stateless MCP endpoint cannot keep. So the tree is flattened into
 * human-readable paths here: every listing returns the full path of every child,
 * and a path is what the caller passes back in. The resolver never concatenates
 * anything it was given into a URL — a path is only ever compared against the
 * names Moodle answered, so a caller cannot steer a request at another host.
 *
 * Sections count as folders. A course page renders its resources chapter by
 * chapter, and a student looking for "le poly du chapitre 3" thinks in chapters,
 * not in course ids.
 *
 * Caches are per (sessionKey, node) with a short TTL: one navigation costs a
 * Moodle page per level, and a model exploring three levels deep would otherwise
 * pay for the same pages in every turn. Entries are names and urls only — a few
 * kilobytes, evicted FIFO.
 */

import type {
    LearningCategoryPage,
    LearningCourseContents,
    LearningFolderFile,
} from "../../../types/learning";
import type { JuniaLearning } from "../learning";
import { fold } from "../../../utils/match-name";
import { LearningLoginRequiredError } from "./learning-session-cache";

/** A place a path can point at. */
type LearningNode =
    | { kind: "root" }
    | { kind: "category"; id: number }
    | { kind: "course"; id: number }
    | { kind: "section"; courseId: number; index: number }
    | { kind: "folder"; url: string };

/** What a listed child is, from the caller's point of view. */
export type ChildKind =
    | "category"
    | "course"
    | "section"
    | "folder"
    | "file"
    | "activity";

export interface LearningChild {
    /** Display name, unique among its siblings (`#2` appended on a clash). */
    name: string;
    /** Name as Moodle spells it, without the disambiguating suffix. */
    rawName: string;
    /** Absolute path, no trailing slash. */
    path: string;
    kind: ChildKind;
    /** Moodle module type, for files and activities (pdf, quiz, page...). */
    type?: string;
    /** Present when the child can be listed further. */
    node?: LearningNode;
    /** Present for files and activities. */
    url?: string;
}

export interface LearningListing {
    path: string;
    kind: ChildKind | "root";
    parent: string | null;
    children: LearningChild[];
}

/** A navigation problem the caller can fix, unlike a Moodle failure. */
export class LearningPathError extends Error {}

export interface LearningMatch {
    name: string;
    path: string;
    kind: ChildKind;
    type?: string;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 256;
const SCRAPE_TIMEOUT_MS = 25_000;
/** A tiles-format course fetches one page per section, up to 30 of them. */
const COURSE_TIMEOUT_MS = 45_000;

const cache = new Map<string, { expires: number; value: unknown }>();

/**
 * The same six-line helper the MCP tools duplicate: a hanging Moodle page must
 * not hold a tool call open, and sharing it would make this module depend on the
 * MCP layer for six lines.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`Junia Learning n'a pas répondu en ${ms} ms`)),
            ms
        );
        timer.unref?.();
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            }
        );
    });
}

function memo<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) {
        return Promise.resolve(hit.value as T);
    }
    return load().then((value) => {
        if (cache.size >= CACHE_MAX_ENTRIES) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) {
                cache.delete(oldest);
            }
        }
        cache.set(key, { expires: Date.now() + CACHE_TTL_MS, value });
        return value;
    });
}

export function splitPath(path: string | undefined): string[] {
    if (!path) {
        return [];
    }
    return path
        .split("/")
        .map((segment) => segment.trim())
        .filter(Boolean);
}

/**
 * Turn the raw children of one level into path-bearing entries. Two files named
 * `notes.pdf` in the same folder would otherwise be indistinguishable, and the
 * caller would have to guess: both get a `#1`/`#2` suffix, which the listing
 * shows and the resolver accepts.
 */
function nameChildren(
    parentPath: string,
    entries: Array<Omit<LearningChild, "name" | "path">>
): LearningChild[] {
    const counts = new Map<string, number>();
    for (const entry of entries) {
        const key = fold(entry.rawName);
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const seen = new Map<string, number>();
    return entries.map((entry) => {
        const key = fold(entry.rawName);
        const ordinal = (seen.get(key) ?? 0) + 1;
        seen.set(key, ordinal);
        const duplicated = (counts.get(key) ?? 0) > 1;
        const name = duplicated ? `${entry.rawName}#${ordinal}` : entry.rawName;
        return { ...entry, name, path: `${parentPath}/${name}` };
    });
}

async function categoryChildren(
    learning: JuniaLearning,
    sessionKey: string,
    categoryId: number | null,
    path: string
): Promise<LearningChild[]> {
    const page: LearningCategoryPage = await memo(
        `category:${sessionKey}:${categoryId ?? "root"}`,
        () =>
            withTimeout(
                learning.getCategory(categoryId ?? undefined),
                SCRAPE_TIMEOUT_MS
            )
    );
    const entries: Array<Omit<LearningChild, "name" | "path">> = [
        ...page.categories.map((category) => ({
            rawName: category.name,
            kind: "category" as ChildKind,
            node: { kind: "category" as const, id: category.id },
        })),
        ...page.courses.map((course) => ({
            rawName: course.name,
            kind: "course" as ChildKind,
            node: { kind: "course" as const, id: course.id },
        })),
    ];
    return nameChildren(path, entries);
}

async function contentsOf(
    learning: JuniaLearning,
    sessionKey: string,
    courseId: number
): Promise<LearningCourseContents> {
    // One course page plus one request per section: worth caching on its own,
    // since listing the sections and then opening one would pay for it twice.
    return memo(`contents:${sessionKey}:${courseId}`, () =>
        withTimeout(learning.getCourseContents(courseId), COURSE_TIMEOUT_MS)
    );
}

async function childrenOf(
    learning: JuniaLearning,
    sessionKey: string,
    node: LearningNode,
    path: string
): Promise<LearningChild[]> {
    switch (node.kind) {
        case "root":
            return categoryChildren(learning, sessionKey, null, path);
        case "category":
            return categoryChildren(learning, sessionKey, node.id, path);
        case "course": {
            const contents = await contentsOf(learning, sessionKey, node.id);
            return nameChildren(
                path,
                contents.sections.map((section, index) => ({
                    rawName: section.name || `Section ${index + 1}`,
                    kind: "section" as ChildKind,
                    node: {
                        kind: "section" as const,
                        courseId: node.id,
                        index,
                    },
                }))
            );
        }
        case "section": {
            const contents = await contentsOf(
                learning,
                sessionKey,
                node.courseId
            );
            const section = contents.sections[node.index];
            if (!section) {
                throw new LearningPathError(
                    "Cette section n'existe plus dans le cours. Rappelle l'outil de navigation pour relire la liste."
                );
            }
            const entries: Array<Omit<LearningChild, "name" | "path">> = [];
            for (const item of section.items) {
                if (!item.url) {
                    // A label is text sitting in the page: nothing to open.
                    continue;
                }
                if (item.type === "folder") {
                    entries.push({
                        rawName: item.name,
                        kind: "folder",
                        type: "folder",
                        node: { kind: "folder", url: item.url },
                    });
                    continue;
                }
                if (item.type === "file") {
                    entries.push({
                        rawName: item.name,
                        kind: "file",
                        type: "file",
                        url: item.url,
                    });
                    continue;
                }
                // Quiz, devoir, forum, page: a page of its own, never a file.
                entries.push({
                    rawName: item.name,
                    kind: "activity",
                    type: item.type,
                    url: item.url,
                });
            }
            return nameChildren(path, entries);
        }
        case "folder": {
            const files: LearningFolderFile[] = await memo(
                `folder:${sessionKey}:${node.url}`,
                () =>
                    withTimeout(
                        learning.getFolderContents(node.url),
                        SCRAPE_TIMEOUT_MS
                    )
            );
            return nameChildren(
                path,
                files.map((file) => ({
                    rawName: file.name,
                    kind: "file" as ChildKind,
                    type: "file",
                    url: file.url,
                }))
            );
        }
    }
}

function candidates(children: LearningChild[], limit = 8): string {
    const names = children.slice(0, limit).map((child) => child.name);
    const more = children.length > limit ? ", …" : "";
    return names.join(", ") + more;
}

/**
 * Pick the child a path segment names. An exact match wins (display name first,
 * then the raw name, so `notes.pdf#2` and `notes.pdf` both work); otherwise a
 * unique prefix is accepted, because a model that read `S8 - Cloud` once will
 * happily write `S8 cloud` next turn.
 */
function pick(
    children: LearningChild[],
    segment: string,
    parentPath: string
): LearningChild {
    const target = fold(segment);
    const exact = children.filter((child) => fold(child.name) === target);
    if (exact.length === 1) {
        return exact[0] as LearningChild;
    }
    if (exact.length > 1) {
        throw new LearningPathError(
            `« ${segment} » est ambigu dans « ${parentPath || "/"} » : ${candidates(exact)}`
        );
    }

    const raw = children.filter((child) => fold(child.rawName) === target);
    if (raw.length === 1) {
        return raw[0] as LearningChild;
    }
    if (raw.length > 1) {
        throw new LearningPathError(
            `« ${segment} » existe en plusieurs exemplaires dans « ${parentPath || "/"} » : ${candidates(raw)}`
        );
    }

    const prefixed = children.filter((child) =>
        fold(child.name).startsWith(target)
    );
    if (prefixed.length === 1) {
        return prefixed[0] as LearningChild;
    }
    if (prefixed.length > 1) {
        throw new LearningPathError(
            `« ${segment} » pourrait désigner plusieurs entrées dans « ${parentPath || "/"} » : ${candidates(prefixed)}`
        );
    }
    throw new LearningPathError(
        `« ${segment} » est introuvable dans « ${parentPath || "/"} »` +
            (children.length > 0
                ? `. Contenu : ${candidates(children)}`
                : ", qui est vide.")
    );
}

interface Walk {
    node: LearningNode;
    path: string;
}

async function walk(
    learning: JuniaLearning,
    sessionKey: string,
    segments: string[]
): Promise<Walk> {
    let node: LearningNode = { kind: "root" };
    let path = "";

    for (const segment of segments) {
        const children = await childrenOf(learning, sessionKey, node, path);
        const child = pick(children, segment, path);
        if (!child.node) {
            throw new LearningPathError(
                `« ${child.path} » est un ${child.kind === "file" ? "fichier" : "élément"} : donne son chemin à l'outil de liens de téléchargement, pas à la navigation.`
            );
        }
        node = child.node;
        path = child.path;
    }

    return { node, path };
}

/** One level of the tree, as the caller sees it. */
export async function listFolder(
    learning: JuniaLearning,
    sessionKey: string,
    segments: string[]
): Promise<LearningListing> {
    const { node, path } = await walk(learning, sessionKey, segments);
    const children = await childrenOf(learning, sessionKey, node, path);
    const kind: LearningListing["kind"] =
        node.kind === "root" ? "root" : node.kind;
    // The display path is authoritative: it is the one the children are
    // prefixed with, accents and `#2` suffixes included.
    const slash = path.lastIndexOf("/");
    const parent = path === "" ? null : slash <= 0 ? "/" : path.slice(0, slash);
    return {
        path: path === "" ? "/" : path,
        kind,
        parent,
        children,
    };
}

/** An activity's external link: the one thing a file resolver cannot give. */
export interface LearningActivity {
    name: string;
    path: string;
    type: string;
    url: string;
}

/**
 * The leaf an activity path names. A quiz, a devoir or a Wooclap page is not a
 * document: it lives behind Moodle and only `JuniaLearning.resolveActivity`
 * knows where it leads, so this returns the activity itself, not a link.
 */
export async function resolveActivity(
    learning: JuniaLearning,
    sessionKey: string,
    segments: string[]
): Promise<LearningActivity> {
    if (segments.length === 0) {
        throw new LearningPathError(
            "Un chemin d'activité est attendu, pas la racine."
        );
    }
    const parentSegments = segments.slice(0, -1);
    const lastSegment = segments[segments.length - 1] as string;
    const { node, path } = await walk(learning, sessionKey, parentSegments);
    const children = await childrenOf(learning, sessionKey, node, path);
    const child = pick(children, lastSegment, path);
    if (child.kind !== "activity" || !child.url) {
        throw new LearningPathError(
            `« ${child.path} » n'est pas une activité : ` +
                (child.kind === "file"
                    ? "c'est un fichier, il passe par l'outil de liens de fichiers."
                    : "c'est un dossier, il s'ouvre avec l'outil de navigation.")
        );
    }
    return {
        name: child.name,
        path: child.path,
        type: child.type ?? "activity",
        url: child.url,
    };
}

/** A downloadable file: the url is what a download token is minted for. */
export interface LearningFile {
    name: string;
    path: string;
    url: string;
}

/** The leaf a file path names, once every segment has been resolved. */
export async function resolveFile(
    learning: JuniaLearning,
    sessionKey: string,
    segments: string[]
): Promise<LearningFile> {
    if (segments.length === 0) {
        throw new LearningPathError(
            "Un chemin de fichier est attendu, pas la racine."
        );
    }
    const parentSegments = segments.slice(0, -1);
    const lastSegment = segments[segments.length - 1] as string;
    const { node, path } = await walk(learning, sessionKey, parentSegments);
    const children = await childrenOf(learning, sessionKey, node, path);
    const child = pick(children, lastSegment, path);
    if (child.kind !== "file" || !child.url) {
        throw new LearningPathError(
            `« ${child.path} » est un ${child.kind === "folder" || child.kind === "section" || child.kind === "course" || child.kind === "category" ? "dossier" : "élément"} : la navigation continue avec l'outil de liste.`
        );
    }
    return { name: child.name, path: child.path, url: child.url };
}

export interface FindResult {
    matches: LearningMatch[];
    /** True when the walk stopped early: a match may exist below a skipped node. */
    partial: boolean;
    visits: number;
}

export interface FindBudget {
    /** Wall-clock deadline, epoch ms. */
    deadline: number;
    /** Courses, whose pages are the expensive ones, to open at most. */
    maxCourses: number;
    maxMatches: number;
}

/**
 * A bounded breadth-first search over the tree, matching names.
 *
 * Browsing only answers "what is in this folder", which costs one round trip per
 * level; an assistant asked "où est le poly de cloud ?" would spend four calls.
 * A search answers it in one, at the price of opening pages it cannot know are
 * relevant — hence the budget, and `partial` in the answer: a search that ran out
 * of time must never read as "this file does not exist".
 */
export async function findPaths(
    learning: JuniaLearning,
    sessionKey: string,
    query: string,
    segments: string[],
    budget: FindBudget
): Promise<FindResult> {
    const target = fold(query);
    const { node, path } = await walk(learning, sessionKey, segments);
    const start = segments.length === 0 ? "" : path;

    const matches: LearningMatch[] = [];
    const queue: Array<{ node: LearningNode; path: string }> = [
        { node, path: start },
    ];
    let visits = 0;
    let courses = 0;
    let partial = false;

    while (queue.length > 0) {
        const current = queue.shift() as { node: LearningNode; path: string };
        if (Date.now() > budget.deadline) {
            partial = true;
            break;
        }
        if (current.node.kind === "course") {
            if (courses >= budget.maxCourses) {
                partial = true;
                continue;
            }
            courses += 1;
        }
        visits += 1;
        let children: LearningChild[];
        try {
            children = await childrenOf(
                learning,
                sessionKey,
                current.node,
                current.path
            );
        } catch (error) {
            if (
                error instanceof LearningPathError ||
                error instanceof LearningLoginRequiredError
            ) {
                // A dead session is not a search that ran out of time: the
                // caller must surface it, not report a partial answer.
                throw error;
            }
            // One unreachable section must not void the whole search.
            partial = true;
            continue;
        }
        for (const child of children) {
            if (target.length >= 2 && fold(child.rawName).includes(target)) {
                if (matches.length < budget.maxMatches) {
                    matches.push({
                        name: child.name,
                        path: child.path,
                        kind: child.kind,
                        ...(child.type ? { type: child.type } : {}),
                    });
                } else {
                    partial = true;
                }
            }
            if (child.node) {
                queue.push({ node: child.node, path: child.path });
            }
        }
    }

    return { matches, partial, visits };
}
