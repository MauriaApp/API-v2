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
        for (const match of chunk.matchAll(
            /<li[^>]*class="[^"]*\bactivity\b[^"]*"[^>]*>/g
        )) {
            const tag = match[0];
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
                ) || findInstanceName(chunk, id);
            const anchor = new RegExp(
                `href="([^"]*/mod/(\\w+)/view\\.php\\?id=${id}(?=[&#"])[^"]*)"`
            ).exec(chunk);
            const modname =
                anchor?.[2] ??
                /\bmod_([a-z][a-z0-9_]*)/.exec(tag)?.[1] ??
                /data-modtype="([^"]+)"/.exec(tag)?.[1] ??
                "";
            if (!modname) continue;
            const rawUrl = anchor
                ? decodeHtmlEntities(anchor[1] ?? "")
                : `https://junia-learning.com/mod/${modname}/view.php?id=${id}`;
            const item: LearningCourseItem = {
                id,
                name: title,
                type: moduleType(modname),
                url: rawUrl.startsWith("/")
                    ? `https://junia-learning.com${rawUrl}`
                    : rawUrl,
            };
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
            const name = findInstanceName(match[4] ?? "", id);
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
        const chunk = html.slice(marker.end, end);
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

/** The `instancename` span of a module, addressed by its id when possible. */
function findInstanceName(chunk: string, id: number): string {
    const byId = new RegExp(
        `id="module-${id}"[\\s\\S]{0,4000}?class="instancename"[^>]*>([\\s\\S]*?)<\\/span>`
    ).exec(chunk);
    if (byId) {
        return stripTags(byId[1] ?? "");
    }
    const anywhere =
        /class="instancename"[^>]*>([\s\S]*?)<\/span>/.exec(chunk)?.[1] ?? "";
    return stripTags(anywhere);
}

/** Section titles: the first heading of the section block. */
function parseSectionName(chunk: string): string {
    const heading =
        /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/.exec(chunk)?.[1] ?? "";
    return stripTags(heading);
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
