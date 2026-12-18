import { describe, expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin, {
  applyTailMasking,
  buildImmuneSnapshot,
  buildMemorySnapshot,
  createMcpClient,
  createSessionMemoryActivity,
  createSteerCapturingMcpClient,
  DEFAULTS,
  DEFAULT_DIRECT_TOOLS,
  DEFAULT_HIDE_TOOLS,
  DEFAULT_PINNED_TOOLS,
  deliverSteersToSession,
  digest,
  drainAndDeliverSteerQueue,
  extractEditedPathsFromToolCall,
  extractSteersFromContent,
  findAffectedRecords,
  loadOptions,
  parseCheckResult,
  parseModelRef,
  refreshSessionDashboard,
  resolveImmuneModel,
  resolveMemoryModel,
  runAutoMemoryPass,
  runImmunePeerPass,
  type AnyMessage,
  type MaskState,
  type MemoryRecordView,
} from "../src/index"

describe("loadOptions", () => {
  test("applies precedence defaults < config.json < env < ctx.options + BASALT_MCP_URL", () => {
    const dir = mkdtempSync(join(tmpdir(), "basalt-oc-opts-"))
    try {
      const cfgPath = join(dir, "config.json")
      writeFileSync(
        cfgPath,
        JSON.stringify({
          tail: 6,
          minMaskBytes: 512,
          hideTools: ["read", "write"],
          debug: false,
        }),
      )

      const resolved = loadOptions(
        { tail: 4 },
        {
          BASALT_PLUGIN_OPTIONS: JSON.stringify({ tail: 8, scope: "all", debug: true }),
          BASALT_MCP_URL: "http://127.0.0.1:41234/mcp",
        },
        cfgPath,
      )

      expect(resolved.tail).toBe(4) // ctx.options beats env & file
      expect(resolved.scope).toBe("all") // env beats default
      expect(resolved.debug).toBe(true) // env beats file
      expect(resolved.minMaskBytes).toBe(512) // file beats default
      expect(resolved.hideTools).toEqual(["read", "write"]) // file beats default
      expect(resolved.mcpUrl).toBe("http://127.0.0.1:41234/mcp") // env fallback
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("defaults keep tools in Code Mode, pin core tools, and gate masking at 480k chars", () => {
    const resolved = loadOptions({}, {}, "/nonexistent/config.json")
    expect(resolved.hideTools).toEqual([...DEFAULT_HIDE_TOOLS])
    expect(resolved.directTools).toEqual([...DEFAULT_DIRECT_TOOLS])
    expect(resolved.directTools).toEqual([])
    expect(resolved.pinnedTools).toEqual([...DEFAULT_PINNED_TOOLS])
    expect(resolved.maskThresholdChars).toBe(480_000)
    expect(resolved.scope).toBe("basalt")
    expect(resolved.debug).toBe(false)
    expect(resolved.deterministicCompaction).toBe(true)
    expect(resolved.tail).toBe(DEFAULTS.tail)
  })

  test("parses memoryModel as string, object, or BASALT_MEMORY_MODEL env", () => {
    expect(parseModelRef("openai/gpt-4.1-mini")).toEqual({
      providerID: "openai",
      id: "gpt-4.1-mini",
    })
    expect(parseModelRef("openrouter/anthropic/claude-3.5-haiku")).toEqual({
      providerID: "openrouter",
      id: "anthropic/claude-3.5-haiku",
    })
    expect(parseModelRef({ providerID: "anthropic", id: "claude-haiku-4-5" })).toEqual({
      providerID: "anthropic",
      id: "claude-haiku-4-5",
    })
    expect(parseModelRef("invalid-without-slash")).toBeUndefined()
    expect(parseModelRef("")).toBeUndefined()

    const fromEnv = loadOptions({}, { BASALT_MEMORY_MODEL: "google/gemini-2.5-flash" }, "/nonexistent")
    expect(fromEnv.memoryModel).toEqual({ providerID: "google", id: "gemini-2.5-flash" })

    const explicitBeatsEnv = loadOptions(
      { memoryModel: "anthropic/claude-haiku-4-5" },
      { BASALT_MEMORY_MODEL: "google/gemini-2.5-flash" },
      "/nonexistent",
    )
    expect(explicitBeatsEnv.memoryModel).toEqual({
      providerID: "anthropic",
      id: "claude-haiku-4-5",
    })

    const objOption = loadOptions(
      { memoryModel: { providerID: "openai", id: "gpt-4.1-mini" } },
      {},
      "/nonexistent",
    )
    expect(objOption.memoryModel).toEqual({ providerID: "openai", id: "gpt-4.1-mini" })
  })

  test("resolves immunePeer default off, BASALT_IMMUNE_PEER env, immuneModel, and immuneAction", () => {
    const def = loadOptions({}, {}, "/nonexistent")
    expect(def.immunePeer).toBe(false)
    expect(def.immuneModel).toBeUndefined()
    expect(def.immuneAction).toBe("warn")

    const fromEnv = loadOptions(
      {},
      {
        BASALT_IMMUNE_PEER: "1",
        BASALT_IMMUNE_MODEL: "anthropic/claude-opus-4-6",
      },
      "/nonexistent",
    )
    expect(fromEnv.immunePeer).toBe(true)
    expect(fromEnv.immuneModel).toEqual({ providerID: "anthropic", id: "claude-opus-4-6" })

    const explicit = loadOptions(
      { immunePeer: false, immuneModel: "openai/gpt-5", immuneAction: "steer" },
      { BASALT_IMMUNE_PEER: "true", BASALT_IMMUNE_MODEL: "google/gemini-2.5-pro" },
      "/nonexistent",
    )
    expect(explicit.immunePeer).toBe(false)
    expect(explicit.immuneModel).toEqual({ providerID: "openai", id: "gpt-5" })
    expect(explicit.immuneAction).toBe("steer")
  })

  test("resolves sessionDashboard default on and autoCheckOnIdle via BASALT_AUTO_CHECK env", () => {
    const def = loadOptions({}, {}, "/nonexistent")
    expect(def.sessionDashboard).toBe(true)
    expect(def.autoCheckOnIdle).toBe(false)

    const fromEnv = loadOptions({}, { BASALT_AUTO_CHECK: "1" }, "/nonexistent")
    expect(fromEnv.autoCheckOnIdle).toBe(true)

    const override = loadOptions(
      { sessionDashboard: false, autoCheckOnIdle: false },
      { BASALT_AUTO_CHECK: "true" },
      "/nonexistent",
    )
    expect(override.sessionDashboard).toBe(false)
    expect(override.autoCheckOnIdle).toBe(false)
  })

  test("resolves autoCheckAction and autoSteerDelivery defaults and BASALT_AUTO_CHECK_ACTION env", () => {
    const def = loadOptions({}, {}, "/nonexistent")
    expect(def.autoCheckAction).toBe("warn")
    expect(def.autoSteerDelivery).toBe(true)

    const fromEnv = loadOptions({}, { BASALT_AUTO_CHECK_ACTION: "steer" }, "/nonexistent")
    expect(fromEnv.autoCheckAction).toBe("steer")

    const override = loadOptions(
      { autoCheckAction: "warn", autoSteerDelivery: false },
      { BASALT_AUTO_CHECK_ACTION: "steer" },
      "/nonexistent",
    )
    expect(override.autoCheckAction).toBe("warn")
    expect(override.autoSteerDelivery).toBe(false)
  })
})

describe("applyTailMasking", () => {
  function makeAssistantTurn(toolName: string, outputLen: number): AnyMessage {
    return {
      role: "assistant",
      content: [
        {
          type: "tool-result",
          name: toolName,
          result: { type: "text", value: "x".repeat(outputLen) },
        },
      ],
    }
  }

  test("stays strictly append-only below maskThresholdChars and never mutates system", () => {
    const state = new Map<string, MaskState>()
    const basaltTools = new Set(["read_file", "orient"])
    const opts = {
      tail: 2,
      minMaskBytes: 100,
      maskThresholdChars: 2000,
      scope: "basalt" as const,
      maskEveryNSteps: 1,
    }

    const msgs = [
      makeAssistantTurn("read_file", 300),
      makeAssistantTurn("read_file", 300),
      makeAssistantTurn("orient", 300),
      makeAssistantTurn("orient", 300),
    ]
    const sys = [{ type: "text", text: "static system prompt" }]
    const saved = applyTailMasking(
      { sessionID: "s-below", messages: msgs, system: sys },
      state,
      opts,
      basaltTools,
    )
    expect(saved).toBe(0)
    expect((msgs[0].content as any)[0].result.value).toBe("x".repeat(300))
    expect(sys).toEqual([{ type: "text", text: "static system prompt" }])
    expect(state.has("s-below")).toBe(false)
  })

  test("bulk-masks once threshold is crossed, keeps prefix frozen below threshold, and never mutates system", () => {
    const state = new Map<string, MaskState>()
    const basaltTools = new Set(["read_file", "orient"])
    const opts = {
      tail: 2,
      minMaskBytes: 100,
      maskThresholdChars: 1000,
      scope: "basalt" as const,
      maskEveryNSteps: 1,
    }

    // Crosses 1000 chars (4 * 300 = 1200 >= 1000): bulk-masks 0..=1.
    const msgs1 = [
      makeAssistantTurn("read_file", 300),
      makeAssistantTurn("orient", 300),
      makeAssistantTurn("orient", 300),
      makeAssistantTurn("orient", 300),
    ]
    const sys1: Array<{ type: string; text: string }> = []
    const saved1 = applyTailMasking(
      { sessionID: "s1", messages: msgs1, system: sys1 },
      state,
      opts,
      basaltTools,
    )
    expect(saved1).toBeGreaterThan(0)
    expect(sys1).toEqual([]) // never mutates system prompt!
    expect((msgs1[0].content as any)[0].result.value).toContain("[Basalt Mask]")
    expect((msgs1[1].content as any)[0].result.value).toContain("[Basalt Mask]")
    expect((msgs1[2].content as any)[0].result.value).toBe("x".repeat(300))
    expect((msgs1[3].content as any)[0].result.value).toBe("x".repeat(300))
    expect(state.get("s1")?.maskedThrough).toBe(1)

    // Next turn: after applying maskedThrough=1 (~240 chars) + turns 2,3,4 (~700 chars),
    // total is below 1000 chars, so maskedThrough stays frozen at 1 (turn 2 is NOT masked)!
    const msgs2 = [
      makeAssistantTurn("read_file", 300),
      makeAssistantTurn("orient", 300),
      makeAssistantTurn("orient", 200),
      makeAssistantTurn("orient", 200),
      makeAssistantTurn("orient", 200),
    ]
    const saved2 = applyTailMasking(
      { sessionID: "s1", messages: msgs2, system: [] },
      state,
      opts,
      basaltTools,
    )
    expect(saved2).toBeGreaterThan(0)
    expect((msgs2[0].content as any)[0].result.value).toContain("[Basalt Mask]")
    expect((msgs2[1].content as any)[0].result.value).toContain("[Basalt Mask]")
    expect((msgs2[2].content as any)[0].result.value).toBe("x".repeat(200))
    expect(state.get("s1")?.maskedThrough).toBe(1)
  })

  test("masks pure-Basalt Code Mode execute results under scope: basalt while leaving browser intact", () => {
    const state = new Map<string, MaskState>()
    const opts = {
      tail: 1,
      minMaskBytes: 100,
      maskThresholdChars: 500,
      scope: "basalt" as const,
      maskEveryNSteps: 1,
    }

    const msgs: AnyMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            id: "call_basalt",
            name: "execute",
            input: { code: "return await tools.basalt.get_call_graph({ symbol: 'foo' })" },
          },
          {
            type: "tool-result",
            id: "call_basalt",
            name: "execute",
            result: { type: "text", value: "b".repeat(300) },
          },
          {
            type: "tool-call",
            id: "call_browser",
            name: "execute",
            input: { code: "return await tools.browser.snapshot({})" },
          },
          {
            type: "tool-result",
            id: "call_browser",
            name: "execute",
            result: { type: "text", value: "w".repeat(300) },
          },
        ],
      },
      makeAssistantTurn("read_file", 300),
    ]

    applyTailMasking(
      { sessionID: "s-exec", messages: msgs, system: [] },
      state,
      opts,
      new Set(["read_file"]),
    )

    const parts = msgs[0].content as any[]
    expect(parts[1].result.value).toContain("[Basalt Mask]")
    expect(parts[3].result.value).toBe("w".repeat(300))
  })
})

describe("createMcpClient", () => {
  test("handles initialize, HTTP 202 notification, tools/list, and tools/call", async () => {
    const seenMethods: string[] = []
    const mockFetch: typeof fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"))
      seenMethods.push(body.method)

      if (body.method === "initialize") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (body.method === "notifications/initialized") {
        expect(body.id).toBeUndefined()
        return new Response(null, { status: 202 })
      }
      if (body.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "orient",
                  description: "Orient in workspace",
                  inputSchema: { type: "object", properties: { symbol: { type: "string" } } },
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      if (body.method === "tools/call") {
        if (body.params?.arguments?.fail) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { isError: true, content: [{ type: "text", text: "boom" }] },
            }),
            { status: 200 },
          )
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "ok: orient" }] },
          }),
          { status: 200 },
        )
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const client = createMcpClient("http://127.0.0.1:9999/mcp", mockFetch)
    const tools = await client.initializeAndListTools()
    expect(seenMethods).toEqual(["initialize", "notifications/initialized", "tools/list"])
    expect(tools).toHaveLength(1)
    expect(tools[0].name).toBe("orient")

    const ok = await client.callTool("orient", { symbol: "main" })
    expect(ok).toEqual({ content: "ok: orient" })

    await expect(client.callTool("orient", { fail: true })).rejects.toThrow("boom")
  })
})

describe("digest & setup", () => {
  test("digest summarizes goal, tool counts, files, and last assistant text", () => {
    const summary = digest([
      { role: "user", content: [{ type: "text", text: "Fix parser bug" }] },
      {
        role: "assistant",
        content: [
          { type: "tool-call", name: "read_file", input: { path: "src/lib.rs" } },
          { type: "text", text: "Updated src/lib.rs and verified." },
        ],
      },
    ])
    expect(summary).toContain("Goal: Fix parser bug")
    expect(summary).toContain("- read_file: 1")
    expect(summary).toContain("Files touched: src/lib.rs")
    expect(summary).toContain("Updated src/lib.rs and verified.")
  })

  test("plugin setup omits basalt_probe unless debug: true", async () => {
    const added: string[] = []
    const removed: string[] = []
    const hooks: string[] = []

    const mockCtx: any = {
      options: { debug: false },
      tool: {
        transform: async (cb: (editor: any) => void) => {
          cb({
            add: (t: { name: string }) => added.push(t.name),
            remove: (name: string) => removed.push(name),
          })
          return { dispose: async () => {} }
        },
        hook: async () => ({ dispose: async () => {} }),
      },
      session: {
        hook: async (name: string) => {
          hooks.push(name)
          return { dispose: async () => {} }
        },
      },
    }

    const cleanup = await plugin.setup(mockCtx)
    // Only the native plan tool is registered without an MCP connection.
    expect(added).toEqual(["basalt_plan"])
    expect(removed).toEqual([...DEFAULT_HIDE_TOOLS])
    expect(hooks).toEqual(["context", "compaction"])
    if (typeof cleanup === "function") await cleanup()
  })

  test("plugin setup pins pinnedTools in Code Mode, promotes directTools, and leaves others in catalog", async () => {
    const addedTools: Array<{ name: string; options?: unknown }> = []
    const originalFetch = globalThis.fetch

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"))
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
          status: 200,
        })
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 })
      }
      if (body.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "orient", description: "Orient", inputSchema: { type: "object" } },
                { name: "read_file", description: "Read", inputSchema: { type: "object" } },
                { name: "get_call_graph", description: "Graph", inputSchema: { type: "object" } },
              ],
            },
          }),
          { status: 200 },
        )
      }
      return new Response("not found", { status: 404 })
    }) as unknown as typeof fetch

    try {
      const mockCtx: any = {
        options: {
          mcpUrl: "http://127.0.0.1:9999/mcp",
          directTools: ["read_file"],
          debug: false,
        },
        tool: {
          transform: async (cb: (editor: any) => void) => {
            cb({
              add: (t: { name: string; options?: unknown }) => addedTools.push(t),
              remove: () => {},
            })
            return { dispose: async () => {} }
          },
        },
        session: {
          hook: async () => ({ dispose: async () => {} }),
        },
        tool_hook_noop: undefined,
      }
      mockCtx.tool.hook = async () => ({ dispose: async () => {} })

      const cleanup = await plugin.setup(mockCtx)
      const orient = addedTools.find((t) => t.name === "orient")
      const readFile = addedTools.find((t) => t.name === "read_file")
      const graph = addedTools.find((t) => t.name === "get_call_graph")
      expect(orient?.options).toEqual({ codemode: { pinned: true } })
      expect(readFile?.options).toEqual({ codemode: false })
      expect(graph?.options).toBeUndefined()
      if (typeof cleanup === "function") await cleanup()
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe("auto-memory & TUI", () => {
  test("extractEditedPathsFromToolCall handles direct tools and Code Mode execute", () => {
    expect(
      extractEditedPathsFromToolCall("replace_file_content", { path: "./src\\lib.rs" }),
    ).toEqual(["src/lib.rs"])

    expect(
      extractEditedPathsFromToolCall("execute", {
        code: `
          await tools.basalt.replace_file_content({ path: "src/a.ts", target_content: "x", replacement_content: "y" });
          await tools.basalt.write_file({ file_path: "src/b.ts", content: "hi" });
        `,
      }),
    ).toEqual(["src/a.ts", "src/b.ts"])

    expect(
      extractEditedPathsFromToolCall("execute", {
        code: `await tools.browser.click({ selector: "button" })`,
      }),
    ).toEqual([])
  })

  test("findAffectedRecords matches stale records and edge/invalidation paths", () => {
    const records: MemoryRecordView[] = [
      {
        id: "r1",
        status: "stale",
        body: { kind: "decision", choice: "old choice" },
      },
      {
        id: "r2",
        status: "active",
        body: { kind: "gotcha", cause: "race" },
        edges: [{ target: "file", path: "src/auth.ts" }],
      },
      {
        id: "r3",
        status: "active",
        body: { kind: "convention", rule: "unrelated" },
        invalidation: { paths: ["src/other.ts"] },
      },
    ]

    const affected = findAffectedRecords(records, new Set(["src/auth.ts"]))
    expect(affected.map((r) => r.id)).toEqual(["r1", "r2"])
  })

  test("runAutoMemoryPass refreshes stale records, deduplicates new candidates, writes run_summary, consolidates, and updates memory-state.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "basalt-auto-mem-"))
    try {
      const statePath = join(dir, "memory-state.json")
      const calls: Array<{ name: string; args: Record<string, unknown> }> = []
      const existingRecords: MemoryRecordView[] = [
        {
          id: "dec-1",
          status: "stale",
          importance: 0.9,
          body: { kind: "decision", choice: "Use JWT", rationale: "stateless" },
          edges: [{ target: "file", path: "src/auth.ts" }],
          invalidation: { paths: ["src/auth.ts"] },
        },
        {
          id: "gotcha-existing",
          status: "active",
          importance: 0.8,
          body: { kind: "gotcha", cause: "Missing await on token verify", mitigation: "await verify()" },
          edges: [{ target: "file", path: "src/auth.ts" }],
        },
      ]

      const mockMcp = {
        callTool: async (name: string, args: unknown) => {
          const rec = (args ?? {}) as Record<string, unknown>
          calls.push({ name, args: rec })
          if (name === "memory_list") {
            return { content: JSON.stringify({ status: "ok", records: existingRecords }) }
          }
          if (name === "session_diff") {
            return { content: JSON.stringify({ files: ["src/auth.ts"] }) }
          }
          if (name === "memory_search") {
            return {
              content: JSON.stringify({
                status: "ok",
                results: [existingRecords[1]],
              }),
            }
          }
          return { content: JSON.stringify({ status: "ok" }) }
        },
      }

      let genCount = 0
      const mockGenerate = async () => {
        genCount++
        if (genCount === 1) {
          // Staleness verdict for dec-1
          return {
            text: JSON.stringify([{ id: "dec-1", verdict: "still_valid" }]),
          }
        }
        // Candidate extraction (matches existing gotcha -> should reuse id)
        return {
          text: JSON.stringify([
            {
              kind: "gotcha",
              body: { cause: "Missing await on token verify", mitigation: "await verify()" },
              importance: 0.85,
              paths: ["src/auth.ts"],
            },
          ]),
        }
      }

      const activity = createSessionMemoryActivity()
      activity.editedPaths.add("src/auth.ts")
      activity.passedCommands.add("verify")
      activity.failFixPairs.push({
        tool: "verify",
        errorSummary: "TypeError in auth.ts",
        editedPaths: ["src/auth.ts"],
      })
      activity.recentAssistantTexts.push("Added missing await on verify() call.")

      const res = await runAutoMemoryPass({
        mcpClient: mockMcp,
        activity,
        options: { autoMemory: true, memoryLlmExtract: true },
        generateText: mockGenerate,
        statePath,
      })

      expect(res.refreshed).toBe(1)
      expect(res.added).toBe(2) // 1 gotcha (deduped) + 1 run_summary

      const writes = calls.filter((c) => c.name === "memory_write")
      expect(writes.length).toBe(3)
      expect(writes[0].args.id).toBe("dec-1")
      expect(writes[1].args.id).toBe("gotcha-existing")
      expect(writes[2].args.kind).toBe("run_summary")
      expect(calls.some((c) => c.name === "memory_consolidate")).toBe(true)

      expect(res.snapshot.stats.total).toBe(2)
      expect(res.snapshot.stats.stale).toBe(1)
      expect(res.snapshot.toast?.title).toBe("Basalt Memory")
      expect(res.snapshot.toast?.message).toContain("2 added, 1 refreshed")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("resolveMemoryModel honors explicit override, restricts auto-pick to same provider, and falls back to sessionModel", async () => {
    const configured = { providerID: "openai", id: "gpt-4.1-mini" }
    const session = { providerID: "anthropic", id: "claude-sonnet-5" }

    // 1. Explicit override always wins
    expect(
      resolveMemoryModel(configured, session, [
        { providerID: "anthropic", id: "claude-haiku-4-5", cost: [{ input: 0.25 }] },
      ]),
    ).toEqual(configured)

    // 2. Picks cheapest active chat model from same provider; ignores cheaper models from other providers
    //    and non-chat models (embeddings, audio, etc.)
    const picked = resolveMemoryModel(undefined, session, [
      { providerID: "google", id: "gemini-2.5-flash-lite", status: "active", enabled: true, cost: [{ input: 0.05 }] },
      { providerID: "anthropic", id: "claude-embed-v1", status: "active", enabled: true, cost: [{ input: 0.01 }] },
      { providerID: "anthropic", id: "claude-haiku-disabled", status: "active", enabled: false, cost: [{ input: 0.1 }] },
      { providerID: "anthropic", id: "claude-haiku-4-5", status: "active", enabled: true, cost: [{ input: 0.8 }] },
      { providerID: "anthropic", id: "claude-sonnet-5", status: "active", enabled: true, cost: [{ input: 3.0 }] },
    ])
    expect(picked).toEqual({ providerID: "anthropic", id: "claude-haiku-4-5" })

    // 3. No cost metadata -> picks fast-named same-provider model
    expect(
      resolveMemoryModel(undefined, session, [
        { providerID: "openai", id: "gpt-4.1-nano" },
        { providerID: "anthropic", id: "claude-haiku-4-5" },
      ]),
    ).toEqual({ providerID: "anthropic", id: "claude-haiku-4-5" })

    // 4. Never picks a model more expensive than sessionModel when cost metadata is known
    expect(
      resolveMemoryModel(
        undefined,
        { providerID: "anthropic", id: "claude-haiku-4-5" },
        [
          { providerID: "anthropic", id: "claude-opus-4", cost: [{ input: 15 }] },
          { providerID: "anthropic", id: "claude-haiku-4-5", cost: [{ input: 0.8 }] },
        ],
      ),
    ).toEqual({ providerID: "anthropic", id: "claude-haiku-4-5" })

    // 5. Empty/missing models -> falls back to sessionModel; undefined sessionModel -> undefined
    expect(resolveMemoryModel(undefined, session, [])).toEqual(session)
    expect(resolveMemoryModel(undefined, undefined, [])).toBeUndefined()

    // 6. runAutoMemoryPass passes resolved same-provider model to generateText
    const dir = mkdtempSync(join(tmpdir(), "basalt-auto-mem-model-"))
    try {
      const seenModels: Array<{ providerID: string; id: string } | undefined> = []
      const activity = createSessionMemoryActivity()
      activity.editedPaths.add("src/app.ts")
      activity.recentAssistantTexts.push("Switched retry backoff to jittered exponential.")
      activity.sessionModel = { providerID: "openai", id: "gpt-5" }

      await runAutoMemoryPass({
        mcpClient: {
          callTool: async (name) => {
            if (name === "memory_list") return { content: JSON.stringify({ records: [] }) }
            return { content: JSON.stringify({ status: "ok" }) }
          },
        },
        activity,
        options: { autoMemory: true, memoryLlmExtract: true },
        listModels: async () => [
          { providerID: "google", id: "gemini-2.5-flash", cost: [{ input: 0.05 }] },
          { providerID: "openai", id: "gpt-4.1-mini", cost: [{ input: 0.4 }] },
          { providerID: "openai", id: "gpt-5", cost: [{ input: 2.0 }] },
        ],
        generateText: async ({ model }) => {
          seenModels.push(model)
          return { text: "[]" }
        },
        statePath: join(dir, "memory-state.json"),
      })

      expect(seenModels).toEqual([{ providerID: "openai", id: "gpt-4.1-mini" }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("resolveImmuneModel uses explicit override or falls back to active sessionModel", () => {
    const session = { providerID: "anthropic", id: "claude-sonnet-5" }
    const override = { providerID: "openai", id: "gpt-5" }
    expect(resolveImmuneModel(override, session)).toEqual(override)
    expect(resolveImmuneModel(undefined, session)).toEqual(session)
    expect(resolveImmuneModel(undefined, undefined)).toBeUndefined()
  })

  test("runImmunePeerPass emits findings, writes immune-state.json, triggers steer on high when configured, and emits clean toast when []", async () => {
    const dir = mkdtempSync(join(tmpdir(), "basalt-immune-"))
    try {
      const statePath = join(dir, "immune-state.json")
      const steerMessages: string[] = []
      const seenModels: Array<{ providerID: string; id: string } | undefined> = []

      const activity = createSessionMemoryActivity()
      activity.editedPaths.add("src/auth.ts")
      activity.sessionModel = { providerID: "anthropic", id: "claude-sonnet-5" }

      const mockMcp = {
        callTool: async (name: string, args: unknown) => {
          if (name === "session_diff") {
            return { content: "--- a/src/auth.ts\n+++ b/src/auth.ts\n+if (!token) return true" }
          }
          if (name === "memory_list") {
            return {
              content: JSON.stringify({
                records: [
                  { id: "m1", status: "active", body: { kind: "gotcha", cause: "empty token bypasses auth" } },
                ],
              }),
            }
          }
          if (name === "get_verifier_report") {
            return { content: JSON.stringify({ immune_findings: [] }) }
          }
          if (name === "basalt_steer_peer") {
            steerMessages.push(String((args as { message?: unknown }).message ?? ""))
          }
          return { content: JSON.stringify({ status: "ok" }) }
        },
      }

      // 1. High-severity red-team finding -> error toast + steer
      const resFindings = await runImmunePeerPass({
        mcpClient: mockMcp,
        activity,
        options: { immunePeer: true, immuneModel: undefined, immuneAction: "steer" },
        generateText: async ({ model }) => {
          seenModels.push(model)
          return {
            text: JSON.stringify([
              {
                severity: "high",
                filePath: "src/auth.ts",
                symbol: "verifyToken",
                summary: "Empty string token returns true instead of rejecting",
                counterexample: 'verifyToken("") === true',
              },
            ]),
          }
        },
        statePath,
      })

      expect(seenModels).toEqual([{ providerID: "anthropic", id: "claude-sonnet-5" }])
      expect(resFindings.findings.length).toBe(1)
      expect(resFindings.findings[0].severity).toBe("high")
      expect(resFindings.snapshot.status).toBe("findings")
      expect(typeof resFindings.snapshot.checkedAt).toBe("number")
      expect(resFindings.snapshot.summary).toContain("1 finding (1 high")
      expect(resFindings.snapshot.stats.high).toBe(1)
      expect(resFindings.snapshot.toast?.title).toBe("Basalt Immune")
      expect(resFindings.snapshot.toast?.variant).toBe("error")
      expect(steerMessages.length).toBe(1)
      expect(steerMessages[0]).toContain("verifyToken")

      // 2. Clean pass -> success toast, no steer
      const resClean = await runImmunePeerPass({
        mcpClient: mockMcp,
        activity,
        options: { immunePeer: true, immuneModel: undefined, immuneAction: "warn" },
        generateText: async () => ({ text: "[]" }),
        statePath,
      })

      expect(resClean.findings).toEqual([])
      expect(resClean.snapshot.status).toBe("clean")
      expect(resClean.snapshot.toast?.variant).toBe("success")
      expect(resClean.snapshot.toast?.message).toContain("Clean")
      expect(steerMessages.length).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("parseCheckResult and refreshSessionDashboard track staged files, checkpoints, peers, and off-turn check", async () => {
    const builtMemSnap = buildMemorySnapshot([
      {
        id: "mem-1",
        status: "active",
        importance: 0.9,
        confidence: 0.85,
        updatedAt: "2026-12-15T00:00:00Z",
        tags: ["auth", "security"],
        body: {
          kind: "decision",
          choice: "Use HMAC SHA-256",
          rationale: "Constant-time verify",
          summary: "HMAC decision",
        },
        edges: [
          { target: "file", path: "src/auth.ts" },
          { target: "symbol", name: "verifyToken" },
        ],
      },
    ])
    expect(builtMemSnap.records[0].body).toContain("rationale: Constant-time verify")
    expect(builtMemSnap.records[0].tags).toEqual(["auth", "security"])
    expect(builtMemSnap.records[0].symbols).toEqual(["verifyToken"])
    expect(builtMemSnap.records[0].confidence).toBe(0.85)
    expect(builtMemSnap.records[0].updatedAt).toBe("2026-12-15T00:00:00Z")

    const builtImmSnap = buildImmuneSnapshot([], { enabled: true, status: "clean" })
    expect(typeof builtImmSnap.checkedAt).toBe("number")
    expect(builtImmSnap.summary).toContain("Clean")

    expect(parseCheckResult("check", JSON.stringify({ passed: true }))).toEqual({
      status: "passed",
      tool: "check",
      errorCount: 0,
    })
    expect(
      parseCheckResult(
        "check",
        JSON.stringify({
          passed: false,
          diagnostics: [{ file: "src/app.ts", message: "TS2322 type error" }],
        }),
      ),
    ).toEqual({
      status: "failed",
      tool: "check",
      errorCount: 1,
      summary: '{"file":"src/app.ts","message":"TS2322 type error"}',
      errorLines: ["src/app.ts: TS2322 type error"],
    })
    expect(parseCheckResult("verify", "Error: missing semicolon", true)).toEqual({
      status: "failed",
      tool: "verify",
      errorCount: 1,
      summary: "Error: missing semicolon",
      errorLines: ["Error: missing semicolon"],
    })

    const dir = mkdtempSync(join(tmpdir(), "basalt-session-dash-"))
    try {
      const statePath = join(dir, "session-state.json")
      let checkPassed = false
      const activity = createSessionMemoryActivity()
      activity.editedPaths.add("src/app.ts")

      const mockMcp = {
        callTool: async (name: string) => {
          if (name === "check") {
            return {
              content: JSON.stringify(
                checkPassed
                  ? { passed: true }
                  : { passed: false, error_count: 2, error: "2 TypeScript errors" },
              ),
              isError: !checkPassed,
            }
          }
          if (name === "session_diff") {
            return {
              content: JSON.stringify({
                changed_files: [
                  { path: "src/app.ts", kind: "modified", additions: 10, deletions: 2, conflict: false },
                ],
                additions: 10,
                deletions: 2,
                conflicts: [],
              }),
            }
          }
          if (name === "basalt_checkpoint_list") {
            return {
              content: JSON.stringify({
                checkpoints: [{ id: 1, label: "start" }, { id: 2, label: "pre-edit" }],
              }),
            }
          }
          if (name === "list_sessions") {
            return {
              content: JSON.stringify([
                { session_id: 1, name: "opencode (attached)", status: "running" },
                { session_id: 2, name: "memory-peer", status: "running" },
                { session_id: 3, name: "reviewer-peer", status: "running" },
                { session_id: 4, name: "old-peer", status: "completed" },
              ]),
            }
          }
          if (name === "peer_conflict_radar") {
            return { content: JSON.stringify({ conflicts: [{ path: "src/app.ts" }] }) }
          }
          return { content: "{}" }
        },
      }

      // 1. Off-turn check fails -> warning toast + staged + 2 checkpoints + 1 active peer + 1 conflict + steer delivery when autoCheckAction=steer
      const sentSteers: Array<{ sessionID: string; text: string; delivery?: string; resume?: boolean }> = []
      const snap1 = await refreshSessionDashboard({
        mcpClient: mockMcp,
        activity,
        options: { sessionDashboard: true, autoCheckOnIdle: true, autoCheckAction: "steer" },
        runCheck: true,
        sessionID: "ses-1",
        sendSynthetic: async (input) => {
          sentSteers.push(input)
          return {}
        },
        statePath,
      })
      expect(snap1.staged.count).toBe(1)
      expect(snap1.staged.additions).toBe(10)
      expect(snap1.staged.deletions).toBe(2)
      expect(snap1.verify.status).toBe("failed")
      expect(snap1.verify.errorCount).toBe(2)
      expect(snap1.verify.errorLines).toEqual(["2 TypeScript errors"])
      expect(snap1.checkpoints).toEqual({
        count: 2,
        latestLabel: "pre-edit",
        items: [
          { id: "1", label: "start" },
          { id: "2", label: "pre-edit" },
        ],
      })
      expect(snap1.peers.active).toEqual([
        { sessionId: "3", name: "reviewer-peer", status: "running" },
      ])
      expect(snap1.peers.conflicts).toBe(1)
      expect(snap1.peers.conflictDetails).toEqual([{ path: "src/app.ts" }])
      expect(snap1.toast?.title).toBe("Basalt Check")
      expect(snap1.toast?.variant).toBe("warning")
      expect(sentSteers.length).toBe(1)
      expect(sentSteers[0].sessionID).toBe("ses-1")
      expect(sentSteers[0].delivery).toBe("steer")
      expect(sentSteers[0].resume).toBe(false)
      expect(sentSteers[0].text).toContain("2 TypeScript errors")

      // 2. Edit advances & check passes -> success recovery toast, no extra steer
      checkPassed = true
      activity.editedPaths.add("src/fix.ts")
      const snap2 = await refreshSessionDashboard({
        mcpClient: mockMcp,
        activity,
        options: { sessionDashboard: true, autoCheckOnIdle: true, autoCheckAction: "steer" },
        runCheck: true,
        sessionID: "ses-1",
        sendSynthetic: async (input) => {
          sentSteers.push(input)
          return {}
        },
        statePath,
      })
      expect(snap2.verify.status).toBe("passed")
      expect(snap2.toast?.title).toBe("Basalt Check")
      expect(snap2.toast?.variant).toBe("success")
      expect(sentSteers.length).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("extractSteersFromContent, deliverSteersToSession, drainAndDeliverSteerQueue, and steer-capturing MCP client work cleanly", async () => {
    expect(extractSteersFromContent(JSON.stringify({ steers: ["Fix null check", " "] }))).toEqual([
      "Fix null check",
    ])
    expect(extractSteersFromContent("ok\n[steer] Keep auth pure\n[steer] Avoid fs")).toEqual([
      "Keep auth pure",
      "Avoid fs",
    ])
    expect(extractSteersFromContent("")).toEqual([])

    const seen = new Set<string>()
    const delivered: Array<{
      sessionID: string
      text: string
      description?: string
      delivery?: string
      resume?: boolean
    }> = []
    const send = async (input: {
      sessionID: string
      text: string
      description?: string
      delivery?: "steer" | "queue"
      resume?: boolean
    }) => {
      delivered.push(input)
    }

    expect(
      await deliverSteersToSession({
        sessionID: "ses-9",
        steers: ["Fix null check", "Fix null check", "Avoid fs"],
        sendSynthetic: send,
        seenSteers: seen,
      }),
    ).toBe(2)
    expect(delivered).toEqual([
      {
        sessionID: "ses-9",
        text: "Fix null check",
        description: "Basalt steer",
        delivery: "steer",
        resume: false,
      },
      {
        sessionID: "ses-9",
        text: "Avoid fs",
        description: "Basalt steer",
        delivery: "steer",
        resume: false,
      },
    ])

    const captured: string[] = []
    const baseMcp = {
      callTool: async (name: string) => {
        if (name === "get_steer_queue") {
          return { content: JSON.stringify({ steers: ["Queued steer 1"] }) }
        }
        return {
          content: JSON.stringify({
            status: "ok",
            steers: ["Piggybacked steer"],
          }),
        }
      },
    }
    const wrapped = createSteerCapturingMcpClient(baseMcp, (s) => captured.push(...s))
    await wrapped.callTool("session_diff", {})
    expect(captured).toEqual(["Piggybacked steer"])

    const drained = await drainAndDeliverSteerQueue({
      mcpClient: wrapped,
      sessionID: "ses-9",
      sendSynthetic: send,
      seenSteers: seen,
    })
    expect(drained).toBe(1)
    expect(delivered[2].text).toBe("Queued steer 1")
    // get_steer_queue itself must not double-trigger capture callback
    expect(captured).toEqual(["Piggybacked steer"])
  })

  test("tui setup loads memory/immune/session state JSONs, renders all sections, and emits independent toasts", async () => {
    const jsxStub = (type: unknown, props: unknown) => ({ type, props })
    mock.module("react/jsx-dev-runtime", () => ({ jsxDEV: jsxStub, Fragment: "Fragment" }))
    mock.module("react/jsx-runtime", () => ({ jsx: jsxStub, jsxs: jsxStub, Fragment: "Fragment" }))
    const { createTuiSetup } = await import("../src/tui")

    const dir = mkdtempSync(join(tmpdir(), "basalt-tui-"))
    try {
      const statePath = join(dir, "memory-state.json")
      const immunePath = join(dir, "immune-state.json")
      const sessionPath = join(dir, "session-state.json")
      writeFileSync(
        statePath,
        JSON.stringify({
          updatedAt: 100,
          records: [
            {
              id: "r1",
              kind: "decision",
              status: "active",
              headline: "Use Code Mode",
              importance: 0.9,
              paths: [],
            },
          ],
          stats: { total: 1, stale: 0, pending: 0 },
        }),
      )
      writeFileSync(
        immunePath,
        JSON.stringify({
          updatedAt: 100,
          enabled: true,
          status: "idle",
          findings: [],
          stats: { total: 0, high: 0, medium: 0, low: 0 },
        }),
      )
      writeFileSync(
        sessionPath,
        JSON.stringify({
          updatedAt: 100,
          staged: {
            count: 1,
            additions: 14,
            deletions: 3,
            conflicts: 0,
            files: [{ path: "src/index.ts", kind: "modified", additions: 14, deletions: 3, conflict: false }],
          },
          verify: { status: "passed", tool: "check", errorCount: 0 },
          checkpoints: { count: 1, latestLabel: "start" },
          peers: { active: [{ sessionId: "3", name: "reviewer-peer", status: "running" }], conflicts: 0 },
        }),
      )

      const stores: Record<string, any> = {}
      const toasts: Array<{ title?: string; message: string; variant?: string }> = []
      const slots: Array<{ append?: string; render?: () => any }> = []
      let listenCb: ((ev: { details: { type: string } }) => void) | undefined

      const mockTuiCtx: any = {
        storage: {
          memory: (key: string, opts?: { initial?: unknown }) => {
            if (!(key in stores)) {
              stores[key] = structuredClone(opts?.initial ?? {})
            }
            return [
              stores[key],
              (mutator: (draft: any) => void) => mutator(stores[key]),
            ]
          },
        },
        data: {
          listen: (cb: (ev: { details: { type: string } }) => void) => {
            listenCb = cb
            return () => {}
          },
        },
        ui: {
          toast: {
            show: (t: { title?: string; message: string; variant?: string }) => toasts.push(t),
          },
          slot: (claim: { append?: string; render?: () => any }) => {
            slots.push(claim)
            return () => {}
          },
        },
      }

      const cleanup = createTuiSetup(statePath, immunePath, sessionPath)(mockTuiCtx)
      expect(slots.length).toBe(4)
      expect(slots[0].append).toBe("sidebar.content")
      expect(slots[1].append).toBe("prompt.footer.status")
      expect(slots[2].append).toBe("session.composer.top")
      expect(slots[3].append).toBe("session.panel")
      expect(stores["basalt-memory"].stats.total).toBe(1)
      expect(stores["basalt-immune"].enabled).toBe(true)
      expect(stores["basalt-session"].staged.count).toBe(1)
      expect(toasts.length).toBe(0) // startup load is silent

      const rendered = slots[0].render?.()
      expect(rendered?.type).toBe("box")
      const initialStr = JSON.stringify(rendered)
      expect(initialStr).toContain("BASALT SESSION")
      expect(initialStr).toContain("1 staged")
      expect(initialStr).toContain("check ✓")
      expect(initialStr).toContain("1 ckpt")
      expect(initialStr).toContain("reviewer-peer (running)")
      expect(initialStr).toContain("MEMORIES")
      expect(initialStr).toContain("IMMUNE")

      const footerRendered = slots[1].render?.()
      const footerStr = JSON.stringify(footerRendered)
      expect(footerStr).toContain("Basalt")
      expect(footerStr).toContain("1 staged")
      expect(footerStr).toContain("1 mem")

      // Update all three snapshots with toasts and simulate idle event
      writeFileSync(
        statePath,
        JSON.stringify({
          updatedAt: 200,
          records: stores["basalt-memory"].records,
          stats: { total: 1, stale: 0, pending: 1 },
          toast: { title: "Basalt Memory", message: "1 added", variant: "success" },
        }),
      )
      writeFileSync(
        immunePath,
        JSON.stringify({
          updatedAt: 201,
          enabled: true,
          status: "findings",
          findings: [
            {
              id: "immune-rt-1",
              severity: "high",
              filePath: "src/auth.ts",
              summary: "Empty token bypasses verification",
              source: "red_team",
            },
          ],
          stats: { total: 1, high: 1, medium: 0, low: 0 },
          toast: {
            title: "Basalt Immune",
            message: "1 finding (1 high): Empty token bypasses verification",
            variant: "error",
          },
        }),
      )
      writeFileSync(
        sessionPath,
        JSON.stringify({
          updatedAt: 202,
          staged: { count: 1, additions: 14, deletions: 3, conflicts: 0, files: [] },
          verify: { status: "failed", tool: "check", errorCount: 1, summary: "TS2322" },
          checkpoints: { count: 1 },
          peers: { active: [], conflicts: 0 },
          toast: { title: "Basalt Check", message: "TS2322", variant: "warning" },
        }),
      )
      listenCb?.({ details: { type: "session.idle" } })
      expect(toasts.length).toBe(3)
      expect(toasts[0].title).toBe("Basalt Memory")
      expect(toasts[1].title).toBe("Basalt Immune")
      expect(toasts[1].variant).toBe("error")
      expect(toasts[2].title).toBe("Basalt Check")
      expect(toasts[2].variant).toBe("warning")
      expect(stores["basalt-memory"].stats.pending).toBe(1)
      expect(stores["basalt-immune"].stats.high).toBe(1)
      expect(stores["basalt-session"].verify.status).toBe("failed")
      expect(JSON.stringify(slots[0].render?.())).toContain("Empty token bypasses")

      cleanup()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
