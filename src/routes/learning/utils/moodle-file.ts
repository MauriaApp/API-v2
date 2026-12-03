/**
 * Streaming of the files stored in Junia Learning.
 *
 * A file opened from a folder is already a `pluginfile.php` URL and streams
 * as-is. A file attached to a course is a `mod/resource/view.php?id=N`
 * landing page wrapping the real file (preview, download button, `<object>`
 * embed): the page is scanned for its `pluginfile.php` link and that link is
 * streamed instead, so the Webapp always receives bytes and never HTML.
 */

import got from "got";
import type { Readable } from "stream";
import type { CookieJar } from "tough-cookie";
import {
    LearningLoginRequiredError,
    JUNIA_LEARNING_BASE_URL,
} from "./learning-session-cache";
import { parsePluginFileUrl } from "./moodle-parser";

export interface OpenedMoodleFile {
    stream: Readable;
    contentType: string;
    /** Upstream header, kept as-is when Moodle names the file itself. */
    contentDisposition: string | null;
    filename: string;
}

interface UpstreamResponse {
    stream: Readable;
    statusCode: number;
    contentType: string | null;
    contentDisposition: string | null;
}

/** Moodle's login page: the session died between two requests. */
const LOGIN_PAGE = /path-login|login\/index\.php" method="post"/;

/** Moodle pages are small; anything bigger is not the landing page. */
const MAX_PAGE_BYTES = 4 * 1024 * 1024;

/** GET `url` with the Moodle cookies, resolving once the headers arrive. */
function openUpstream(
    cookieJar: CookieJar,
    url: string
): Promise<UpstreamResponse> {
    const stream = got(url, {
        cookieJar,
        followRedirect: true,
        isStream: true,
        throwHttpErrors: false,
        timeout: { request: 60_000 },
        headers: {
            "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0",
            "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
            Accept: "*/*",
            Referer: `${JUNIA_LEARNING_BASE_URL}/`,
        },
    }) as unknown as Readable;

    return new Promise<UpstreamResponse>((resolve, reject) => {
        stream.on("response", (upstream) => {
            const header = (name: string): string | null => {
                const value = upstream.headers[name];
                return typeof value === "string" ? value : null;
            };
            resolve({
                stream,
                statusCode: upstream.statusCode ?? 0,
                contentType: header("content-type"),
                contentDisposition: header("content-disposition"),
            });
        });
        stream.on("error", reject);
    });
}

/** Drain a Moodle page into a string (only used when HTML comes back). */
function readPage(stream: Readable): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        stream.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_PAGE_BYTES) {
                stream.destroy();
                reject(new Error("Page Junia Learning trop volumineuse"));
                return;
            }
            chunks.push(chunk);
        });
        stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        stream.on("error", reject);
    });
}

function safeDecode(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function isHtml(contentType: string | null): boolean {
    return /text\/html|application\/xhtml/i.test(contentType ?? "");
}

function filenameOf(
    contentDisposition: string | null,
    url: string
): string {
    const named =
        /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(contentDisposition ?? "")?.[1];
    if (named) {
        return safeDecode(named);
    }
    const last = new URL(url).pathname.split("/").filter(Boolean).pop();
    return last ? safeDecode(last) : "fichier";
}

function asFile(response: UpstreamResponse, url: string): OpenedMoodleFile {
    return {
        stream: response.stream,
        contentType: response.contentType ?? "application/octet-stream",
        contentDisposition: response.contentDisposition,
        filename: filenameOf(response.contentDisposition, url),
    };
}

/**
 * The bytes of a Junia Learning file, whatever URL the course page pointed
 * at. Throws `LearningLoginRequiredError` when Moodle answers its login
 * page, so the caller can prompt for the A2F again.
 */
export async function openMoodleFile(
    cookieJar: CookieJar,
    url: string
): Promise<OpenedMoodleFile> {
    const upstream = await openUpstream(cookieJar, url);
    if (upstream.statusCode !== 200) {
        upstream.stream.destroy();
        throw new Error(
            `Junia Learning a répondu ${upstream.statusCode} pour ce fichier`
        );
    }
    if (!isHtml(upstream.contentType)) {
        return asFile(upstream, url);
    }

    const html = await readPage(upstream.stream);
    if (LOGIN_PAGE.test(html)) {
        throw new LearningLoginRequiredError();
    }
    const target = parsePluginFileUrl(html);
    if (!target) {
        throw new Error(
            "Aucun fichier à afficher sur cette activité Junia Learning"
        );
    }

    const file = await openUpstream(cookieJar, target);
    if (file.statusCode !== 200 || isHtml(file.contentType)) {
        file.stream.destroy();
        throw new Error(
            "Le fichier Junia Learning n'a pas pu être récupéré"
        );
    }
    console.log(`[learning] file ${url} → ${target}`);
    return asFile(file, target);
}
