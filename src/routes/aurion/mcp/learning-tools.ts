/**
 * Junia Learning over MCP: paths and links, never contents.
 *
 * Three tools, deliberately: browsing one level at a time answers "what is in
 * this folder" (one Moodle page per level), a bounded search answers "where is
 * the poly for chapter 3" in one call, and a third turns paths into download
 * links. Wrapping the `/learning/*` routes one for one would have produced five
 * tools whose arguments are numeric Moodle ids — the opposite of what an agent
 * can use.
 *
 * Nothing here ever reads a file. The server mints a short-lived public URL and
 * stops there: no extraction, no indexing, no storage. A client that has network
 * access can fetch that URL and read the PDF itself, with its own memory; a
 * client that does not can only hand the link to the student.
 */

import { credentialKey } from "../../../utils/credential-key";
import { withLearningSession, type JuniaLearning } from "../../learning/learning";
import {
    createLearningDownloadToken,
    LEARNING_MCP_TOKEN_TTL_MS,
} from "../../learning/utils/download-token";
import { LearningLoginRequiredError } from "../../learning/utils/learning-session-cache";
import {
    findPaths,
    LearningPathError,
    listFolder,
    resolveActivity as resolveActivityNode,
    resolveFile,
    splitPath,
} from "../../learning/utils/learning-tree";
import { McpToolError } from "./errors";
import type { McpIdentity } from "./tools";

const MCP_BASE_URL = process.env.MCP_BASE_URL ?? "https://mauria-api.fly.dev";

/** Children returned per level; a Moodle folder can hold hundreds. */
const MAX_LISTED = 200;
/** Links minted per call: a turn should not return forty URLs. */
const MAX_LINK_PATHS = 10;
/** Each activity resolution reads a Moodle page, sometimes two. */
const MAX_ACTIVITY_PATHS = 5;
/** A search is a scrape; the deadline keeps it inside a client timeout. */
const FIND_DEADLINE_MS = 20_000;
/** Course pages are the expensive ones (one request per section). */
const FIND_MAX_COURSES = 6;
const FIND_MAX_MATCHES = 20;
/** One or two Moodle pages, sometimes a consent hop before the frame. */
const ACTIVITY_TIMEOUT_MS = 30_000;

/** The same six-line helper the other MCP modules duplicate on purpose. */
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

/**
 * Restoring a Moodle session needs the Microsoft A2F, which only the app can
 * start. Saying so is the whole value of the error: retrying the tool cannot
 * help, and the model must not report the data as missing.
 */
const LOGIN_REQUIRED =
    "La session Junia Learning de cet étudiant n'est pas active. Elle exige une validation interactive dans l'application Authenticator (numéro à saisir), que seul le Webapp Mauria peut lancer : demander à l'étudiant d'ouvrir Mauria, d'aller sur Junia Learning, d'approuver la demande, puis rappeler cet outil. Ne pas conclure qu'un fichier ou un cours n'existe pas.";

/** Rethrow what already reads well, wrap what does not. Never returns. */
function curated(error: unknown): never {
    if (error instanceof McpToolError) {
        throw error;
    }
    if (error instanceof LearningLoginRequiredError) {
        throw new McpToolError(LOGIN_REQUIRED);
    }
    if (error instanceof LearningPathError) {
        throw new McpToolError(error.message);
    }
    throw error;
}

async function withSession<T>(
    identity: McpIdentity,
    flow: (learning: JuniaLearning, sessionKey: string) => Promise<T>
): Promise<T> {
    const sessionKey = credentialKey(identity.email, identity.password);
    try {
        const result = await withLearningSession(sessionKey, (learning) =>
            flow(learning, sessionKey)
        );
        if (!result.ok) {
            throw new McpToolError(LOGIN_REQUIRED);
        }
        return result.data;
    } catch (error) {
        return curated(error);
    }
}

function stringArg(args: Record<string, unknown>, name: string): string {
    const value = args[name];
    return typeof value === "string" ? value : "";
}

export async function listLearningFolder(
    identity: McpIdentity,
    args: Record<string, unknown>
): Promise<unknown> {
    const path = stringArg(args, "path");
    return withSession(identity, async (learning, sessionKey) => {
        const listing = await listFolder(
            learning,
            sessionKey,
            splitPath(path)
        );
        const folders = listing.children
            .filter((child) => child.node !== undefined)
            .slice(0, MAX_LISTED)
            .map((child) => ({
                name: child.name,
                path: child.path,
                kind: child.kind,
            }));
        const files = listing.children
            .filter((child) => child.kind === "file")
            .slice(0, MAX_LISTED)
            .map((child) => ({
                name: child.name,
                path: child.path,
                type: child.type ?? "file",
            }));
        const activities = listing.children
            .filter((child) => child.kind === "activity")
            .slice(0, MAX_LISTED)
            .map((child) => ({
                name: child.name,
                path: child.path,
                type: child.type ?? "activity",
            }));

        const total = listing.children.length;
        const count = folders.length + files.length + activities.length;
        return {
            path: listing.path,
            kind: listing.kind,
            parent: listing.parent,
            folders,
            files,
            activities,
            total,
            count,
            truncated: total > count,
        };
    });
}

export async function findLearningPath(
    identity: McpIdentity,
    args: Record<string, unknown>
): Promise<unknown> {
    const query = stringArg(args, "query").trim();
    if (query.length < 2) {
        throw new McpToolError(
            "`query` doit contenir au moins 2 caractères (nom de cours, de section ou de fichier)."
        );
    }
    const path = stringArg(args, "path");
    return withSession(identity, async (learning, sessionKey) => {
        const result = await findPaths(
            learning,
            sessionKey,
            query,
            splitPath(path),
            {
                deadline: Date.now() + FIND_DEADLINE_MS,
                maxCourses: FIND_MAX_COURSES,
                maxMatches: FIND_MAX_MATCHES,
            }
        );
        return {
            query,
            path: path || "/",
            count: result.matches.length,
            partial: result.partial,
            visits: result.visits,
            matches: result.matches.map((match) => ({
                name: match.name,
                path: match.path,
                kind: match.kind,
                ...(match.type ? { type: match.type } : {}),
            })),
        };
    });
}

export async function getLearningFileLinks(
    identity: McpIdentity,
    args: Record<string, unknown>
): Promise<unknown> {
    const raw = Array.isArray(args.paths)
        ? args.paths.filter((entry): entry is string => typeof entry === "string")
        : [];
    if (raw.length === 0) {
        throw new McpToolError(
            "`paths` doit contenir au moins un chemin de fichier, tel que renvoyé par `learning_list_folder` ou `learning_find`."
        );
    }
    const wanted = raw.slice(0, MAX_LINK_PATHS);

    return withSession(identity, async (learning, sessionKey) => {
        const links: Array<{ name: string; path: string; url: string }> = [];
        const failed: Array<{ path: string; reason: string }> = [];

        for (const path of wanted) {
            try {
                const file = await resolveFile(
                    learning,
                    sessionKey,
                    splitPath(path)
                );
                const token = createLearningDownloadToken(
                    { sessionKey, url: file.url },
                    LEARNING_MCP_TOKEN_TTL_MS
                );
                links.push({
                    name: file.name,
                    path: file.path,
                    url: `${MCP_BASE_URL}/learning/file?token=${token}`,
                });
            } catch (error) {
                if (error instanceof LearningLoginRequiredError) {
                    throw error;
                }
                failed.push({
                    path,
                    reason:
                        error instanceof Error
                            ? error.message
                            : "chemin de fichier invalide",
                });
            }
        }

        return {
            expiresInSeconds: Math.round(LEARNING_MCP_TOKEN_TTL_MS / 1000),
            total: raw.length,
            count: links.length,
            truncated: raw.length > wanted.length,
            links,
            failed,
        };
    });
}

/**
 * The external link behind an activity (quiz, devoir, forum, Wooclap, LTI).
 *
 * The file tools cannot answer this one: an activity is not a document, it is a
 * page whose real target only Moodle knows. Resolving it costs one or two page
 * fetches per activity, hence the tighter cap and the per-item failure report —
 * an activity may legitimately expose nothing outside Moodle.
 */
export async function getLearningActivityLinks(
    identity: McpIdentity,
    args: Record<string, unknown>
): Promise<unknown> {
    const raw = Array.isArray(args.paths)
        ? args.paths.filter((entry): entry is string => typeof entry === "string")
        : [];
    if (raw.length === 0) {
        throw new McpToolError(
            "`paths` doit contenir au moins un chemin d'activité, tel que listé dans `activities` par `learning_list_folder`."
        );
    }
    const wanted = raw.slice(0, MAX_ACTIVITY_PATHS);

    return withSession(identity, async (learning, sessionKey) => {
        const links: Array<{
            name: string;
            path: string;
            type: string;
            url: string;
        }> = [];
        const failed: Array<{ path: string; reason: string }> = [];

        for (const path of wanted) {
            try {
                const activity = await resolveActivityNode(
                    learning,
                    sessionKey,
                    splitPath(path)
                );
                const url = await withTimeout(
                    learning.resolveActivity(activity.url),
                    ACTIVITY_TIMEOUT_MS
                );
                links.push({
                    name: activity.name,
                    path: activity.path,
                    type: activity.type,
                    url,
                });
            } catch (error) {
                if (error instanceof LearningLoginRequiredError) {
                    throw error;
                }
                failed.push({
                    path,
                    reason:
                        error instanceof Error
                            ? error.message
                            : "activité invalide",
                });
            }
        }

        return {
            total: raw.length,
            count: links.length,
            truncated: raw.length > wanted.length,
            links,
            failed,
        };
    });
}
