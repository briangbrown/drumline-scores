import type { Clock } from '../sync'

// ---------------------------------------------------------------------------
// Virtual clock — `sleep` advances time instantly, so a whole season of
// sessions replays in seconds.
// ---------------------------------------------------------------------------

type VirtualClock = Clock & {
  /** Move time forward to `instant` (never backwards). */
  advanceTo: (instant: Date) => void
}

function createVirtualClock(start: Date): VirtualClock {
  let nowMs = start.getTime()
  return {
    now: () => new Date(nowMs),
    sleep: async (ms) => {
      nowMs += Math.max(0, ms)
    },
    advanceTo: (instant) => {
      nowMs = Math.max(nowMs, instant.getTime())
    },
  }
}

export { createVirtualClock }
export type { VirtualClock }
