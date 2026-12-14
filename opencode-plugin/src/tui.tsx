// Basalt OpenCode plugin — TUI part.
//
// Renders a live Basalt Workspace Memory summary inside OpenCode's session
// sidebar (`sidebar.content`) and shows toast notifications when the server
// plugin refreshes stale records or captures new memory candidates.
//
// Self-contained single file (type-only `@opencode/plugin/tui` + Node built-ins)
// so `plugin-agent-opencode` can embed it directly via `include_str!`.
import { readFileSync, watch, type FSWatcher } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin/tui"

export type TuiMemoryRecord = {
  id: string
  kind: string
  status: string
  headline: string
  importance: number
  paths: string[]
}

export type TuiMemoryToast = {
  title: string
  message: string
  variant?: "info" | "success" | "warning" | "error"
}

export type TuiMemorySnapshot = {
  updatedAt: number
  records: TuiMemoryRecord[]
  stats: {
    total: number
    stale: number
    pending: number
  }
  toast?: TuiMemoryToast
}

export function defaultTuiMemoryStatePath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "memory-state.json")
}

export function readMemorySnapshot(filePath: string): TuiMemorySnapshot | undefined {
  try {
    const raw = readFileSync(filePath, "utf8")
    const parsed = JSON.parse(raw) as Partial<TuiMemorySnapshot>
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.records)) {
      return undefined
    }
    return {
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      records: parsed.records,
      stats: {
        total: parsed.stats?.total ?? parsed.records.length,
        stale: parsed.stats?.stale ?? 0,
        pending: parsed.stats?.pending ?? 0,
      },
      toast: parsed.toast,
    }
  } catch {
    return undefined
  }
}

export function createTuiSetup(statePathOverride?: string) {
  return function setup(ctx: Plugin.Context) {
    const statePath = statePathOverride ?? defaultTuiMemoryStatePath()
    const [store, setStore] = ctx.storage.memory<TuiMemorySnapshot>("basalt-memory", {
      initial: {
        updatedAt: 0,
        records: [],
        stats: { total: 0, stale: 0, pending: 0 },
      },
    })

    let lastToastAt = 0
    let debounceTimer: ReturnType<typeof setTimeout> | undefined

    const syncFromDisk = (emitToast: boolean) => {
      const next = readMemorySnapshot(statePath)
      if (!next) return
      setStore((draft) => {
        draft.updatedAt = next.updatedAt
        draft.records = next.records
        draft.stats = next.stats
        draft.toast = next.toast
      })
      if (emitToast && next.toast && next.updatedAt > lastToastAt) {
        lastToastAt = next.updatedAt
        ctx.ui.toast.show({
          title: next.toast.title,
          message: next.toast.message,
          variant: next.toast.variant ?? "info",
          duration: 3500,
        })
      }
    }

    // Load initial snapshot silently (no toast on startup).
    syncFromDisk(false)

    // Watch sibling directory for memory-state.json updates from the server loop.
    let watcher: FSWatcher | undefined
    try {
      watcher = watch(dirname(statePath), (_eventType, filename) => {
        if (filename && !String(filename).endsWith("memory-state.json")) return
        if (debounceTimer) clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => syncFromDisk(true), 150)
      })
    } catch {
      // Directory watch unsupported or unavailable; data listener below still syncs.
    }

    // Windows-safe fallback: re-sync when session goes idle or status updates.
    const unlisten = ctx.data.listen((event) => {
      const t = event.details?.type
      if (t === "session.idle" || t === "session.status") {
        syncFromDisk(true)
      }
    })

    const unslot = ctx.ui.slot({
      append: "sidebar.content",
      render: () => {
        const visible = store.records.slice(0, 8)
        const summary =
          store.stats.total === 0
            ? "Basalt Memory (empty)"
            : `Basalt Memory (${store.stats.total} total` +
              (store.stats.stale > 0 ? `, ${store.stats.stale} stale` : "") +
              (store.stats.pending > 0 ? `, ${store.stats.pending} staged` : "") +
              ")"

        return (
          <box flexDirection="column" paddingTop={1}>
            <text>{summary}</text>
            {visible.map((rec: TuiMemoryRecord) => {
              const tag = rec.status === "stale" ? `*stale [${rec.kind}]` : `[${rec.kind}]`
              return <text>{`  ${tag} ${rec.headline}`}</text>
            })}
          </box>
        )
      },
    })

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer)
      try {
        watcher?.close()
      } catch {
        // Ignore close errors on teardown.
      }
      unlisten()
      unslot()
    }
  }
}

export default {
  id: "basalt",
  setup: createTuiSetup(),
}
