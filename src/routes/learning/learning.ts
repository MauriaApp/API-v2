/**
 * Junia Learning scraper: course list and course/folder contents off the
 * Moodle session, in the same spirit as the Aurion feature classes.
 *
 * The course list comes from Moodle's own AJAX endpoint (the dashboard
 * renders it client-side, the HTML carries nothing reliable); course pages
 * are server-rendered and string-parsed.
 */

import type { Got } from "got";
import { CookieJar } from "tough-cookie";
import type {
    LearningCategory,
    LearningCategoryPage,
    LearningCourse,
    LearningCourseContents,
    LearningCourseSection,
    LearningFolderFile,
} from "../../types/learning";
import {
    JUNIA_LEARNING_BASE_URL,
    LearningLoginRequiredError,
    createLearningClient,
    getCachedCatalogue,
    getCachedLearningSession,
    getMoodlePage,
    invalidateLearningSession,
    storeCatalogue,
    type EnrolledCatalogue,
    type MoodleState,
} from "./utils/learning-session-cache";
import {
    categoryChain,
    listSectionIndexes,
    parseCategoryPage,
    parseCategoryParents,
    parseConsentDeclineUrl,
    parseCoursePage,
    parseDashboardCourses,
    parseFolderPage,
    isMoodleUrl,
    parseFrameUrl,
    parseLaunchFormUrl,
    parseSectionTitles,
    type ParsedSection,
} from "./utils/moodle-parser";
import { openMoodleFile, type OpenedMoodleFile } from "./utils/moodle-file";
import {
    bumpLearningProgress,
    clearLearningProgress,
    setLearningProgress,
} from "./utils/learning-progress";

export class JuniaLearning {
    private client: Got;
    private cookieJar: CookieJar;
    private moodleState: MoodleState;
    /**
     * Cache key of the session: an HMAC of the credentials, never the email
     * alone (see src/utils/credential-key.ts).
     */
    private sessionKey: string;

    private constructor() {
        this.client = undefined as unknown as Got;
        this.cookieJar = undefined as unknown as CookieJar;
        this.moodleState = undefined as unknown as MoodleState;
        this.sessionKey = "";
    }

    static fromSession(
        cookieJar: CookieJar,
        moodleState: MoodleState,
        sessionKey: string
    ): JuniaLearning {
        const instance = new JuniaLearning();
        instance.client = createLearningClient(cookieJar);
        instance.cookieJar = cookieJar;
        instance.moodleState = moodleState;
        instance.sessionKey = sessionKey;
        return instance;
    }

    /**
     * Enrolled courses via the AJAX service the dashboard's "My courses"
     * block calls — available to any logged-in session, sesskey-
     * authenticated. A `servicerequireslogin` error means the Moodle session
     * died; the caller then prompts the A2F again.
     */
    async getCourses(): Promise<LearningCourse[]> {
        const response = await this.client.post(
            `${JUNIA_LEARNING_BASE_URL}/lib/ajax/service.php`,
            {
                searchParams: {
                    sesskey: this.moodleState.sesskey,
                    info: COURSES_AJAX_METHOD,
                },
                headers: { "Content-Type": "application/json" },
                json: [
                    {
                        index: 0,
                        methodname: COURSES_AJAX_METHOD,
                        args: {
                            offset: 0,
                            limit: 0,
                            classification: "all",
                            sort: "fullname",
                        },
                    },
                ],
            }
        );
        const result = parseCoursesAjaxResponse(String(response.body));
        if (result.error === "servicerequireslogin") {
            throw new LearningLoginRequiredError();
        }
        if (result.error === null && result.courses.length > 0) {
            return result.courses;
        }
        // Degraded fallback: scrape the dashboard HTML links.
        return parseDashboardCourses(
            await getMoodlePage(this.client, "/my/")
        );
    }

    /**
     * One level of the catalogue: the sub-categories and the courses Moodle
     * lists, reduced to the student's own catalogue — a category page carries
     * the other sections' courses too, and they are filtered out here. The
     * root screen still lands where their branches split (JUNIA and CPGE
     * - Ozanam) instead of on the 2 800 categories of the site.
     */
    async getCategory(categoryId?: number): Promise<LearningCategoryPage> {
        const catalogue = await this.getEnrolledCatalogue();
        const isRoot = categoryId === undefined;
        if (isRoot) {
            const parentId = catalogue?.rootParentId ?? null;
            const path = parentId
                ? `/course/index.php?categoryid=${parentId}`
                : "/course/index.php";
            const html = await getMoodlePage(this.client, path);
            const raw = parseCategoryPage(html);
            const page = filterCatalogue(raw, catalogue);
            console.log(
                `[learning] root (from category ${parentId ?? "catalogue"}): kept ${page.categories.length} of ${raw.categories.length} categories`
            );
            return { id: parentId, ...page };
        }

        const html = await getMoodlePage(
            this.client,
            `/course/index.php?categoryid=${categoryId}`
        );
        const raw = parseCategoryPage(html);
        const page = filterCatalogue(raw, catalogue);
        console.log(
            `[learning] category ${categoryId}: kept ${page.categories.length} of ${raw.categories.length} sub-categories, ${page.courses.length} of ${raw.courses.length} courses`
        );
        return { id: categoryId, ...page };
    }

    /**
     * Which part of the catalogue the student uses, from their enrolments:
     * `core_course_get_courses` gives each course's category and the category
     * jump menu gives every category's parent, so the ancestor chains can be
     * computed without crawling 2 800 pages.
     */
    private async getEnrolledCatalogue(): Promise<EnrolledCatalogue | null> {
        const cached = getCachedCatalogue(this.sessionKey);
        if (cached) {
            return cached;
        }
        try {
            const courses = await this.getCourses();
            if (courses.length === 0) {
                return null;
            }
            // One progress unit per course page, polled by the Webapp while
            // the categories request is in flight.
            setLearningProgress(this.sessionKey, {
                phase: "catalogue",
                done: 0,
                total: courses.length,
            });
            try {
                const categoriesByCourse = await this.getCourseCategories(
                    courses.map((course) => course.id)
                );
                if (categoriesByCourse.size === 0) {
                    return null;
                }
                const rootHtml = await getMoodlePage(
                    this.client,
                    "/course/index.php"
                );
                const parents = parseCategoryParents(rootHtml);
                const chains = [...new Set(categoriesByCourse.values())]
                    .map((categoryId) => categoryChain(parents, categoryId))
                    .filter((chain) => chain.length > 0);
                if (chains.length === 0) {
                    return null;
                }

                // Longest ancestor chain shared by every enrolled course: the
                // screen before it is a pure wrapper (Hors Catalogue).
                let prefix = chains[0]!;
                for (const chain of chains) {
                    let i = 0;
                    while (
                        i < prefix.length &&
                        i < chain.length &&
                        prefix[i] === chain[i]
                    ) {
                        i++;
                    }
                    prefix = prefix.slice(0, i);
                }
                const catalogue: EnrolledCatalogue = {
                    rootParentId:
                        prefix.length > 0 ? prefix[prefix.length - 1]! : null,
                    relevantIds: [...new Set(chains.flat())],
                    courseIds: courses.map((course) => course.id),
                };
                storeCatalogue(this.sessionKey, catalogue);
                console.log(
                    `[learning] enrolled catalogue: root from ${catalogue.rootParentId ?? "catalogue"}, ${catalogue.relevantIds.length} categories on paths, ${catalogue.courseIds.length} courses`
                );
                return catalogue;
            } finally {
                clearLearningProgress(this.sessionKey);
            }
        } catch (error) {
            if (error instanceof LearningLoginRequiredError) {
                throw error;
            }
            console.warn(
                `[learning] could not compute the enrolled catalogue (${error instanceof Error ? error.message : error})`
            );
            return null;
        }
    }

    /**
     * Course id → category id. Moodle's course page carries it in the body
     * class (`category-6122`); the AJAX methods that would return it are not
     * exposed on this site. Fetched with limited concurrency — 17 pages for
     * a full MP2I year, cached with the catalogue afterwards.
     */
    private async getCourseCategories(
        courseIds: number[]
    ): Promise<Map<number, number>> {
        const map = new Map<number, number>();
        const queue = [...courseIds];
        const worker = async (): Promise<void> => {
            const courseId = queue.shift();
            if (courseId === undefined) {
                return;
            }
            try {
                const response = await this.client.get(
                    `${JUNIA_LEARNING_BASE_URL}/course/view.php?id=${courseId}`,
                    { responseType: "text", followRedirect: true }
                );
                const body = String(response.body);
                const categoryId = Number(
                    /<body[^>]*class="[^"]*\bcategory-(\d+)/.exec(body)?.[1]
                );
                if (Number.isFinite(categoryId) && categoryId > 0) {
                    map.set(courseId, categoryId);
                }
            } catch {
                console.warn(
                    `[learning] could not read the category of course ${courseId}`
                );
            }
            bumpLearningProgress(this.sessionKey);
            await worker();
        };
        await Promise.all(
            Array.from({ length: Math.min(6, courseIds.length) }, () => worker())
        );
        return map;
    }

    async getCourseContents(courseId: number): Promise<LearningCourseContents> {
        const firstPage = await getMoodlePage(
            this.client,
            `/course/view.php?id=${courseId}`
        );
        const sections = new Map<number, LearningCourseSection>();
        const seenItems = new Set<number>();
        const merge = (parsed: ParsedSection[]): void => {
            for (const section of parsed) {
                let target = sections.get(section.index);
                if (!target) {
                    target = { name: section.name, items: [] };
                    sections.set(section.index, target);
                }
                if (!target.name && section.name) {
                    target.name = section.name;
                }
                for (const item of section.items) {
                    if (seenItems.has(item.id)) {
                        continue;
                    }
                    seenItems.add(item.id);
                    target.items.push(item);
                }
            }
        };
        merge(parseCoursePage(firstPage).sections);
        // The tiles of the course page are the only place the section names
        // are written: the per-section pages the loop below fetches carry
        // none, so their own first heading (the message drawer's) used to name
        // every section "Messagerie".
        const titles = parseSectionTitles(firstPage);

        // The tiles format renders a single tile: fetch the remaining
        // sections the page advertises as placeholders.
        const pending = listSectionIndexes(firstPage).filter(
            (index) => !sections.has(index) && index <= 30
        );
        if (pending.length > 0) {
            // One progress unit per section, polled by the Webapp while the
            // course request is in flight.
            setLearningProgress(this.sessionKey, {
                phase: "course",
                done: 0,
                total: pending.length,
            });
        }
        try {
            for (const index of pending) {
                try {
                    const html = await getMoodlePage(
                        this.client,
                        `/course/view.php?id=${courseId}&section=${index}`
                    );
                    merge(parseCoursePage(html).sections);
                } catch (error) {
                    if (error instanceof LearningLoginRequiredError) {
                        throw error;
                    }
                    console.warn(
                        `[learning] section ${index} of course ${courseId} unavailable`
                    );
                }
                bumpLearningProgress(this.sessionKey);
            }
        } finally {
            clearLearningProgress(this.sessionKey);
        }

        const ordered = [...sections.entries()]
            .sort(([a], [b]) => a - b)
            .map(([index, section]) => ({
                ...section,
                name: titles.get(index) || section.name,
            }))
            .filter(
                (section) => section.items.length > 0 || section.name !== ""
            );
        return { id: courseId, sections: ordered };
    }

    async getFolderContents(url: string): Promise<LearningFolderFile[]> {
        const path = new URL(url).pathname + new URL(url).search;
        const html = await getMoodlePage(this.client, path);
        return parseFolderPage(html);
    }

    /**
     * The external URL behind an activity: the Wooclap event its page embeds
     * in an iframe, or where a `mod/url` link redirects. Handing that URL to
     * the browser skips Moodle's page, which is the only part that needs a
     * Junia Learning session — the app never has one.
     */
    async resolveActivity(url: string): Promise<string> {
        const path = new URL(url).pathname + new URL(url).search;
        if (/\/mod\/url\/view\.php$/.test(new URL(url).pathname)) {
            const response = await this.client.get(
                `${JUNIA_LEARNING_BASE_URL}${path}`,
                { responseType: "text", followRedirect: false }
            );
            const location = response.headers.location;
            if (
                typeof location === "string" &&
                /^https?:\/\//i.test(location)
            ) {
                return location;
            }
            const body = String(response.body);
            if (/path-login|login\/index\.php" method="post"/.test(body)) {
                throw new LearningLoginRequiredError();
            }
            // "Open" display: the redirect above; "embed" display: an iframe.
            const embedded = parseFrameUrl(body);
            if (embedded) {
                return embedded;
            }
            throw new Error("Ce lien Junia Learning ne mène vers aucun site");
        }

        let html = await getMoodlePage(this.client, path);
        let frame = parseFrameUrl(html);
        if (!frame) {
            // Wooclap hides its frame behind a consent screen until the
            // session has answered it.
            const consented = await this.declineWooclapConsent(html);
            if (consented) {
                html = consented;
                frame = parseFrameUrl(html);
            }
        }
        if (frame && !isMoodleUrl(frame)) {
            return frame;
        }

        // The frame points back at Moodle (an LTI tool): the page in it is a
        // launch form whose action is the tool's own entry point, and that
        // link works on its own.
        const launch = await this.launchTarget(html, frame);
        if (launch) {
            return launch;
        }
        throw new Error(
            "Cette activité Junia Learning n'expose aucun lien externe"
        );
    }

    /**
     * The tool URL behind an LTI launch: the form action of the activity page
     * itself, or of the launch page its frame points at.
     */
    private async launchTarget(
        html: string,
        frame: string | null
    ): Promise<string | null> {
        const direct = parseLaunchFormUrl(html);
        if (direct) {
            return direct;
        }
        if (!frame || !isMoodleUrl(frame)) {
            return null;
        }
        const link = new URL(frame);
        return parseLaunchFormUrl(
            await getMoodlePage(this.client, link.pathname + link.search)
        );
    }

    /**
     * Wooclap puts a consent screen in front of its frame until the Moodle
     * session has answered (see `wooclap_consent_screen.php`): the activity
     * page redirects there, so a plain fetch never reaches the iframe.
     *
     * Mauria answers the page's own "disagree" link, which flags the session
     * and leads back to the activity. The QCM opens the same, and the
     * student's address stays out of the token instead of being handed to a
     * third party on their behalf.
     */
    private async declineWooclapConsent(html: string): Promise<string | null> {
        const declined = parseConsentDeclineUrl(html);
        if (!declined) {
            return null;
        }
        const link = new URL(declined);
        return getMoodlePage(this.client, link.pathname + link.search);
    }

    /**
     * The bytes of a file or of the activity page in front of it: the
     * Webapp displays them inline, so it never gets Moodle's HTML back.
     */
    async openFile(url: string): Promise<OpenedMoodleFile> {
        return openMoodleFile(this.cookieJar, url);
    }
}

const COURSES_AJAX_METHOD =
    "core_course_get_enrolled_courses_by_timeline_classification";

interface CoursesAjaxResult {
    /** Moodle's errorcode, or null when the call returned course data. */
    error: string | null;
    courses: LearningCourse[];
}

function parseCoursesAjaxResponse(body: string): CoursesAjaxResult {
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        return { error: "unparseable", courses: [] };
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
        return { error: "unparseable", courses: [] };
    }
    const entry =
        parsed[0] && typeof parsed[0] === "object"
            ? (parsed[0] as Record<string, unknown>)
            : null;
    if (!entry) {
        return { error: "unparseable", courses: [] };
    }
    if (entry.error === true) {
        const exception =
            entry.exception && typeof entry.exception === "object"
                ? (entry.exception as Record<string, unknown>)
                : null;
        return {
            error:
                typeof exception?.errorcode === "string"
                    ? exception.errorcode
                    : "unknown",
            courses: [],
        };
    }
    const data =
        entry.data && typeof entry.data === "object"
            ? (entry.data as Record<string, unknown>)
            : null;
    const courses = Array.isArray(data?.courses) ? data.courses : [];
    return {
        error: null,
        courses: courses
            .map((course): LearningCourse | null => {
                if (!course || typeof course !== "object") {
                    return null;
                }
                const record = course as Record<string, unknown>;
                const id = Number(record.id);
                const fullname =
                    typeof record.fullname === "string" ? record.fullname : "";
                if (!Number.isFinite(id) || id <= 1 || !fullname) {
                    return null;
                }
                return {
                    id,
                    name: fullname,
                    shortname:
                        typeof record.shortname === "string"
                            ? record.shortname
                            : "",
                    url: `${JUNIA_LEARNING_BASE_URL}/course/view.php?id=${id}`,
                };
            })
            .filter((course): course is LearningCourse => course !== null),
    };
}

/**
 * Keep only the entries of a category page that belong to the student's own
 * catalogue: the sub-categories on the path of one of their courses and the
 * courses they are enrolled in. Nothing is filtered when the enrolments
 * are unknown (an empty screen would be worse than the full list).
 */
function filterCatalogue(
    page: { categories: LearningCategory[]; courses: LearningCourse[] },
    catalogue: EnrolledCatalogue | null
): { categories: LearningCategory[]; courses: LearningCourse[] } {
    if (!catalogue) {
        return page;
    }
    const relevant = new Set(catalogue.relevantIds);
    const enrolled = new Set(catalogue.courseIds ?? []);
    return {
        categories: page.categories.filter((category) =>
            relevant.has(category.id)
        ),
        courses: page.courses.filter((course) => enrolled.has(course.id)),
    };
}

/**
 * Run a data flow against the cached Moodle session for `key`. Unlike the
 * Aurion SessionManager there is no transparent re-login: logging in again
 * requires the interactive A2F, so a missing (or stale, invalidated) session
 * surfaces as `learningLoginRequired` and the Webapp opens the A2F modal.
 */
export async function withLearningSession<T>(
    key: string,
    flow: (learning: JuniaLearning) => Promise<T>
): Promise<
    | { ok: true; data: T }
    | { ok: false; error: "learningLoginRequired" }
> {
    const session = getCachedLearningSession(key);
    if (!session) {
        return { ok: false, error: "learningLoginRequired" };
    }
    try {
        const learning = JuniaLearning.fromSession(
            session.cookieJar,
            session.moodleState,
            key
        );
        return { ok: true, data: await flow(learning) };
    } catch (error) {
        if (error instanceof LearningLoginRequiredError) {
            console.warn(
                `[learning] stale Moodle session (${key.slice(0, 12)}), login required`
            );
            invalidateLearningSession(key);
            return { ok: false, error: "learningLoginRequired" };
        }
        throw error;
    }
}
