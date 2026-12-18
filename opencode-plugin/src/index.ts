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
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Model, Plugin } from "@opencode/plugin"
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

export type ModelRefOption = {
  providerID: string
  id: string
}

export type ModelCandidate = {
  id: string
  providerID: string
  status?: string
  enabled?: boolean
  cost?: ReadonlyArray<{ input?: number; output?: number }>
}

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
  /** Automatically refresh stale memories and capture new candidates off-turn. */
  autoMemory?: boolean
  /** Use ctx.experimental.generate.text for staleness verdicts and candidate extraction. */
  memoryLlmExtract?: boolean
  /**
   * Optional model override (`{ providerID, id }` or `"providerID/modelID"`)
   * for off-turn memory calls. Defaults to a cheaper/fast model from the same
   * provider as the active session model (falling back to the session model).
   */
  memoryModel?: ModelRefOption | string
  /** Opt-in off-turn Tier 2 adversarial Immune Peer (default false). */
  immunePeer?: boolean
  /** Optional model override (`{ providerID, id }` or `"providerID/modelID"`) for off-turn immune passes. */
  immuneModel?: ModelRefOption | string
  /** How off-turn immune findings are surfaced: `"warn"` (TUI sidebar + toast) or `"steer"`. */
  immuneAction?: "warn" | "steer"
  /** Render live Basalt Session dashboard (staged files, verify badge, checkpoints, peers) in TUI. */
  sessionDashboard?: boolean
  /** Run zero-token `check` automatically when edits settle on `experimental.idle` (default false). */
  autoCheckOnIdle?: boolean
  /** How failed idle `check` is surfaced: `"warn"` (sidebar + toast) or `"steer"` (also notifies agent). */
  autoCheckAction?: "warn" | "steer"
  /** Automatically deliver Basalt steers via `ctx.session.synthetic` without manual polling (default true). */
  autoSteerDelivery?: boolean
  /** Register diagnostic `basalt_probe` tool when true (default false). */
  debug?: boolean
  /** Register the native `basalt_plan` dispatch tool (default true). */
  planTool?: boolean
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
  autoMemory: boolean
  memoryLlmExtract: boolean
  memoryModel?: ModelRefOption
  immunePeer: boolean
  immuneModel?: ModelRefOption
  immuneAction: "warn" | "steer"
  sessionDashboard: boolean
  autoCheckOnIdle: boolean
  autoCheckAction: "warn" | "steer"
  autoSteerDelivery: boolean
  debug: boolean
  planTool: boolean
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
  autoMemory: true,
  memoryLlmExtract: true,
  memoryModel: undefined,
  immunePeer: false,
  immuneModel: undefined,
  immuneAction: "warn",
  sessionDashboard: true,
  autoCheckOnIdle: false,
  autoCheckAction: "warn",
  autoSteerDelivery: true,
  debug: false,
  planTool: true,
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

/** Parse `{ providerID, id }` or `"providerID/modelID"` into a `ModelRefOption`. */
export function parseModelRef(value: unknown): ModelRefOption | undefined {
  if (typeof value === "string") {
    const slash = value.indexOf("/")
    if (slash <= 0 || slash >= value.length - 1) return undefined
    const providerID = value.slice(0, slash).trim()
    const id = value.slice(slash + 1).trim()
    return providerID && id ? { providerID, id } : undefined
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as { providerID?: unknown; id?: unknown }
    if (typeof obj.providerID === "string" && typeof obj.id === "string") {
      const providerID = obj.providerID.trim()
      const id = obj.id.trim()
      return providerID && id ? { providerID, id } : undefined
    }
  }
  return undefined
}

/**
 * Resolve plugin options with precedence:
 *   DEFAULTS < sibling config.json < BASALT_PLUGIN_OPTIONS env JSON < ctx.options
 * `mcpUrl` falls back to `BASALT_MCP_URL` env when not set explicitly.
 * `memoryModel` falls back to `BASALT_MEMORY_MODEL` env when not set explicitly.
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

  const rawMerged = {
    ...DEFAULTS,
    ...stripUndefined(fileOptions),
    ...stripUndefined(envOptions),
    ...stripUndefined((ctxOptions ?? {}) as Partial<Options>),
  }

  const memoryModel =
    parseModelRef(rawMerged.memoryModel) ?? parseModelRef(env.BASALT_MEMORY_MODEL)
  const immuneModel =
    parseModelRef(rawMerged.immuneModel) ?? parseModelRef(env.BASALT_IMMUNE_MODEL)

  const immuneExplicitlySet =
    fileOptions.immunePeer !== undefined ||
    envOptions.immunePeer !== undefined ||
    (ctxOptions as Partial<Options> | undefined)?.immunePeer !== undefined
  const envImmuneFlag = env.BASALT_IMMUNE_PEER?.trim().toLowerCase()
  const immunePeer = immuneExplicitlySet
    ? Boolean(rawMerged.immunePeer)
    : envImmuneFlag === "1" || envImmuneFlag === "true"

  const immuneAction: "warn" | "steer" = rawMerged.immuneAction === "steer" ? "steer" : "warn"

  const autoCheckExplicitlySet =
    fileOptions.autoCheckOnIdle !== undefined ||
    envOptions.autoCheckOnIdle !== undefined ||
    (ctxOptions as Partial<Options> | undefined)?.autoCheckOnIdle !== undefined
  const envAutoCheckFlag = env.BASALT_AUTO_CHECK?.trim().toLowerCase()
  const autoCheckOnIdle = autoCheckExplicitlySet
    ? Boolean(rawMerged.autoCheckOnIdle)
    : envAutoCheckFlag === "1" || envAutoCheckFlag === "true"

  const autoCheckActionExplicitlySet =
    fileOptions.autoCheckAction !== undefined ||
    envOptions.autoCheckAction !== undefined ||
    (ctxOptions as Partial<Options> | undefined)?.autoCheckAction !== undefined
  const envAutoCheckAction = env.BASALT_AUTO_CHECK_ACTION?.trim().toLowerCase()
  const rawAutoCheckAction = autoCheckActionExplicitlySet
    ? String(rawMerged.autoCheckAction ?? "").trim().toLowerCase()
    : envAutoCheckAction ?? String(rawMerged.autoCheckAction ?? "").trim().toLowerCase()
  const autoCheckAction: "warn" | "steer" = rawAutoCheckAction === "steer" ? "steer" : "warn"

  const merged: ResolvedOptions = {
    ...rawMerged,
    memoryModel,
    immunePeer,
    immuneModel,
    immuneAction,
    sessionDashboard: Boolean(rawMerged.sessionDashboard),
    autoCheckOnIdle,
    autoCheckAction,
    autoSteerDelivery: Boolean(rawMerged.autoSteerDelivery),
    planTool: Boolean(rawMerged.planTool),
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

// ---- auto-memory types & helpers -------------------------------------------

export type MemoryEdgeRef = {
  target: "record" | "symbol" | "file" | "service"
  id?: string
  name?: string
  path?: string
}

export type MemoryRecordBody = {
  kind: string
  choice?: string
  rejected?: string
  rationale?: string
  alternatives?: string[] | string
  rule?: string
  cause?: string
  consequence?: string
  mitigation?: string
  command?: string
  exit_code?: number
  changed?: string[]
  failed?: string[]
  passed?: string[]
  summary?: string
  name?: string
  owner?: string
  tags?: string[]
}

export type MemoryRecordView = {
  id: string
  status: string
  importance?: number
  confidence?: number
  valid_at_version?: number
  updated_at?: string | number
  updatedAt?: string | number
  tags?: string[]
  body: MemoryRecordBody
  edges?: MemoryEdgeRef[]
  invalidation?: { paths?: string[]; symbols?: string[] }
}

export type MemoryToast = {
  title: string
  message: string
  variant: "info" | "success" | "warning" | "error"
}

export type MemoryStateSnapshot = {
  updatedAt: number
  records: Array<{
    id: string
    kind: string
    status: string
    headline: string
    importance: number
    paths: string[]
    body?: string
    tags?: string[]
    updatedAt?: string | number
    confidence?: number
    symbols?: string[]
  }>
  stats: {
    total: number
    stale: number
    pending: number
  }
  toast?: MemoryToast
}

export type ImmuneFindingView = {
  id: string
  severity: "high" | "medium" | "low"
  filePath: string
  symbol?: string
  summary: string
  counterexample?: string
  source: "red_team" | "deterministic"
}

export type ImmuneStateSnapshot = {
  updatedAt: number
  enabled: boolean
  status: "idle" | "clean" | "findings"
  checkedAt?: number
  summary?: string
  findings: ImmuneFindingView[]
  stats: {
    total: number
    high: number
    medium: number
    low: number
  }
  toast?: MemoryToast
}

export type SessionStagedFile = {
  path: string
  kind: "created" | "modified" | "deleted"
  additions: number
  deletions: number
  conflict: boolean
}

export type SessionPeerView = {
  sessionId: string
  name: string
  status: string
}

export type SessionCheckpointView = {
  id: string
  label?: string
  createdAt?: string | number
}

export type SessionConflictDetail = {
  path: string
  peers?: string[]
  symbol?: string
  summary?: string
}

export type SessionVerifyState = {
  status: "idle" | "passed" | "failed"
  tool?: string
  errorCount: number
  summary?: string
  errorLines?: string[]
}

export type SessionStateSnapshot = {
  updatedAt: number
  staged: {
    count: number
    additions: number
    deletions: number
    conflicts: number
    files: SessionStagedFile[]
  }
  verify: SessionVerifyState
  checkpoints: {
    count: number
    latestLabel?: string
    items?: SessionCheckpointView[]
  }
  peers: {
    active: SessionPeerView[]
    conflicts: number
    conflictDetails?: SessionConflictDetail[]
  }
  toast?: MemoryToast
}

export type FailFixPair = {
  tool: string
  errorSummary: string
  editedPaths: string[]
}

export type SessionMemoryActivity = {
  editedPaths: Set<string>
  lastFailure?: { tool: string; errorSummary: string; editedAtFailure: number }
  failFixPairs: FailFixPair[]
  passedCommands: Set<string>
  recentAssistantTexts: string[]
  sessionModel?: ModelRefOption
  agentWroteSummary: boolean
  lastProcessedFingerprint: string
  inFlight: boolean
  lastImmuneFingerprint: string
  immuneInFlight: boolean
  lastVerify: SessionVerifyState
  lastCheckFingerprint: string
  lastKnownPeerConflicts: number
  sessionInFlight: boolean
  deliveredSteers: Set<string>
}

export type GenerateTextFn = (input: {
  prompt: string
  model?: Model.Ref
}) => Promise<{ text: string }>

export type SendSyntheticFn = (input: {
  sessionID: string
  text: string
  description?: string
  delivery?: "steer" | "queue"
  resume?: boolean
}) => Promise<unknown>

export function createSessionMemoryActivity(): SessionMemoryActivity {
  return {
    editedPaths: new Set(),
    failFixPairs: [],
    passedCommands: new Set(),
    recentAssistantTexts: [],
    agentWroteSummary: false,
    lastProcessedFingerprint: "",
    inFlight: false,
    lastImmuneFingerprint: "",
    immuneInFlight: false,
    lastVerify: { status: "idle", errorCount: 0 },
    lastCheckFingerprint: "",
    lastKnownPeerConflicts: 0,
    sessionInFlight: false,
    deliveredSteers: new Set(),
  }
}

/** Extract steers from Basalt JSON (`{ steers: [...] }`) or `[steer] ...` plain text lines. */
export function extractSteersFromContent(content: string): string[] {
  const trimmed = (content || "").trim()
  if (!trimmed) return []

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { steers?: unknown }
      if (parsed && Array.isArray(parsed.steers)) {
        return parsed.steers
          .map((s) => (typeof s === "string" ? s.trim() : ""))
          .filter(Boolean)
      }
    } catch {
      // Fall through to plain-text line scanning.
    }
  }

  const out: string[] = []
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith("[steer] ")) {
      const msg = line.slice("[steer] ".length).trim()
      if (msg) out.push(msg)
    }
  }
  return out
}

const MAX_SEEN_STEERS = 200

/**
 * Deliver Basalt steer messages into an OpenCode session via `ctx.session.synthetic`
 * (`delivery: "steer", resume: false`), deduplicating against `seenSteers`.
 */
export async function deliverSteersToSession(params: {
  sessionID: string
  steers: readonly string[]
  description?: string
  sendSynthetic?: SendSyntheticFn
  seenSteers?: Set<string>
}): Promise<number> {
  const { sessionID, steers, description, sendSynthetic, seenSteers } = params
  if (!sessionID || !sendSynthetic || steers.length === 0) return 0

  let delivered = 0
  for (const raw of steers) {
    const text = raw.trim()
    if (!text) continue
    if (seenSteers?.has(text)) continue
    try {
      await sendSynthetic({
        sessionID,
        text,
        description: description ?? "Basalt steer",
        delivery: "steer",
        resume: false,
      })
      if (seenSteers) {
        seenSteers.add(text)
        while (seenSteers.size > MAX_SEEN_STEERS) {
          const oldest = seenSteers.values().next().value
          if (oldest === undefined) break
          seenSteers.delete(oldest)
        }
      }
      delivered++
    } catch {
      // Non-fatal: session may have stopped or synthetic API unavailable.
    }
  }
  return delivered
}

/** Drain Basalt's steer queue via `get_steer_queue` and forward any steers to OpenCode. */
export async function drainAndDeliverSteerQueue(params: {
  mcpClient: Pick<ReturnType<typeof createMcpClient>, "callTool">
  sessionID: string
  sendSynthetic?: SendSyntheticFn
  seenSteers?: Set<string>
}): Promise<number> {
  const { mcpClient, sessionID, sendSynthetic, seenSteers } = params
  if (!sessionID || !sendSynthetic) return 0
  try {
    const res = await mcpClient.callTool("get_steer_queue", {})
    const steers = extractSteersFromContent(res.content)
    return await deliverSteersToSession({
      sessionID,
      steers,
      description: "Basalt steer queue",
      sendSynthetic,
      seenSteers,
    })
  } catch {
    return 0
  }
}

/**
 * Wrap an MCP client for background plugin calls so piggybacked `steers` returned by
 * Basalt's MCP layer are captured and forwarded to the active session instead of dropped.
 */
export function createSteerCapturingMcpClient(
  base: Pick<ReturnType<typeof createMcpClient>, "callTool">,
  onSteers: (steers: string[]) => void,
): Pick<ReturnType<typeof createMcpClient>, "callTool"> {
  return {
    callTool: async (name: string, args: unknown) => {
      const res = await base.callTool(name, args)
      if (name !== "get_steer_queue" && name !== "basalt_get_steer_queue") {
        const steers = extractSteersFromContent(res.content)
        if (steers.length > 0) {
          onSteers(steers)
        }
      }
      return res
    },
  }
}

function normalizePathSlashes(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").trim()
}

/** Extract workspace-relative edited file paths from direct or Code Mode tool calls. */
export function extractEditedPathsFromToolCall(toolName: string, input: unknown): string[] {
  const paths: string[] = []
  const pushPath = (v: unknown) => {
    if (typeof v === "string" && v.trim()) {
      paths.push(normalizePathSlashes(v))
    }
  }

  if (
    toolName === "write_file" ||
    toolName === "replace_file_content" ||
    toolName === "delete_file" ||
    toolName === "basalt_write_file" ||
    toolName === "basalt_replace_file_content" ||
    toolName === "basalt_delete_file"
  ) {
    if (input && typeof input === "object") {
      const obj = input as Record<string, unknown>
      pushPath(obj.path)
      pushPath(obj.file_path)
      pushPath(obj.target_file)
    }
    return [...new Set(paths)]
  }

  if (toolName === "execute") {
    const code =
      typeof input === "string"
        ? input
        : input && typeof input === "object"
          ? typeof (input as { code?: unknown }).code === "string"
            ? ((input as { code: string }).code)
            : JSON.stringify(input)
          : ""
    if (/tools\.basalt\.(write_file|replace_file_content|delete_file)/.test(code)) {
      const regex = /"(?:path|file_path|target_file)"\s*:\s*"([^"]+)"|(?:path|file_path|target_file)\s*:\s*['"]([^'"]+)['"]/g
      let match: RegExpExecArray | null
      while ((match = regex.exec(code)) !== null) {
        pushPath(match[1] ?? match[2])
      }
    }
  }

  return [...new Set(paths)]
}

/** Return records that are already stale or reference any file in `editedPaths`. */
export function findAffectedRecords(
  records: MemoryRecordView[],
  editedPaths: ReadonlySet<string>,
): MemoryRecordView[] {
  if (records.length === 0) return []
  return records.filter((rec) => {
    if (rec.status?.toLowerCase() === "stale") return true
    if (editedPaths.size === 0) return false
    const edgePaths = (rec.edges ?? [])
      .map((e) => (e.path ? normalizePathSlashes(e.path) : ""))
      .filter(Boolean)
    const invPaths = (rec.invalidation?.paths ?? []).map(normalizePathSlashes).filter(Boolean)
    return [...edgePaths, ...invPaths].some((p) => editedPaths.has(p))
  })
}

/** Strip optional markdown fences and parse a JSON array safely. */
export function parseJsonArrayFromText<T>(raw: string): T[] {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim()
  const start = trimmed.indexOf("[")
  const end = trimmed.lastIndexOf("]")
  if (start === -1 || end <= start) return []
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1))
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

/** Concise 1-line summary of a typed `MemoryRecordView` for TUI display. */
export function formatRecordHeadline(record: MemoryRecordView): string {
  const b = record.body ?? { kind: "unknown" }
  const raw =
    b.choice ??
    b.rule ??
    b.mitigation ??
    b.cause ??
    b.command ??
    b.summary ??
    b.name ??
    (Array.isArray(b.changed) && b.changed.length > 0
      ? `changed: ${b.changed.slice(0, 3).join(", ")}`
      : undefined) ??
    record.id
  return String(raw).replace(/\s+/g, " ").trim().slice(0, 88)
}

function recordPaths(record: MemoryRecordView): string[] {
  const out = new Set<string>()
  for (const e of record.edges ?? []) {
    if (e.path) out.add(normalizePathSlashes(e.path))
  }
  for (const p of record.invalidation?.paths ?? []) {
    out.add(normalizePathSlashes(p))
  }
  return [...out]
}

function recordSymbols(record: MemoryRecordView): string[] {
  const out = new Set<string>()
  for (const e of record.edges ?? []) {
    if (e.target === "symbol" && e.name && e.name.trim()) {
      out.add(e.name.trim())
    }
  }
  for (const s of record.invalidation?.symbols ?? []) {
    if (typeof s === "string" && s.trim()) {
      out.add(s.trim())
    }
  }
  return [...out]
}

function recordTags(record: MemoryRecordView): string[] {
  const out = new Set<string>()
  for (const t of record.tags ?? []) {
    if (typeof t === "string" && t.trim()) out.add(t.trim())
  }
  for (const t of record.body?.tags ?? []) {
    if (typeof t === "string" && t.trim()) out.add(t.trim())
  }
  return [...out]
}

/** Format a typed `MemoryRecordView` body into inspectable multi-line text capped at 2000 chars. */
export function formatRecordBody(record: MemoryRecordView): string | undefined {
  const b = record.body as Record<string, unknown> | undefined
  if (!b || typeof b !== "object") return undefined

  const orderedKeys = [
    "summary",
    "choice",
    "rationale",
    "alternatives",
    "rejected",
    "rule",
    "cause",
    "consequence",
    "mitigation",
    "command",
    "exit_code",
    "changed",
    "passed",
    "failed",
    "owner",
    "name",
  ]
  const seen = new Set<string>(["kind", "tags"])
  const lines: string[] = []

  const pushEntry = (key: string, val: unknown) => {
    if (val === undefined || val === null) return
    if (Array.isArray(val)) {
      const items = val
        .map((item) => (typeof item === "string" ? item.trim() : JSON.stringify(item)))
        .filter(Boolean)
      if (items.length > 0) {
        lines.push(`${key}: ${items.join(", ")}`)
      }
      return
    }
    if (typeof val === "string") {
      const clean = val.trim()
      if (clean) lines.push(`${key}: ${clean}`)
      return
    }
    if (typeof val === "number" || typeof val === "boolean") {
      lines.push(`${key}: ${String(val)}`)
      return
    }
    if (typeof val === "object") {
      lines.push(`${key}: ${JSON.stringify(val)}`)
    }
  }

  for (const key of orderedKeys) {
    seen.add(key)
    pushEntry(key, b[key])
  }
  for (const [key, val] of Object.entries(b)) {
    if (seen.has(key)) continue
    pushEntry(key, val)
  }

  if (lines.length === 0) return undefined
  const joined = lines.join("\n")
  return joined.length > 2000 ? `${joined.slice(0, 1997)}...` : joined
}

export function buildMemorySnapshot(
  records: MemoryRecordView[],
  toast?: MemoryToast,
): MemoryStateSnapshot {
  const stale = records.filter((r) => r.status?.toLowerCase() === "stale").length
  const pending = records.filter((r) => r.status?.toLowerCase() === "candidate").length
  return {
    updatedAt: Date.now(),
    records: records.slice(0, 30).map((r) => {
      const body = formatRecordBody(r)
      const tags = recordTags(r)
      const symbols = recordSymbols(r)
      const updatedAt = r.updatedAt ?? r.updated_at
      return {
        id: r.id,
        kind: r.body?.kind ?? "unknown",
        status: r.status ?? "active",
        headline: formatRecordHeadline(r),
        importance: typeof r.importance === "number" ? r.importance : 0.5,
        paths: recordPaths(r),
        ...(body ? { body } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        ...(typeof r.confidence === "number" ? { confidence: r.confidence } : {}),
        ...(symbols.length > 0 ? { symbols } : {}),
      }
    }),
    stats: {
      total: records.length,
      stale,
      pending,
    },
    ...(toast ? { toast } : {}),
  }
}

function writeJsonSnapshot(targetPath: string, payload: unknown): void {
  try {
    writeFileSync(targetPath, JSON.stringify(payload, null, 2), "utf8")
  } catch {
    // Non-fatal: TUI snapshot is best-effort.
  }
}

export function defaultMemoryStatePath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "memory-state.json")
}

export function writeMemoryStateSnapshot(
  snapshot: MemoryStateSnapshot,
  targetPath: string = defaultMemoryStatePath(),
): void {
  writeJsonSnapshot(targetPath, snapshot)
}

export function defaultImmuneStatePath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "immune-state.json")
}

export function writeImmuneStateSnapshot(
  snapshot: ImmuneStateSnapshot,
  targetPath: string = defaultImmuneStatePath(),
): void {
  writeJsonSnapshot(targetPath, snapshot)
}

export function defaultSessionStatePath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "session-state.json")
}

export function writeSessionStateSnapshot(
  snapshot: SessionStateSnapshot,
  targetPath: string = defaultSessionStatePath(),
): void {
  writeJsonSnapshot(targetPath, snapshot)
}

function parseToolJson<T>(res: { content: string }): T | undefined {
  try {
    return JSON.parse(res.content) as T
  } catch {
    return undefined
  }
}

async function fetchMemoryRecords(
  mcpClient: Pick<ReturnType<typeof createMcpClient>, "callTool">,
): Promise<MemoryRecordView[]> {
  try {
    const res = await mcpClient.callTool("memory_list", { limit: 30 })
    const parsed = parseToolJson<{ records?: MemoryRecordView[] }>(res)
    return Array.isArray(parsed?.records) ? parsed.records : []
  } catch {
    return []
  }
}

function extractRecentAssistantTexts(messages: AnyMessage[]): string[] {
  const texts: string[] = []
  for (let i = messages.length - 1; i >= 0 && texts.length < 4; i--) {
    const m = messages[i]
    if (m?.role !== "assistant") continue
    for (const part of partsOf(m)) {
      if (part.type === "text" && part.text && part.text.trim()) {
        texts.unshift(part.text.trim().slice(0, 600))
        break
      }
    }
  }
  return texts
}

type RefreshVerdict = {
  id: string
  verdict: "still_valid" | "update" | "obsolete"
  body?: Record<string, unknown>
}

type ExtractedCandidate = {
  kind: "gotcha" | "decision" | "convention" | "build_cmd"
  body: Record<string, unknown>
  importance?: number
  paths?: string[]
}

const NON_CHAT_MODEL_RE =
  /embed|whisper|tts|dall-e|imagen|moderation|rerank|realtime|audio|transcribe|video/i
const FAST_MODEL_RE = /mini|flash|haiku|nano|lite|fast|small/i

function positiveInputCost(model: ModelCandidate): number | undefined {
  const value = model.cost?.[0]?.input
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * Pick which model performs off-turn memory calls:
 *   1. Explicit `configured` override (`memoryModel` / `BASALT_MEMORY_MODEL`)
 *   2. Cheapest or fast active chat model from the same provider as `sessionModel`
 *      (never more expensive than `sessionModel` when cost metadata exists)
 *   3. `sessionModel` itself (guaranteed same provider and authenticated)
 */
export function resolveMemoryModel(
  configured: ModelRefOption | undefined,
  sessionModel: ModelRefOption | undefined,
  availableModels?: readonly ModelCandidate[],
): ModelRefOption | undefined {
  if (configured) return configured
  if (!sessionModel) return undefined

  const candidates = (availableModels ?? []).filter(
    (m) =>
      m.providerID === sessionModel.providerID &&
      m.enabled !== false &&
      (m.status === undefined || m.status === "active") &&
      !NON_CHAT_MODEL_RE.test(m.id),
  )

  if (candidates.length > 0) {
    const currentEntry = candidates.find((m) => m.id === sessionModel.id)
    const sessionCost = currentEntry ? positiveInputCost(currentEntry) : undefined

    const priced = candidates
      .map((model) => ({ model, cost: positiveInputCost(model) }))
      .filter((entry): entry is { model: ModelCandidate; cost: number } => entry.cost !== undefined)
      .sort((a, b) => {
        if (a.cost !== b.cost) return a.cost - b.cost
        const aFast = FAST_MODEL_RE.test(a.model.id) ? 0 : 1
        const bFast = FAST_MODEL_RE.test(b.model.id) ? 0 : 1
        return aFast - bFast
      })

    if (priced.length > 0) {
      const best = priced[0]
      if (sessionCost === undefined || best.cost <= sessionCost) {
        return { providerID: best.model.providerID, id: best.model.id }
      }
    } else {
      const fast = candidates.find((m) => FAST_MODEL_RE.test(m.id))
      if (fast) {
        return { providerID: fast.providerID, id: fast.id }
      }
    }
  }

  return sessionModel
}

/**
 * Off-turn automatic memory maintenance:
 *   1. Refreshes stale or touched-file records (`still_valid` / `update`).
 *   2. Captures high-signal `gotcha` / `decision` / `convention` candidates
 *      (with `memory_search` deduplication).
 *   3. Stages a deterministic `run_summary` when edits occurred without one.
 *   4. Runs `memory_consolidate` if anything changed, and writes `memory-state.json`
 *      for the OpenCode TUI sidebar + toast.
 */
export async function runAutoMemoryPass(params: {
  mcpClient: Pick<ReturnType<typeof createMcpClient>, "callTool">
  activity: SessionMemoryActivity
  options: Pick<ResolvedOptions, "autoMemory" | "memoryLlmExtract" | "memoryModel">
  generateText?: GenerateTextFn
  listModels?: () => Promise<readonly ModelCandidate[]>
  statePath?: string
}): Promise<{ refreshed: number; added: number; snapshot: MemoryStateSnapshot }> {
  const { mcpClient, activity, options, generateText, listModels, statePath } = params
  if (!options.autoMemory) {
    const records = await fetchMemoryRecords(mcpClient)
    const snapshot = buildMemorySnapshot(records)
    writeMemoryStateSnapshot(snapshot, statePath)
    return { refreshed: 0, added: 0, snapshot }
  }

  const editedList = [...activity.editedPaths]
  const records = await fetchMemoryRecords(mcpClient)
  const affected = findAffectedRecords(records, activity.editedPaths).slice(0, 6)

  let diffSnippet = ""
  if (editedList.length > 0) {
    try {
      const diffRes = await mcpClient.callTool("session_diff", {})
      diffSnippet = diffRes.content.slice(0, 2500)
    } catch {
      diffSnippet = `Edited files: ${editedList.join(", ")}`
    }
  }

  let refreshed = 0
  let added = 0
  let availableModels: readonly ModelCandidate[] | undefined
  if (options.memoryLlmExtract && generateText && !options.memoryModel && activity.sessionModel && listModels) {
    try {
      availableModels = await listModels()
    } catch {
      availableModels = undefined
    }
  }
  const modelRef = resolveMemoryModel(
    options.memoryModel,
    activity.sessionModel,
    availableModels,
  ) as Model.Ref | undefined

  // ---- A. Staleness refresh ------------------------------------------------
  if (options.memoryLlmExtract && generateText && affected.length > 0 && editedList.length > 0) {
    try {
      const prompt = [
        "You maintain workspace memory records after code edits.",
        "Given the edited files, diff summary, and potentially affected memory records,",
        'classify each record as "still_valid", "update" (with updated typed `body`), or "obsolete".',
        'Return ONLY a JSON array: [{"id":"...","verdict":"still_valid|update|obsolete","body":{...}}].',
        "",
        `Edited files: ${editedList.join(", ")}`,
        diffSnippet ? `Diff:\n${diffSnippet}` : "",
        `Records:\n${JSON.stringify(
          affected.map((r) => ({ id: r.id, status: r.status, body: r.body, edges: r.edges })),
        )}`,
      ]
        .filter(Boolean)
        .join("\n")

      const out = await generateText({ prompt, ...(modelRef ? { model: modelRef } : {}) })
      const verdicts = parseJsonArrayFromText<RefreshVerdict>(out.text)
      for (const v of verdicts) {
        const orig = affected.find((r) => r.id === v.id)
        if (!orig) continue
        if (v.verdict === "still_valid") {
          await mcpClient.callTool("memory_write", {
            id: orig.id,
            kind: orig.body.kind,
            body: orig.body,
            ...(typeof orig.importance === "number" ? { importance: orig.importance } : {}),
            ...(orig.edges ? { edges: orig.edges } : {}),
            ...(orig.invalidation ? { invalidation: orig.invalidation } : {}),
          })
          refreshed++
        } else if (v.verdict === "update" && v.body && typeof v.body === "object") {
          await mcpClient.callTool("memory_write", {
            id: orig.id,
            kind: orig.body.kind,
            body: { ...orig.body, ...v.body, kind: orig.body.kind },
            ...(typeof orig.importance === "number" ? { importance: orig.importance } : {}),
            ...(orig.edges ? { edges: orig.edges } : {}),
            ...(orig.invalidation ? { invalidation: orig.invalidation } : {}),
          })
          refreshed++
        }
      }
    } catch {
      // Non-fatal: keep session idle clean.
    }
  }

  // ---- B. High-signal candidate capture (with dedup) -----------------------
  if (
    options.memoryLlmExtract &&
    generateText &&
    (activity.failFixPairs.length > 0 ||
      (editedList.length > 0 && activity.recentAssistantTexts.length > 0))
  ) {
    try {
      const prompt = [
        "Extract ONLY high-signal, durable workspace memory candidates from this work.",
        "Return [] for routine edits, typos, or trivial syntax fixes.",
        "Allowed kinds and typed `body` fields:",
        '- "gotcha": { cause, consequence, mitigation }',
        '- "decision": { choice, rejected, rationale }',
        '- "convention": { rule }',
        '- "build_cmd": { command, exit_code }',
        'Return ONLY a JSON array (max 3 items): [{"kind":"...","body":{...},"importance":0.8,"paths":["..."]}].',
        "",
        editedList.length > 0 ? `Edited files: ${editedList.join(", ")}` : "",
        activity.failFixPairs.length > 0
          ? `Failure->Fix events:\n${JSON.stringify(activity.failFixPairs.slice(-3))}`
          : "",
        activity.recentAssistantTexts.length > 0
          ? `Recent reasoning:\n${activity.recentAssistantTexts.join("\n---\n")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n")

      const out = await generateText({ prompt, ...(modelRef ? { model: modelRef } : {}) })
      const candidates = parseJsonArrayFromText<ExtractedCandidate>(out.text).slice(0, 3)

      for (const cand of candidates) {
        if (!cand?.kind || !cand?.body || typeof cand.body !== "object") continue
        const targetPaths = (Array.isArray(cand.paths) && cand.paths.length > 0
          ? cand.paths
          : editedList
        )
          .map(normalizePathSlashes)
          .filter(Boolean)
          .slice(0, 8)
        const queryText = formatRecordHeadline({
          id: "",
          status: "candidate",
          body: { kind: cand.kind, ...(cand.body as Record<string, unknown>) } as MemoryRecordBody,
        })

        let existingId: string | undefined
        try {
          const searchRes = await mcpClient.callTool("memory_search", {
            query: queryText,
            kind: cand.kind,
            limit: 2,
            force: true,
          })
          const parsedSearch = parseToolJson<{ results?: MemoryRecordView[] }>(searchRes)
          const first = parsedSearch?.results?.[0]
          if (
            first &&
            formatRecordHeadline(first).toLowerCase() === queryText.toLowerCase()
          ) {
            existingId = first.id
          }
        } catch {
          // Dedup search failed; proceed with new candidate write.
        }

        await mcpClient.callTool("memory_write", {
          ...(existingId ? { id: existingId } : {}),
          kind: cand.kind,
          body: { ...cand.body, kind: cand.kind },
          importance:
            typeof cand.importance === "number"
              ? Math.max(0.1, Math.min(1.0, cand.importance))
              : 0.75,
          edges: targetPaths.map((p) => ({ target: "file", path: p })),
          ...(targetPaths.length > 0 ? { invalidation: { paths: targetPaths } } : {}),
        })
        added++
      }
    } catch {
      // Non-fatal.
    }
  }

  // ---- C. Deterministic run_summary fallback -------------------------------
  if (editedList.length > 0 && !activity.agentWroteSummary) {
    try {
      await mcpClient.callTool("memory_write", {
        kind: "run_summary",
        body: {
          kind: "run_summary",
          changed: editedList.slice(0, 20),
          passed: [...activity.passedCommands].slice(0, 5),
        },
        importance: 0.4,
        edges: editedList.slice(0, 10).map((p) => ({ target: "file", path: p })),
        invalidation: { paths: editedList.slice(0, 10) },
      })
      activity.agentWroteSummary = true
      added++
    } catch {
      // Non-fatal.
    }
  }

  // ---- D. Consolidate & persist TUI snapshot -------------------------------
  if (refreshed > 0 || added > 0) {
    try {
      await mcpClient.callTool("memory_consolidate", { scope: "all" })
    } catch {
      // Non-fatal.
    }
  }

  const updatedRecords = await fetchMemoryRecords(mcpClient)
  const parts: string[] = []
  if (added > 0) parts.push(`${added} added`)
  if (refreshed > 0) parts.push(`${refreshed} refreshed`)
  const toast: MemoryToast | undefined =
    parts.length > 0
      ? {
          title: "Basalt Memory",
          message: `${parts.join(", ")} (${updatedRecords.length} total)`,
          variant: "success",
        }
      : undefined

  const snapshot = buildMemorySnapshot(updatedRecords, toast)
  writeMemoryStateSnapshot(snapshot, statePath)
  return { refreshed, added, snapshot }
}

/**
 * Pick which model performs off-turn Tier 2 immune calls:
 * explicit `immuneModel` / `BASALT_IMMUNE_MODEL` override, or the active
 * `sessionModel` itself (same provider, full reasoning strength).
 */
export function resolveImmuneModel(
  configured: ModelRefOption | undefined,
  sessionModel: ModelRefOption | undefined,
): ModelRefOption | undefined {
  return configured ?? sessionModel
}

type RawImmuneFinding = {
  severity?: unknown
  filePath?: unknown
  file_path?: unknown
  symbol?: unknown
  summary?: unknown
  counterexample?: unknown
  id?: unknown
}

function normalizeSeverity(value: unknown): "high" | "medium" | "low" {
  const s = typeof value === "string" ? value.trim().toLowerCase() : ""
  if (s === "high" || s === "medium" || s === "low") return s
  return "medium"
}

export function buildImmuneSnapshot(
  findings: ImmuneFindingView[],
  opts: { enabled: boolean; status: "idle" | "clean" | "findings"; toast?: MemoryToast },
): ImmuneStateSnapshot {
  let high = 0
  let medium = 0
  let low = 0
  for (const f of findings) {
    if (f.severity === "high") high++
    else if (f.severity === "low") low++
    else medium++
  }
  const now = Date.now()
  const summary =
    opts.status === "clean"
      ? "Clean — no concrete defects found"
      : findings.length > 0
        ? `${findings.length} finding${findings.length === 1 ? "" : "s"} (${high} high, ${medium} med, ${low} low)`
        : "Idle"
  return {
    updatedAt: now,
    checkedAt: now,
    enabled: opts.enabled,
    status: opts.status,
    summary,
    findings: findings.slice(0, 20),
    stats: {
      total: findings.length,
      high,
      medium,
      low,
    },
    ...(opts.toast ? { toast: opts.toast } : {}),
  }
}

/**
 * Off-turn Tier 2 adversarial Immune Peer:
 *   1. Inspects `session_diff`, high-signal workspace memories, and any deterministic
 *      findings already reported by `get_verifier_report`.
 *   2. Calls `generateText` with a strict red-team prompt seeking ONLY concrete
 *      bugs/regressions with a failing counterexample scenario.
 *   3. Optionally steers the active peer via `basalt_steer_peer` on `high` findings
 *      when `immuneAction === "steer"`.
 *   4. Writes `immune-state.json` for the OpenCode TUI sidebar + toast.
 */
export async function runImmunePeerPass(params: {
  mcpClient: Pick<ReturnType<typeof createMcpClient>, "callTool">
  activity: SessionMemoryActivity
  options: Pick<ResolvedOptions, "immunePeer" | "immuneModel" | "immuneAction">
  generateText?: GenerateTextFn
  sessionID?: string
  sendSynthetic?: SendSyntheticFn
  statePath?: string
}): Promise<{ findings: ImmuneFindingView[]; snapshot: ImmuneStateSnapshot }> {
  const { mcpClient, activity, options, generateText, sessionID, sendSynthetic, statePath } = params
  if (!options.immunePeer) {
    return {
      findings: [],
      snapshot: buildImmuneSnapshot([], { enabled: false, status: "idle" }),
    }
  }

  const editedList = [...activity.editedPaths]
  let diffSnippet = ""
  try {
    const diffRes = await mcpClient.callTool("session_diff", {})
    diffSnippet = diffRes.content.slice(0, 6000)
  } catch {
    diffSnippet = editedList.length > 0 ? `Edited files: ${editedList.join(", ")}` : ""
  }

  if (editedList.length === 0 && !diffSnippet.trim()) {
    const cleanSnapshot = buildImmuneSnapshot([], { enabled: true, status: "clean" })
    writeImmuneStateSnapshot(cleanSnapshot, statePath)
    return { findings: [], snapshot: cleanSnapshot }
  }

  // Best-effort workspace invariant context (gotchas/decisions/conventions)
  const invariantLines: string[] = []
  try {
    const memRes = await mcpClient.callTool("memory_list", { limit: 12 })
    const parsedMem = parseToolJson<{ records?: MemoryRecordView[] }>(memRes)
    for (const rec of parsedMem?.records ?? []) {
      const kind = rec.body?.kind
      if (kind === "gotcha" || kind === "decision" || kind === "convention") {
        invariantLines.push(`- [${kind}] ${formatRecordHeadline(rec)}`)
      }
    }
  } catch {
    // Non-fatal.
  }

  // Best-effort deterministic immune findings from get_verifier_report
  const combined: ImmuneFindingView[] = []
  const seenKeys = new Set<string>()
  const pushFinding = (finding: ImmuneFindingView) => {
    const fp = normalizePathSlashes(finding.filePath || editedList[0] || "workspace")
    const summary = finding.summary.replace(/\s+/g, " ").trim().slice(0, 180)
    if (!summary) return
    const key = `${fp.toLowerCase()}::${summary.toLowerCase()}`
    if (seenKeys.has(key)) return
    seenKeys.add(key)
    combined.push({ ...finding, filePath: fp, summary })
  }

  try {
    const reportRes = await mcpClient.callTool("get_verifier_report", {})
    const report = parseToolJson<{
      immune_findings?: RawImmuneFinding[]
      findings?: RawImmuneFinding[]
    }>(reportRes)
    const detList = Array.isArray(report?.immune_findings)
      ? report.immune_findings
      : Array.isArray(report?.findings)
        ? report.findings
        : []
    detList.forEach((item, idx) => {
      const summary = typeof item?.summary === "string" ? item.summary : ""
      if (!summary) return
      pushFinding({
        id: typeof item?.id === "string" && item.id ? item.id : `immune-det-${idx + 1}`,
        severity: "high",
        filePath:
          typeof item?.file_path === "string"
            ? item.file_path
            : typeof item?.filePath === "string"
              ? item.filePath
              : "workspace",
        ...(typeof item?.symbol === "string" && item.symbol.trim() ? { symbol: item.symbol.trim() } : {}),
        summary,
        ...(typeof item?.counterexample === "string" && item.counterexample.trim()
          ? { counterexample: item.counterexample.trim().slice(0, 240) }
          : {}),
        source: "deterministic",
      })
    })
  } catch {
    // Non-fatal: report may not be available yet.
  }

  const modelRef = resolveImmuneModel(options.immuneModel, activity.sessionModel) as Model.Ref | undefined
  if (generateText) {
    try {
      const prompt = [
        "You are an adversarial red-team code reviewer (Basalt Tier 2 Immune Peer).",
        "Examine ONLY the edited code and workspace invariants below for CONCRETE defects:",
        "- Silent logic/invariant bugs, off-by-one/inverted conditions, broken cross-file contracts",
        "- Unhandled error paths, race conditions, security/auth/injection vulnerabilities",
        "Rules:",
        "- Require a specific, concrete failing input or scenario (`counterexample`) for every finding.",
        "- Do NOT report style nits, naming preferences, missing comments, or speculative refactors.",
        "- Return `[]` if the changes look clean.",
        'Return ONLY a JSON array (max 5 items): [{"severity":"high|medium|low","filePath":"...","symbol":"...","summary":"...","counterexample":"..."}].',
        "",
        editedList.length > 0 ? `Edited files: ${editedList.join(", ")}` : "",
        invariantLines.length > 0 ? `Workspace invariants:\n${invariantLines.slice(0, 8).join("\n")}` : "",
        diffSnippet ? `Session diff:\n${diffSnippet}` : "",
      ]
        .filter(Boolean)
        .join("\n")

      const out = await generateText({ prompt, ...(modelRef ? { model: modelRef } : {}) })
      const rawFindings = parseJsonArrayFromText<RawImmuneFinding>(out.text).slice(0, 5)
      rawFindings.forEach((raw, idx) => {
        const summary = typeof raw?.summary === "string" ? raw.summary : ""
        if (!summary.trim()) return
        const filePath =
          typeof raw?.filePath === "string" && raw.filePath.trim()
            ? raw.filePath
            : typeof raw?.file_path === "string" && raw.file_path.trim()
              ? raw.file_path
              : editedList[0] ?? "workspace"
        pushFinding({
          id: `immune-rt-${idx + 1}`,
          severity: normalizeSeverity(raw?.severity),
          filePath,
          ...(typeof raw?.symbol === "string" && raw.symbol.trim()
            ? { symbol: raw.symbol.trim().slice(0, 80) }
            : {}),
          summary,
          ...(typeof raw?.counterexample === "string" && raw.counterexample.trim()
            ? { counterexample: raw.counterexample.trim().slice(0, 500) }
            : {}),
          source: "red_team",
        })
      })
    } catch {
      // Non-fatal: keep idle clean.
    }
  }

  const highFindings = combined.filter((f) => f.severity === "high")
  if (options.immuneAction === "steer" && highFindings.length > 0) {
    const steerLines = highFindings
      .slice(0, 3)
      .map(
        (f) =>
          `- [${f.filePath}${f.symbol ? `::${f.symbol}` : ""}] ${f.summary}` +
          (f.counterexample ? ` (counterexample: ${f.counterexample})` : ""),
      )
    const steerMessage = `[Basalt Immune] High-severity finding(s) detected:\n${steerLines.join("\n")}`
    if (sessionID && sendSynthetic) {
      await deliverSteersToSession({
        sessionID,
        steers: [steerMessage],
        description: "Basalt Immune peer",
        sendSynthetic,
        seenSteers: activity.deliveredSteers,
      })
    }
    try {
      await mcpClient.callTool("basalt_steer_peer", {
        message: steerMessage,
      })
    } catch {
      // Non-fatal: steer tool may not be available in all sessions.
    }
  }

  const toast: MemoryToast =
    combined.length > 0
      ? {
          title: "Basalt Immune",
          message:
            `${combined.length} finding${combined.length === 1 ? "" : "s"}` +
            (highFindings.length > 0 ? ` (${highFindings.length} high)` : "") +
            `: ${combined[0].summary.slice(0, 72)}`,
          variant: highFindings.length > 0 ? "error" : "warning",
        }
      : {
          title: "Basalt Immune",
          message: "Clean — no concrete defects found",
          variant: "success",
        }

  const snapshot = buildImmuneSnapshot(combined, {
    enabled: true,
    status: combined.length > 0 ? "findings" : "clean",
    toast,
  })
  writeImmuneStateSnapshot(snapshot, statePath)
  return { findings: combined, snapshot }
}

function formatDiagnosticLine(item: unknown): string {
  if (typeof item === "string") {
    return item.replace(/\s+/g, " ").trim().slice(0, 160)
  }
  if (item && typeof item === "object") {
    const obj = item as {
      file?: unknown
      path?: unknown
      line?: unknown
      message?: unknown
      summary?: unknown
      error?: unknown
    }
    const loc =
      typeof obj.file === "string"
        ? obj.file
        : typeof obj.path === "string"
          ? obj.path
          : ""
    const linePart = typeof obj.line === "number" ? `:${obj.line}` : ""
    const msg =
      (typeof obj.message === "string" && obj.message) ||
      (typeof obj.summary === "string" && obj.summary) ||
      (typeof obj.error === "string" && obj.error) ||
      ""
    if (loc && msg) {
      return `${loc}${linePart}: ${msg}`.replace(/\s+/g, " ").trim().slice(0, 160)
    }
    if (msg) {
      return msg.replace(/\s+/g, " ").trim().slice(0, 160)
    }
  }
  return JSON.stringify(item).replace(/\s+/g, " ").trim().slice(0, 160)
}

/** Parse JSON or text output from Basalt `check` / `verify` into a compact verify status. */
export function parseCheckResult(
  tool: string,
  content: string,
  isError?: boolean,
): SessionVerifyState {
  const trimmed = (content || "").trim()
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as {
        passed?: unknown
        status?: unknown
        error_count?: unknown
        errorCount?: unknown
        diagnostics?: unknown
        errors?: unknown
        error?: unknown
        summary?: unknown
        message?: unknown
      }
      if (parsed && typeof parsed === "object") {
        const rawDiagItems = Array.isArray(parsed.diagnostics)
          ? parsed.diagnostics
          : Array.isArray(parsed.errors)
            ? parsed.errors
            : []
        const diagCount = rawDiagItems.length
        const explicitCount =
          typeof parsed.error_count === "number"
            ? parsed.error_count
            : typeof parsed.errorCount === "number"
              ? parsed.errorCount
              : undefined
        const statusLower = typeof parsed.status === "string" ? parsed.status.toLowerCase() : ""
        const failed =
          Boolean(isError) ||
          parsed.passed === false ||
          statusLower === "error" ||
          statusLower === "failed" ||
          statusLower === "fail" ||
          (explicitCount !== undefined && explicitCount > 0) ||
          diagCount > 0
        const errorCount = explicitCount ?? (diagCount > 0 ? diagCount : failed ? 1 : 0)
        const rawSummary =
          (typeof parsed.error === "string" && parsed.error) ||
          (typeof parsed.summary === "string" && parsed.summary) ||
          (typeof parsed.message === "string" && parsed.message) ||
          (rawDiagItems[0]
            ? typeof rawDiagItems[0] === "string"
              ? rawDiagItems[0]
              : JSON.stringify(rawDiagItems[0])
            : "")
        const summary = rawSummary
          ? String(rawSummary).replace(/\s+/g, " ").trim().slice(0, 120)
          : undefined
        const errorLineSet = new Set<string>()
        for (const item of rawDiagItems) {
          const line = formatDiagnosticLine(item)
          if (line) errorLineSet.add(line)
          if (errorLineSet.size >= 12) break
        }
        if (errorLineSet.size === 0 && failed && rawSummary) {
          for (const part of String(rawSummary).split(/\r?\n/)) {
            const clean = part.replace(/\s+/g, " ").trim().slice(0, 160)
            if (clean) errorLineSet.add(clean)
            if (errorLineSet.size >= 12) break
          }
        }
        const errorLines = [...errorLineSet]
        return {
          status: failed ? "failed" : "passed",
          tool,
          errorCount,
          ...(summary ? { summary } : {}),
          ...(errorLines.length > 0 ? { errorLines } : {}),
        }
      }
    } catch {
      // Plain text fallback below.
    }
  }

  const failed = Boolean(isError) || /\b(error|failed)\b/i.test(trimmed)
  const summary = trimmed ? trimmed.replace(/\s+/g, " ").trim().slice(0, 120) : undefined
  const errorLines = failed && trimmed
    ? [...new Set(trimmed.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim().slice(0, 160)).filter(Boolean))].slice(0, 12)
    : []
  return {
    status: failed ? "failed" : "passed",
    tool,
    errorCount: failed ? 1 : 0,
    ...(summary ? { summary } : {}),
    ...(errorLines.length > 0 ? { errorLines } : {}),
  }
}

const INACTIVE_SESSION_STATUSES = new Set([
  "stopped",
  "completed",
  "failed",
  "cancelled",
  "canceled",
])

function buildEmptySessionSnapshot(verify: SessionVerifyState): SessionStateSnapshot {
  return {
    updatedAt: Date.now(),
    staged: { count: 0, additions: 0, deletions: 0, conflicts: 0, files: [] },
    verify,
    checkpoints: { count: 0 },
    peers: { active: [], conflicts: 0 },
  }
}

/**
 * Refresh `session-state.json` for the OpenCode TUI sidebar:
 *   - Optionally runs zero-token `check` on idle when `autoCheckOnIdle` is true.
 *   - Queries `session_diff`, `basalt_checkpoint_list`, `list_sessions`, and (if peers
 *     are active) `peer_conflict_radar`.
 *   - Emits toasts when off-turn `check` transitions or peer file conflicts appear.
 */
export async function refreshSessionDashboard(params: {
  mcpClient: Pick<ReturnType<typeof createMcpClient>, "callTool">
  activity: SessionMemoryActivity
  options: Pick<ResolvedOptions, "sessionDashboard" | "autoCheckOnIdle" | "autoCheckAction">
  runCheck?: boolean
  sessionID?: string
  sendSynthetic?: SendSyntheticFn
  statePath?: string
}): Promise<SessionStateSnapshot> {
  const { mcpClient, activity, options, runCheck, sessionID, sendSynthetic, statePath } = params
  if (!options.sessionDashboard) {
    return buildEmptySessionSnapshot(activity.lastVerify)
  }

  let toast: MemoryToast | undefined

  if (runCheck && options.autoCheckOnIdle && activity.editedPaths.size > 0) {
    const checkFingerprint =
      JSON.stringify([...activity.editedPaths].sort()) + ":" + activity.failFixPairs.length
    if (checkFingerprint !== activity.lastCheckFingerprint) {
      const prevStatus = activity.lastVerify.status
      const steerIdleCheckFailure = async (parsed: SessionVerifyState) => {
        if (options.autoCheckAction === "steer" && sessionID && sendSynthetic) {
          const msg = `[Basalt Check] Idle check failed (${parsed.errorCount || 1} error(s)): ${parsed.summary ?? "check failed"}`
          await deliverSteersToSession({
            sessionID,
            steers: [msg],
            description: "Basalt idle check",
            sendSynthetic,
            seenSteers: activity.deliveredSteers,
          })
        }
      }
      try {
        const res = await mcpClient.callTool("check", {})
        const parsed = parseCheckResult(
          "check",
          res.content,
          (res as { isError?: boolean }).isError,
        )
        activity.lastVerify = parsed
        activity.lastCheckFingerprint = checkFingerprint
        if (parsed.status === "failed") {
          toast = {
            title: "Basalt Check",
            message:
              parsed.summary ??
              `${parsed.errorCount || 1} check error${parsed.errorCount === 1 ? "" : "s"} detected`,
            variant: "warning",
          }
          await steerIdleCheckFailure(parsed)
        } else if (prevStatus === "failed") {
          toast = {
            title: "Basalt Check",
            message: "Check passed cleanly",
            variant: "success",
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (
          msg &&
          !msg.includes("Basalt MCP HTTP") &&
          !/not found|unknown tool/i.test(msg)
        ) {
          const parsed = parseCheckResult("check", msg, true)
          activity.lastVerify = parsed
          activity.lastCheckFingerprint = checkFingerprint
          toast = {
            title: "Basalt Check",
            message: parsed.summary ?? "Check failed",
            variant: "warning",
          }
          await steerIdleCheckFailure(parsed)
        }
      }
    }
  }

  const [diffRes, ckptRes, sessionsRes] = await Promise.allSettled([
    mcpClient.callTool("session_diff", {}),
    mcpClient.callTool("basalt_checkpoint_list", {}),
    mcpClient.callTool("list_sessions", {}),
  ])

  let staged: SessionStateSnapshot["staged"] = {
    count: 0,
    additions: 0,
    deletions: 0,
    conflicts: 0,
    files: [],
  }
  if (diffRes.status === "fulfilled") {
    const parsed = parseToolJson<{
      changed_files?: Array<{
        path?: unknown
        kind?: unknown
        additions?: unknown
        deletions?: unknown
        conflict?: unknown
      }>
      additions?: unknown
      deletions?: unknown
      conflicts?: unknown
    }>(diffRes.value)
    if (parsed && Array.isArray(parsed.changed_files)) {
      const files: SessionStagedFile[] = parsed.changed_files
        .filter((f) => typeof f?.path === "string" && f.path.trim().length > 0)
        .map((f) => {
          const kindRaw = typeof f.kind === "string" ? f.kind.toLowerCase() : "modified"
          const kind: SessionStagedFile["kind"] =
            kindRaw === "created" ? "created" : kindRaw === "deleted" ? "deleted" : "modified"
          return {
            path: normalizePathSlashes(String(f.path)),
            kind,
            additions: typeof f.additions === "number" ? f.additions : 0,
            deletions: typeof f.deletions === "number" ? f.deletions : 0,
            conflict: Boolean(f.conflict),
          }
        })
      const conflictCount = Array.isArray(parsed.conflicts)
        ? parsed.conflicts.length
        : files.filter((f) => f.conflict).length
      staged = {
        count: files.length,
        additions:
          typeof parsed.additions === "number"
            ? parsed.additions
            : files.reduce((sum, f) => sum + f.additions, 0),
        deletions:
          typeof parsed.deletions === "number"
            ? parsed.deletions
            : files.reduce((sum, f) => sum + f.deletions, 0),
        conflicts: conflictCount,
        files: files.slice(0, 30),
      }
    }
  }

  let checkpoints: SessionStateSnapshot["checkpoints"] = { count: 0 }
  if (ckptRes.status === "fulfilled") {
    const raw = parseToolJson<
      | Array<{ label?: unknown; id?: unknown; created_at?: unknown; createdAt?: unknown; timestamp?: unknown }>
      | {
          checkpoints?: Array<{
            label?: unknown
            id?: unknown
            created_at?: unknown
            createdAt?: unknown
            timestamp?: unknown
          }>
        }
    >(ckptRes.value)
    const list = Array.isArray(raw)
      ? raw
      : raw && Array.isArray(raw.checkpoints)
        ? raw.checkpoints
        : []
    const last = list.length > 0 ? list[list.length - 1] : undefined
    const latestLabel =
      typeof last?.label === "string" && last.label.trim() ? last.label.trim() : undefined
    const items: SessionCheckpointView[] = list.slice(0, 20).map((c, idx) => {
      const id =
        c?.id !== undefined && c?.id !== null && String(c.id).trim()
          ? String(c.id)
          : String(idx + 1)
      const label = typeof c?.label === "string" && c.label.trim() ? c.label.trim() : undefined
      const createdAtRaw = c?.createdAt ?? c?.created_at ?? c?.timestamp
      const createdAt =
        typeof createdAtRaw === "string" || typeof createdAtRaw === "number"
          ? createdAtRaw
          : undefined
      return {
        id,
        ...(label ? { label } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
      }
    })
    checkpoints = {
      count: list.length,
      ...(latestLabel ? { latestLabel } : {}),
      ...(items.length > 0 ? { items } : {}),
    }
  }

  const activePeers: SessionPeerView[] = []
  if (sessionsRes.status === "fulfilled") {
    const raw = parseToolJson<
      | Array<{
          session_id?: unknown
          id?: unknown
          name?: unknown
          agent_name?: unknown
          role?: unknown
          status?: unknown
        }>
      | {
          sessions?: Array<{
            session_id?: unknown
            id?: unknown
            name?: unknown
            agent_name?: unknown
            role?: unknown
            status?: unknown
          }>
        }
    >(sessionsRes.value)
    const list = Array.isArray(raw)
      ? raw
      : raw && Array.isArray(raw.sessions)
        ? raw.sessions
        : []
    for (const s of list) {
      const status = typeof s?.status === "string" ? s.status.trim() : "running"
      if (INACTIVE_SESSION_STATUSES.has(status.toLowerCase())) continue
      const nameRaw =
        (typeof s?.name === "string" && s.name) ||
        (typeof s?.agent_name === "string" && s.agent_name) ||
        (typeof s?.role === "string" && s.role) ||
        ""
      const lowerName = nameRaw.toLowerCase()
      if (lowerName.includes("memory") || lowerName.includes("immune")) continue
      if (lowerName.includes("(attached)")) continue
      const id =
        s?.session_id !== undefined
          ? String(s.session_id)
          : s?.id !== undefined
            ? String(s.id)
            : ""
      if (!id && !nameRaw) continue
      activePeers.push({
        sessionId: id || nameRaw,
        name: nameRaw || `peer-${id}`,
        status,
      })
    }
  }

  let peerConflicts = 0
  const conflictDetails: SessionConflictDetail[] = []
  if (activePeers.length > 0) {
    try {
      const radarRes = await mcpClient.callTool("peer_conflict_radar", {})
      const radar = parseToolJson<{
        conflicts?: unknown[]
        overlaps?: unknown[]
        conflict_count?: unknown
      }>(radarRes)
      const conflictItems = Array.isArray(radar?.conflicts)
        ? radar.conflicts
        : Array.isArray(radar?.overlaps)
          ? radar.overlaps
          : []
      peerConflicts =
        typeof radar?.conflict_count === "number"
          ? radar.conflict_count
          : conflictItems.length
      for (const entry of conflictItems.slice(0, 20)) {
        if (!entry || typeof entry !== "object") continue
        const obj = entry as {
          path?: unknown
          file?: unknown
          file_path?: unknown
          peers?: unknown
          sessions?: unknown
          symbol?: unknown
          summary?: unknown
          message?: unknown
        }
        const pathRaw =
          (typeof obj.path === "string" && obj.path) ||
          (typeof obj.file === "string" && obj.file) ||
          (typeof obj.file_path === "string" && obj.file_path) ||
          ""
        if (!pathRaw.trim()) continue
        const rawPeers = Array.isArray(obj.peers)
          ? obj.peers
          : Array.isArray(obj.sessions)
            ? obj.sessions
            : []
        const peersList = rawPeers.map((p) => String(p).trim()).filter(Boolean)
        const symbol =
          typeof obj.symbol === "string" && obj.symbol.trim() ? obj.symbol.trim() : undefined
        const summaryRaw =
          (typeof obj.summary === "string" && obj.summary) ||
          (typeof obj.message === "string" && obj.message) ||
          ""
        const summary = summaryRaw.trim() ? summaryRaw.trim().slice(0, 240) : undefined
        conflictDetails.push({
          path: normalizePathSlashes(pathRaw),
          ...(peersList.length > 0 ? { peers: peersList } : {}),
          ...(symbol ? { symbol } : {}),
          ...(summary ? { summary } : {}),
        })
      }
    } catch {
      peerConflicts = 0
    }
  }

  if (peerConflicts > activity.lastKnownPeerConflicts && !toast) {
    toast = {
      title: "Basalt Peers",
      message: `${peerConflicts} file conflict${peerConflicts === 1 ? "" : "s"} detected across active peers`,
      variant: "warning",
    }
  }
  activity.lastKnownPeerConflicts = peerConflicts

  const snapshot: SessionStateSnapshot = {
    updatedAt: Date.now(),
    staged,
    verify: activity.lastVerify,
    checkpoints,
    peers: {
      active: activePeers.slice(0, 6),
      conflicts: peerConflicts,
      ...(conflictDetails.length > 0 ? { conflictDetails } : {}),
    },
    ...(toast ? { toast } : {}),
  }
  writeSessionStateSnapshot(snapshot, statePath)
  return snapshot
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

// ---- Plan dispatch: bounded plan → wave → record loop ----------------------
//
// A deterministic bookkeeping state machine around multi-step work. The agent
// writes the plan, executes each dispatched step with its normal tools (or a
// peer subagent), and records the outcome here. Nothing in this section calls
// a model or edits files: it enforces DAG order, parallel/peer caps, write-set
// serialization, retry/replan budgets, and evidence-gated success.

export const PLAN_TOOL = "basalt_plan"

export type PlanStepMode = "read_only" | "mutate" | "verify"

export type PlanVerifier = {
  lane: "check" | "test" | "verify" | "fork_phantom" | "run"
  path?: string
  filter?: string
  variants?: number
  pbt_iterations?: number
  [key: string]: unknown
}

export type PlanStep = {
  id: string
  intent: string
  agent?: string
  depends_on?: string[]
  mode?: PlanStepMode
  tools?: string[]
  files?: { read?: string[]; write?: string[] }
  verifier?: PlanVerifier
  acceptance?: string
  timeout_ms?: number
  on_failure?: "abort" | "replan" | `retry:${number}`
}

export type PlanBudget = {
  max_steps: number
  max_parallel: number
  max_peers: number
  max_wall_ms: number
  max_replans: number
}

export type Plan = {
  version?: number
  id: string
  goal: string
  complexity?: "trivial" | "multi_step" | "open_ended"
  budget?: Partial<PlanBudget>
  steps: PlanStep[]
}

export type NormalizedPlan = {
  version: 1
  id: string
  goal: string
  complexity: "trivial" | "multi_step" | "open_ended"
  budget: PlanBudget
  steps: PlanStep[]
}

export type PlanIssue = { code: string; message: string; step_id?: string }

export const PLAN_BUDGET_DEFAULTS: PlanBudget = {
  max_steps: 12,
  max_parallel: 4,
  max_peers: 2,
  max_wall_ms: 900_000,
  max_replans: 2,
}

/** True when two write-set paths name the same file or one contains the other. */
export function planPathsOverlap(a: string, b: string): boolean {
  const norm = (p: string) => p.trim().replace(/^\.\//, "").replace(/\/+$/, "")
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return false
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)
}

export function isPeerStep(step: PlanStep): boolean {
  return typeof step.agent === "string" && step.agent.startsWith("peer:")
}

/** True when `id` transitively depends on `target` (or is `target`). */
export function planDependsOn(steps: PlanStep[], id: string, target: string): boolean {
  const byId = new Map(steps.map((s) => [s.id, s]))
  const seen = new Set<string>()
  const visit = (current: string): boolean => {
    if (current === target) return true
    if (seen.has(current)) return false
    seen.add(current)
    return (byId.get(current)?.depends_on ?? []).some(visit)
  }
  return visit(id)
}

function findPlanCycle(steps: PlanStep[]): string[] | undefined {
  const byId = new Map(steps.map((s) => [s.id, s]))
  const state = new Map<string, 1 | 2>()
  const stack: string[] = []
  const visit = (id: string): string[] | undefined => {
    const current = state.get(id)
    if (current === 1) return [...stack.slice(stack.indexOf(id)), id]
    if (current === 2) return undefined
    state.set(id, 1)
    stack.push(id)
    for (const dep of byId.get(id)?.depends_on ?? []) {
      const cycle = visit(dep)
      if (cycle) return cycle
    }
    stack.pop()
    state.set(id, 2)
    return undefined
  }
  for (const step of steps) {
    const cycle = visit(step.id)
    if (cycle) return cycle
  }
  return undefined
}

/**
 * Validate and default a plan. Inferred mode: verifier → `verify`, write set →
 * `mutate`, otherwise `read_only`. `on_failure` defaults to `replan`.
 */
export function normalizePlan(plan: Plan): { plan?: NormalizedPlan; issues: PlanIssue[] } {
  const issues: PlanIssue[] = []
  if (!plan || typeof plan !== "object") {
    return { issues: [{ code: "invalid_plan", message: "plan must be an object" }] }
  }

  const budget: PlanBudget = { ...PLAN_BUDGET_DEFAULTS }
  const rawBudget = (plan.budget ?? {}) as Partial<PlanBudget>
  for (const key of Object.keys(PLAN_BUDGET_DEFAULTS) as Array<keyof PlanBudget>) {
    const value = rawBudget[key]
    if (value === undefined) continue
    const minimum = key === "max_peers" ? 0 : 1
    if (typeof value !== "number" || !Number.isFinite(value) || value < minimum) {
      issues.push({ code: "invalid_budget", message: `budget.${key} must be >= ${minimum}` })
      continue
    }
    budget[key] = Math.floor(value)
  }

  if (typeof plan.id !== "string" || plan.id.trim() === "") {
    issues.push({ code: "missing_plan_id", message: "plan.id is required" })
  }
  if (typeof plan.goal !== "string" || plan.goal.trim() === "") {
    issues.push({ code: "missing_goal", message: "plan.goal is required" })
  }
  if (plan.version !== undefined && plan.version !== 1) {
    issues.push({ code: "unsupported_version", message: `unsupported plan version ${plan.version}` })
  }

  const rawSteps = Array.isArray(plan.steps) ? plan.steps : []
  if (rawSteps.length === 0) {
    issues.push({ code: "no_steps", message: "plan.steps must contain at least one step" })
  }

  const ids = new Set<string>()
  const steps: PlanStep[] = rawSteps.map((raw, index) => {
    const id = typeof raw?.id === "string" ? raw.id.trim() : ""
    if (!id) {
      issues.push({ code: "missing_step_id", message: `steps[${index}] is missing a non-empty id` })
    } else if (ids.has(id)) {
      issues.push({ code: "duplicate_step_id", message: `duplicate step id '${id}'`, step_id: id })
    }
    if (id) ids.add(id)

    const intent = typeof raw?.intent === "string" ? raw.intent.trim() : ""
    if (!intent) {
      issues.push({ code: "missing_intent", message: `step '${id || index}' is missing intent`, step_id: id || undefined })
    }

    const stringList = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "") : []
    const write = stringList(raw?.files?.write)
    const read = stringList(raw?.files?.read)
    const verifier = raw?.verifier && typeof raw.verifier === "object" ? raw.verifier : undefined
    const mode: PlanStepMode = raw?.mode ?? (verifier ? "verify" : write.length > 0 ? "mutate" : "read_only")
    if (mode !== "read_only" && mode !== "mutate" && mode !== "verify") {
      issues.push({ code: "invalid_mode", message: `step '${id}' has invalid mode '${String(mode)}'`, step_id: id })
    }
    if (mode === "verify" && !verifier) {
      issues.push({ code: "verify_without_verifier", message: `verify step '${id}' needs a verifier`, step_id: id })
    }
    if (mode === "mutate" && write.length === 0) {
      issues.push({ code: "mutate_without_write_set", message: `mutate step '${id}' must declare files.write`, step_id: id })
    }

    const dependsOn = stringList(raw?.depends_on)
    const acceptance = typeof raw?.acceptance === "string" ? raw.acceptance.trim() : ""
    if (!acceptance && !verifier) {
      issues.push({ code: "missing_acceptance", message: `step '${id}' needs acceptance criteria or a verifier`, step_id: id })
    }
    if (typeof raw?.agent === "string" && raw.agent.startsWith("peer:") && raw.agent.slice(5).trim() === "") {
      issues.push({ code: "invalid_peer", message: `step '${id}' has an empty peer name`, step_id: id })
    }
    if (raw?.timeout_ms !== undefined && (typeof raw.timeout_ms !== "number" || raw.timeout_ms <= 0)) {
      issues.push({ code: "invalid_timeout", message: `step '${id}' timeout_ms must be positive`, step_id: id })
    }
    const onFailure = raw?.on_failure ?? "replan"
    if (!/^(abort|replan|retry:\d+)$/.test(onFailure)) {
      issues.push({ code: "invalid_on_failure", message: `step '${id}' on_failure must be abort, replan, or retry:<n>`, step_id: id })
    }

    return {
      ...raw,
      id,
      intent,
      depends_on: dependsOn,
      mode,
      files: { read, write },
      verifier,
      acceptance: acceptance || undefined,
      on_failure: onFailure,
    }
  })

  for (const step of steps) {
    for (const dep of step.depends_on ?? []) {
      if (dep === step.id) {
        issues.push({ code: "self_dependency", message: `step '${step.id}' depends on itself`, step_id: step.id })
      } else if (!ids.has(dep)) {
        issues.push({ code: "unknown_dependency", message: `step '${step.id}' depends on unknown step '${dep}'`, step_id: step.id })
      }
    }
  }

  const cycle = findPlanCycle(steps)
  if (cycle) {
    issues.push({ code: "dependency_cycle", message: `dependency cycle: ${cycle.join(" -> ")}` })
  }

  const mutating = steps.filter((s) => s.mode === "mutate")
  for (let i = 0; i < mutating.length; i++) {
    for (let j = i + 1; j < mutating.length; j++) {
      const a = mutating[i]
      const b = mutating[j]
      const overlaps = (a.files?.write ?? []).some((p) =>
        (b.files?.write ?? []).some((q) => planPathsOverlap(p, q)),
      )
      if (
        overlaps &&
        !planDependsOn(steps, a.id, b.id) &&
        !planDependsOn(steps, b.id, a.id)
      ) {
        issues.push({
          code: "unordered_write_conflict",
          message: `steps '${a.id}' and '${b.id}' write overlapping paths; add a depends_on to order them`,
          step_id: a.id,
        })
      }
    }
  }

  if (steps.length > budget.max_steps) {
    issues.push({
      code: "plan_exceeds_max_steps",
      message: `plan has ${steps.length} steps but budget.max_steps is ${budget.max_steps}`,
    })
  }

  if (issues.length > 0) return { issues }
  return {
    plan: {
      version: 1,
      id: plan.id.trim(),
      goal: plan.goal.trim(),
      complexity: plan.complexity ?? "multi_step",
      budget,
      steps,
    },
    issues: [],
  }
}

export type PlanAnalysis = {
  step_count: number
  max_parallelism: number
  waves: string[][]
  critical_path: string[]
  peer_steps: string[]
  serialized_write_pairs: Array<[string, string]>
}

/** Static shape of a plan: waves under the caps, critical path, peer needs. */
export function analyzePlan(plan: NormalizedPlan): PlanAnalysis {
  const scheduled = new Set<string>()
  const waves: string[][] = []
  while (scheduled.size < plan.steps.length) {
    const ready = plan.steps.filter(
      (s) => !scheduled.has(s.id) && (s.depends_on ?? []).every((d) => scheduled.has(d)),
    )
    if (ready.length === 0) break
    const wave: string[] = []
    let peers = 0
    const mutations: string[][] = []
    for (const step of ready) {
      if (wave.length >= plan.budget.max_parallel) break
      if (isPeerStep(step) && peers >= plan.budget.max_peers) continue
      if (step.mode === "mutate") {
        const writes = step.files?.write ?? []
        if (mutations.some((w) => w.some((p) => writes.some((q) => planPathsOverlap(p, q))))) continue
        mutations.push(writes)
      }
      wave.push(step.id)
      if (isPeerStep(step)) peers++
    }
    if (wave.length === 0) break
    for (const id of wave) scheduled.add(id)
    waves.push(wave)
  }

  const memo = new Map<string, string[]>()
  const visiting = new Set<string>()
  const longest = (id: string): string[] => {
    const cached = memo.get(id)
    if (cached) return cached
    if (visiting.has(id)) return []
    visiting.add(id)
    const step = plan.steps.find((s) => s.id === id)
    let best: string[] = []
    for (const dep of step?.depends_on ?? []) {
      const chain = longest(dep)
      if (chain.length > best.length) best = chain
    }
    visiting.delete(id)
    const result = [...best, id]
    memo.set(id, result)
    return result
  }
  let criticalPath: string[] = []
  for (const step of plan.steps) {
    const chain = longest(step.id)
    if (chain.length > criticalPath.length) criticalPath = chain
  }

  const serialized: Array<[string, string]> = []
  const mutating = plan.steps.filter((s) => s.mode === "mutate")
  for (let i = 0; i < mutating.length; i++) {
    for (let j = i + 1; j < mutating.length; j++) {
      const a = mutating[i]
      const b = mutating[j]
      const overlaps = (a.files?.write ?? []).some((p) =>
        (b.files?.write ?? []).some((q) => planPathsOverlap(p, q)),
      )
      if (
        overlaps &&
        !planDependsOn(plan.steps, a.id, b.id) &&
        !planDependsOn(plan.steps, b.id, a.id)
      ) {
        serialized.push([a.id, b.id])
      }
    }
  }

  return {
    step_count: plan.steps.length,
    max_parallelism: waves.reduce((max, wave) => Math.max(max, wave.length), 0),
    waves,
    critical_path: criticalPath,
    peer_steps: plan.steps.filter(isPeerStep).map((s) => s.id),
    serialized_write_pairs: serialized,
  }
}

export type StepRunStatus = "pending" | "running" | "succeeded" | "failed"

export type StepRun = {
  status: StepRunStatus
  attempts: number
  evidence?: string
  diagnostics?: unknown[]
  files_touched?: string[]
  verifiers_passed?: boolean
  started_at?: number
  ended_at?: number
}

export type PlanRunStatus = "running" | "blocked" | "succeeded" | "failed" | "aborted"

export type PlanStepResult = {
  status: "succeeded" | "failed"
  evidence?: string
  diagnostics?: unknown[]
  files_touched?: string[]
  verifiers_passed?: boolean
}

export type PlanPatch = {
  add?: PlanStep[]
  modify?: Array<{ id: string; step: PlanStep }>
  remove?: string[]
}

export type PlanRun = {
  run_id: string
  plan: NormalizedPlan
  status: PlanRunStatus
  reason?: string
  created_at: number
  updated_at: number
  started_at: number
  ended_at?: number
  waves: Array<{ index: number; steps: string[]; at: number }>
  steps: Record<string, StepRun>
  replans: Array<{ after_step?: string; patch: PlanPatch; reason?: string; at: number }>
  failure_hashes: string[]
  usage: { steps_attempted: number; peers: number; wall_ms: number }
}

export function isPlanTerminal(status: PlanRunStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "aborted"
}

function finishPlanRun(run: PlanRun, status: PlanRunStatus, reason: string | undefined, now: number): void {
  run.status = status
  run.reason = reason
  run.ended_at = now
  run.updated_at = now
  run.usage.wall_ms = Math.max(run.usage.wall_ms, Math.max(0, now - run.started_at))
}

function planFailureHash(stepId: string, diagnostics: unknown[] | undefined): string {
  const codes = (diagnostics ?? []).map((d) => {
    if (d && typeof d === "object") {
      const obj = d as Record<string, unknown>
      return String(obj.code ?? obj.message ?? "")
    }
    return String(d)
  })
  return `${stepId}:${codes.sort().join("|")}`
}

function expireTimedOutSteps(run: PlanRun, now: number): void {
  for (const step of run.plan.steps) {
    const sr = run.steps[step.id]
    if (sr.status !== "running" || !step.timeout_ms || sr.started_at === undefined) continue
    if (now - sr.started_at < step.timeout_ms) continue
    sr.status = "failed"
    sr.attempts += 1
    sr.ended_at = now
    sr.diagnostics = [{ code: "TIMEOUT", message: `step exceeded ${step.timeout_ms}ms` }]
    run.usage.steps_attempted += 1
    run.failure_hashes.push(planFailureHash(step.id, sr.diagnostics))
    run.status = "blocked"
    run.reason = `step '${step.id}' timed out`
  }
}

export function createPlanRun(
  plan: Plan,
  opts: { now?: number; runId?: string } = {},
): { run?: PlanRun; issues: PlanIssue[] } {
  const normalized = normalizePlan(plan)
  if (!normalized.plan) return { issues: normalized.issues }
  const now = opts.now ?? Date.now()
  const steps: Record<string, StepRun> = {}
  for (const step of normalized.plan.steps) steps[step.id] = { status: "pending", attempts: 0 }
  return {
    run: {
      run_id: opts.runId ?? `planrun-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      plan: normalized.plan,
      status: "running",
      created_at: now,
      updated_at: now,
      started_at: now,
      waves: [],
      steps,
      replans: [],
      failure_hashes: [],
      usage: { steps_attempted: 0, peers: 0, wall_ms: 0 },
    },
    issues: [],
  }
}

/**
 * Dispatch the next wave, marking its steps `running`. Returns `[]` while a
 * wave is still outstanding or once the run is terminal/blocked.
 */
export function dispatchPlanWave(run: PlanRun, now = Date.now()): PlanStep[] {
  if (run.status !== "running") return []
  run.updated_at = now
  run.usage.wall_ms = Math.max(0, now - run.started_at)

  expireTimedOutSteps(run, now)
  if (run.status !== "running") return []

  const ready = run.plan.steps.filter(
    (s) =>
      run.steps[s.id].status === "pending" &&
      (s.depends_on ?? []).every((d) => run.steps[d]?.status === "succeeded"),
  )

  if (ready.length === 0) {
    const statuses = run.plan.steps.map((s) => run.steps[s.id].status)
    if (statuses.every((s) => s === "succeeded")) {
      finishPlanRun(run, "succeeded", undefined, now)
    } else if (statuses.some((s) => s === "running")) {
      // Wait for the outstanding records.
    } else if (statuses.some((s) => s === "failed")) {
      run.status = "blocked"
      run.reason = "failed dependency; replan or abort"
      run.updated_at = now
    } else {
      finishPlanRun(run, "blocked", "no runnable steps", now)
    }
    return []
  }

  if (now - run.started_at > run.plan.budget.max_wall_ms) {
    finishPlanRun(run, "aborted", "wall-clock budget exceeded", now)
    return []
  }
  if (run.usage.steps_attempted >= run.plan.budget.max_steps) {
    finishPlanRun(run, "aborted", "step budget exceeded", now)
    return []
  }

  const selected: PlanStep[] = []
  let peers = 0
  const waveMutations: string[][] = []
  for (const step of ready) {
    if (selected.length >= run.plan.budget.max_parallel) break
    if (isPeerStep(step) && peers >= run.plan.budget.max_peers) continue
    if (step.mode === "mutate") {
      const writes = step.files?.write ?? []
      if (waveMutations.some((w) => w.some((p) => writes.some((q) => planPathsOverlap(p, q))))) {
        continue
      }
      waveMutations.push(writes)
    }
    selected.push(step)
    if (isPeerStep(step)) peers++
  }

  if (selected.length === 0) {
    run.status = "blocked"
    run.reason = "parallel/peer caps prevent progress"
    run.updated_at = now
    return []
  }

  for (const step of selected) {
    const sr = run.steps[step.id]
    sr.status = "running"
    sr.started_at = now
    if (isPeerStep(step)) run.usage.peers += 1
  }
  run.waves.push({ index: run.waves.length, steps: selected.map((s) => s.id), at: now })
  return selected
}

/** Record a step outcome. Success requires evidence, and green verifiers. */
export function recordPlanStep(
  run: PlanRun,
  stepId: string,
  result: PlanStepResult,
  now = Date.now(),
): { ok: boolean; error?: string; wave: PlanStep[] } {
  const step = run.plan.steps.find((s) => s.id === stepId)
  const sr = run.steps[stepId]
  if (!step || !sr) return { ok: false, error: `unknown step '${stepId}'`, wave: [] }
  if (sr.status !== "running") {
    return { ok: false, error: `step '${stepId}' is ${sr.status}, not running`, wave: [] }
  }
  const status = result?.status
  if (status !== "succeeded" && status !== "failed") {
    return { ok: false, error: "result.status must be succeeded or failed", wave: [] }
  }

  if (status === "succeeded") {
    const evidence = typeof result.evidence === "string" ? result.evidence.trim() : ""
    if (!evidence) {
      return { ok: false, error: `step '${stepId}' cannot succeed without evidence`, wave: [] }
    }
    if (step.verifier && result.verifiers_passed !== true) {
      return {
        ok: false,
        error: `step '${stepId}' declares a verifier; set verifiers_passed: true only after it is green`,
        wave: [],
      }
    }
  }

  run.updated_at = now
  run.usage.steps_attempted += 1
  sr.ended_at = now
  if (result.files_touched) sr.files_touched = result.files_touched

  if (status === "succeeded") {
    sr.status = "succeeded"
    sr.evidence = result.evidence?.trim()
    sr.verifiers_passed = result.verifiers_passed
    return { ok: true, wave: dispatchPlanWave(run, now) }
  }

  sr.status = "failed"
  sr.attempts += 1
  sr.diagnostics = result.diagnostics ?? []
  const hash = planFailureHash(stepId, sr.diagnostics)
  run.failure_hashes.push(hash)
  const repeats = run.failure_hashes.filter((h) => h === hash).length
  const policy = step.on_failure ?? "replan"

  if (policy.startsWith("retry:")) {
    const max = Number(policy.slice("retry:".length))
    if (Number.isFinite(max) && sr.attempts <= max) {
      sr.status = "pending"
      sr.started_at = undefined
      sr.ended_at = undefined
      return { ok: true, wave: dispatchPlanWave(run, now) }
    }
  }

  if (repeats >= 2) {
    run.status = "blocked"
    run.reason = `no progress: step '${stepId}' failed twice with the same diagnostics`
    return { ok: true, wave: [] }
  }
  if (policy === "abort") {
    finishPlanRun(run, "failed", `step '${stepId}' failed (abort policy)`, now)
    return { ok: true, wave: [] }
  }
  run.status = "blocked"
  run.reason = `replan required after step '${stepId}'`
  return { ok: true, wave: [] }
}

/** Apply a bounded patch while blocked, then dispatch the next wave. */
export function applyPlanReplan(
  run: PlanRun,
  patch: PlanPatch,
  reason?: string,
  now = Date.now(),
): { ok: boolean; issues: PlanIssue[]; wave: PlanStep[] } {
  if (run.status !== "blocked") {
    return {
      ok: false,
      issues: [{ code: "not_blocked", message: `replan requires status blocked (current: ${run.status})` }],
      wave: [],
    }
  }
  if (run.replans.length >= run.plan.budget.max_replans) {
    finishPlanRun(run, "failed", "replan budget exceeded", now)
    return { ok: false, issues: [{ code: "replan_budget_exceeded", message: "replan budget exceeded" }], wave: [] }
  }

  const removeIds = new Set((patch.remove ?? []).filter((id): id is string => typeof id === "string"))
  for (const id of removeIds) {
    const sr = run.steps[id]
    if (!sr) {
      return { ok: false, issues: [{ code: "unknown_step", message: `cannot remove unknown step '${id}'` }], wave: [] }
    }
    if (sr.status === "running" || sr.status === "succeeded") {
      return { ok: false, issues: [{ code: "protected_step", message: `cannot remove ${sr.status} step '${id}'` }], wave: [] }
    }
  }
  const modifyMap = new Map<string, PlanStep>()
  for (const entry of patch.modify ?? []) {
    if (!entry || typeof entry.id !== "string" || !entry.step) {
      return { ok: false, issues: [{ code: "invalid_modify", message: "modify entries need { id, step }" }], wave: [] }
    }
    const sr = run.steps[entry.id]
    if (!sr) {
      return { ok: false, issues: [{ code: "unknown_step", message: `cannot modify unknown step '${entry.id}'` }], wave: [] }
    }
    if (sr.status === "running" || sr.status === "succeeded") {
      return { ok: false, issues: [{ code: "protected_step", message: `cannot modify ${sr.status} step '${entry.id}'` }], wave: [] }
    }
    modifyMap.set(entry.id, entry.step)
  }

  const nextSteps: PlanStep[] = []
  for (const step of run.plan.steps) {
    if (removeIds.has(step.id)) continue
    nextSteps.push(modifyMap.get(step.id) ?? step)
  }
  for (const step of patch.add ?? []) nextSteps.push(step)

  const normalized = normalizePlan({
    version: 1,
    id: run.plan.id,
    goal: run.plan.goal,
    complexity: run.plan.complexity,
    budget: run.plan.budget,
    steps: nextSteps,
  })
  if (!normalized.plan) return { ok: false, issues: normalized.issues, wave: [] }

  const priorFailed = run.plan.steps.find((s) => run.steps[s.id].status === "failed")?.id
  run.plan = normalized.plan
  const nextRuns: Record<string, StepRun> = {}
  for (const step of run.plan.steps) {
    const existing = run.steps[step.id]
    const modified = modifyMap.has(step.id)
    nextRuns[step.id] = existing && !modified ? existing : { status: "pending", attempts: existing?.attempts ?? 0 }
  }
  run.steps = nextRuns
  run.replans.push({ after_step: priorFailed, patch, reason, at: now })
  run.status = "running"
  run.reason = undefined
  run.updated_at = now
  return { ok: true, issues: [], wave: dispatchPlanWave(run, now) }
}

export function abortPlanRun(run: PlanRun, reason: string, now = Date.now()): void {
  if (isPlanTerminal(run.status)) return
  finishPlanRun(run, "aborted", reason, now)
}

export function planRunSummary(run: PlanRun) {
  const counts: Record<StepRunStatus, number> = { pending: 0, running: 0, succeeded: 0, failed: 0 }
  for (const step of run.plan.steps) counts[run.steps[step.id]?.status ?? "pending"]++
  return {
    steps_total: run.plan.steps.length,
    pending: counts.pending,
    running: counts.running,
    succeeded: counts.succeeded,
    failed: counts.failed,
    replans: run.replans.length,
    steps_attempted: run.usage.steps_attempted,
    peers_dispatched: run.usage.peers,
    wall_ms: run.usage.wall_ms,
  }
}

export type PlanToolArgs = {
  action: "create" | "next" | "record" | "replan" | "status" | "abort" | "review"
  plan?: Plan
  force?: boolean
  step_id?: string
  result?: PlanStepResult
  patch?: PlanPatch
  reason?: string
  full?: boolean
}

export type PlanToolContext = { sessionID?: string }

function planError(error: string, issues: PlanIssue[] = []): { content: string } {
  return { content: JSON.stringify({ ok: false, error, issues }) }
}

function planPayload(run: PlanRun) {
  return {
    run_id: run.run_id,
    plan_id: run.plan.id,
    goal: run.plan.goal,
    status: run.status,
    reason: run.reason,
    budget: run.plan.budget,
    usage: run.usage,
    summary: planRunSummary(run),
  }
}

export function planWaveView(steps: PlanStep[]) {
  return steps.map((s) => ({
    id: s.id,
    intent: s.intent,
    agent: s.agent,
    mode: s.mode,
    tools: s.tools,
    files: s.files,
    verifier: s.verifier,
    acceptance: s.acceptance,
    timeout_ms: s.timeout_ms,
  }))
}

/**
 * Native `basalt_plan` tool: one plan run per OpenCode session, in memory.
 * `create` validates and dispatches wave 0; `next` returns the current/next
 * wave; `record` advances the state machine; `replan` patches a blocked run.
 */
export function createPlanTool() {
  const runs = new Map<string, PlanRun>()
  const execute = (args: PlanToolArgs, context: PlanToolContext = {}): { content: string } => {
    const sessionID = context.sessionID ?? "default"
    const run = runs.get(sessionID)

    switch (args?.action) {
      case "review": {
        if (!args.plan) return planError("review requires a plan")
        const normalized = normalizePlan(args.plan)
        if (!normalized.plan) return planError("plan validation failed", normalized.issues)
        return {
          content: JSON.stringify({ ok: true, plan: normalized.plan, analysis: analyzePlan(normalized.plan) }),
        }
      }
      case "create": {
        if (!args.plan) return planError("create requires a plan")
        if (run && !isPlanTerminal(run.status) && !args.force) {
          return planError(`a plan is already active in this session (${run.run_id}, ${run.status}); abort it or pass force`)
        }
        const created = createPlanRun(args.plan)
        if (!created.run) return planError("plan validation failed", created.issues)
        runs.set(sessionID, created.run)
        const wave = dispatchPlanWave(created.run)
        return {
          content: JSON.stringify({
            ok: true,
            ...planPayload(created.run),
            analysis: analyzePlan(created.run.plan),
            wave: planWaveView(wave),
          }),
        }
      }
      case "next": {
        if (!run) return planError("no active plan; call create first")
        const wave = dispatchPlanWave(run)
        return { content: JSON.stringify({ ok: true, ...planPayload(run), wave: planWaveView(wave) }) }
      }
      case "record": {
        if (!run) return planError("no active plan; call create first")
        if (!args.step_id || !args.result) return planError("record requires step_id and result")
        const recorded = recordPlanStep(run, args.step_id, args.result)
        if (!recorded.ok) return planError(recorded.error ?? "record failed")
        return {
          content: JSON.stringify({ ok: true, ...planPayload(run), wave: planWaveView(recorded.wave) }),
        }
      }
      case "replan": {
        if (!run) return planError("no active plan; call create first")
        if (!args.patch) return planError("replan requires a patch")
        const replanned = applyPlanReplan(run, args.patch, args.reason)
        if (!replanned.ok) return planError("replan rejected", replanned.issues)
        return {
          content: JSON.stringify({ ok: true, ...planPayload(run), wave: planWaveView(replanned.wave) }),
        }
      }
      case "abort": {
        if (!run) return planError("no active plan; call create first")
        abortPlanRun(run, args.reason ?? "aborted by agent")
        return { content: JSON.stringify({ ok: true, ...planPayload(run) }) }
      }
      case "status": {
        if (!run) return planError("no active plan; call create first")
        return {
          content: JSON.stringify({
            ok: true,
            ...planPayload(run),
            steps: run.steps,
            ...(args.full ? { plan: run.plan, replans: run.replans, waves: run.waves } : {}),
          }),
        }
      }
      default:
        return planError(`unknown action '${String(args?.action)}'`)
    }
  }
  return { execute, runs }
}

const plugin: Plugin.Plugin = {
  id: "basalt",
  async setup(ctx) {
    const options = loadOptions(ctx.options)
    const state = new Map<string, MaskState>()
    const memorySessions = new Map<string, SessionMemoryActivity>()
    const basaltToolNames = new Set<string>()
    const planTool = createPlanTool()
    let contextHookCalls = 0
    let activeSessionID: string | undefined

    const getActivity = (sessionID: string): SessionMemoryActivity => {
      let act = memorySessions.get(sessionID)
      if (!act) {
        act = createSessionMemoryActivity()
        memorySessions.set(sessionID, act)
      }
      return act
    }

    const sendSynthetic: SendSyntheticFn | undefined = ctx.session?.synthetic
      ? (input) => ctx.session.synthetic(input)
      : undefined

    // ---- 0. Connect to BASALT_MCP_URL & proxy tools natively ---------------
    let mcpConnected = false
    let mcpTools: McpToolDef[] = []
    let mcpClient: ReturnType<typeof createMcpClient> | undefined
    let bgMcpClient: Pick<ReturnType<typeof createMcpClient>, "callTool"> | undefined

    if (options.mcpUrl) {
      try {
        mcpClient = createMcpClient(options.mcpUrl)
        bgMcpClient = createSteerCapturingMcpClient(mcpClient, (steers) => {
          if (options.autoSteerDelivery && activeSessionID && sendSynthetic) {
            const act = getActivity(activeSessionID)
            void deliverSteersToSession({
              sessionID: activeSessionID,
              steers,
              sendSynthetic,
              seenSteers: act.deliveredSteers,
            })
          }
        })
        mcpTools = await mcpClient.initializeAndListTools()
        mcpConnected = true
        if (options.autoMemory) {
          const initial = await fetchMemoryRecords(bgMcpClient)
          writeMemoryStateSnapshot(buildMemorySnapshot(initial))
        }
        if (options.immunePeer) {
          writeImmuneStateSnapshot(buildImmuneSnapshot([], { enabled: true, status: "idle" }))
        }
        if (options.sessionDashboard) {
          await refreshSessionDashboard({
            mcpClient: bgMcpClient,
            activity: createSessionMemoryActivity(),
            options,
            runCheck: false,
          })
        }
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

      if (options.planTool) {
        editor.add({
          name: PLAN_TOOL,
          description:
            "Bounded plan dispatch for multi-step work. create a plan, receive ready waves " +
            "(DAG order with parallel/peer caps and write-set serialization), record each step's " +
            "outcome, and replan when blocked. The agent executes the steps; this tool only " +
            "enforces ordering, budgets, and evidence-gated success. Actions: review, create, " +
            "next, record, replan, status, abort.",
          input: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: ["review", "create", "next", "record", "replan", "status", "abort"],
              },
              plan: {
                type: "object",
                description:
                  "Plan for review/create: { id, goal, complexity?, budget?, steps: [{ id, intent, agent?, depends_on?, mode?, tools?, files?: { read?, write? }, verifier?, acceptance?, timeout_ms?, on_failure? }] }",
              },
              force: { type: "boolean", description: "Replace an active plan on create." },
              step_id: { type: "string", description: "Step id for record." },
              result: {
                type: "object",
                description:
                  "Outcome for record: { status: 'succeeded'|'failed', evidence?, diagnostics?, files_touched?, verifiers_passed? }",
              },
              patch: {
                type: "object",
                description: "Patch for replan: { add?, modify?: [{ id, step }], remove? }",
              },
              reason: { type: "string", description: "Reason for replan/abort." },
              full: { type: "boolean", description: "Include the full plan and waves in status." },
            },
            required: ["action"],
            additionalProperties: false,
          } as JsonSchema.JsonSchema,
          execute: async (args, context) =>
            planTool.execute(args as PlanToolArgs, { sessionID: context?.sessionID }),
        })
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
      activeSessionID = event.sessionID
      for (const name of effectiveHideTools) {
        delete event.tools[name]
      }

      if (options.autoMemory || options.immunePeer) {
        const act = getActivity(event.sessionID)
        if (options.autoMemory) {
          act.recentAssistantTexts = extractRecentAssistantTexts(
            event.messages as unknown as AnyMessage[],
          )
        }
        if (event.model?.providerID && event.model?.id) {
          act.sessionModel = {
            providerID: String(event.model.providerID),
            id: String(event.model.id),
          }
        }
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
        if (bgMcpClient && mcpConnected && (options.autoMemory || options.immunePeer)) {
          const act = getActivity(event.sessionID)
          if (options.autoMemory && (act.editedPaths.size > 0 || act.failFixPairs.length > 0)) {
            void runAutoMemoryPass({
              mcpClient: bgMcpClient,
              activity: act,
              options,
              generateText: ctx.experimental?.generate?.text,
              listModels: ctx.model?.list ? async () => (await ctx.model.list()).data : undefined,
            })
          }
          if (options.immunePeer && act.editedPaths.size > 0) {
            void runImmunePeerPass({
              mcpClient: bgMcpClient,
              activity: act,
              options,
              generateText: ctx.experimental?.generate?.text,
              sessionID: event.sessionID,
              sendSynthetic,
            })
          }
        }
      })
    }

    // ---- 3. Auto-memory, Immune Peer & Session Dashboard off-turn hooks ---
    const SESSION_REFRESH_TOOLS = new Set([
      "verify",
      "check",
      "basalt_checkpoint",
      "checkpoint",
      "basalt_checkpoint_create",
      "basalt_checkpoint_restore",
      "spawn_peer",
      "basalt_spawn_peer",
      "await_peer",
      "basalt_await_peer",
      "merge_peer_work",
      "basalt_merge_peer_work",
      "cancel_peer",
      "basalt_cancel_peer",
    ])
    if (options.autoSteerDelivery && bgMcpClient && mcpConnected) {
      await ctx.session.hook("prompt", async (event) => {
        activeSessionID = event.sessionID
        const act = getActivity(event.sessionID)
        await drainAndDeliverSteerQueue({
          mcpClient: bgMcpClient!,
          sessionID: event.sessionID,
          sendSynthetic,
          seenSteers: act.deliveredSteers,
        })
      })
    }

    if (
      (options.autoMemory ||
        options.immunePeer ||
        options.sessionDashboard ||
        options.autoSteerDelivery) &&
      bgMcpClient &&
      mcpConnected
    ) {
      await ctx.tool.hook("execute.after", (event) => {
        activeSessionID = event.sessionID
        const act = getActivity(event.sessionID)
        const edited = extractEditedPathsFromToolCall(event.tool, event.input)
        for (const p of edited) {
          act.editedPaths.add(p)
          act.agentWroteSummary = false
        }

        if (event.tool === "write_handoff" || event.tool === "basalt_write_handoff") {
          act.agentWroteSummary = true
        }
        if (event.tool === "memory_write" || event.tool === "basalt_memory_write") {
          const inp = event.input as { kind?: unknown } | undefined
          if (inp?.kind === "run_summary") act.agentWroteSummary = true
        }

        if (event.tool === "verify" || event.tool === "check") {
          if (event.status === "error") {
            act.lastVerify = {
              status: "failed",
              tool: event.tool,
              errorCount: 1,
              summary: event.error.message.slice(0, 120),
            }
          } else {
            const rawText =
              typeof event.result?.content === "string"
                ? event.result.content
                : event.result !== undefined
                  ? JSON.stringify(event.result)
                  : ""
            act.lastVerify = parseCheckResult(event.tool, rawText, false)
          }
        }

        const isCheckTool =
          event.tool === "verify" ||
          event.tool === "check" ||
          event.tool === "shell" ||
          event.tool === "execute"
        if (isCheckTool) {
          if (event.status === "error") {
            act.lastFailure = {
              tool: event.tool,
              errorSummary: event.error.message.slice(0, 400),
              editedAtFailure: act.editedPaths.size,
            }
          } else if (event.status === "completed") {
            const cmdLabel =
              event.tool === "shell" &&
              event.input &&
              typeof event.input === "object" &&
              "command" in event.input
                ? String((event.input as { command?: unknown }).command ?? "shell")
                : event.tool
            act.passedCommands.add(cmdLabel.slice(0, 120))
            if (act.lastFailure && act.editedPaths.size > 0) {
              act.failFixPairs.push({
                tool: act.lastFailure.tool,
                errorSummary: act.lastFailure.errorSummary,
                editedPaths: [...act.editedPaths].slice(-5),
              })
              act.lastFailure = undefined
            }
          }
        }

        if (
          options.sessionDashboard &&
          !act.sessionInFlight &&
          (edited.length > 0 || SESSION_REFRESH_TOOLS.has(event.tool))
        ) {
          act.sessionInFlight = true
          void refreshSessionDashboard({
            mcpClient: bgMcpClient!,
            activity: act,
            options,
            runCheck: false,
            sessionID: event.sessionID,
            sendSynthetic,
          }).finally(() => {
            act.sessionInFlight = false
          })
        }
      })

      await ctx.session.hook("experimental.idle", async (event) => {
        activeSessionID = event.sessionID
        const act = getActivity(event.sessionID)

        if (options.autoMemory && !act.inFlight) {
          const fingerprint = JSON.stringify({
            edited: [...act.editedPaths].sort(),
            fixes: act.failFixPairs.length,
            summary: act.agentWroteSummary,
          })
          if (fingerprint !== act.lastProcessedFingerprint) {
            act.inFlight = true
            try {
              await runAutoMemoryPass({
                mcpClient: bgMcpClient!,
                activity: act,
                options,
                generateText: ctx.experimental?.generate?.text,
                listModels: ctx.model?.list ? async () => (await ctx.model.list()).data : undefined,
              })
              act.lastProcessedFingerprint = fingerprint
            } finally {
              act.inFlight = false
            }
          }
        }

        if (options.immunePeer && !act.immuneInFlight && act.editedPaths.size > 0) {
          const immuneFingerprint = JSON.stringify({
            edited: [...act.editedPaths].sort(),
            fixes: act.failFixPairs.length,
          })
          if (immuneFingerprint !== act.lastImmuneFingerprint) {
            act.immuneInFlight = true
            try {
              await runImmunePeerPass({
                mcpClient: bgMcpClient!,
                activity: act,
                options,
                generateText: ctx.experimental?.generate?.text,
                sessionID: event.sessionID,
                sendSynthetic,
              })
              act.lastImmuneFingerprint = immuneFingerprint
            } finally {
              act.immuneInFlight = false
            }
          }
        }

        if (options.sessionDashboard && !act.sessionInFlight) {
          act.sessionInFlight = true
          try {
            await refreshSessionDashboard({
              mcpClient: bgMcpClient!,
              activity: act,
              options,
              runCheck: true,
              sessionID: event.sessionID,
              sendSynthetic,
            })
          } finally {
            act.sessionInFlight = false
          }
        }

        if (options.autoSteerDelivery) {
          await drainAndDeliverSteerQueue({
            mcpClient: bgMcpClient!,
            sessionID: event.sessionID,
            sendSynthetic,
            seenSteers: act.deliveredSteers,
          })
        }
      })
    }

    return () => {
      state.clear()
      memorySessions.clear()
    }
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
