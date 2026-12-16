import { describe, expect, mock, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const jsxStub = (type: unknown, props: unknown) => ({ type, props })
mock.module("react/jsx-dev-runtime", () => ({ jsxDEV: jsxStub, Fragment: "Fragment" }))
mock.module("react/jsx-runtime", () => ({ jsx: jsxStub, jsxs: jsxStub, Fragment: "Fragment" }))

const {
  computeUrgentAlert,
  createTuiSetup,
  parseSessionListJson,
  parseStartedSessionJson,
  readImmuneSnapshot,
  readMemorySnapshot,
  readSessionSnapshot,
  resolvePalette,
  truncatePath,
  truncateText,
} = await import("../src/tui")

type MockSlotClaim = {
  append?: string
  render: (input?: any) => any
}

function createFullMockTuiContext(opts?: {
  theme?: unknown
  themeMode?: "dark" | "light"
  initialPanel?: { name: string; sessionID: string }
  withDialogShow?: boolean
}) {
  const stores: Record<string, any> = {}
  const toasts: Array<{ title?: string; message: string; variant?: string; duration?: number }> = []
  const notifications: Array<Record<string, unknown>> = []
  const slots: MockSlotClaim[] = []
  const unregisteredSlots: string[] = []
  const layers: Array<() => any> = []
  const dialogSelectCalls: Array<Record<string, any>> = []
  const dialogShowCalls: Array<any> = []
  const dialogAlertCalls: Array<{ title: string; message: string }> = []
  let activePanel = opts?.initialPanel
  let nextSelectValue: unknown
  let selectQueue: unknown[] = []
  let confirmResult = true
  const confirmCalls: Array<Record<string, unknown>> = []
  let triggerSelectAction: number | undefined
  let listenCb: ((ev: { details: { type: string } }) => void) | undefined
  let unlistened = false

  const ctx: any = {
    theme: opts?.theme,
    themeMode: opts?.themeMode ?? "dark",
    storage: {
      memory: (key: string, init?: { initial?: unknown }) => {
        if (!(key in stores)) {
          stores[key] = structuredClone(init?.initial ?? {})
        }
        return [stores[key], (mutator: (draft: any) => void) => mutator(stores[key])]
      },
    },
    data: {
      listen: (cb: (ev: { details: { type: string } }) => void) => {
        listenCb = cb
        return () => {
          unlistened = true
        }
      },
    },
    attention: {
      notify: async (payload: Record<string, unknown>) => {
        notifications.push(payload)
        return { ok: true, notification: true, sound: true }
      },
    },
    keymap: {
      layer: (factory: () => any) => {
        layers.push(factory)
      },
    },
    ui: {
      toast: {
        show: (t: { title?: string; message: string; variant?: string; duration?: number }) => {
          toasts.push(t)
        },
      },
      panel: {
        open: (name: string) => {
          activePanel = { name, sessionID: "ses-1" }
          return true
        },
        close: () => {
          activePanel = undefined
        },
        current: () => activePanel,
      },
      dialog: {
        set: () => {},
        clear: () => {},
        select: async (selectOpts: Record<string, any>) => {
          dialogSelectCalls.push(selectOpts)
          if (triggerSelectAction !== undefined && selectOpts.actions?.[triggerSelectAction]) {
            selectOpts.actions[triggerSelectAction].onTrigger()
          }
          if (selectQueue.length > 0) {
            return selectQueue.shift()
          }
          return nextSelectValue
        },
        confirm: async (confirmOpts: Record<string, unknown>) => {
          confirmCalls.push(confirmOpts)
          return confirmResult
        },
        ...(opts?.withDialogShow === false
          ? {}
          : {
              show: (renderFn: () => any) => {
                dialogShowCalls.push(renderFn())
              },
            }),
        alert: async (alertOpts: { title: string; message: string }) => {
          dialogAlertCalls.push(alertOpts)
        },
      },
      slot: (claim: MockSlotClaim) => {
        slots.push(claim)
        return () => {
          unregisteredSlots.push(claim.append ?? "unknown")
        }
      },
    },
  }

  return {
    ctx,
    stores,
    toasts,
    notifications,
    slots,
    unregisteredSlots,
    layers,
    dialogSelectCalls,
    dialogShowCalls,
    dialogAlertCalls,
    getActivePanel: () => activePanel,
    setNextSelectValue: (v: unknown) => {
      nextSelectValue = v
    },
    setSelectQueue: (values: unknown[]) => {
      selectQueue = [...values]
    },
    setConfirmResult: (v: boolean) => {
      confirmResult = v
    },
    confirmCalls,
    setTriggerSelectAction: (idx: number | undefined) => {
      triggerSelectAction = idx
    },
    emitEvent: (type: string) => listenCb?.({ details: { type } }),
    wasUnlistened: () => unlistened,
  }
}

function findCommand(layers: Array<() => any>, idOrBind: string) {
  for (const factory of layers) {
    const layer = factory()
    for (const cmd of layer.commands ?? []) {
      if (cmd.id === idOrBind || cmd.bind === idOrBind) {
        return { layer, cmd }
      }
    }
  }
  return undefined
}

describe("TUI helpers & overhaul", () => {
  test("resolvePalette handles full dark themes, light defaults, nested theme objects, and malformed inputs", () => {
    const dark = resolvePalette({
      primary: "#ff9900",
      success: { hex: "#00cc66" },
      error: { dark: "#ff4444", light: "#aa0000" },
      diffAdded: "#22aa44",
    })
    expect(dark.primary).toBe("#ff9900")
    expect(dark.success).toBe("#00cc66")
    expect(dark.error).toBe("#ff4444")
    expect(dark.diffAdded).toBe("#22aa44")
    expect(dark.text).toBe("#eeeeee")

    const nestedLight = resolvePalette(
      { theme: { primary: { dark: "#111111", light: "#cc5500" }, surface: "#f0f0f0" } },
      "light",
    )
    expect(nestedLight.primary).toBe("#cc5500")
    expect(nestedLight.backgroundPanel).toBe("#f0f0f0")
    expect(nestedLight.text).toBe("#1a202c")

    const invalid = resolvePalette(["not-an-object"], "dark")
    expect(invalid.border).toBe("#2a2a35")
    expect(resolvePalette(undefined, "light").background).toBe("#ffffff")
  })

  test("truncateText and truncatePath preserve readability and trailing filenames", () => {
    expect(truncateText("hello   world", 20)).toBe("hello world")
    expect(truncateText("abcdefghij", 6)).toBe("abcde…")
    expect(truncateText("abc", 1)).toBe("…")
    expect(truncateText("abc", 0)).toBe("")

    expect(truncatePath("src\\auth.ts", 20)).toBe("src/auth.ts")
    expect(truncatePath("packages/core/src/services/auth/verifyToken.ts", 24)).toBe("…/auth/verifyToken.ts")
    expect(truncatePath("veryLongFileNameWithoutSlashes.ts", 12)).toBe("…tSlashes.ts")
  })

  test("snapshot readers support both minimal legacy JSON and enriched fields", () => {
    const dir = mkdtempSync(join(tmpdir(), "basalt-tui-readers-"))
    try {
      const memPath = join(dir, "memory-state.json")
      const immPath = join(dir, "immune-state.json")
      const sesPath = join(dir, "session-state.json")

      writeFileSync(
        memPath,
        JSON.stringify({
          updatedAt: 10,
          records: [{ id: "m1", kind: "gotcha", status: "stale", headline: "Legacy", importance: 0.7, paths: ["a.ts"] }],
        }),
      )
      const legacyMem = readMemorySnapshot(memPath)
      expect(legacyMem?.stats).toEqual({ total: 1, stale: 0, pending: 0 })
      expect(legacyMem?.records[0].body).toBeUndefined()

      writeFileSync(
        memPath,
        JSON.stringify({
          updatedAt: 20,
          records: [
            {
              id: "m2",
              kind: "decision",
              status: "active",
              headline: "Use HMAC",
              importance: 0.9,
              confidence: 0.95,
              updatedAt: "2026-12-15",
              paths: ["src/auth.ts"],
              symbols: ["signToken"],
              tags: ["security"],
              body: "rationale: Constant time verify",
            },
          ],
          stats: { total: 1, stale: 0, pending: 0 },
        }),
      )
      const richMem = readMemorySnapshot(memPath)
      expect(richMem?.records[0].body).toBe("rationale: Constant time verify")
      expect(richMem?.records[0].tags).toEqual(["security"])
      expect(richMem?.records[0].symbols).toEqual(["signToken"])
      expect(richMem?.records[0].confidence).toBe(0.95)

      writeFileSync(
        immPath,
        JSON.stringify({
          updatedAt: 30,
          checkedAt: 31,
          enabled: true,
          status: "findings",
          summary: "1 finding (1 high, 0 med, 0 low)",
          findings: [
            {
              id: "i1",
              severity: "high",
              filePath: "src/auth.ts",
              symbol: "verify",
              summary: "Bypass",
              counterexample: 'verify("") === true',
              source: "red_team",
            },
          ],
        }),
      )
      const richImm = readImmuneSnapshot(immPath)
      expect(richImm?.checkedAt).toBe(31)
      expect(richImm?.summary).toContain("1 finding")
      expect(richImm?.stats.total).toBe(1)

      writeFileSync(
        sesPath,
        JSON.stringify({
          updatedAt: 40,
          staged: { count: 1, additions: 5, deletions: 1, conflicts: 0, files: [] },
          verify: { status: "failed", tool: "check", errorCount: 2, summary: "TS2322", errorLines: ["line 1", "line 2"] },
          checkpoints: { count: 1, latestLabel: "base", items: [{ id: "1", label: "base", createdAt: 123 }] },
          peers: {
            active: [{ sessionId: "2", name: "peer-a", status: "running" }],
            conflicts: 1,
            conflictDetails: [{ path: "src/auth.ts", peers: ["peer-a"], symbol: "verify", summary: "Overlap" }],
          },
        }),
      )
      const richSes = readSessionSnapshot(sesPath)
      expect(richSes?.verify.errorLines).toEqual(["line 1", "line 2"])
      expect(richSes?.checkpoints.items).toEqual([{ id: "1", label: "base", createdAt: 123 }])
      expect(richSes?.peers.conflictDetails?.[0].symbol).toBe("verify")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("registers all 4 slots, handles teardown, and renders alert banner + blurred notifications with dismiss logic", () => {
    const dir = mkdtempSync(join(tmpdir(), "basalt-tui-alerts-"))
    try {
      const memPath = join(dir, "memory-state.json")
      const immPath = join(dir, "immune-state.json")
      const sesPath = join(dir, "session-state.json")

      writeFileSync(
        memPath,
        JSON.stringify({
          updatedAt: 100,
          records: [{ id: "m1", kind: "gotcha", status: "stale", headline: "Old gotcha", importance: 0.8, paths: ["a.ts"] }],
          stats: { total: 1, stale: 1, pending: 0 },
          toast: { title: "Basalt Memory", message: "Startup toast ignored", variant: "info" },
        }),
      )
      writeFileSync(
        immPath,
        JSON.stringify({
          updatedAt: 100,
          enabled: true,
          status: "clean",
          findings: [],
          stats: { total: 0, high: 0, medium: 0, low: 0 },
        }),
      )
      writeFileSync(
        sesPath,
        JSON.stringify({
          updatedAt: 100,
          staged: { count: 2, additions: 10, deletions: 4, conflicts: 0, files: [] },
          verify: { status: "passed", tool: "check", errorCount: 0 },
          checkpoints: { count: 1, latestLabel: "init" },
          peers: { active: [], conflicts: 0 },
        }),
      )

      const mockEnv = createFullMockTuiContext()
      const cleanup = createTuiSetup(memPath, immPath, sesPath)(mockEnv.ctx)

      expect(mockEnv.slots.map((s) => s.append)).toEqual([
        "sidebar.content",
        "prompt.footer.status",
        "session.composer.top",
        "session.panel",
      ])
      // Startup sync must not trigger toasts or blurred notifications
      expect(mockEnv.toasts.length).toBe(0)
      expect(mockEnv.notifications.length).toBe(0)
      // Healthy session -> alert banner returns null
      expect(mockEnv.slots[2].render()).toBeNull()

      // Failed verify triggers alert banner + blurred notification
      writeFileSync(
        sesPath,
        JSON.stringify({
          updatedAt: 200,
          staged: { count: 2, additions: 10, deletions: 4, conflicts: 0, files: [] },
          verify: { status: "failed", tool: "check", errorCount: 2, summary: "TS2322 in app.ts" },
          checkpoints: { count: 1 },
          peers: { active: [], conflicts: 0 },
        }),
      )
      mockEnv.emitEvent("session.idle")
      expect(mockEnv.notifications.length).toBe(1)
      expect(mockEnv.notifications[0].title).toBe("Basalt check failed")
      const bannerJson = JSON.stringify(mockEnv.slots[2].render())
      expect(bannerJson).toContain("check failed (2 errors)")

      // Dismiss alert banner -> hidden for timestamp 200
      const dismissCmd = findCommand(mockEnv.layers, "basalt.alert.dismiss")
      expect(dismissCmd?.cmd.enabled()).toBe(true)
      dismissCmd?.cmd.run()
      expect(mockEnv.slots[2].render()).toBeNull()
      expect(dismissCmd?.cmd.enabled()).toBe(false)

      // High-severity immune finding with newer timestamp (300) overrides dismissal + fires notification
      writeFileSync(
        immPath,
        JSON.stringify({
          updatedAt: 300,
          enabled: true,
          status: "findings",
          findings: [
            {
              id: "h1",
              severity: "high",
              filePath: "src/auth.ts",
              symbol: "verify",
              summary: "Auth bypass",
              counterexample: 'verify("") === true',
              source: "red_team",
            },
          ],
          stats: { total: 1, high: 1, medium: 0, low: 0 },
        }),
      )
      mockEnv.emitEvent("session.idle")
      expect(mockEnv.notifications.length).toBe(2)
      expect(mockEnv.notifications[1].title).toBe("Basalt Immune")
      expect(JSON.stringify(mockEnv.slots[2].render())).toContain("Immune: 1 high finding")

      // Alert priority unit check
      const prio = computeUrgentAlert(mockEnv.stores["basalt-session"], mockEnv.stores["basalt-immune"], 0)
      expect(prio?.targetTab).toBe("immune")

      cleanup()
      expect(mockEnv.wasUnlistened()).toBe(true)
      expect(mockEnv.unregisteredSlots.length).toBe(4)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("keymap commands (/basalt, /memories, /immune, /checkpoints) invoke panel and searchable dialogs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "basalt-tui-cmds-"))
    try {
      const memPath = join(dir, "memory-state.json")
      const immPath = join(dir, "immune-state.json")
      const sesPath = join(dir, "session-state.json")

      writeFileSync(
        memPath,
        JSON.stringify({
          updatedAt: 100,
          records: [
            { id: "m-active", kind: "decision", status: "active", headline: "Active decision", importance: 0.9, paths: ["src/a.ts"], body: "rationale: faster" },
            { id: "m-stale", kind: "gotcha", status: "stale", headline: "Stale gotcha", importance: 0.4, paths: ["src/b.ts"], tags: ["db"] },
          ],
          stats: { total: 2, stale: 1, pending: 0 },
        }),
      )
      writeFileSync(
        immPath,
        JSON.stringify({
          updatedAt: 100,
          enabled: true,
          status: "findings",
          findings: [
            { id: "i-low", severity: "low", filePath: "src/c.ts", summary: "Minor", source: "deterministic" },
            { id: "i-high", severity: "high", filePath: "src/auth.ts", symbol: "check", summary: "Token bypass", counterexample: 'check("")', source: "red_team" },
          ],
          stats: { total: 2, high: 1, medium: 0, low: 1 },
        }),
      )
      writeFileSync(
        sesPath,
        JSON.stringify({
          updatedAt: 100,
          staged: {
            count: 1,
            additions: 12,
            deletions: 2,
            conflicts: 0,
            files: [{ path: "src/auth.ts", kind: "modified", additions: 12, deletions: 2, conflict: false }],
          },
          verify: { status: "passed", tool: "check", errorCount: 0 },
          checkpoints: { count: 1, latestLabel: "before-auth", items: [{ id: "ckpt-1", label: "before-auth", createdAt: "2026-12-15" }] },
          peers: { active: [], conflicts: 0 },
        }),
      )

      const mockEnv = createFullMockTuiContext()
      const cleanup = createTuiSetup(memPath, immPath, sesPath)(mockEnv.ctx)

      // 1. /basalt with tab argument opens panel directly on that tab; no arg toggles off
      const panelCmd = findCommand(mockEnv.layers, "basalt.panel.toggle")
      panelCmd?.cmd.run("immune")
      expect(mockEnv.getActivePanel()?.name).toBe("basalt")
      expect(mockEnv.stores["basalt-ui"].panelTab).toBe("immune")
      panelCmd?.cmd.run("")
      expect(mockEnv.getActivePanel()).toBeUndefined()

      // 2. /memories sorts stale first and opens detail modal via dialog.show
      const memCmd = findCommand(mockEnv.layers, "basalt.memories")
      mockEnv.setNextSelectValue("m-active")
      await memCmd?.cmd.run()
      expect(mockEnv.dialogSelectCalls[0].options[0].value).toBe("m-stale")
      expect(JSON.stringify(mockEnv.dialogShowCalls[0])).toContain("rationale: faster")

      // 3. /immune sorts high first and displays counterexample
      const immCmd = findCommand(mockEnv.layers, "basalt.immune")
      mockEnv.setNextSelectValue("i-high")
      await immCmd?.cmd.run()
      expect(mockEnv.dialogSelectCalls[1].options[0].value).toBe("i-high")
      expect(JSON.stringify(mockEnv.dialogShowCalls[1])).toContain('check(\\"\\")')

      // 4. /checkpoints shows checkpoints & staged files and opens panel on ctrl+o action
      const ckptCmd = findCommand(mockEnv.layers, "basalt.checkpoints")
      mockEnv.setTriggerSelectAction(0)
      mockEnv.setNextSelectValue("ckpt:ckpt-1")
      await ckptCmd?.cmd.run()
      expect(mockEnv.dialogSelectCalls[2].options.map((o: any) => o.value)).toEqual([
        "ckpt:ckpt-1",
        "file:src/auth.ts",
      ])
      expect(mockEnv.getActivePanel()?.name).toBe("basalt")
      expect(mockEnv.stores["basalt-ui"].panelTab).toBe("session")
      expect(JSON.stringify(mockEnv.dialogShowCalls[2])).toContain("before-auth")

      cleanup()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("session.panel Inspector supports responsive layout, tab switching, selection bounds, filter cycling, and close/fullscreen", () => {
    const dir = mkdtempSync(join(tmpdir(), "basalt-tui-panel-"))
    try {
      const memPath = join(dir, "memory-state.json")
      const immPath = join(dir, "immune-state.json")
      const sesPath = join(dir, "session-state.json")

      writeFileSync(
        memPath,
        JSON.stringify({
          updatedAt: 100,
          records: [
            { id: "m1", kind: "decision", status: "active", headline: "One", importance: 0.9, paths: ["a.ts"] },
            { id: "m2", kind: "gotcha", status: "stale", headline: "Two", importance: 0.8, paths: ["b.ts"] },
            { id: "m3", kind: "convention", status: "candidate", headline: "Three", importance: 0.6, paths: ["c.ts"] },
          ],
          stats: { total: 3, stale: 1, pending: 1 },
        }),
      )
      writeFileSync(
        immPath,
        JSON.stringify({ updatedAt: 100, enabled: true, status: "clean", findings: [], stats: { total: 0, high: 0, medium: 0, low: 0 } }),
      )
      writeFileSync(
        sesPath,
        JSON.stringify({
          updatedAt: 100,
          staged: {
            count: 2,
            additions: 6,
            deletions: 2,
            conflicts: 0,
            files: [
              { path: "src/a.ts", kind: "modified", additions: 4, deletions: 1, conflict: false },
              { path: "src/b.ts", kind: "created", additions: 2, deletions: 1, conflict: false },
            ],
          },
          verify: { status: "passed", tool: "check", errorCount: 0 },
          checkpoints: { count: 0 },
          peers: { active: [{ sessionId: "p1", name: "peer-one", status: "running" }], conflicts: 0 },
        }),
      )

      const mockEnv = createFullMockTuiContext({
        initialPanel: { name: "basalt", sessionID: "ses-1" },
      })
      const cleanup = createTuiSetup(memPath, immPath, sesPath)(mockEnv.ctx)
      const panelSlot = mockEnv.slots[3]

      let closed = 0
      let toggledFs = 0

      // Unrelated panel returns null
      expect(
        panelSlot.render({
          name: "other-plugin",
          sessionID: "ses-1",
          width: 120,
          presentation: "panel",
          focused: true,
          focus: () => {},
          close: () => {},
          toggleFullscreen: () => {},
        }),
      ).toBeNull()

      // Narrow panel renders stacked body (flexDirection: "column")
      const narrow = panelSlot.render({
        name: "basalt",
        sessionID: "ses-1",
        width: 70,
        presentation: "panel",
        focused: false,
        focus: () => {},
        close: () => {
          closed++
        },
        toggleFullscreen: () => {
          toggledFs++
        },
      })
      const panelKeyCmd = findCommand(mockEnv.layers, "basalt.panel.select.next")
      // Unfocused panel keeps single-letter panel layer disabled
      expect(panelKeyCmd?.layer.enabled()).toBe(false)
      expect(narrow.props.children[2].props.flexDirection).toBe("column")

      // Wide / focused panel renders side-by-side (flexDirection: "row") and enables panel navigation
      const wide = panelSlot.render({
        name: "basalt",
        sessionID: "ses-1",
        width: 120,
        presentation: "panel",
        focused: true,
        focus: () => {},
        close: () => {
          closed++
        },
        toggleFullscreen: () => {
          toggledFs++
        },
      })
      expect(wide.props.children[2].props.flexDirection).toBe("row")
      expect(panelKeyCmd?.layer.enabled()).toBe(true)

      // Selection moves within bounds (2 staged items -> max index 1)
      panelKeyCmd?.cmd.run()
      panelKeyCmd?.cmd.run()
      expect(mockEnv.stores["basalt-ui"].selectedIndex).toBe(1)
      findCommand(mockEnv.layers, "basalt.panel.select.prev")?.cmd.run()
      expect(mockEnv.stores["basalt-ui"].selectedIndex).toBe(0)

      // Switch to memory tab and cycle filter (all -> stale -> staged -> all)
      findCommand(mockEnv.layers, "basalt.panel.tab.2")?.cmd.run()
      expect(mockEnv.stores["basalt-ui"].panelTab).toBe("memory")
      const filterCmd = findCommand(mockEnv.layers, "basalt.panel.memory.filter")
      filterCmd?.cmd.run()
      expect(mockEnv.stores["basalt-ui"].memoryFilter).toBe("stale")
      filterCmd?.cmd.run()
      expect(mockEnv.stores["basalt-ui"].memoryFilter).toBe("staged")

      // Next tab (l -> immune -> peers)
      findCommand(mockEnv.layers, "basalt.panel.tab.next")?.cmd.run()
      expect(mockEnv.stores["basalt-ui"].panelTab).toBe("immune")
      findCommand(mockEnv.layers, "basalt.panel.tab.next")?.cmd.run()
      expect(mockEnv.stores["basalt-ui"].panelTab).toBe("peers")

      // Refresh, Fullscreen, and Close
      findCommand(mockEnv.layers, "basalt.panel.refresh")?.cmd.run()
      expect(mockEnv.toasts.some((t) => t.title === "Basalt Inspector")).toBe(true)
      findCommand(mockEnv.layers, "basalt.panel.fullscreen")?.cmd.run()
      expect(toggledFs).toBe(1)
      findCommand(mockEnv.layers, "basalt.panel.close.q")?.cmd.run()
      expect(closed).toBe(1)

      cleanup()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("parseSessionListJson & parseStartedSessionJson parse confined serve metadata and sort running first", () => {
    const rawList = JSON.stringify({
      sessions: [
        {
          session: {
            session_id: 10,
            status: "stopped",
            agent: "opencode",
            shadow_path: "/shadows/10",
            confinement: "none",
            immune: false,
          },
          live_status: "stopped",
        },
        {
          session: {
            session_id: 25,
            status: "running",
            agent: "opencode",
            shadow_path: "/shadows/25",
            remote_agent_url: "http://127.0.0.1:49100",
            confinement: "job+appcontainer",
            immune: true,
          },
          live_status: "running",
          pending_count: 3,
        },
      ],
    })
    const list = parseSessionListJson(rawList)
    expect(list.length).toBe(2)
    expect(list[0].sessionId).toBe("25")
    expect(list[0].remoteAgentUrl).toBe("http://127.0.0.1:49100")
    expect(list[0].pendingCount).toBe(3)
    expect(list[0].immune).toBe(true)
    expect(list[1].liveStatus).toBe("stopped")

    const started = parseStartedSessionJson(
      JSON.stringify({
        session_id: 30,
        status: "running",
        agent: "opencode",
        shadow_path: "/shadows/30",
        remote_agent_url: "http://127.0.0.1:49200",
        confinement: "seatbelt(tier3)",
        immune: false,
      }),
    )
    expect(started?.sessionId).toBe("30")
    expect(started?.remoteAgentUrl).toBe("http://127.0.0.1:49200")
    expect(started?.confinement).toBe("seatbelt(tier3)")
  })

  test("Lobby mode manages confined sessions, /sessions start/attach/approve/reject/stop, /detach, and 5 Sessions tab", async () => {
    const dir = mkdtempSync(join(tmpdir(), "basalt-tui-lobby-"))
    try {
      const memPath = join(dir, "memory-state.json")
      const immPath = join(dir, "immune-state.json")
      const sesPath = join(dir, "session-state.json")
      const handoffPath = join(dir, "handoff.json")
      const cliCalls: string[][] = []
      let exitCount = 0

      const existingListPayload = {
        sessions: [
          {
            session: {
              session_id: 101,
              status: "running",
              agent: "opencode",
              shadow_path: "C:/shadows/101",
              remote_agent_url: "http://127.0.0.1:48001",
              confinement: "seatbelt",
              immune: true,
            },
            live_status: "running",
            pending_count: 2,
          },
          {
            session: {
              session_id: 99,
              status: "running",
              agent: "codex",
              shadow_path: "C:/shadows/99",
              confinement: "none",
              immune: false,
            },
            live_status: "running",
            pending_count: 0,
          },
        ],
      }

      const cliRunner = async (args: string[]) => {
        cliCalls.push(args)
        if (args[0] === "session" && args[1] === "list") {
          return { stdout: JSON.stringify(existingListPayload), stderr: "" }
        }
        if (args[0] === "session" && args[1] === "start") {
          return {
            stdout: JSON.stringify({
              session_id: 202,
              status: "running",
              agent: "opencode",
              shadow_path: "C:/shadows/202",
              remote_agent_url: "http://127.0.0.1:48202",
              confinement: "job(tier3)",
              immune: false,
            }),
            stderr: "",
          }
        }
        return { stdout: "{}", stderr: "" }
      }

      // 1. Lobby mode setup loads sessions and renders BASALT LOBBY in sidebar + footer
      const lobbyEnv = createFullMockTuiContext({
        initialPanel: { name: "basalt", sessionID: "ses-lobby" },
      })
      const cleanupLobby = createTuiSetup(memPath, immPath, sesPath, {
        env: {
          BASALT_WORKSPACE: "C:/repo",
          BASALT_LOBBY_MODE: "lobby",
          BASALT_LOBBY_HANDOFF: handoffPath,
        },
        cliRunner,
        requestExit: () => {
          exitCount++
        },
      })(lobbyEnv.ctx)

      await new Promise((r) => setTimeout(r, 10))
      expect(lobbyEnv.stores["basalt-ui"].panelTab).toBe("sessions")
      expect(JSON.stringify(lobbyEnv.slots[0].render())).toContain("BASALT LOBBY")
      expect(JSON.stringify(lobbyEnv.slots[0].render())).toContain("#101")
      expect(JSON.stringify(lobbyEnv.slots[1].render())).toContain("Basalt Lobby")

      // /detach disabled in lobby mode
      expect(findCommand(lobbyEnv.layers, "basalt.lobby.detach")?.cmd.enabled()).toBe(false)

      // Inspector 5 Sessions tab renders selected session details
      const panelRender = lobbyEnv.slots[3].render({
        name: "basalt",
        sessionID: "ses-lobby",
        width: 120,
        presentation: "fullscreen",
        focused: true,
        focus: () => {},
        close: () => {},
        toggleFullscreen: () => {},
      })
      expect(JSON.stringify(panelRender)).toContain("Confined Serve: http://127.0.0.1:48001")

      // Start confined session from /sessions -> writes attach handoff and triggers exit
      const sessionsCmd = findCommand(lobbyEnv.layers, "basalt.sessions")
      lobbyEnv.setSelectQueue(["__start_minimal__"])
      await sessionsCmd?.cmd.run()
      const startCall = cliCalls.find((c) => c[1] === "start")
      expect(startCall).toEqual([
        "session",
        "start",
        "-w",
        "C:/repo",
        "--agent",
        "opencode",
        "--bind",
        "127.0.0.1",
        "--force",
        "--json",
        "--minimal-shadow",
      ])
      expect(existsSync(handoffPath)).toBe(true)
      expect(JSON.parse(readFileSync(handoffPath, "utf8"))).toEqual({
        action: "attach",
        session_id: "202",
        agent_url: "http://127.0.0.1:48202",
        shadow_path: "C:/shadows/202",
      })
      expect(exitCount).toBe(1)

      // Legacy non-remote session writes action: "open"
      lobbyEnv.setSelectQueue(["sess:99", "attach"])
      await sessionsCmd?.cmd.run()
      expect(JSON.parse(readFileSync(handoffPath, "utf8"))).toEqual({
        action: "open",
        session_id: "99",
        shadow_path: "C:/shadows/99",
      })
      expect(exitCount).toBe(2)

      // Approve & Stop respect dialog.confirm gating
      lobbyEnv.setConfirmResult(false)
      lobbyEnv.setSelectQueue(["sess:101", "approve"])
      await sessionsCmd?.cmd.run()
      expect(cliCalls.some((c) => c[1] === "approve")).toBe(false)

      lobbyEnv.setConfirmResult(true)
      lobbyEnv.setSelectQueue(["sess:101", "approve"])
      await sessionsCmd?.cmd.run()
      expect(cliCalls.some((c) => c[1] === "approve" && c.includes("101"))).toBe(true)

      lobbyEnv.setSelectQueue(["sess:101", "reject"])
      await sessionsCmd?.cmd.run()
      expect(cliCalls.some((c) => c[1] === "reject" && c.includes("101"))).toBe(true)

      cleanupLobby()

      // 2. Attached lobby mode enables /detach -> writes action: "lobby" and triggers exit
      const attachedEnv = createFullMockTuiContext()
      const cleanupAttached = createTuiSetup(memPath, immPath, sesPath, {
        env: {
          BASALT_WORKSPACE: "C:/repo",
          BASALT_LOBBY_MODE: "attached",
          BASALT_ATTACHED_SESSION_ID: "101",
          BASALT_LOBBY_HANDOFF: handoffPath,
        },
        cliRunner,
        requestExit: () => {
          exitCount++
        },
      })(attachedEnv.ctx)

      const detachCmd = findCommand(attachedEnv.layers, "basalt.lobby.detach")
      expect(detachCmd?.cmd.enabled()).toBe(true)
      detachCmd?.cmd.run()
      expect(JSON.parse(readFileSync(handoffPath, "utf8"))).toEqual({ action: "lobby" })
      expect(exitCount).toBe(3)

      // 3. Non-lobby attached mode displays `opencode attach` dialog instead of handoff exit
      const standaloneEnv = createFullMockTuiContext()
      const cleanupStandalone = createTuiSetup(memPath, immPath, sesPath, {
        env: { BASALT_WORKSPACE: "C:/repo" },
        cliRunner,
        requestExit: () => {
          exitCount++
        },
      })(standaloneEnv.ctx)
      standaloneEnv.setSelectQueue(["sess:101", "attach"])
      await findCommand(standaloneEnv.layers, "basalt.sessions")?.cmd.run()
      expect(JSON.stringify(standaloneEnv.dialogShowCalls[0])).toContain(
        "opencode attach http://127.0.0.1:48001",
      )
      expect(exitCount).toBe(3)

      cleanupAttached()
      cleanupStandalone()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
