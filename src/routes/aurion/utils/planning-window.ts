/**
 * How much planning we ask Aurion for, around now.
 *
 * The past is Aurion's own limit, not ours: it stops serving courses older
 * than a week. Everything older only exists in the calendar feed's in-memory
 * history (`mergePlanningHistory`).
 *
 * The future used to be an arbitrary 60 days. Aurion has no cap there: asking
 * for a year costs ~0.4 s more than 60 days (login dominates the scrape) and
 * returns the whole published academic year — measured on a BDP ISEN account,
 * 299 lessons instead of 126, last lesson 2027-05-24, ~79 KB instead of ~33 KB.
 * The tail is thin rather than cut: past the last course Aurion simply has
 * nothing more to say.
 */
const DAY_MS = 24 * 60 * 60 * 1000;

export const PLANNING_PAST_MS = 7 * DAY_MS;
export const PLANNING_FUTURE_MS = 365 * DAY_MS;
