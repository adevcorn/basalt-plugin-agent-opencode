// Basalt OpenCode plugin — server part.
//
// Runs inside OpenCode's server loop and provides:
//   1. Native tool proxy over BASALT_MCP_URL (ctx.tool.transform) so Basalt
//      tools appear as first-class OpenCode tools instead of MCP duplicates.
//   2. Tool-surface scoping (hideTools) removing overlapping built-ins.
//   3. Tail-window observation masking (Complexity-Trap, arXiv 2508.21433) on
//      outgoing requests only, preserving prompt cache via maskedThrough.
//   4. Deterministic zero-LLM compaction digest (compaction hook).
//
// Self-contained single file (only `@opencode/plugin` + Node built-ins) so
// `plugin-agent-opencode` can embed it directly with `include_str!`.
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import type { JsonSchema } from "effect"

/** Diagnostics: proves the plugin loaded and setup ran when `debug: true`. */
const PROBE_TOOL = "basalt_probe"

export const DEFAULT_HIDE_TOOLS = [
  "read",
  "edit",
  "write",
  "patch",
  "grep",
  "glob",
  "list",
] as const

export const DEFAULT_DIRECT_TOOLS = [] as const

export const DEFAULT_PINNED_TOOLS = [
  "orient",
  "read_file",
  "replace_file_content",
  "write_file",
  "search_code",
  "verify",
  "check",
] as const

export type Options = {
  /** Basalt session MCP HTTP JSON-RPC URL (falls back to BASALT_MCP_URL env). */
  mcpUrl?: string
  /** Steps (assistant turns) kept verbatim at the tail. Paper default: 10. */
  tail?: number
  /** Only mask tool outputs at least this many chars (default 2048). */
  minMaskBytes?: number
  /**
   * Bulk context-size threshold (chars) before observation masking runs.
   * Keeps the prompt prefix strictly append-only (preserving provider prompt
   * caches) until total message chars reach this limit (~120k tokens).
   * Set to `0` to disable observation masking completely.
   */
  maskThresholdChars?: number
  /** "basalt" masks only Basalt tool outputs; "all" masks every tool output. */
  scope?: "basalt" | "all"
  /** Advance the mask boundary at most every N steps once over threshold. */
  maskEveryNSteps?: number
  /** Replace OpenCode's LLM compaction with a deterministic digest. */
  deterministicCompaction?: boolean
  /** Tool names to hide from the model entirely (schema + selection). */
  hideTools?: string[]
  /** Basalt tool names promoted out of Code Mode (`codemode: false`). */
  directTools?: string[]
  /** Basalt tool names pinned in Code Mode (`codemode: { pinned: true }`). */
  pinnedTools?: string[]
  /** Register diagnostic `basalt_probe` tool when true (default false). */
  debug?: boolean
}

export type ResolvedOptions = {
  mcpUrl?: string
  tail: number
  minMaskBytes: number
  maskThresholdChars: number
  scope: "basalt" | "all"
  maskEveryNSteps: number
  deterministicCompaction: boolean
  hideTools: string[]
  directTools: string[]
  pinnedTools: string[]
  debug: boolean
}

export const DEFAULTS: ResolvedOptions = {
  mcpUrl: undefined,
  tail: 10,
  minMaskBytes: 2048,
  maskThresholdChars: 480_000,
  scope: "basalt",
  maskEveryNSteps: 1,
  deterministicCompaction: true,
  hideTools: [...DEFAULT_HIDE_TOOLS],
  directTools: [...DEFAULT_DIRECT_TOOLS],
  pinnedTools: [...DEFAULT_PINNED_TOOLS],
  debug: false,
}

/** Text markers that identify Basalt tool outputs even when un-tracked. */
const BASALT_MARKERS = [
  "[Basalt Read Deduplication]",
  "[Basalt Read Delta]",
  "[Basalt Read Hint]",
]

export type AnyPart = {
  type: string
  name?: string
  id?: string
  text?: string
  input?: unknown
  result?: { type: string; value?: unknown }
}

export type AnyMessage = { role?: string; content?: unknown }

export type MaskState = {
  maskedThrough: number
  stepsSinceMask: number
}

export type McpToolDef = {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

/** Read sibling `config.json` safely, returning `{}` if missing or invalid. */
export function readSiblingConfig(configPath?: string): Partial<Options> {
  try {
    const resolved =
      configPath ?? join(dirname(fileURLToPath(import.meta.url)), "config.json")
    const raw = readFileSync(resolved, "utf8")
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Partial<Options>)
      : {}
  } catch {
    return {}
  }
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      ;(out as Record<string, unknown>)[k] = v
    }
  }
  return out
}

/**
 * Resolve plugin options with precedence:
 *   DEFAULTS < sibling config.json < BASALT_PLUGIN_OPTIONS env JSON < ctx.options
 * `mcpUrl` falls back to `BASALT_MCP_URL` env when not set explicitly.
 */
export function loadOptions(
  ctxOptions?: Record<string, unknown>,
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
  configPath?: string,
): ResolvedOptions {
  const fileOptions = readSiblingConfig(configPath)
  let envOptions: Partial<Options> = {}
  try {
    if (env.BASALT_PLUGIN_OPTIONS) {
      const parsed = JSON.parse(env.BASALT_PLUGIN_OPTIONS)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        envOptions = parsed as Partial<Options>
      }
    }
  } catch {
    // Malformed env JSON: ignore and fall back cleanly.
  }

  const merged: ResolvedOptions = {
    ...DEFAULTS,
    ...stripUndefined(fileOptions),
    ...stripUndefined(envOptions),
    ...stripUndefined((ctxOptions ?? {}) as Partial<Options>),
  }

  if (!merged.mcpUrl && env.BASALT_MCP_URL) {
    merged.mcpUrl = env.BASALT_MCP_URL
  }

  return merged
}

/** Format an MCP `tools/call` result into OpenCode's tool output text. */
export function formatMcpToolResult(result: unknown): { text: string; isError: boolean } {
  if (!result || typeof result !== "object") {
    return {
      text: result === undefined || result === null ? "" : String(result),
      isError: false,
    }
  }

  const obj = result as {
    content?: unknown
    isError?: unknown
  }
  const isError = Boolean(obj.isError)

  if (Array.isArray(obj.content)) {
    const parts = obj.content.map((item) => {
      if (item && typeof item === "object") {
        const record = item as { type?: unknown; text?: unknown }
        if (record.type === "text" && typeof record.text === "string") {
          return record.text
        }
      }
      return typeof item === "string" ? item : JSON.stringify(item)
    })
    return { text: parts.join("\n"), isError }
  }

  return { text: JSON.stringify(result), isError }
}

/** Minimal JSON-RPC 2.0 HTTP client for Basalt's session MCP server. */
export function createMcpClient(
  mcpUrl: string,
  fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
) {
  let nextId = 1

  async function request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const response = await fetchImpl(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method,
        params: params ?? {},
      }),
    })

    if (!response.ok) {
      const errBody = await response.text().catch(() => "")
      throw new Error(`Basalt MCP HTTP ${response.status} on ${method}: ${errBody}`)
    }

    if (response.status === 202) {
      return undefined
    }

    const raw = await response.text()
    if (!raw.trim()) {
      return undefined
    }

    const payload = JSON.parse(raw) as {
      result?: unknown
      error?: { message?: string; code?: number }
    }
    if (payload.error) {
      throw new Error(
        payload.error.message ?? `Basalt MCP error on ${method}: ${JSON.stringify(payload.error)}`,
      )
    }
    return payload.result
  }

  async function notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const response = await fetchImpl(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method,
        params: params ?? {},
      }),
    })
    if (!response.ok) {
      const errBody = await response.text().catch(() => "")
      throw new Error(`Basalt MCP HTTP ${response.status} on ${method}: ${errBody}`)
    }
  }

  async function initializeAndListTools(): Promise<McpToolDef[]> {
    await request("initialize", {
      protocolVersion: "2024-11-05",
      clientInfo: { name: "opencode-basalt-plugin", version: "0.1.0" },
      capabilities: {},
    })
    await notify("notifications/initialized", {})
    const listed = (await request("tools/list", {})) as { tools?: McpToolDef[] } | undefined
    return Array.isArray(listed?.tools) ? listed.tools : []
  }

  async function callTool(name: string, args: unknown): Promise<{ content: string }> {
    const result = await request("tools/call", {
      name,
      arguments: args && typeof args === "object" ? (args as Record<string, unknown>) : {},
    })
    const formatted = formatMcpToolResult(result)
    if (formatted.isError) {
      throw new Error(formatted.text || `Basalt MCP tool '${name}' failed`)
    }
    return { content: formatted.text }
  }

  return { request, notify, initializeAndListTools, callTool }
}

function measureMessagesChars(messages: AnyMessage[]): number {
  let total = 0
  for (const m of messages) {
    if (typeof m?.content === "string") {
      total += m.content.length
      continue
    }
    for (const part of partsOf(m)) {
      if (typeof part.text === "string") {
        total += part.text.length
      }
      if (part.type === "tool-result") {
        total += resultTextOf(part)?.length ?? 0
      } else if (part.type === "tool-call" && part.input !== undefined) {
        total += typeof part.input === "string" ? part.input.length : JSON.stringify(part.input).length
      }
    }
  }
  return total
}

function maskRange(
  messages: AnyMessage[],
  fromIndex: number,
  toIndex: number,
  options: Pick<ResolvedOptions, "minMaskBytes" | "scope">,
  basaltToolNames: ReadonlySet<string>,
  executeInputs: ReadonlyMap<string, string>,
): number {
  let saved = 0
  const start = Math.max(0, fromIndex)
  const end = Math.min(toIndex, messages.length - 1)
  for (let i = start; i <= end; i++) {
    const content = messages[i]?.content
    if (!Array.isArray(content)) continue
    for (const part of content as AnyPart[]) {
      if (part?.type !== "tool-result") continue
      if (options.scope === "basalt" && !isBasaltResult(part, basaltToolNames, executeInputs)) {
        continue
      }
      const text = resultTextOf(part)
      if (!text || text.length < options.minMaskBytes) continue
      const placeholder =
        `[Basalt Mask] ${part.name ?? "tool"} output from earlier in this session elided ` +
        `(~${Math.round(text.length / 4)} tokens). Regenerate with orient/read_file(delta) if needed.`
      saved += text.length - placeholder.length
      part.result = { type: "text", value: placeholder }
    }
  }
  return saved
}

/**
 * Apply bulk-threshold observation masking to `event.messages` in place.
 *
 * Keeps the prompt prefix strictly append-only (zero mutations, zero `system`
 * edits) while total context is below `maskThresholdChars`. Once crossed,
 * advances `maskedThrough` in bulk to `tail` steps from the end and keeps
 * `0..=maskedThrough` deterministic on subsequent turns so provider prompt
 * caches stay intact.
 */
export function applyTailMasking(
  event: {
    sessionID: string
    messages: AnyMessage[]
    system?: Array<{ type: string; text: string }>
  },
  state: Map<string, MaskState>,
  options: Pick<
    ResolvedOptions,
    "tail" | "minMaskBytes" | "maskThresholdChars" | "scope" | "maskEveryNSteps"
  >,
  basaltToolNames: ReadonlySet<string>,
): number {
  if (options.maskThresholdChars <= 0) return 0

  const messages = event.messages
  const key = event.sessionID
  const s = state.get(key) ?? { maskedThrough: -1, stepsSinceMask: 0 }
  const executeInputs = collectExecuteInputs(messages)

  let saved = 0
  if (s.maskedThrough >= 0) {
    saved += maskRange(messages, 0, s.maskedThrough, options, basaltToolNames, executeInputs)
  }

  const currentChars = measureMessagesChars(messages)
  if (currentChars < options.maskThresholdChars) {
    return saved
  }

  const stepIndexes: number[] = []
  messages.forEach((m, i) => {
    if (m?.role === "assistant") stepIndexes.push(i)
  })
  if (stepIndexes.length <= options.tail) {
    return saved
  }

  const boundary = stepIndexes[stepIndexes.length - options.tail - 1]
  if (boundary <= s.maskedThrough) {
    return saved
  }

  const every = Math.max(1, options.maskEveryNSteps)
  s.stepsSinceMask += 1
  if (s.stepsSinceMask >= every || s.maskedThrough < 0) {
    const prev = s.maskedThrough
    s.stepsSinceMask = 0
    s.maskedThrough = boundary
    state.set(key, s)
    saved += maskRange(messages, prev + 1, s.maskedThrough, options, basaltToolNames, executeInputs)
  } else {
    state.set(key, s)
  }

  return saved
}

const plugin: Plugin.Plugin = {
  id: "basalt",
  async setup(ctx) {
    const options = loadOptions(ctx.options)
    const state = new Map<string, MaskState>()
    const basaltToolNames = new Set<string>()
    let contextHookCalls = 0

    // ---- 0. Connect to BASALT_MCP_URL & proxy tools natively ---------------
    let mcpConnected = false
    let mcpTools: McpToolDef[] = []
    let mcpClient: ReturnType<typeof createMcpClient> | undefined

    if (options.mcpUrl) {
      try {
        mcpClient = createMcpClient(options.mcpUrl)
        mcpTools = await mcpClient.initializeAndListTools()
        mcpConnected = true
      } catch (err) {
        console.error("[basalt] failed to initialize MCP tool proxy:", err)
      }
    }

    // Fail-safe: only hide overlapping built-in tools if we actually have
    // Basalt tools to replace them (or if no mcpUrl was configured and the
    // caller explicitly asked for hideTools).
    const effectiveHideTools =
      options.mcpUrl && !mcpConnected ? [] : options.hideTools

    const directSet = new Set(options.directTools)
    const pinnedSet = new Set(options.pinnedTools)

    await ctx.tool.transform((editor) => {
      for (const name of effectiveHideTools) {
        editor.remove(name)
      }

      if (mcpClient && mcpConnected) {
        for (const tool of mcpTools) {
          basaltToolNames.add(tool.name)
          const inputSchema = (tool.inputSchema ?? {
            type: "object",
            properties: {},
          }) as JsonSchema.JsonSchema
          const codemodeOpt = directSet.has(tool.name)
            ? { options: { codemode: false } }
            : pinnedSet.has(tool.name)
              ? { options: { codemode: { pinned: true } } }
              : {}
          editor.add({
            name: tool.name,
            description: tool.description ?? tool.name,
            input: inputSchema,
            ...codemodeOpt,
            execute: async (args) => mcpClient!.callTool(tool.name, args),
          })
        }
      }

      if (options.debug) {
        editor.add({
          name: PROBE_TOOL,
          description: "Returns pong plus plugin diagnostics. Proves the Basalt plugin is loaded.",
          input: { type: "object", properties: {}, additionalProperties: false },
          execute: async () => ({
            content:
              `pong (basalt plugin loaded) mcpConnected=${mcpConnected} ` +
              `mcpTools=${mcpTools.length} options=${JSON.stringify(options)} ` +
              `contextHookCalls=${contextHookCalls}`,
          }),
        })
      }
    })

    // ---- 1. Tail-window observation masking + tool-surface scoping --------
    await ctx.session.hook("context", (event) => {
      contextHookCalls++
      for (const name of effectiveHideTools) {
        delete event.tools[name]
      }

      applyTailMasking(
        {
          sessionID: event.sessionID,
          messages: event.messages as unknown as AnyMessage[],
          system: event.system,
        },
        state,
        options,
        basaltToolNames,
      )
    })

    // ---- 2. Deterministic compaction (no LLM summarizer) ------------------
    if (options.deterministicCompaction) {
      await ctx.session.hook("compaction", (event) => {
        event.result = {
          summary: digest(event.messages as unknown as AnyMessage[]),
        }
      })
    }

    return () => state.clear()
  },
}

export default plugin

// ---- helpers ---------------------------------------------------------------

function partsOf(m: AnyMessage): AnyPart[] {
  return Array.isArray(m?.content) ? (m.content as AnyPart[]) : []
}

export function collectExecuteInputs(messages: AnyMessage[]): Map<string, string> {
  const executeInputs = new Map<string, string>()
  for (const m of messages) {
    for (const part of partsOf(m)) {
      if (part?.type === "tool-call" && part.name === "execute" && part.id) {
        const raw =
          typeof part.input === "string"
            ? part.input
            : part.input !== undefined
              ? JSON.stringify(part.input)
              : ""
        executeInputs.set(part.id, raw)
      }
    }
  }
  return executeInputs
}

export function isBasaltResult(
  part: AnyPart,
  basaltToolNames: ReadonlySet<string> = new Set(),
  executeInputs?: ReadonlyMap<string, string>,
): boolean {
  if (part.name && (basaltToolNames.has(part.name) || part.name.startsWith("basalt_"))) {
    return true
  }
  if (part.name === "execute" && part.id && executeInputs) {
    const code = executeInputs.get(part.id) ?? ""
    if (code.includes("tools.basalt.") && !code.includes("tools.browser.")) {
      return true
    }
  }
  const text = resultTextOf(part)
  return !!text && BASALT_MARKERS.some((marker) => text.includes(marker))
}

/** Flattens a ToolResultPart's `result` value to display text. */
export function resultTextOf(part: AnyPart): string | undefined {
  const result = part.result
  if (!result) return undefined
  if (result.type === "content" && Array.isArray(result.value)) {
    return (result.value as AnyPart[])
      .map((p) => (p?.type === "text" ? p.text : ""))
      .join("\n")
  }
  if (result.value === undefined || result.value === null) return undefined
  return typeof result.value === "string" ? result.value : JSON.stringify(result.value)
}

/**
 * Deterministic digest for compaction: goal echo, tool-usage ledger,
 * files touched, and the tail of assistant decisions. Zero model calls;
 * replaces the LLM summarizer OpenCode would otherwise invoke.
 */
export function digest(messages: AnyMessage[]): string {
  const lines: string[] = ["# Session digest (Basalt, deterministic)", ""]

  let toolCalls = 0
  const perTool = new Map<string, number>()
  const files = new Set<string>()
  let firstUser = ""
  let lastAssistant = ""

  for (const m of messages) {
    for (const part of partsOf(m)) {
      if (part.type === "text" && m?.role === "user" && !firstUser && part.text) {
        firstUser = part.text.slice(0, 200)
      }
      if (part.type === "text" && m?.role === "assistant" && part.text) {
        lastAssistant = part.text
      }
      if (part.type === "tool-call") {
        toolCalls++
        perTool.set(part.name ?? "?", (perTool.get(part.name ?? "?") ?? 0) + 1)
        const input = part.input
        const path =
          input && typeof input === "object" && "path" in (input as object)
            ? (input as { path?: unknown }).path
            : undefined
        if (typeof path === "string") files.add(path)
      }
    }
  }

  if (firstUser) lines.push(`Goal: ${firstUser}`, "")
  lines.push(`Tool calls: ${toolCalls}`)
  for (const [name, count] of [...perTool.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`- ${name}: ${count}`)
  }
  if (files.size > 0) lines.push("", `Files touched: ${[...files].slice(0, 50).join(", ")}`)
  if (lastAssistant) {
    lines.push("", "Last assistant state:", lastAssistant.slice(-400))
  }
  return lines.join("\n")
}
