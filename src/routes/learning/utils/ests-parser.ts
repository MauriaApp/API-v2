/**
 * String-matching extraction from the Microsoft login (ests) pages, in the
 * same spirit as the Aurion page-parser: Microsoft's markup is opaque and
 * changes without notice, this breaks first when it does.
 *
 * ests pages embed their whole state as a JSON blob: `$Config = {...}` on
 * older pages, `var serverData = {...}` on newer ones. Everything the login
 * flow needs (flow tokens, endpoint URLs, A2F methods) lives there.
 */

/** The embedded JSON of an ests page, untyped: keys vary by page version. */
export type EstsConfig = Record<string, unknown>;

/**
 * Find and parse the JSON blob following the first occurrence of `marker`
 * (e.g. "$Config" or "serverData"). Brace-matching walks the raw HTML so the
 * blob's own braces and strings are respected; JSON.parse then validates it.
 */
function extractJsonAfter(html: string, marker: string): unknown | null {
    const markerPattern = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`${markerPattern}\\s*=\\s*\\{`);
    const start = regex.exec(html);
    if (!start) {
        return null;
    }
    const from = start.index + start[0].length - 1; // the opening brace
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = from; i < html.length; i++) {
        const char = html[i] ?? "";
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (char === "\\") {
                escaped = true;
            } else if (char === '"') {
                inString = false;
            }
            continue;
        }
        if (char === '"') {
            inString = true;
        } else if (char === "{") {
            depth++;
        } else if (char === "}") {
            depth--;
            if (depth === 0) {
                try {
                    return JSON.parse(html.slice(from, i + 1));
                } catch {
                    return null;
                }
            }
        }
    }
    return null;
}

/**
 * The config of an ests page: the `$Config` blob, or `serverData` on pages
 * that moved to it. Both shapes carry the same keys.
 */
export function parseEstsConfig(html: string): EstsConfig {
    const config =
        extractJsonAfter(html, "$Config") ??
        extractJsonAfter(html, "serverData");
    if (!config || typeof config !== "object") {
        throw new Error(
            "Page de login Microsoft non reconnue (config introuvable)"
        );
    }
    return config as EstsConfig;
}

/** Read a string value from an ests config (numbers are stringified). */
export function cfgString(config: EstsConfig, key: string): string {
    const value = config[key];
    if (typeof value === "string") {
        return value;
    }
    if (typeof value === "number") {
        return String(value);
    }
    return "";
}

/** Read an object value from an ests config. */
export function cfgObject(
    config: EstsConfig,
    key: string
): Record<string, unknown> | null {
    const value = config[key];
    return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

/** Read an array value from an ests config. */
export function cfgArray(config: EstsConfig, key: string): unknown[] {
    const value = config[key];
    return Array.isArray(value) ? value : [];
}

export interface FormPost {
    action: string;
    fields: Record<string, string>;
}

/**
 * The auto-submitting form of a `response_mode=form_post` page (the last hop
 * of the OIDC round trip): `<form method="post" action="...">` with the code
 * and state as hidden inputs.
 */
export function parseFormPost(html: string): FormPost | null {
    const form = /<form\b[^>]*>([\s\S]*?)<\/form>/i.exec(html);
    if (!form) {
        return null;
    }
    // Attribute order varies between pages: read the tag, then its parts.
    const tag = form[0].slice(0, form[0].indexOf(">") + 1);
    if (!/method\s*=\s*["']?post/i.test(tag)) {
        return null;
    }
    const action = /action\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? "";
    if (!action) {
        return null;
    }
    const fields: Record<string, string> = {};
    for (const input of (form[1] ?? "").matchAll(/<input\b[^>]*>/gi)) {
        const name = /name\s*=\s*["']([^"']*)["']/i.exec(input[0])?.[1];
        if (!name) {
            continue;
        }
        const value = /value\s*=\s*["']([^"']*)["']/i.exec(input[0])?.[1] ?? "";
        fields[name] = decodeHtmlEntities(value);
    }
    return { action: decodeHtmlEntities(action), fields };
}

/**
 * Strip HTML tags and collapse whitespace — names and titles only. Decoding
 * runs first (Moodle sends `&lt;` for anything that must stay text), then the
 * strip repeats until the string stops changing: removing one tag can glue its
 * neighbours into a new one, so a single pass can leave markup behind.
 */
export function stripTags(html: string): string {
    let text = decodeHtmlEntities(html);
    let previous: string;
    do {
        previous = text;
        text = text.replace(/<[^>]*>/g, "");
    } while (text !== previous);

    return text.replace(/\s+/g, " ").trim();
}

/** Decode the handful of entities Moodle and ests actually emit in names. */
export function decodeHtmlEntities(text: string): string {
    // `&amp;` goes last: unescaping it first would turn a doubly-encoded
    // `&amp;lt;` into a real `<` instead of the literal `&lt;` it spells.
    return text
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&");
}
