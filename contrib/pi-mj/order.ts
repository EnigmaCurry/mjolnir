// The map's order: sessions by what they are doing, and old sub-agents folded
// away. Pure functions, kept apart from mj.ts so `node --test` can try them
// without pi (order.test.ts).

/** The fields of a session's row this reads (a subset of mj.ts's Row). */
export interface OrderRow {
  id: string;
  title: string;
  state: string;
  lifecycle?: string;
  chat_phase?: string;
  attention?: string;
  transitioning?: boolean;
  updated_at?: string;
  last_activity_at_ms?: number;
}

/** Activity groups, in the map's order: lower comes first. */
export const WORKING = 0;
export const NEEDS_YOU = 1;
export const IDLE = 2;
export const PARKED = 3;
export const STOPPED = 4;

/** Inactive children past this many under one parent are folded away... */
export const FOLD_LIMIT = 5;
/** ...keeping this many of the most recent in view. */
export const FOLD_KEEP = 3;

export function activityGroup(r: OrderRow): number {
  // Waiting on the person (a question, a permission, a failure) before
  // working: a turn that waits on you is not getting on by itself.
  if (r.attention === "needs_input") return NEEDS_YOU;
  // A failure needs you only while the session is live; a suspended or
  // stopped one that failed is stale, and sorts (and folds) with the stopped.
  if ((r.attention === "failed" || r.attention === "unreachable") && r.lifecycle === "live" && !r.transitioning) return NEEDS_YOU;
  // A lifecycle operation under way (suspending, moving, ...) is activity too.
  if (r.transitioning) return WORKING;
  // A sub-agent that finished its task waits, parked, for its parent.
  if (r.state === "parked") return PARKED;
  if (r.lifecycle === "live") return r.chat_phase === "running" ? WORKING : IDLE;
  return STOPPED;
}

export function isInactive(r: OrderRow): boolean {
  return activityGroup(r) >= PARKED;
}

/**
 * When each session entered its group: the key that orders a group, newest
 * first. A row's own time (its last activity) when first seen; `now` when
 * its group changes. So a row moves only when its group does, not on every
 * event of a running turn.
 */
export type Stamps = Map<string, { group: number; at: number }>;

function ownTime(r: OrderRow): number {
  if (typeof r.last_activity_at_ms === "number") return r.last_activity_at_ms;
  const parsed = r.updated_at ? Date.parse(r.updated_at) : NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Brings `stamps` up to date with `rows` (all of them; the gone are forgotten). */
export function stampRows(rows: Iterable<OrderRow>, stamps: Stamps, now: number): void {
  const seen = new Set<string>();
  for (const r of rows) {
    seen.add(r.id);
    const group = activityGroup(r);
    const had = stamps.get(r.id);
    if (!had) stamps.set(r.id, { group, at: ownTime(r) });
    else if (had.group !== group) stamps.set(r.id, { group, at: now });
  }
  for (const id of [...stamps.keys()]) if (!seen.has(id)) stamps.delete(id);
}

/** Siblings in the map's order: by group, then newest into it first, then title and id. */
export function orderRows<T extends OrderRow>(rows: T[], stamps: Stamps): T[] {
  const key = (r: T) => stamps.get(r.id) ?? { group: activityGroup(r), at: ownTime(r) };
  return [...rows].sort((x, y) => {
    const a = key(x);
    const b = key(y);
    return a.group - b.group || b.at - a.at || x.title.localeCompare(y.title) || x.id.localeCompare(y.id);
  });
}

/**
 * Which of a parent's children (in the map's order) fold away: when more than
 * FOLD_LIMIT are inactive (parked or stopped), all but the FOLD_KEEP most
 * recent of those. `kept` children (the attached one, one with active
 * children of its own) never fold. `shown` is what the map draws: all of
 * them when `expanded`.
 */
export function foldChildren<T extends OrderRow>(
  kids: T[],
  expanded: boolean,
  kept: (r: T) => boolean = () => false,
): { shown: T[]; folded: T[] } {
  const inactive = kids.filter((r) => isInactive(r) && !kept(r));
  if (inactive.length <= FOLD_LIMIT) return { shown: kids, folded: [] };
  const folded = new Set(inactive.slice(FOLD_KEEP));
  return {
    shown: expanded ? kids : kids.filter((r) => !folded.has(r)),
    folded: kids.filter((r) => folded.has(r)),
  };
}

/** The fold line's words: "… 12 more parked", or "▴ fold 12 parked" when open. */
export function foldText(hidden: OrderRow[], expanded: boolean): string {
  const parked = hidden.every((r) => r.state === "parked");
  const what = parked ? "parked" : hidden.every((r) => r.state !== "parked") ? "stopped" : "parked or stopped";
  return expanded ? `▴ fold ${hidden.length} ${what} (f)` : `… ${hidden.length} more ${what} (f)`;
}
