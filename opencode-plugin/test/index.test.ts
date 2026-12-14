import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin, {
  applyTailMasking,
  createMcpClient,
  DEFAULTS,
  DEFAULT_DIRECT_TOOLS,
  DEFAULT_HIDE_TOOLS,
  DEFAULT_PINNED_TOOLS,
  digest,
  loadOptions,
  type AnyMessage,
  type MaskState,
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
      },
      session: {
        hook: async (name: string) => {
          hooks.push(name)
          return { dispose: async () => {} }
        },
      },
    }

    const cleanup = await plugin.setup(mockCtx)
    expect(added).toEqual([])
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
      }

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
