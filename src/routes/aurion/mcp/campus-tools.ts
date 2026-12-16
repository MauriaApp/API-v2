/**
 * Campus food over MCP: the two restaurant menus the API already parses.
 *
 * Both sources publish a PDF that `lacatho/utils/menu-pdf-parser.ts` turns into
 * sections; the parsers cache the result for 30 minutes, so a tool call costs a
 * memory read most of the time. No credentials are involved: this is campus
 * data, identical for every student, which is also why it is the cheapest tool
 * of the whole server.
 *
 * The `restaurants` filter matches on the id or the name, folded, because a
 * model that read "Food Corner" in a previous answer will send that, not
 * `food-corner`.
 */

import type { DailyMenu } from "../../../types/lacatho";
import { fold } from "../../../utils/match-name";
import { getJuniaStatus } from "../../badjunia/status/status";
import { getCastelRuMenu } from "../../crous/castelru/castelru";
import { getDailyMenu } from "../../lacatho/menu/menu";
import { McpToolError } from "./errors";

/**
 * The campuses the API proxies. `lille` is the Catho cluster (Junia's own
 * campus), `chateauroux` the Castel'RU of the Châteauroux site: two unrelated
 * sources, two different restaurant lists.
 */
const CAMPUS_SOURCES = {
    lille: getDailyMenu,
    chateauroux: getCastelRuMenu,
} as const;

export type CampusId = keyof typeof CAMPUS_SOURCES;

/** Ids the two parsers can emit, for the tool's `enum`. */
export const CAMPUS_IDS = Object.keys(CAMPUS_SOURCES) as CampusId[];
export const RESTAURANT_IDS = [
    "food-corner",
    "globe-trotter",
    "green",
    "tradi",
    "sandwicherie",
    "castelru",
];

const TIMEOUT_MS = 20_000;

/** The same six-line helper the other MCP tools duplicate on purpose. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`La source du menu n'a pas répondu en ${ms} ms`)),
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

function stringList(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.filter((entry): entry is string => typeof entry === "string");
}

export async function getCampusMenu(
    args: Record<string, unknown>
): Promise<unknown> {
    const requested =
        typeof args.campus === "string" ? args.campus.trim().toLowerCase() : "";
    const campus = (requested || "lille") as CampusId;
    const source = CAMPUS_SOURCES[campus];
    if (!source) {
        throw new McpToolError(
            `Campus inconnu : « ${requested} ». Valeurs acceptées : ${CAMPUS_IDS.join(", ")}.`
        );
    }

    const wanted = stringList(args.restaurants).map(fold);
    const menu: DailyMenu = await withTimeout(source(), TIMEOUT_MS);
    const restaurants = menu.restaurants
        .filter(
            (restaurant) =>
                wanted.length === 0 ||
                wanted.includes(fold(restaurant.id)) ||
                wanted.includes(fold(restaurant.name))
        )
        .map((restaurant) => ({
            id: restaurant.id,
            name: restaurant.name,
            sections: restaurant.sections,
        }));

    return {
        campus,
        // The parsers only publish "today" (or the next published day).
        date: menu.date,
        pdfUrl: menu.pdfUrl,
        total: menu.restaurants.length,
        count: restaurants.length,
        truncated: false,
        restaurants,
        ...(restaurants.length === 0
            ? {
                  note:
                      wanted.length > 0
                          ? `Aucun restaurant ne correspond à ${wanted.join(", ")} sur ce campus.`
                          : "Aucun menu publié pour aujourd'hui : la source n'en a pas encore mis en ligne.",
              }
            : {}),
    };
}

/**
 * Aurion and the campus Wi-Fi, up or down right now, plus BadJunia's measured
 * per-page response time.
 *
 * Its job in this server is diagnostic: when a tool fails, the model cannot
 * tell a broken scraper from an outage, and it tends to blame the student's
 * password. This answers that, and it is the only tool whose call is cheap
 * enough to be worth making before an apology.
 */
export async function getCampusStatus(): Promise<unknown> {
    const status = await withTimeout(getJuniaStatus(), TIMEOUT_MS);
    return {
        aurion: { down: status.aurionDown, since: status.aurionSince },
        wifi: { down: status.wifiDown, since: status.wifiSince },
        // What BadJunia last measured per Aurion page: the expected duration of
        // the fetch a tool would have to pay, null when unknown.
        responseTimesMs: status.aurionTimes,
    };
}
