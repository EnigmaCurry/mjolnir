// Round-2 checker test for Backlog #164 (d9ffa4476): completed turn within 10 s tolerance before active turn.
import assert from "node:assert/strict";
import test from "node:test";

import { sumTranscriptWorkMs, type TranscriptItemWire, type UsageTurnWire } from "./worktime.ts";

function item(
  position: number,
  role: string,
  stable_id: string,
  created_at_ms: number,
  last_changed_at_ms = created_at_ms,
): TranscriptItemWire {
  return { position, seq: position, role, stable_id, created_at_ms, last_changed_at_ms };
}

test("DEFECT: sumTranscriptWorkMs must not drop a completed turn that started within 10 s before the active turn", () => {
  // Turn 1 starts at T0, finishes in 4 s (confirmed by /usage at T0 + 4_000).
  // Turn 2 starts 6 s after Turn 1 (T0 + 6_000 = activeTurnStartMs) and is in flight.
  // Because T0 >= (T0 + 6_000) - 10_000, worktime.ts:252 breaks BEFORE checking /usage
  // and drops Turn 1 completely (0 ms instead of 4_000 ms).
  const T0 = 1_000_000;
  const items: TranscriptItemWire[] = [
    item(10, "user", "user:fast-turn-1", T0),
    item(15, "agent", "agent:fast-turn-1", T0 + 4_000),
    item(20, "user", "user:active-turn-2", T0 + 6_000),
  ];
  const usage: UsageTurnWire[] = [
    { turn_start_position: 10, completed_ordinal: 15, completed_at_ms: T0 + 4_000 },
  ];

  const summed = sumTranscriptWorkMs(items, usage, T0 + 6_000);
  assert.equal(
    summed.completedMs,
    4_000,
    `expected completed Turn 1 (4000 ms) to be counted, got ${summed.completedMs} ms (worktime.ts:252 broke early on Turn 1 because T0 was within 10s of activeTurnStartMs)`,
  );
  assert.equal(summed.openTurnStartMs, T0 + 6_000);
});
