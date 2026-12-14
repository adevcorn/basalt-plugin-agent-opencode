// Basalt OpenCode plugin — TUI part.
//
// Renders live Basalt Workspace Memory and Tier 2 Immune Peer summaries inside
// OpenCode's session sidebar (`sidebar.content`) and shows toast notifications
// when the server plugin updates either snapshot.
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

export type TuiImmuneFinding = {
  id: string
  severity: "high" | "medium" | "low"
  filePath: string
  symbol?: string
  summary: string
  counterexample?: string
  source: "red_team" | "deterministic"
}

export type TuiImmuneSnapshot = {
  updatedAt: number
  enabled: boolean
  status: "idle" | "clean" | "findings"
  findings: TuiImmuneFinding[]
  stats: {
    total: number
    high: number
    medium: number
    low: number
  }
  toast?: TuiMemoryToast
}

export function defaultTuiMemoryStatePath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "memory-state.json")
}

export function defaultTuiImmuneStatePath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "immune-state.json")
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

export function readImmuneSnapshot(filePath: string): TuiImmuneSnapshot | undefined {
  try {
    const raw = readFileSync(filePath, "utf8")
    const parsed = JSON.parse(raw) as Partial<TuiImmuneSnapshot>
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.findings)) {
      return undefined
    }
    const status =
      parsed.status === "clean" || parsed.status === "findings" ? parsed.status : "idle"
    return {
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      enabled: Boolean(parsed.enabled),
      status,
      findings: parsed.findings,
      stats: {
        total: parsed.stats?.total ?? parsed.findings.length,
        high: parsed.stats?.high ?? 0,
        medium: parsed.stats?.medium ?? 0,
        low: parsed.stats?.low ?? 0,
      },
      toast: parsed.toast,
    }
  } catch {
    return undefined
  }
}

export function createTuiSetup(statePathOverride?: string, immuneStatePathOverride?: string) {
  return function setup(ctx: Plugin.Context) {
    const statePath = statePathOverride ?? defaultTuiMemoryStatePath()
    const immuneStatePath =
      immuneStatePathOverride ??
      (statePathOverride
        ? join(dirname(statePathOverride), "immune-state.json")
        : defaultTuiImmuneStatePath())

    const [store, setStore] = ctx.storage.memory<TuiMemorySnapshot>("basalt-memory", {
      initial: {
        updatedAt: 0,
        records: [],
        stats: { total: 0, stale: 0, pending: 0 },
      },
    })

    const [immuneStore, setImmuneStore] = ctx.storage.memory<TuiImmuneSnapshot>("basalt-immune", {
      initial: {
        updatedAt: 0,
        enabled: false,
        status: "idle",
        findings: [],
        stats: { total: 0, high: 0, medium: 0, low: 0 },
      },
    })

    let lastMemoryToastAt = 0
    let lastImmuneToastAt = 0
    let debounceTimer: ReturnType<typeof setTimeout> | undefined

    const maybeShowToast = (
      next: { updatedAt: number; toast?: TuiMemoryToast },
      lastSeen: number,
    ): number => {
      if (next.toast && next.updatedAt > lastSeen) {
        ctx.ui.toast.show({
          title: next.toast.title,
          message: next.toast.message,
          variant: next.toast.variant ?? "info",
          duration: 3500,
        })
        return next.updatedAt
      }
      return lastSeen
    }

    const syncFromDisk = (emitToast: boolean) => {
      const next = readMemorySnapshot(statePath)
      if (next) {
        setStore((draft) => {
          draft.updatedAt = next.updatedAt
          draft.records = next.records
          draft.stats = next.stats
          draft.toast = next.toast
        })
        if (emitToast) {
          lastMemoryToastAt = maybeShowToast(next, lastMemoryToastAt)
        }
      }

      const nextImmune = readImmuneSnapshot(immuneStatePath)
      if (nextImmune) {
        setImmuneStore((draft) => {
          draft.updatedAt = nextImmune.updatedAt
          draft.enabled = nextImmune.enabled
          draft.status = nextImmune.status
          draft.findings = nextImmune.findings
          draft.stats = nextImmune.stats
          draft.toast = nextImmune.toast
        })
        if (emitToast) {
          lastImmuneToastAt = maybeShowToast(nextImmune, lastImmuneToastAt)
        }
      }
    }

    // Load initial snapshots silently (no toast on startup).
    syncFromDisk(false)

    // Watch sibling directory for memory-state.json & immune-state.json updates.
    let watcher: FSWatcher | undefined
    try {
      watcher = watch(dirname(statePath), (_eventType, filename) => {
        if (
          filename &&
          !String(filename).endsWith("memory-state.json") &&
          !String(filename).endsWith("immune-state.json")
        ) {
          return
        }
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

        const showImmune = immuneStore.enabled || immuneStore.findings.length > 0
        const visibleFindings = immuneStore.findings.slice(0, 6)
        const immuneSummary =
          immuneStore.stats.total > 0
            ? `Basalt Immune (${immuneStore.stats.total} finding${immuneStore.stats.total === 1 ? "" : "s"}` +
              (immuneStore.stats.high > 0 ? `, ${immuneStore.stats.high} high` : "") +
              ")"
            : `Basalt Immune (${immuneStore.status})`

        return (
          <box flexDirection="column" paddingTop={1}>
            <text>{summary}</text>
            {visible.map((rec: TuiMemoryRecord) => {
              const tag = rec.status === "stale" ? `*stale [${rec.kind}]` : `[${rec.kind}]`
              return <text>{`  ${tag} ${rec.headline}`}</text>
            })}
            {showImmune ? (
              <box flexDirection="column" paddingTop={1}>
                <text>{immuneSummary}</text>
                {visibleFindings.map((f: TuiImmuneFinding) => (
                  <text>{`  [${f.severity.toUpperCase()}] ${f.filePath}: ${f.summary}`}</text>
                ))}
              </box>
            ) : null}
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
