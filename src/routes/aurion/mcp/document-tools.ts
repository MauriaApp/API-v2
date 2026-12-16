/**
 * Aurion documents over MCP: the list, and short-lived links.
 *
 * Same shape as the Junia Learning file tools on purpose — a listing that hands
 * out keys, then a tool that turns keys into links — because the caller should
 * learn one pattern, not two. The difference is what a key is made of: Moodle
 * has paths, Aurion has one row per document identified by a category id and a
 * row index, so the key here is `<category label>/<document label>` and the
 * index never reaches the model.
 *
 * The listing is the expensive part: one page per category, plus a login when
 * the Aurion session is cold. It is therefore cached per credential for a few
 * minutes, and the link tool resolves against that same cache — a second call
 * in the same conversation costs nothing.
 */

import { credentialKey } from "../../../utils/credential-key";
import { fold } from "../../../utils/match-name";
import {
    AurionDocuments,
    type AurionDocumentEntry,
    type DocumentsResult,
} from "../documents/documents";
import {
    createDownloadToken,
    DOCUMENT_MCP_TOKEN_TTL_MS,
} from "../documents/download-token";
import { SessionManager } from "../utils/session-manager";
import { McpToolError } from "./errors";
import type { McpIdentity } from "./tools";

const MCP_BASE_URL = process.env.MCP_BASE_URL ?? "https://mauria-api.fly.dev";

/** A student has a handful of documents; the cap is only a safety net. */
const MAX_DOCUMENTS = 100;
const MAX_LINK_KEYS = 10;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 64;
/** One page per document category, plus the sidebar: slower than a grade page. */
const SCRAPE_TIMEOUT_MS = 45_000;

const cache = new Map<string, { expires: number; value: DocumentsResult }>();

/** A listed document: what the model reads, and the entry its key stands for. */
interface ListedDocument {
    key: string;
    category: string;
    label: string;
    type: string;
    size: string;
    entry: AurionDocumentEntry;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`Aurion n'a pas répondu en ${ms} ms`)),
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

async function documentsOf(identity: McpIdentity): Promise<DocumentsResult> {
    const sessionKey = credentialKey(identity.email, identity.password);
    const hit = cache.get(sessionKey);
    if (hit && hit.expires > Date.now()) {
        return hit.value;
    }
    const value = await withTimeout(
        new AurionDocuments(new SessionManager()).getAllDocuments(
            identity.email,
            identity.password
        ),
        SCRAPE_TIMEOUT_MS
    );
    if (cache.size >= CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) {
            cache.delete(oldest);
        }
    }
    cache.set(sessionKey, { expires: Date.now() + CACHE_TTL_MS, value });
    return value;
}

/**
 * Turn the raw entries into keyed documents. `category` on an entry is a menu
 * id, not a label, so it is resolved through the categories table; it falls back
 * to the id rather than dropping the document.
 */
function listDocuments(result: DocumentsResult): ListedDocument[] {
    const labels = new Map(
        result.categories.map((category) => [category.menuid, category.label])
    );
    const resolved = result.documents.slice(0, MAX_DOCUMENTS).map((entry) => {
        const category = labels.get(entry.category) ?? entry.category;
        return {
            key: `${category}/${entry.label}`,
            category,
            label: entry.label,
            type: entry.type,
            size: entry.size,
            entry,
        };
    });

    // Two documents sharing a label in one category would otherwise be
    // indistinguishable — the same `#1`/`#2` rule the learning tree uses.
    const counts = new Map<string, number>();
    for (const document of resolved) {
        const folded = fold(document.key);
        counts.set(folded, (counts.get(folded) ?? 0) + 1);
    }
    const seen = new Map<string, number>();
    return resolved.map((document) => {
        const folded = fold(document.key);
        const ordinal = (seen.get(folded) ?? 0) + 1;
        seen.set(folded, ordinal);
        return (counts.get(folded) ?? 0) > 1
            ? { ...document, key: `${document.key}#${ordinal}` }
            : document;
    });
}

/** The document a key names, with the loose matching a retyped name deserves. */
function pickDocument(
    listed: ListedDocument[],
    key: string
): ListedDocument {
    const target = fold(key);
    if (target.length === 0) {
        throw new McpToolError("Clé de document vide.");
    }
    const exact = listed.filter((document) => fold(document.key) === target);
    const matches =
        exact.length > 0
            ? exact
            : listed.filter((document) =>
                  fold(document.key).startsWith(target)
              );

    if (matches.length === 1) {
        return matches[0] as ListedDocument;
    }
    if (matches.length > 1) {
        throw new McpToolError(
            `« ${key} » est ambigu : ${matches
                .slice(0, 8)
                .map((document) => document.key)
                .join(", ")}`
        );
    }
    throw new McpToolError(
        `« ${key} » ne correspond à aucun document. Clés disponibles : ${listed
            .slice(0, 8)
            .map((document) => document.key)
            .join(", ")}${listed.length > 8 ? ", …" : ""}` +
            (listed.length === 0 ? " (la liste est vide)." : "")
    );
}

export async function listAurionDocuments(
    identity: McpIdentity
): Promise<unknown> {
    const result = await documentsOf(identity);
    const documents = listDocuments(result);

    return {
        total: result.documents.length,
        count: documents.length,
        truncated: result.documents.length > documents.length,
        categories: result.categories.map((category) => category.label),
        documents: documents.map(({ key, category, label, type, size }) => ({
            key,
            category,
            label,
            type,
            size,
        })),
        ...(documents.length === 0
            ? {
                  note: "Aucun document disponible sur ce compte Aurion pour l'instant.",
              }
            : {}),
    };
}

export async function getAurionDocumentLinks(
    identity: McpIdentity,
    args: Record<string, unknown>
): Promise<unknown> {
    const raw = Array.isArray(args.keys)
        ? args.keys.filter((entry): entry is string => typeof entry === "string")
        : [];
    if (raw.length === 0) {
        throw new McpToolError(
            "`keys` doit contenir au moins une clé de document, telle que renvoyée par `aurion_list_documents`."
        );
    }
    const wanted = raw.slice(0, MAX_LINK_KEYS);
    const result = await documentsOf(identity);
    const listed = listDocuments(result);

    const links: Array<{ key: string; label: string; url: string }> = [];
    const failed: Array<{ key: string; reason: string }> = [];

    for (const key of wanted) {
        let document: ListedDocument;
        try {
            document = pickDocument(listed, key);
        } catch (error) {
            if (error instanceof McpToolError) {
                failed.push({ key, reason: error.message });
                continue;
            }
            throw error;
        }

        const entry = document.entry;
        const token = createDownloadToken(
            {
                email: identity.email,
                password: identity.password,
                category: entry.category,
                docIndex: entry.docIndex,
                downloadType: entry.downloadType,
                submitParam: entry.submitParam,
                ...(entry.selectName !== undefined
                    ? { selectName: entry.selectName }
                    : {}),
                ...(entry.optionValue !== undefined
                    ? { optionValue: entry.optionValue }
                    : {}),
                ...(entry.downloadButtonParam !== undefined
                    ? { downloadButtonParam: entry.downloadButtonParam }
                    : {}),
                ...(entry.consulterParam !== undefined
                    ? { consulterParam: entry.consulterParam }
                    : {}),
            },
            DOCUMENT_MCP_TOKEN_TTL_MS
        );
        links.push({
            key: document.key,
            label: document.label,
            url: `${MCP_BASE_URL}/aurion/documents/file?token=${token}`,
        });
    }

    return {
        expiresInSeconds: Math.round(DOCUMENT_MCP_TOKEN_TTL_MS / 1000),
        total: raw.length,
        count: links.length,
        truncated: raw.length > wanted.length,
        links,
        failed,
    };
}
