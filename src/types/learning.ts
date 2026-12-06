/**
 * Junia Learning (junia-learning.com, Moodle behind Microsoft SSO) types,
 * shared by the /learning/* routes.
 */

/** Same body as the Aurion routes: credentials travel with every request. */
export interface LearningCredentialsRequest {
    email: string;
    password: string;
}

export interface LearningCourseRequest extends LearningCredentialsRequest {
    courseId: number;
}

export interface LearningFolderRequest extends LearningCredentialsRequest {
    /** Full Moodle URL of the folder (mod/folder/view.php?id=N). */
    url: string;
}

export interface LearningResolveRequest extends LearningCredentialsRequest {
    /**
     * Full Moodle URL of an activity whose real target lives outside Junia
     * Learning (a Wooclap event, a `mod/url` link).
     */
    url: string;
}

export interface LearningCategoriesRequest extends LearningCredentialsRequest {
    /** Omitted for the root of the catalogue, otherwise the category id. */
    categoryId?: number;
    /**
     * Recompute the enrolment catalogue instead of reusing the cached one:
     * the page refreshes, so a new or lost course must show up now.
     */
    refresh?: boolean;
}

/** One category of the Junia Learning catalogue. */
export interface LearningCategory {
    id: number;
    name: string;
}

/**
 * One level of the catalogue: its sub-categories and the courses (the
 * "folders" of the app) directly inside it.
 */
export interface LearningCategoryPage {
    /** null at the root of the catalogue. */
    id: number | null;
    categories: LearningCategory[];
    courses: LearningCourse[];
}

export interface LearningFileRequest extends LearningCredentialsRequest {
    /**
     * Full Moodle URL of a file (`pluginfile.php`), or of the activity page in
     * front of it (`mod/resource/view.php?id=N`).
     */
    url: string;
}

/** Same body, minted into a short-lived GET URL for the native shells. */
export type LearningDownloadLinkRequest = LearningFileRequest;

/** A course as listed on the Moodle dashboard. */
export interface LearningCourse {
    id: number;
    name: string;
    shortname: string;
    url: string;
}

/** One activity or resource inside a course section. */
export interface LearningCourseItem {
    id: number;
    name: string;
    /**
     * Normalized Moodle module type: "file" (resource), "folder", or the raw
     * modname (page, url, assign, quiz, ...) for everything else.
     */
    type: string;
    /** Empty for a label: it is text, not a page. */
    url: string;
    /**
     * Text of a label ("label" type), one line per paragraph and "•" bullets.
     * Absent on every other activity, which has a page of its own.
     */
    text?: string;
}

export interface LearningCourseSection {
    name: string;
    items: LearningCourseItem[];
}

export interface LearningCourseContents {
    id: number;
    sections: LearningCourseSection[];
}

/** A file inside a Moodle folder activity. */
export interface LearningFolderFile {
    name: string;
    url: string;
}
