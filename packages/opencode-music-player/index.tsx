/** @jsxImportSource @opentui/solid */
import {
  sameTrackIdentity,
  retainTrackIdentity,
  type SeekObservation,
  resolveArtworkMode,
} from "@naxodev/music-core"
import { Plugin } from "@opencode/plugin/tui"
import { createSessionSystemMedia, openNowPlayingApp } from "./system-media.ts"
import {
  isMac,
  type ArtworkMode,
  mergeArtworkCompletion,
  mergePlayerSnapshot,
  presentationDuration,
  type SessionMedia,
  type Track,
} from "./types.ts"
import {
  CompactPlayer,
  sanitizeTerminalText,
  SidebarPlayer,
  type UiState,
} from "./ui.tsx"

type Context = Plugin.Context
type SessionStore = UiState & { loadingOwners?: string[] }
type SeekIntent = {
  readonly track: Track
  observation: SeekObservation | undefined
  positionMs: number
  resolves: Array<() => void>
}

export type Controller = {
  session: SessionStore
  subscribe: (listener: (session: SessionStore) => void) => () => void
  openApp: () => Promise<void>
  refreshAll: () => Promise<void>
  refreshArtwork: () => Promise<void>
  playPause: () => Promise<void>
  seek: (positionMs: number) => Promise<void>
  next: () => Promise<void>
  prev: () => Promise<void>
  dispose: () => void
}

export type ControllerDependencies = {
  createSessionMedia: (options: { artworkMode: ArtworkMode }) => SessionMedia
}

/**
 * Seeking to the exact duration finishes the track immediately, so a click
 * near the end of a seek bar would skip songs instead of seeking. Clamp to
 * just short of the end; skipping is what the next button is for.
 */
export const SEEK_END_MARGIN_MS = 1_000

function seekTarget(positionMs: number, durationMs?: number): number | null {
  if (
    !Number.isFinite(positionMs) ||
    typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  )
    return null
  const ceiling = Math.max(0, durationMs - SEEK_END_MARGIN_MS)
  return Math.max(0, Math.min(ceiling, Math.round(positionMs)))
}

const controllerDependencies: ControllerDependencies = {
  createSessionMedia: createSessionSystemMedia,
}

function errMsg(error: unknown): string {
  return error && typeof error === "object" && "message" in error
    ? String((error as { message: unknown }).message)
    : String(error)
}

export function createController(
  context: Context,
  dependencies: ControllerDependencies = controllerDependencies,
): Controller {
  const mode = resolveArtworkMode(
    context.options?.artwork,
    process.env.NAXODEV_MUSIC_ARTWORK,
  )
  const [session, setSessionStore] = context.storage.memory<SessionStore>(
    mode === "catalog"
      ? "music-player.session.v6"
      : `music-player.session.v6.${mode}`,
    {
      initial: {
        loading: false,
        loadingOwners: [],
        error: null,
        player: null,
      },
    },
  )
  // Artwork space is a session preference even before the first track arrives.
  if (mode === "off" && !session.artworkDisabled)
    setSessionStore((draft) => {
      draft.artworkDisabled = true
    })
  const sessionListeners = new Set<(session: SessionStore) => void>()
  const setSession = (update: (draft: SessionStore) => void) => {
    setSessionStore(update)
    for (const listener of [...sessionListeners]) {
      try {
        listener(session)
      } catch {
        // One mounted presentation cannot block controller state.
      }
    }
  }
  const loadingOwner = crypto.randomUUID()
  const media = dependencies.createSessionMedia({ artworkMode: mode })
  let disposed = false
  let lifecycleGeneration = 0
  let eventDisposer: (() => void) | null = null
  let presentationDisposer: (() => void) | null = null
  let lifecycleError: {
    message: string | null
    source: "connection" | "provider" | "acquisition" | undefined
  } = { message: null, source: undefined }
  let transportError: string | null = null
  let receivedSnapshot = false
  let activeSeek: SeekIntent | null = null
  let latestSeek: SeekIntent | null = null
  let recording: Track | null = null
  const pending = new Set<() => void>()
  const isActive = () => !disposed

  const publishError = () => {
    if (!isActive()) return
    const message =
      lifecycleError.source === "connection" && lifecycleError.message
        ? lifecycleError.message
        : (transportError ?? lifecycleError.message)
    setSession((draft) => {
      draft.error = message
    })
  }
  const setLifecycleError = (
    message: string | null,
    source: "connection" | "provider" | "acquisition" | undefined,
  ) => {
    lifecycleError = { message, source }
    publishError()
  }
  const setTransportError = (message: string | null) => {
    transportError = message
    publishError()
  }
  const setLoadingOwner = (active: boolean) => {
    setSession((draft) => {
      const owners = new Set(draft.loadingOwners ?? [])
      if (active) owners.add(loadingOwner)
      else owners.delete(loadingOwner)
      draft.loadingOwners = [...owners]
      draft.loading = owners.size > 0
    })
  }
  const updateLoading = () => {
    if (isActive()) setLoadingOwner(pending.size > 0)
  }
  const settle = (resolve: () => void) => {
    if (!pending.delete(resolve)) return
    resolve()
    updateLoading()
  }

  const runCommand = (
    command: () => Promise<unknown>,
    onSettled?: () => void,
  ) => {
    if (!isActive()) return Promise.resolve()
    const generation = lifecycleGeneration
    return new Promise<void>((resolve) => {
      pending.add(resolve)
      updateLoading()
      let result: Promise<unknown> | undefined
      try {
        result = command()
      } catch (error) {
        result = Promise.reject(error)
      }
      void Promise.resolve(result)
        .then(
          () => {
            if (!isActive() || generation !== lifecycleGeneration) return
            if (transportError !== null) setTransportError(null)
          },
          (error) => {
            if (!isActive() || generation !== lifecycleGeneration) return
            const message = sanitizeTerminalText(errMsg(error))
            setTransportError(message)
            context.ui.toast.show({ title: "Music", message, variant: "error" })
          },
        )
        .finally(() => {
          try {
            onSettled?.()
          } finally {
            settle(resolve)
          }
        })
        .catch((error) => {
          // Command errors are shown above. Report failures in host callbacks
          // after settlement so they cannot strand the controller's callers.
          console.error("Failed to settle music command", error)
        })
    })
  }

  const cancelQueuedSeek = () => {
    const queued = latestSeek
    latestSeek = null
    queued?.resolves.splice(0).forEach((resolve) => resolve())
  }
  const runSeek = (intent: SeekIntent) => {
    activeSeek = intent
    // runCommand owns transport errors and disposal settles queued callers.
    runCommand(
      () => media.seek(intent.positionMs, intent.observation),
      () => {
        if (activeSeek !== intent) return
        activeSeek = null
        for (const resolve of intent.resolves) resolve()
        intent.resolves = []
        const next = latestSeek
        latestSeek = null
        if (!next) return
        const track = session.player?.track
        const position = seekTarget(
          next.positionMs,
          presentationDuration(track),
        )
        if (
          isActive() &&
          track &&
          sameTrackIdentity(next.track, track) &&
          position !== null
        )
          runSeek({ ...next, positionMs: position })
        else next.resolves.splice(0).forEach((resolve) => resolve())
      },
    ).catch((error) => {
      console.error("Failed to start music seek", error)
    })
  }

  const refreshAll = async () => {
    if (!isActive()) return
    const generation = lifecycleGeneration
    try {
      const player = await media.player()
      if (!isActive() || generation !== lifecycleGeneration || receivedSnapshot)
        return
      setSession((draft) => {
        draft.player = player
      })
    } catch (error) {
      if (isActive() && generation === lifecycleGeneration)
        setTransportError(errMsg(error))
    }
  }

  // Each click toggles daemon state at dequeue time, including rapid clicks.
  const playPause = () => runCommand(() => media.toggle())

  let navigating = 0
  const navigate = (command: () => Promise<unknown>) => {
    if (!isActive()) return Promise.resolve()
    cancelQueuedSeek()
    navigating++
    return runCommand(command, () => {
      navigating--
    })
  }

  const seek = (positionMs: number) => {
    if (navigating > 0) return Promise.resolve()
    const target = seekTarget(
      positionMs,
      presentationDuration(session.player?.track),
    )
    const track = session.player?.track
    if (!track || target === null || !isActive()) return Promise.resolve()
    const observation = media.seekObservation?.()
    if (media.seekObservation && !observation) return Promise.resolve()
    return new Promise<void>((resolve) => {
      if (activeSeek) {
        if (latestSeek) {
          latestSeek.positionMs = target
          latestSeek.observation = observation
          latestSeek.resolves.push(resolve)
        } else {
          latestSeek = {
            track: { ...track, artwork: null },
            observation,
            positionMs: target,
            resolves: [resolve],
          }
        }
        return
      }
      runSeek({
        track: { ...track, artwork: null },
        observation,
        positionMs: target,
        resolves: [resolve],
      })
    })
  }

  eventDisposer = media.subscribe((event) => {
    if (!isActive()) return
    if (event?.type === "snapshot") {
      receivedSnapshot = true
      const next = event.state.track
      if (
        latestSeek &&
        (!next ||
          !sameTrackIdentity(latestSeek.track, next) ||
          (recording && !sameTrackIdentity(recording, next)))
      )
        cancelQueuedSeek()
      recording = next
        ? retainTrackIdentity(recording, { ...next, artwork: null })
        : null
      setSession((draft) => {
        draft.player = mergePlayerSnapshot(draft.player, event.state)
      })
      return
    }
    if (event?.type === "lifecycle") {
      // Lifecycle and transport feedback are retained independently. A
      // connection loss takes precedence, a transport failure temporarily
      // takes precedence over provider status, and clearing it restores the
      // latest daemon lifecycle state without requiring a repeated event.
      setLifecycleError(event.message, event.source)
      if (event.message !== null) {
        cancelQueuedSeek()
        if (event.source === "connection") recording = null
      }
    }
  })
  presentationDisposer = media.subscribePresentation((event) => {
    if (!isActive()) return
    setSession((draft) => {
      draft.player = mergeArtworkCompletion(draft.player, event)
    })
  })
  // The generation fence prevents startup refresh from updating a disposed UI.
  refreshAll().catch((error) => {
    console.error("Failed to publish initial music state", error)
  })

  return {
    session,
    subscribe(listener) {
      sessionListeners.add(listener)
      listener(session)
      return () => sessionListeners.delete(listener)
    },
    refreshAll,
    refreshArtwork: async () => {
      if (!isActive()) return
      try {
        await media.refreshArtwork()
      } catch (error) {
        if (isActive()) setTransportError(errMsg(error))
      }
    },
    async openApp() {
      if (!isActive()) return
      try {
        openNowPlayingApp()
        context.ui.toast.show({
          title: "Music",
          message: "Play in any app — the sidebar uses system media",
          variant: "info",
        })
      } catch (error) {
        setTransportError(errMsg(error))
      }
    },
    playPause,
    seek,
    next: () => navigate(() => media.next()),
    prev: () => navigate(() => media.previous()),
    dispose() {
      if (disposed) return
      disposed = true
      lifecycleGeneration++
      eventDisposer?.()
      eventDisposer = null
      presentationDisposer?.()
      presentationDisposer = null
      cancelQueuedSeek()
      activeSeek?.resolves.splice(0).forEach((resolve) => resolve())
      activeSeek = null
      for (const resolve of [...pending]) settle(resolve)
      void media.dispose().catch(() => {})
      setLoadingOwner(false)
      sessionListeners.clear()
    },
  }
}

function AppHost(props: { context: Context; ctrl: Controller }) {
  const { context, ctrl } = props
  context.keymap.layer(() => ({
    mode: "global",
    priority: 200,
    commands: [
      {
        id: "music.playpause",
        title: "Play / pause",
        group: "Music",
        bind: "ctrl+shift+p",
        palette: true,
        run: () => void ctrl.playPause(),
      },
      {
        id: "music.next",
        title: "Next track",
        group: "Music",
        bind: "ctrl+shift+right",
        palette: true,
        run: () => void ctrl.next(),
      },
      {
        id: "music.prev",
        title: "Previous track",
        group: "Music",
        bind: "ctrl+shift+left",
        palette: true,
        run: () => void ctrl.prev(),
      },
      {
        id: "music.open-app",
        title: "Open music site",
        group: "Music",
        palette: true,
        slash: { name: "music-app" },
        run: () => void ctrl.openApp(),
      },
      {
        id: "music.refresh-artwork",
        title: "Refresh artwork",
        group: "Music",
        palette: true,
        slash: { name: "music-artwork" },
        run: () => void ctrl.refreshArtwork(),
      },
    ],
  }))
  return (
    <CompactPlayer
      context={context}
      state={ctrl.session}
      onPlayPause={() => void ctrl.playPause()}
      onSeek={(positionMs) => void ctrl.seek(positionMs)}
    />
  )
}

export function createMusicPlayerPlugin(options?: {
  createController?: (context: Context) => Controller
  /** Test-only factory override; production always uses the session adapter. */
  createSessionMedia?: () => SessionMedia
}) {
  return Plugin.define({
    id: "music-player",
    setup(context: Context) {
      if (!isMac()) {
        context.ui.toast.show({
          title: "Music",
          message: "System media control is macOS-only",
          variant: "warning",
        })
      }
      const ctrl =
        options?.createController?.(context) ??
        createController(
          context,
          options?.createSessionMedia
            ? {
                ...controllerDependencies,
                createSessionMedia: options.createSessionMedia,
              }
            : controllerDependencies,
        )
      // Slot renderers must observe host-owned state before package components run.
      const observeSession = () => {
        void ctrl.session.loading
        void ctrl.session.error
        void ctrl.session.player
      }
      const unsubApp = context.ui.slot({
        append: "session.composer.top",
        render: () => {
          observeSession()
          return <AppHost context={context} ctrl={ctrl} />
        },
      })
      const unsubSidebar = context.ui.slot({
        append: "sidebar.content",
        render: () => {
          observeSession()
          return (
            <SidebarPlayer
              context={context}
              state={ctrl.session}
              subscribe={ctrl.subscribe}
              onPlayPause={() => void ctrl.playPause()}
              onNext={() => void ctrl.next()}
              onPrev={() => void ctrl.prev()}
              onSeek={(positionMs) => void ctrl.seek(positionMs)}
            />
          )
        },
      })
      return () => {
        unsubApp()
        unsubSidebar()
        ctrl.dispose()
      }
    },
  })
}

export default createMusicPlayerPlugin()
