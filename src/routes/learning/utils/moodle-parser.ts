/**
 * String-matching extraction from the Junia Learning Moodle pages.
 *
 * The site runs Moodle 4.5 with the "tiles" course format: sections are
 * `<li id="section-N">` / `<div id="section-N">` blocks with their title in
 * an `<h3>`, and each activity is a
 * `<li class="activity ..." id="module-N" data-modtype="..." data-title="...">`
 * holding an anchor to `mod/<modname>/view.php?id=N`. The tiles format only
 * renders one section per page — the others are empty placeholders that the
 * scraper fetches with `&section=N` (see learning.ts).
 */

import type {
    LearningCategory,
    LearningCourse,
    LearningCourseItem,
    LearningCourseSection,
    LearningFolderFile,
} from "../../../types/learning";
import { decodeHtmlEntities, stripTags } from "./ests-parser";

/** Normalize a Moodle modname into the coarse types the Webapp renders. */
export function moduleType(modname: string): string {
    if (modname === "resource") {
        return "file";
    }
    return modname;
}

export interface ParsedSection extends LearningCourseSection {
    /** Moodle's `data-section` index, used to merge the per-section fetches. */
    index: number;
}

/** Every `id="section-N"` marker: `<li>` or `<div>` depending on the format. */
export function listSectionIndexes(html: string): number[] {
    const indexes = new Set<number>();
    for (const match of html.matchAll(
        /<(?:li|div)[^>]*\sid="section-(\d+)"[^>]*>/g
    )) {
        const index = Number(match[1]);
        if (Number.isFinite(index)) {
            indexes.add(index);
        }
    }
    return [...indexes].sort((a, b) => a - b);
}

/**
 * The sections and activities of one course page, in the page's ordering.
 * Empty placeholder sections are dropped; section 0 renders even when the
 * page carries no marker at all (flat formats).
 */
export function parseCoursePage(html: string): {
    sections: ParsedSection[];
    itemsById: Map<number, LearningCourseItem>;
} {
    const itemsById = new Map<number, LearningCourseItem>();
    const parsed: ParsedSection[] = [];

    const markers: { index: number; start: number; end: number }[] = [];
    for (const match of html.matchAll(
        /<(?:li|div)[^>]*\sid="section-(\d+)"[^>]*>/g
    )) {
        const index = Number(match[1]);
        if (!Number.isFinite(index)) continue;
        markers.push({
            index,
            start: match.index ?? 0,
            end: (match.index ?? 0) + match[0].length,
        });
    }

    const collectItems = (chunk: string): LearningCourseItem[] => {
        const items: LearningCourseItem[] = [];
        const seenInChunk = new Set<number>();
        // Activity `<li>` tags carry the metadata directly. The module's own
        // anchor is the source of truth for both its name and its URL: the
        // tiles theme writes composite `data-modtype` markers
        // ("resource_pdf" = a resource displayed as a PDF) whose name has no
        // plugin folder, so building `/mod/resource_pdf/view.php` from it
        // lands on a 404. The `mod_<name>` class is the fallback, the data
        // attribute only the last resort.
        const activityTags = [
            ...chunk.matchAll(/<li[^>]*class="[^"]*\bactivity\b[^"]*"[^>]*>/g),
        ];
        for (let position = 0; position < activityTags.length; position++) {
            const match = activityTags[position]!;
            const tag = match[0];
            // The item's own markup: its `<li>` up to the next activity. Every
            // name and anchor is read there and nowhere else — scanning the
            // whole section made each file of a folder carry the name of the
            // section's first file.
            const block = chunk.slice(
                (match.index ?? 0) + tag.length,
                activityTags[position + 1]?.index ?? chunk.length
            );
            const id = Number(
                /id="module-(\d+)"/.exec(tag)?.[1] ??
                    /data-id="(\d+)"/.exec(tag)?.[1]
            );
            if (
                !Number.isFinite(id) ||
                itemsById.has(id) ||
                seenInChunk.has(id)
            ) {
                continue;
            }
            const title =
                decodeHtmlEntities(
                    /data-title="([^"]*)"/.exec(tag)?.[1] ?? ""
                ) ||
                decodeHtmlEntities(
                    /data-activityname="([^"]*)"/.exec(block)?.[1] ?? ""
                ) ||
                findInstanceName(block);
            const anchor = new RegExp(
                `href="([^"]*/mod/(\\w+)/view\\.php\\?id=${id}(?=[&#"])[^"]*)"`
            ).exec(block);
            // `modtype_<name>` carries the module type in the course formats
            // that render activities without a link (labels: `modtype_label`).
            const modname =
                anchor?.[2] ??
                /\bmodtype_([a-z][a-z0-9_]*)/.exec(tag)?.[1] ??
                /\bmod_([a-z][a-z0-9_]*)/.exec(tag)?.[1] ??
                /data-modtype="([^"]+)"/.exec(tag)?.[1] ??
                "";
            if (!modname) continue;
            const type = moduleType(modname);
            const isLabel = type === "label";
            // A label has no page of its own: it is the text Moodle renders
            // inline, so it carries no URL at all.
            const rawUrl = isLabel
                ? ""
                : anchor
                  ? decodeHtmlEntities(anchor[1] ?? "")
                  : `https://junia-learning.com/mod/${modname}/view.php?id=${id}`;
            const item: LearningCourseItem = {
                id,
                name: title,
                type,
                url: rawUrl.startsWith("/")
                    ? `https://junia-learning.com${rawUrl}`
                    : rawUrl,
            };
            if (isLabel) {
                const text = labelText(block);
                if (text) {
                    item.text = text;
                }
                // Image-only labels have no text to show: the activity name
                // is all that is left, and an unnamed empty label is noise.
                if (!item.name) {
                    item.name = text.split("\n")[0]?.slice(0, 120) ?? "";
                }
                if (!item.name) {
                    continue;
                }
            }
            itemsById.set(id, item);
            seenInChunk.add(id);
            items.push(item);
        }
        // Fallback for formats that do not mark the wrapper with metadata.
        for (const match of chunk.matchAll(
            /<a[^>]*href="([^"]*\/mod\/(\w+)\/view\.php\?id=(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/g
        )) {
            const id = Number(match[3]);
            const modtype = match[2] ?? "";
            if (!Number.isFinite(id) || itemsById.has(id) || seenInChunk.has(id)) {
                continue;
            }
            const name = findInstanceName(match[4] ?? "");
            if (!name) continue;
            const item: LearningCourseItem = {
                id,
                name,
                type: moduleType(modtype),
                url: decodeHtmlEntities(match[1] ?? ""),
            };
            itemsById.set(id, item);
            seenInChunk.add(id);
            items.push(item);
        }
        return items;
    };

    for (let i = 0; i < markers.length; i++) {
        const marker = markers[i]!;
        const end =
            i + 1 < markers.length ? markers[i + 1]!.start : html.length;
        const chunk = withoutDrawer(html.slice(marker.end, end));
        const items = collectItems(chunk);
        if (items.length === 0) continue;
        parsed.push({
            index: marker.index,
            name: parseSectionName(chunk),
            items,
        });
    }

    if (markers.length === 0) {
        const items = collectItems(html);
        if (items.length > 0) {
            parsed.push({ index: 0, name: "", items });
        }
    }

    return { sections: parsed, itemsById };
}

/** Screen-reader-only text Moodle appends to a name (the activity's type). */
const HIDDEN_TEXT =
    /<span[^>]*class="[^"]*\b(?:accesshide|sr-only)\b[^"]*"[^>]*>[\s\S]*?<\/span>/gi;

/** The page's message drawer is appended inside the last section: not content. */
const MESSAGE_DRAWER = /id="message-drawer[^"]*"/;

function withoutDrawer(html: string): string {
    const drawer = MESSAGE_DRAWER.exec(html);
    return drawer ? html.slice(0, drawer.index) : html;
}

/** Human-readable text of a markup fragment, screen-reader text dropped. */
function readableText(html: string): string {
    return stripTags(html.replace(HIDDEN_TEXT, ""));
}

/** Block-level markup that separates paragraphs, list items and headings. */
const BLOCK_BOUNDARY =
    /<\/?(?:p|div|ul|ol|dl|dt|dd|h[1-6]|tr|table|blockquote|pre|section)\b[^>]*>/gi;

/**
 * The text of a label. A label has no page and no clickable name: Moodle
 * renders its HTML inline, in the activity block's `activity-altcontent`
 * wrapper. Everything else in the block (completion button, bulk selection)
 * is chrome, so only that wrapper is read.
 */
function labelText(block: string): string {
    const opening =
        /<div[^>]*class="[^"]*\bactivity-altcontent\b[^"]*"[^>]*>/i.exec(block);
    if (!opening) {
        return "";
    }
    return markupToText(divInner(block, opening.index));
}

/** Inner HTML of the `<div>` whose opening tag starts at `start`. */
function divInner(html: string, start: number): string {
    const tags = /<div\b[^>]*>|<\/div>/gi;
    tags.lastIndex = start;
    let depth = 0;
    let innerStart = start;
    for (let match = tags.exec(html); match; match = tags.exec(html)) {
        if (match[0].startsWith("</")) {
            depth--;
            if (depth <= 0) {
                return html.slice(innerStart, match.index);
            }
        } else {
            if (depth === 0) {
                innerStart = match.index + match[0].length;
            }
            depth++;
        }
    }
    return html.slice(innerStart);
}

/**
 * Readable text of a content fragment: one line per paragraph, list item and
 * heading, bullets kept as "•". Tags are stripped before entities are
 * decoded, so a literal `<` written by the author stays a `<`.
 */
function markupToText(html: string): string {
    const lines = html
        .replace(HIDDEN_TEXT, "")
        // Markup indentation is not text: flattening it first keeps a
        // paragraph or a bullet from opening with the source's line breaks.
        .replace(/\s+/g, " ")
        .replace(/<br\s*\/?>/gi, "\n")
        // A bullet starts its own line; the closing tag adds nothing, so
        // consecutive items stay on consecutive lines instead of a blank line
        // apart.
        .replace(/<li\b[^>]*>/gi, "\n• ")
        .replace(/<\/li>/gi, "")
        .replace(BLOCK_BOUNDARY, "\n");
    const text = decodeHtmlEntities(stripMarkup(lines))
        .replace(/[ \t\u00a0]+/g, " ")
        .replace(/ *\n */g, "\n");
    return (
        text
            .split("\n")
            // Moodle wraps a sub-list in an empty `<li>` (the indentation
            // trick of the editor): its bullet would stand alone on a line.
            .filter((line) => line.trim() !== "•")
            .join("\n")
            .replace(/\n{3,}/g, "\n\n")
            .trim()
    );
}

/**
 * Every tag of a fragment, gone for good. The strip repeats until the string
 * stops changing — removing one tag can glue its neighbours into a new one
 * (`<<script>script>` keeps a `<script>` after a single pass) — then the angle
 * brackets left over go too: what comes back is text, never markup.
 */
function stripMarkup(html: string): string {
    let text = html;
    let previous: string;
    do {
        previous = text;
        text = text.replace(/<[^>]*>/g, "");
    } while (text !== previous);
    return text.replace(/[<>]/g, "");
}

/**
 * The `instancename` of one module. Callers hand over the module's own markup
 * — never the whole section: falling back to "the first `instancename` of the
 * section" named every file of a folder after the first one.
 */
function findInstanceName(block: string): string {
    // The screen-reader activity type ("Fichier") is a span *inside* the
    // `instancename` one: left in place, it is captured with the name and
    // closes the capture before the module's own `</span>`.
    const visible = block.replace(HIDDEN_TEXT, "");
    const match =
        /class="instancename"[^>]*>([\s\S]*?)<\/span>/.exec(visible)?.[1] ?? "";
    return stripTags(match);
}

/** Section title: the block's first heading, skipping screen-reader ones. */
function parseSectionName(chunk: string): string {
    for (const match of chunk.matchAll(
        /<h[1-6]([^>]*)>([\s\S]*?)<\/h[1-6]>/g
    )) {
        if (/\b(?:accesshide|sr-only)\b/.test(match[1] ?? "")) {
            continue;
        }
        const name = readableText(match[2] ?? "");
        if (name) {
            return name;
        }
    }
    return "";
}

/**
 * Section titles of a tiles-format course page. The overview tiles carry the
 * real name of every section (`data-section="N"` on the tile), while the
 * per-section pages the scraper fetches afterwards carry none — without this
 * map every section fell back to the first heading of its page, which is the
 * message drawer's "Messagerie".
 */
export function parseSectionTitles(html: string): Map<number, string> {
    const titles = new Map<number, string>();
    for (const match of html.matchAll(
        /<li[^>]*class="[^"]*\btile\b[^"]*"[^>]*data-section="(\d+)"[^>]*>([\s\S]*?)<\/li>/g
    )) {
        const index = Number(match[1]);
        if (!Number.isFinite(index) || titles.has(index)) {
            continue;
        }
        const name = parseSectionName(match[2] ?? "");
        if (name) {
            titles.set(index, name);
        }
    }
    return titles;
}

/**
 * The files inside a folder activity. Moodle's folder tree links every file
 * straight to a `pluginfile.php` download URL (session-bound), so a single
 * anchor scan is enough; sub-folders are flattened into the list.
 */
export function parseFolderPage(html: string): LearningFolderFile[] {
    const files: LearningFolderFile[] = [];
    for (const match of html.matchAll(
        /<a[^>]*href="([^"]*\/pluginfile\.php[^"]*)"[^>]*>([\s\S]*?)<\/a>/g
    )) {
        const url = decodeHtmlEntities(match[1] ?? "");
        const name = stripTags(match[2] ?? "");
        if (!url || !name) {
            continue;
        }
        if (files.some((file) => file.url === url)) {
            continue;
        }
        files.push({ name, url });
    }
    return files;
}

/**
 * The URL an activity page shows in an iframe. The Wooclap plugin renders its
 * event that way (`<iframe id="contentframe" src="...">`, see
 * `wooclap_frame_view` in mod_wooclap), with the signed event URL — token
 * included — in the query string: that URL works on its own, without any
 * Junia Learning session.
 */
export function parseFrameUrl(html: string): string | null {
    const frames = [...html.matchAll(/<iframe[^>]*>/gi)];
    const srcs = frames
        .map((frame) => /src="([^"]+)"/i.exec(frame[0])?.[1])
        .filter((src): src is string => Boolean(src));
    // The content frame is the activity itself; anything else on the page
    // belongs to the theme.
    const content = frames.find((frame) => /\bid="contentframe"/i.test(frame[0]));
    const preferred = content ? /src="([^"]+)"/i.exec(content[0])?.[1] : undefined;
    const url = decodeHtmlEntities(preferred ?? srcs[0] ?? "");
    return /^https?:\/\//i.test(url) ? url : null;
}

/**
 * The first `pluginfile.php` link of a page. A `mod/resource` view page is a
 * landing page around the real file (preview, download button, or an
 * `<object>` embed), so the streamer has to follow the link it carries
 * instead of serving the page itself.
 */
export function parsePluginFileUrl(html: string): string | null {
    const match =
        /["']((?:https?:\/\/[^"']*?)?\/pluginfile\.php[^"']*)["']/i.exec(html);
    if (!match?.[1]) {
        return null;
    }
    const url = decodeHtmlEntities(match[1]);
    return url.startsWith("/") ? `https://junia-learning.com${url}` : url;
}

/** Whether a URL lives on Junia Learning itself, look-alike hosts excluded. */
export function isMoodleUrl(url: string): boolean {
    const hostname = new URL(url).hostname.toLowerCase();
    return (
        hostname === "junia-learning.com" ||
        hostname.endsWith(".junia-learning.com")
    );
}

/**
 * The tool URL of an LTI launch. The page posts its signed payload to that
 * form, and the action is the tool's own entry point (Wooflash:
 * `/join/<code>`) — a plain link that works without any Moodle session, which
 * the frame around it (`mod/lti/launch.php`) does not.
 */
export function parseLaunchFormUrl(html: string): string | null {
    for (const form of html.matchAll(/<form[^>]*>/gi)) {
        const action = /action="([^"]+)"/i.exec(form[0])?.[1];
        if (!action) {
            continue;
        }
        const url = decodeHtmlEntities(action);
        if (!/^https?:\/\//i.test(url)) {
            continue;
        }
        if (isMoodleUrl(url)) {
            continue;
        }
        return url;
    }
    return null;
}

/**
 * The "disagree" link of Wooclap's consent screen. Nothing renders until the
 * Moodle session has answered it (`wooclap_consent_screen.php` redirects
 * there), and answering "no" is what keeps the student's address out of the
 * frame's token.
 */
export function parseConsentDeclineUrl(html: string): string | null {
    const link =
        /href="([^"]*\/mod\/wooclap\/wooclap_consent_screen\.php\?[^"]*hasConsented=0[^"]*)"/i.exec(
            html
        )?.[1];
    if (!link) {
        return null;
    }
    const url = decodeHtmlEntities(link);
    return url.startsWith("/") ? `https://junia-learning.com${url}` : url;
}

/**
 * One level of the catalogue (`/course/index.php`, or `?categoryid=N`): the
 * sub-category cards (`<h3 class="categoryname">`) and the course boxes.
 * The breadcrumb also links to `categoryid`, so only anchors inside a
 * category heading are taken; the breadcrumb is the fallback filter.
 */
export function parseCategoryPage(html: string): {
    categories: LearningCategory[];
    courses: LearningCourse[];
} {
    const categories: LearningCategory[] = [];
    const seenCategories = new Set<number>();

    for (const match of html.matchAll(
        /<h3[^>]*class="[^"]*categoryname[^"]*"[^>]*>\s*<a[^>]*href="([^"]*categoryid=(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/g
    )) {
        const id = Number(match[2]);
        const name = stripTags(match[3] ?? "");
        if (!Number.isFinite(id) || id <= 0 || !name || seenCategories.has(id)) {
            continue;
        }
        seenCategories.add(id);
        categories.push({ id, name });
    }

    if (categories.length === 0) {
        // Other themes put the category links elsewhere: take every anchor
        // and skip the breadcrumb ones.
        for (const match of html.matchAll(
            /<a[^>]*href="([^"]*course\/index\.php\?categoryid=(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/g
        )) {
            // The language switcher links the same category with `lang=`
            // ("English (en)"): it is not a sub-category.
            if (/[?&]lang=/.test(decodeHtmlEntities(match[1] ?? ""))) {
                continue;
            }
            const before = html.slice(Math.max(0, (match.index ?? 0) - 200), match.index);
            if (/breadcrumb-item/.test(before)) {
                continue;
            }
            const id = Number(match[2]);
            const name = stripTags(match[3] ?? "");
            if (
                !Number.isFinite(id) ||
                id <= 0 ||
                !name ||
                seenCategories.has(id)
            ) {
                continue;
            }
            seenCategories.add(id);
            categories.push({ id, name });
        }
    }

    const courses = parseCourseAnchors(html);
    return { categories, courses };
}

/** The courses linked from a page, deduplicated by id. */
export function parseCourseAnchors(html: string): LearningCourse[] {
    const byId = new Map<number, LearningCourse>();
    for (const match of html.matchAll(
        /<a[^>]*href="([^"]*\/course\/view\.php\?id=(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/g
    )) {
        const url = decodeHtmlEntities(match[1] ?? "");
        const id = Number(match[2]);
        const name = stripTags(match[3] ?? "");
        if (!url || !Number.isFinite(id) || id <= 1) {
            continue;
        }
        const existing = byId.get(id);
        if (!existing) {
            byId.set(id, {
                id,
                name,
                shortname: "",
                url,
            });
        } else if (name.length > existing.name.length) {
            existing.name = name;
        }
    }
    return [...byId.values()];
}

/**
 * Parent link of every category, from the "jump to category" `<select>` of
 * `/course/index.php`: each option's label is the full path
 * ("Hors Catalogue / JUNIA / Mes études chez JUNIA"), so a category's parent
 * is the longest other label that prefixes it with " / ".
 *
 * Names may contain slashes ("2026/2027") — matching whole labels instead of
 * split segments keeps those intact.
 */
export function parseCategoryParents(
    html: string
): Map<number, number | null> {
    const labels = new Map<number, string>();
    for (const match of html.matchAll(
        /<option value="[^"]*categoryid=(\d+)"[^>]*>([\s\S]*?)<\/option>/g
    )) {
        const id = Number(match[1]);
        const label = stripTags(match[2] ?? "");
        if (Number.isFinite(id) && id > 0 && label && !labels.has(id)) {
            labels.set(id, label);
        }
    }

    const parents = new Map<number, number | null>();
    for (const [id, label] of labels) {
        let parentId: number | null = null;
        let parentLength = -1;
        for (const [otherId, otherLabel] of labels) {
            if (otherId === id) continue;
            if (
                label.startsWith(`${otherLabel} / `) &&
                otherLabel.length > parentLength
            ) {
                parentId = otherId;
                parentLength = otherLabel.length;
            }
        }
        parents.set(id, parentId);
    }
    return parents;
}

/** Root-first ancestor chain of a category (itself included). */
export function categoryChain(
    parents: Map<number, number | null>,
    categoryId: number
): number[] {
    const chain: number[] = [];
    let current: number | null | undefined = categoryId;
    while (current !== null && current !== undefined) {
        chain.unshift(current);
        current = parents.get(current) ?? null;
        if (chain.length > 64) break; // defensive: cyclic data
    }
    return chain;
}

/**
 * Fallback course list from the dashboard HTML — only used when the AJAX
 * endpoint fails. Collects every `course/view.php?id=N` anchor once, keeping
 * the longest anchor text as the course name.
 */
export function parseDashboardCourses(html: string): LearningCourse[] {
    const byId = new Map<number, LearningCourse>();
    for (const match of html.matchAll(
        /<a[^>]*href="([^"]*\/course\/view\.php\?id=(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/g
    )) {
        const url = decodeHtmlEntities(match[1] ?? "");
        const id = Number(match[2]);
        const name = stripTags(match[3] ?? "");
        if (!url || !Number.isFinite(id) || id <= 1) {
            continue;
        }
        const existing = byId.get(id);
        if (!existing) {
            byId.set(id, {
                id,
                name,
                shortname: "",
                url,
            });
        } else if (name.length > existing.name.length) {
            existing.name = name;
        }
    }
    return [...byId.values()];
}
