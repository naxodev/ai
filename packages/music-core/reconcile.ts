import type { PlayerState, Track } from "./types.ts"

/**
 * Provider IDs are stable when metadata arrives late, but some providers reuse
 * them. Empty metadata is enrichment; conflicting complete metadata is a new
 * track.
 */
export function sameTrackIdentity(
  left: NonNullable<PlayerState["track"]>,
  right: NonNullable<PlayerState["track"]>,
): boolean {
  if (left.id && right.id && left.id !== right.id) return false
  if (left.name && right.name && left.name !== right.name) return false
  if (left.album && right.album && left.album !== right.album) return false
  if (
    left.duration_ms > 0 &&
    right.duration_ms > 0 &&
    Math.abs(left.duration_ms - right.duration_ms) > 1_000
  )
    return false
  if (left.artists && right.artists && left.artists !== right.artists)
    return false
  return true
}

/** Preserve known identity through a sparse sample without reusing playback state. */
export function retainTrackIdentity<T extends Track>(
  previous: Track | null,
  next: T,
): T {
  if (!previous || !sameTrackIdentity(previous, next)) return next
  if (
    (next.id || !previous.id) &&
    (next.name || !previous.name) &&
    (next.artists || !previous.artists) &&
    (next.album || !previous.album) &&
    (next.duration_ms > 0 || previous.duration_ms <= 0)
  )
    return next
  return {
    ...next,
    id: next.id || previous.id,
    name: next.name || previous.name,
    artists: next.artists || previous.artists,
    album: next.album || previous.album,
    duration_ms: next.duration_ms > 0 ? next.duration_ms : previous.duration_ms,
  }
}

/** Keep progress monotonic; never let a poll un-pause a held pause. */
export function mergePlayer<T extends PlayerState>(
  prev: T | null,
  next: T | null,
): T | null {
  if (!next) return next
  if (!prev?.track || !next.track) return next
  if (!sameTrackIdentity(prev.track, next.track)) {
    return next
  }

  const reconciledTrack = retainTrackIdentity(prev.track, next.track)
  const reconciled =
    reconciledTrack === next.track ? next : { ...next, track: reconciledTrack }
  if (!reconciledTrack) return reconciled

  const now = Date.now()
  const prevLive = prev.is_playing
    ? prev.progress_ms + (now - prev.fetched_at)
    : prev.progress_ms

  // Same track: ignore a sudden drop to ~0 while still playing.
  if (
    reconciled.is_playing &&
    prevLive > 2000 &&
    reconciled.progress_ms < 500 &&
    reconciledTrack.duration_ms > 0 &&
    reconciled.progress_ms + 3000 < prevLive
  ) {
    return {
      ...reconciled,
      progress_ms: Math.min(reconciledTrack.duration_ms, Math.round(prevLive)),
      fetched_at: now,
    }
  }
  return reconciled
}
