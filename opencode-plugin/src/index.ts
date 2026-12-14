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
  autoMemory: boolean
  memoryLlmExtract: boolean
  memoryModel?: ModelRefOption
  immunePeer: boolean
  immuneModel?: ModelRefOption
  immuneAction: "warn" | "steer"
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
  autoMemory: true,
  memoryLlmExtract: true,
  memoryModel: undefined,
  immunePeer: false,
  immuneModel: undefined,
  immuneAction: "warn",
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

  const merged: ResolvedOptions = {
    ...rawMerged,
    memoryModel,
    immunePeer,
    immuneModel,
    immuneAction,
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
}

export type MemoryRecordView = {
  id: string
  status: string
  importance?: number
  valid_at_version?: number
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
  findings: ImmuneFindingView[]
  stats: {
    total: number
    high: number
    medium: number
    low: number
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
}

export type GenerateTextFn = (input: {
  prompt: string
  model?: Model.Ref
}) => Promise<{ text: string }>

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

export function buildMemorySnapshot(
  records: MemoryRecordView[],
  toast?: MemoryToast,
): MemoryStateSnapshot {
  const stale = records.filter((r) => r.status?.toLowerCase() === "stale").length
  const pending = records.filter((r) => r.status?.toLowerCase() === "candidate").length
  return {
    updatedAt: Date.now(),
    records: records.slice(0, 30).map((r) => ({
      id: r.id,
      kind: r.body?.kind ?? "unknown",
      status: r.status ?? "active",
      headline: formatRecordHeadline(r),
      importance: typeof r.importance === "number" ? r.importance : 0.5,
      paths: recordPaths(r),
    })),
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
  return {
    updatedAt: Date.now(),
    enabled: opts.enabled,
    status: opts.status,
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
  statePath?: string
}): Promise<{ findings: ImmuneFindingView[]; snapshot: ImmuneStateSnapshot }> {
  const { mcpClient, activity, options, generateText, statePath } = params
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
            ? { counterexample: raw.counterexample.trim().slice(0, 240) }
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
    try {
      const steerLines = highFindings
        .slice(0, 3)
        .map(
          (f) =>
            `- [${f.filePath}${f.symbol ? `::${f.symbol}` : ""}] ${f.summary}` +
            (f.counterexample ? ` (counterexample: ${f.counterexample})` : ""),
        )
      await mcpClient.callTool("basalt_steer_peer", {
        message: `[Basalt Immune] High-severity finding(s) detected:\n${steerLines.join("\n")}`,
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
    const memorySessions = new Map<string, SessionMemoryActivity>()
    const basaltToolNames = new Set<string>()
    let contextHookCalls = 0

    const getActivity = (sessionID: string): SessionMemoryActivity => {
      let act = memorySessions.get(sessionID)
      if (!act) {
        act = createSessionMemoryActivity()
        memorySessions.set(sessionID, act)
      }
      return act
    }

    // ---- 0. Connect to BASALT_MCP_URL & proxy tools natively ---------------
    let mcpConnected = false
    let mcpTools: McpToolDef[] = []
    let mcpClient: ReturnType<typeof createMcpClient> | undefined

    if (options.mcpUrl) {
      try {
        mcpClient = createMcpClient(options.mcpUrl)
        mcpTools = await mcpClient.initializeAndListTools()
        mcpConnected = true
        if (options.autoMemory) {
          const initial = await fetchMemoryRecords(mcpClient)
          writeMemoryStateSnapshot(buildMemorySnapshot(initial))
        }
        if (options.immunePeer) {
          writeImmuneStateSnapshot(buildImmuneSnapshot([], { enabled: true, status: "idle" }))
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
        if (mcpClient && mcpConnected && (options.autoMemory || options.immunePeer)) {
          const act = getActivity(event.sessionID)
          if (options.autoMemory && (act.editedPaths.size > 0 || act.failFixPairs.length > 0)) {
            void runAutoMemoryPass({
              mcpClient,
              activity: act,
              options,
              generateText: ctx.experimental?.generate?.text,
              listModels: ctx.model?.list ? async () => (await ctx.model.list()).data : undefined,
            })
          }
          if (options.immunePeer && act.editedPaths.size > 0) {
            void runImmunePeerPass({
              mcpClient,
              activity: act,
              options,
              generateText: ctx.experimental?.generate?.text,
            })
          }
        }
      })
    }

    // ---- 3. Auto-memory & Immune Peer off-turn maintenance ----------------
    if ((options.autoMemory || options.immunePeer) && mcpClient && mcpConnected) {
      await ctx.tool.hook("execute.after", (event) => {
        const act = getActivity(event.sessionID)
        for (const p of extractEditedPathsFromToolCall(event.tool, event.input)) {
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
      })

      await ctx.session.hook("experimental.idle", async (event) => {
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
                mcpClient: mcpClient!,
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
                mcpClient: mcpClient!,
                activity: act,
                options,
                generateText: ctx.experimental?.generate?.text,
              })
              act.lastImmuneFingerprint = immuneFingerprint
            } finally {
              act.immuneInFlight = false
            }
          }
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
