// Basalt OpenCode plugin — TUI part.
//
// Renders Basalt Session, Workspace Memory, Immune Peer, and Peer Conflict UI
// across OpenCode's TUI surfaces:
//   - `sidebar.content`: compact themed overview
//   - `prompt.footer.status`: always-visible 1-line live status pill
//   - `session.composer.top`: dismissible urgent alert banner
//   - `session.panel`: tabbed, keyboard-navigable "Basalt Inspector"
//   - `keymap.layer` + `ui.dialog`: /basalt, /memories, /immune, /checkpoints, /sessions, /detach
//   - `attention.notify`: blurred OS alert + sound on new failures/high findings
//
// Self-contained single file (type-only `@opencode/plugin/tui` + Node built-ins)
// so `plugin-agent-opencode` can embed it directly via `include_str!`.
import { execFile } from "node:child_process"
import { readFileSync, watch, writeFileSync, type FSWatcher } from "node:fs"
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
  body?: string
  tags?: string[]
  updatedAt?: string | number
  confidence?: number
  symbols?: string[]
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
  checkedAt?: number
  summary?: string
  findings: TuiImmuneFinding[]
  stats: {
    total: number
    high: number
    medium: number
    low: number
  }
  toast?: TuiMemoryToast
}

export type TuiSessionStagedFile = {
  path: string
  kind: "created" | "modified" | "deleted"
  additions: number
  deletions: number
  conflict: boolean
}

export type TuiSessionPeer = {
  sessionId: string
  name: string
  status: string
}

export type TuiSessionCheckpoint = {
  id: string
  label?: string
  createdAt?: string | number
}

export type TuiSessionConflictDetail = {
  path: string
  peers?: string[]
  symbol?: string
  summary?: string
}

export type TuiSessionSnapshot = {
  updatedAt: number
  staged: {
    count: number
    additions: number
    deletions: number
    conflicts: number
    files: TuiSessionStagedFile[]
  }
  verify: {
    status: "idle" | "passed" | "failed"
    tool?: string
    errorCount: number
    summary?: string
    errorLines?: string[]
  }
  checkpoints: {
    count: number
    latestLabel?: string
    items?: TuiSessionCheckpoint[]
  }
  peers: {
    active: TuiSessionPeer[]
    conflicts: number
    conflictDetails?: TuiSessionConflictDetail[]
  }
  toast?: TuiMemoryToast
}

export type TuiPalette = {
  primary: string
  secondary: string
  accent: string
  success: string
  warning: string
  error: string
  info: string
  text: string
  textMuted: string
  background: string
  backgroundPanel: string
  border: string
  borderActive: string
  diffAdded: string
  diffRemoved: string
}

export type TuiWorkspaceSession = {
  sessionId: string
  status: string
  liveStatus: string
  agent?: string
  shadowPath: string
  remoteAgentUrl?: string
  confinement: string
  immune: boolean
  pendingCount?: number
}

export type TuiSessionsSnapshot = {
  updatedAt: number
  workspace: string
  sessions: TuiWorkspaceSession[]
  error?: string
}

export type LobbyHandoffPayload = {
  action: "attach" | "open" | "lobby" | "quit"
  session_id?: string
  agent_url?: string
  shadow_path?: string
}

export type BasaltCliRunner = (
  args: string[],
) => Promise<{ stdout: string; stderr: string }>

export type TuiSetupDeps = {
  env?: Record<string, string | undefined>
  cliRunner?: BasaltCliRunner
  requestExit?: () => void
}

export type PanelTab = "session" | "memory" | "immune" | "peers" | "sessions"
export type MemoryFilter = "all" | "stale" | "staged"

export type BasaltUiState = {
  panelTab: PanelTab
  selectedIndex: number
  memoryFilter: MemoryFilter
  dismissedAlertAt: number
}

export type UrgentAlert = {
  key: string
  severity: "error" | "warning"
  title: string
  message: string
  timestamp: number
  targetTab: PanelTab
}

export type InspectorItem =
  | { kind: "staged"; file: TuiSessionStagedFile }
  | { kind: "checkpoint"; checkpoint: TuiSessionCheckpoint }
  | { kind: "memory"; record: TuiMemoryRecord }
  | { kind: "immune"; finding: TuiImmuneFinding }
  | { kind: "peer"; peer: TuiSessionPeer }
  | { kind: "conflict"; detail: TuiSessionConflictDetail }
  | { kind: "workspace_session"; session: TuiWorkspaceSession }

const DARK_PALETTE: TuiPalette = {
  primary: "#fab283",
  secondary: "#5c9cf5",
  accent: "#9d7cd8",
  success: "#7fd88f",
  warning: "#f5a742",
  error: "#e06c75",
  info: "#56b6c2",
  text: "#eeeeee",
  textMuted: "#8a8a99",
  background: "#0a0a0a",
  backgroundPanel: "#141418",
  border: "#2a2a35",
  borderActive: "#fab283",
  diffAdded: "#7fd88f",
  diffRemoved: "#e06c75",
}

const LIGHT_PALETTE: TuiPalette = {
  primary: "#b85c22",
  secondary: "#2b6cb0",
  accent: "#6b46c1",
  success: "#2f855a",
  warning: "#b7791f",
  error: "#c53030",
  info: "#0987a0",
  text: "#1a202c",
  textMuted: "#64748b",
  background: "#ffffff",
  backgroundPanel: "#f4f5f7",
  border: "#cbd5e1",
  borderActive: "#b85c22",
  diffAdded: "#2f855a",
  diffRemoved: "#c53030",
}

const PANEL_TABS: readonly PanelTab[] = ["session", "memory", "immune", "peers", "sessions"]
const MEMORY_FILTERS: readonly MemoryFilter[] = ["all", "stale", "staged"]

function extractColorString(value: unknown, mode: "dark" | "light"): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>
    const direct = obj.hex ?? obj.value ?? obj.color
    if (typeof direct === "string" && direct.trim()) {
      return direct.trim()
    }
    const themed = mode === "light" ? obj.light : obj.dark
    if (typeof themed === "string" && themed.trim()) {
      return themed.trim()
    }
  }
  return undefined
}

function pickThemeColor(
  themeObj: Record<string, unknown> | undefined,
  keys: readonly string[],
  fallback: string,
  mode: "dark" | "light",
): string {
  if (!themeObj) return fallback
  for (const key of keys) {
    const resolved = extractColorString(themeObj[key], mode)
    if (resolved) return resolved
  }
  return fallback
}

/**
 * Defensively resolve UI colors from OpenCode's `ResolvedTheme` with clean
 * dark/light fallbacks so partial or unexpected theme objects never crash rendering.
 */
export function resolvePalette(theme?: unknown, themeMode?: "dark" | "light"): TuiPalette {
  const mode: "dark" | "light" = themeMode === "light" ? "light" : "dark"
  const base = mode === "light" ? LIGHT_PALETTE : DARK_PALETTE
  const obj =
    theme && typeof theme === "object" && !Array.isArray(theme)
      ? (theme as Record<string, unknown>)
      : undefined
  const nested =
    obj?.theme && typeof obj.theme === "object" && !Array.isArray(obj.theme)
      ? (obj.theme as Record<string, unknown>)
      : obj

  return {
    primary: pickThemeColor(nested, ["primary"], base.primary, mode),
    secondary: pickThemeColor(nested, ["secondary", "blue"], base.secondary, mode),
    accent: pickThemeColor(nested, ["accent", "purple"], base.accent, mode),
    success: pickThemeColor(nested, ["success", "green"], base.success, mode),
    warning: pickThemeColor(nested, ["warning", "yellow"], base.warning, mode),
    error: pickThemeColor(nested, ["error", "red"], base.error, mode),
    info: pickThemeColor(nested, ["info", "cyan"], base.info, mode),
    text: pickThemeColor(nested, ["text", "foreground"], base.text, mode),
    textMuted: pickThemeColor(nested, ["textMuted", "textDim", "muted"], base.textMuted, mode),
    background: pickThemeColor(nested, ["background", "bg"], base.background, mode),
    backgroundPanel: pickThemeColor(
      nested,
      ["backgroundPanel", "backgroundElement", "surface"],
      base.backgroundPanel,
      mode,
    ),
    border: pickThemeColor(nested, ["border", "borderSubtle"], base.border, mode),
    borderActive: pickThemeColor(
      nested,
      ["borderActive", "primary", "border"],
      base.borderActive,
      mode,
    ),
    diffAdded: pickThemeColor(nested, ["diffAdded", "success", "green"], base.diffAdded, mode),
    diffRemoved: pickThemeColor(nested, ["diffRemoved", "error", "red"], base.diffRemoved, mode),
  }
}

/** Single-line ellipsis truncation for sidebar and table labels. */
export function truncateText(text: string, maxLen: number): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim()
  if (maxLen <= 0) return ""
  if (clean.length <= maxLen) return clean
  if (maxLen === 1) return "…"
  return `${clean.slice(0, maxLen - 1)}…`
}

/** Middle-left path truncation that preserves the trailing filename segments. */
export function truncatePath(filePath: string, maxLen: number): string {
  const clean = String(filePath ?? "").replaceAll("\\", "/").trim()
  if (maxLen <= 0) return ""
  if (clean.length <= maxLen) return clean
  if (maxLen <= 2) return clean.slice(-maxLen)
  const parts = clean.split("/").filter(Boolean)
  const tail = parts[parts.length - 1] ?? clean
  if (tail.length + 2 <= maxLen) {
    let acc = tail
    for (let i = parts.length - 2; i >= 1; i--) {
      const candidate = `${parts[i]}/${acc}`
      if (candidate.length + 2 > maxLen) break
      acc = candidate
    }
    return `…/${acc}`
  }
  return `…${tail.slice(-(maxLen - 1))}`
}

export function sortImmuneFindings(
  findings: readonly TuiImmuneFinding[],
): TuiImmuneFinding[] {
  const rank = (s: TuiImmuneFinding["severity"]): number =>
    s === "high" ? 0 : s === "medium" ? 1 : 2
  return [...findings].sort((a, b) => rank(a.severity) - rank(b.severity))
}

export function sortMemoryRecords(
  records: readonly TuiMemoryRecord[],
): TuiMemoryRecord[] {
  return [...records].sort((a, b) => {
    const aStale = a.status?.toLowerCase() === "stale" ? 0 : 1
    const bStale = b.status?.toLowerCase() === "stale" ? 0 : 1
    if (aStale !== bStale) return aStale - bStale
    return (b.importance ?? 0) - (a.importance ?? 0)
  })
}

export function filterMemoryRecords(
  records: readonly TuiMemoryRecord[],
  filter: MemoryFilter,
): TuiMemoryRecord[] {
  const sorted = sortMemoryRecords(records)
  if (filter === "stale") {
    return sorted.filter((r) => r.status?.toLowerCase() === "stale")
  }
  if (filter === "staged") {
    return sorted.filter((r) => {
      const st = r.status?.toLowerCase()
      return st === "candidate" || st === "staged"
    })
  }
  return sorted
}

/**
 * Determine whether the `session.composer.top` alert banner should display.
 * Priority: high Immune findings > failed idle/verify check > peer/staged conflicts.
 * Suppressed if `timestamp <= dismissedAlertAt`.
 */
export function computeUrgentAlert(
  session: TuiSessionSnapshot,
  immune: TuiImmuneSnapshot,
  dismissedAlertAt: number,
): UrgentAlert | undefined {
  if (immune.stats.high > 0 && immune.updatedAt > dismissedAlertAt) {
    const firstHigh =
      sortImmuneFindings(immune.findings).find((f) => f.severity === "high") ?? immune.findings[0]
    const detail = firstHigh
      ? `${firstHigh.filePath}: ${firstHigh.summary}`
      : `${immune.stats.high} high-severity finding(s)`
    return {
      key: `immune:${immune.updatedAt}`,
      severity: "error",
      title: `Immune: ${immune.stats.high} high finding${immune.stats.high === 1 ? "" : "s"}`,
      message: detail,
      timestamp: immune.updatedAt,
      targetTab: "immune",
    }
  }

  if (session.verify.status === "failed" && session.updatedAt > dismissedAlertAt) {
    const tool = session.verify.tool ?? "check"
    const count = session.verify.errorCount || 1
    return {
      key: `verify:${session.updatedAt}`,
      severity: "error",
      title: `${tool} failed (${count} error${count === 1 ? "" : "s"})`,
      message: session.verify.summary ?? `${tool} reported errors`,
      timestamp: session.updatedAt,
      targetTab: "session",
    }
  }

  const totalConflicts = session.peers.conflicts || session.staged.conflicts
  if (totalConflicts > 0 && session.updatedAt > dismissedAlertAt) {
    const firstPath =
      session.peers.conflictDetails?.[0]?.path ??
      session.staged.files.find((f) => f.conflict)?.path
    return {
      key: `conflict:${session.updatedAt}`,
      severity: "warning",
      title: `Peer conflict (${totalConflicts})`,
      message: firstPath
        ? `${firstPath} overlaps with another peer`
        : `${totalConflicts} overlapping edit(s) detected`,
      timestamp: session.updatedAt,
      targetTab: "peers",
    }
  }

  return undefined
}

function normalizeWorkspaceSessionEntry(
  rawSession: Record<string, unknown>,
  liveStatus?: unknown,
  pendingCount?: unknown,
): TuiWorkspaceSession | undefined {
  const idRaw = rawSession.session_id ?? rawSession.sessionId ?? rawSession.id
  if (idRaw === undefined || idRaw === null || !String(idRaw).trim()) return undefined
  const status = typeof rawSession.status === "string" ? rawSession.status.trim() : "unknown"
  const live =
    typeof liveStatus === "string" && liveStatus.trim() ? liveStatus.trim() : status
  const confinementRaw =
    typeof rawSession.confinement === "string" ? rawSession.confinement.trim() : ""
  return {
    sessionId: String(idRaw),
    status,
    liveStatus: live,
    ...(typeof rawSession.agent === "string" && rawSession.agent.trim()
      ? { agent: rawSession.agent.trim() }
      : {}),
    shadowPath: String(rawSession.shadow_path ?? rawSession.shadowPath ?? ""),
    ...(typeof rawSession.remote_agent_url === "string" && rawSession.remote_agent_url.trim()
      ? { remoteAgentUrl: rawSession.remote_agent_url.trim() }
      : typeof rawSession.remoteAgentUrl === "string" && rawSession.remoteAgentUrl.trim()
        ? { remoteAgentUrl: rawSession.remoteAgentUrl.trim() }
        : {}),
    confinement: confinementRaw || "none (unknown)",
    immune: Boolean(rawSession.immune),
    ...(typeof pendingCount === "number" ? { pendingCount } : {}),
  }
}

/** Parse JSON output of `basalt session list --json` and sort running sessions first. */
export function parseSessionListJson(raw: string): TuiWorkspaceSession[] {
  try {
    const parsed = JSON.parse(raw) as {
      sessions?: Array<{
        session?: Record<string, unknown>
        live_status?: unknown
        pending_count?: unknown
      }>
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.sessions)) {
      return []
    }
    const items: TuiWorkspaceSession[] = []
    for (const row of parsed.sessions) {
      if (!row || typeof row !== "object" || !row.session || typeof row.session !== "object") {
        continue
      }
      const norm = normalizeWorkspaceSessionEntry(
        row.session,
        row.live_status,
        row.pending_count,
      )
      if (norm) items.push(norm)
    }
    return items.sort((a, b) => {
      const aRun = a.liveStatus.toLowerCase() === "running" ? 0 : 1
      const bRun = b.liveStatus.toLowerCase() === "running" ? 0 : 1
      if (aRun !== bRun) return aRun - bRun
      if (/^\d+$/.test(a.sessionId) && /^\d+$/.test(b.sessionId)) {
        if (a.sessionId.length !== b.sessionId.length) {
          return b.sessionId.length - a.sessionId.length
        }
        return a.sessionId === b.sessionId ? 0 : b.sessionId > a.sessionId ? 1 : -1
      }
      return b.sessionId.localeCompare(a.sessionId)
    })
  } catch {
    return []
  }
}

/** Parse JSON output of `basalt session start --json`. */
export function parseStartedSessionJson(raw: string): TuiWorkspaceSession | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    const inner =
      parsed.session && typeof parsed.session === "object" && !Array.isArray(parsed.session)
        ? (parsed.session as Record<string, unknown>)
        : parsed
    return normalizeWorkspaceSessionEntry(inner, inner.status ?? "running", 0)
  } catch {
    return undefined
  }
}

export function writeLobbyHandoff(
  handoffPath: string,
  payload: LobbyHandoffPayload,
): boolean {
  try {
    writeFileSync(handoffPath, JSON.stringify(payload, null, 2), "utf8")
    return true
  } catch {
    return false
  }
}

export function createBasaltCliRunner(basaltBin: string): BasaltCliRunner {
  return (args: string[]) =>
    new Promise((resolve, reject) => {
      execFile(
        basaltBin,
        args,
        { windowsHide: true, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            const detail = stderr?.trim() || stdout?.trim() || err.message
            reject(new Error(detail))
            return
          }
          resolve({ stdout: stdout ?? "", stderr: stderr ?? "" })
        },
      )
    })
}

export function getPanelItems(
  tab: PanelTab,
  session: TuiSessionSnapshot,
  memory: TuiMemorySnapshot,
  immune: TuiImmuneSnapshot,
  memoryFilter: MemoryFilter,
  workspaceSessions: readonly TuiWorkspaceSession[] = [],
): InspectorItem[] {
  if (tab === "session") {
    const files: InspectorItem[] = session.staged.files.map((file) => ({ kind: "staged", file }))
    const checkpoints: InspectorItem[] = (session.checkpoints.items ?? []).map((checkpoint) => ({
      kind: "checkpoint",
      checkpoint,
    }))
    return [...files, ...checkpoints]
  }
  if (tab === "memory") {
    return filterMemoryRecords(memory.records, memoryFilter).map((record) => ({
      kind: "memory",
      record,
    }))
  }
  if (tab === "immune") {
    return sortImmuneFindings(immune.findings).map((finding) => ({ kind: "immune", finding }))
  }
  if (tab === "sessions") {
    return workspaceSessions.map((sessionItem) => ({
      kind: "workspace_session",
      session: sessionItem,
    }))
  }
  const peers: InspectorItem[] = session.peers.active.map((peer) => ({ kind: "peer", peer }))
  const conflicts: InspectorItem[] = (session.peers.conflictDetails ?? []).map((detail) => ({
    kind: "conflict",
    detail,
  }))
  return [...peers, ...conflicts]
}

export function parsePanelTabArg(arg?: string): PanelTab | undefined {
  const norm = (arg ?? "").trim().toLowerCase()
  if (!norm) return undefined
  if (norm === "session" || norm === "diff" || norm === "check" || norm === "verify" || norm === "checkpoints" || norm === "ckpt") {
    return "session"
  }
  if (norm === "memory" || norm === "memories" || norm === "mem") {
    return "memory"
  }
  if (norm === "immune" || norm === "findings" || norm === "redteam") {
    return "immune"
  }
  if (norm === "peers" || norm === "peer" || norm === "conflicts") {
    return "peers"
  }
  if (norm === "sessions" || norm === "sess" || norm === "lobby") {
    return "sessions"
  }
  return undefined
}

export function defaultTuiMemoryStatePath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "memory-state.json")
}

export function defaultTuiImmuneStatePath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "immune-state.json")
}

export function defaultTuiSessionStatePath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "session-state.json")
}

export function readMemorySnapshot(filePath: string): TuiMemorySnapshot | undefined {
  try {
    const raw = readFileSync(filePath, "utf8")
    const parsed = JSON.parse(raw) as Partial<TuiMemorySnapshot>
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.records)) {
      return undefined
    }
    const records: TuiMemoryRecord[] = parsed.records
      .filter((r) => r && typeof r === "object")
      .map((r) => ({
        id: String(r.id ?? ""),
        kind: String(r.kind ?? "unknown"),
        status: String(r.status ?? "active"),
        headline: String(r.headline ?? r.id ?? ""),
        importance: typeof r.importance === "number" ? r.importance : 0.5,
        paths: Array.isArray(r.paths) ? r.paths.map((p) => String(p)) : [],
        ...(typeof r.body === "string" && r.body ? { body: r.body } : {}),
        ...(Array.isArray(r.tags) ? { tags: r.tags.map((t) => String(t)) } : {}),
        ...(typeof r.updatedAt === "string" || typeof r.updatedAt === "number"
          ? { updatedAt: r.updatedAt }
          : {}),
        ...(typeof r.confidence === "number" ? { confidence: r.confidence } : {}),
        ...(Array.isArray(r.symbols) ? { symbols: r.symbols.map((s) => String(s)) } : {}),
      }))
    return {
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      records,
      stats: {
        total: parsed.stats?.total ?? records.length,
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
    const findings: TuiImmuneFinding[] = parsed.findings
      .filter((f) => f && typeof f === "object")
      .map((f, idx) => ({
        id: String(f.id ?? `immune-${idx + 1}`),
        severity:
          f.severity === "high" || f.severity === "medium" || f.severity === "low"
            ? f.severity
            : "medium",
        filePath: String(f.filePath ?? "workspace"),
        ...(typeof f.symbol === "string" && f.symbol ? { symbol: f.symbol } : {}),
        summary: String(f.summary ?? ""),
        ...(typeof f.counterexample === "string" && f.counterexample
          ? { counterexample: f.counterexample }
          : {}),
        source: f.source === "deterministic" ? "deterministic" : "red_team",
      }))
    return {
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      enabled: Boolean(parsed.enabled),
      status,
      ...(typeof parsed.checkedAt === "number" ? { checkedAt: parsed.checkedAt } : {}),
      ...(typeof parsed.summary === "string" ? { summary: parsed.summary } : {}),
      findings,
      stats: {
        total: parsed.stats?.total ?? findings.length,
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

export function readSessionSnapshot(filePath: string): TuiSessionSnapshot | undefined {
  try {
    const raw = readFileSync(filePath, "utf8")
    const parsed = JSON.parse(raw) as Partial<TuiSessionSnapshot>
    if (!parsed || typeof parsed !== "object" || !parsed.staged) {
      return undefined
    }
    const vStatus =
      parsed.verify?.status === "passed" || parsed.verify?.status === "failed"
        ? parsed.verify.status
        : "idle"
    const files = Array.isArray(parsed.staged.files) ? parsed.staged.files : []
    const activePeers = Array.isArray(parsed.peers?.active) ? parsed.peers.active : []
    const errorLines = Array.isArray(parsed.verify?.errorLines)
      ? parsed.verify.errorLines.map((l) => String(l)).filter(Boolean)
      : undefined
    const checkpointItems = Array.isArray(parsed.checkpoints?.items)
      ? parsed.checkpoints.items
          .filter((c) => c && typeof c === "object")
          .map((c, idx) => ({
            id: String(c.id ?? idx + 1),
            ...(typeof c.label === "string" && c.label ? { label: c.label } : {}),
            ...(typeof c.createdAt === "string" || typeof c.createdAt === "number"
              ? { createdAt: c.createdAt }
              : {}),
          }))
      : undefined
    const conflictDetails = Array.isArray(parsed.peers?.conflictDetails)
      ? parsed.peers.conflictDetails
          .filter((d) => d && typeof d === "object" && typeof d.path === "string")
          .map((d) => ({
            path: String(d.path),
            ...(Array.isArray(d.peers) ? { peers: d.peers.map((p) => String(p)) } : {}),
            ...(typeof d.symbol === "string" && d.symbol ? { symbol: d.symbol } : {}),
            ...(typeof d.summary === "string" && d.summary ? { summary: d.summary } : {}),
          }))
      : undefined

    return {
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      staged: {
        count: typeof parsed.staged.count === "number" ? parsed.staged.count : files.length,
        additions: typeof parsed.staged.additions === "number" ? parsed.staged.additions : 0,
        deletions: typeof parsed.staged.deletions === "number" ? parsed.staged.deletions : 0,
        conflicts: typeof parsed.staged.conflicts === "number" ? parsed.staged.conflicts : 0,
        files,
      },
      verify: {
        status: vStatus,
        ...(typeof parsed.verify?.tool === "string" ? { tool: parsed.verify.tool } : {}),
        errorCount: typeof parsed.verify?.errorCount === "number" ? parsed.verify.errorCount : 0,
        ...(typeof parsed.verify?.summary === "string" ? { summary: parsed.verify.summary } : {}),
        ...(errorLines && errorLines.length > 0 ? { errorLines } : {}),
      },
      checkpoints: {
        count: typeof parsed.checkpoints?.count === "number" ? parsed.checkpoints.count : 0,
        ...(typeof parsed.checkpoints?.latestLabel === "string"
          ? { latestLabel: parsed.checkpoints.latestLabel }
          : {}),
        ...(checkpointItems && checkpointItems.length > 0 ? { items: checkpointItems } : {}),
      },
      peers: {
        active: activePeers,
        conflicts: typeof parsed.peers?.conflicts === "number" ? parsed.peers.conflicts : 0,
        ...(conflictDetails && conflictDetails.length > 0 ? { conflictDetails } : {}),
      },
      toast: parsed.toast,
    }
  } catch {
    return undefined
  }
}

export function createTuiSetup(
  statePathOverride?: string,
  immuneStatePathOverride?: string,
  sessionStatePathOverride?: string,
  deps?: TuiSetupDeps,
) {
  return function setup(ctx: Plugin.Context) {
    const env = deps?.env ?? (typeof process !== "undefined" ? process.env : {})
    const workspaceRoot = env.BASALT_WORKSPACE?.trim() || ""
    const lobbyModeRaw = env.BASALT_LOBBY_MODE?.trim().toLowerCase() ?? ""
    const lobbyMode: "lobby" | "attached" | "" =
      lobbyModeRaw === "lobby" || lobbyModeRaw === "attached" ? lobbyModeRaw : ""
    const attachedSessionId = env.BASALT_ATTACHED_SESSION_ID?.trim() || ""
    const handoffPath = env.BASALT_LOBBY_HANDOFF?.trim() || ""
    const basaltBin = env.BASALT_BIN?.trim() || "basalt"
    const cliRunner: BasaltCliRunner = deps?.cliRunner ?? createBasaltCliRunner(basaltBin)

    const statePath = statePathOverride ?? defaultTuiMemoryStatePath()
    const immuneStatePath =
      immuneStatePathOverride ??
      (statePathOverride
        ? join(dirname(statePathOverride), "immune-state.json")
        : defaultTuiImmuneStatePath())
    const sessionStatePath =
      sessionStatePathOverride ??
      (statePathOverride
        ? join(dirname(statePathOverride), "session-state.json")
        : defaultTuiSessionStatePath())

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

    const [sessionStore, setSessionStore] = ctx.storage.memory<TuiSessionSnapshot>(
      "basalt-session",
      {
        initial: {
          updatedAt: 0,
          staged: { count: 0, additions: 0, deletions: 0, conflicts: 0, files: [] },
          verify: { status: "idle", errorCount: 0 },
          checkpoints: { count: 0 },
          peers: { active: [], conflicts: 0 },
        },
      },
    )

    const [sessionsStore, setSessionsStore] = ctx.storage.memory<TuiSessionsSnapshot>(
      "basalt-sessions",
      {
        initial: {
          updatedAt: 0,
          workspace: workspaceRoot,
          sessions: [],
        },
      },
    )

    const [uiStore, setUiStore] = ctx.storage.memory<BasaltUiState>("basalt-ui", {
      initial: {
        panelTab: lobbyMode === "lobby" ? "sessions" : "session",
        selectedIndex: 0,
        memoryFilter: "all",
        dismissedAlertAt: 0,
      },
    })

    let lastMemoryToastAt = 0
    let lastImmuneToastAt = 0
    let lastSessionToastAt = 0
    let lastNotifiedImmuneAt = 0
    let lastNotifiedVerifyAt = 0
    let debounceTimer: ReturnType<typeof setTimeout> | undefined
    let activePanelControls:
      | { focused: boolean; close: () => void; toggleFullscreen: () => void }
      | undefined

    const getPalette = (): TuiPalette =>
      resolvePalette((ctx as { theme?: unknown }).theme, (ctx as { themeMode?: "dark" | "light" }).themeMode)

    const notifyBlurred = (title: string, message: string) => {
      try {
        const maybe = ctx.attention?.notify?.({
          title,
          message: truncateText(message, 140),
          notification: { when: "blurred" },
          sound: { name: "error", when: "blurred" },
        })
        if (maybe && typeof (maybe as Promise<unknown>).catch === "function") {
          ;(maybe as Promise<unknown>).catch(() => {})
        }
      } catch {
        // Non-fatal: attention API optional or renderer unavailable.
      }
    }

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

    const syncFromDisk = (emitNotifications: boolean) => {
      const next = readMemorySnapshot(statePath)
      if (next) {
        setStore((draft) => {
          draft.updatedAt = next.updatedAt
          draft.records = next.records
          draft.stats = next.stats
          draft.toast = next.toast
        })
        if (emitNotifications) {
          lastMemoryToastAt = maybeShowToast(next, lastMemoryToastAt)
        } else if (next.toast) {
          lastMemoryToastAt = Math.max(lastMemoryToastAt, next.updatedAt)
        }
      }

      const nextImmune = readImmuneSnapshot(immuneStatePath)
      if (nextImmune) {
        setImmuneStore((draft) => {
          draft.updatedAt = nextImmune.updatedAt
          draft.enabled = nextImmune.enabled
          draft.status = nextImmune.status
          draft.checkedAt = nextImmune.checkedAt
          draft.summary = nextImmune.summary
          draft.findings = nextImmune.findings
          draft.stats = nextImmune.stats
          draft.toast = nextImmune.toast
        })
        if (emitNotifications) {
          lastImmuneToastAt = maybeShowToast(nextImmune, lastImmuneToastAt)
          if (nextImmune.updatedAt > lastNotifiedImmuneAt && nextImmune.stats.high > 0) {
            lastNotifiedImmuneAt = nextImmune.updatedAt
            const top = sortImmuneFindings(nextImmune.findings)[0]
            notifyBlurred(
              "Basalt Immune",
              top
                ? `${nextImmune.stats.high} high finding(s): ${top.filePath} — ${top.summary}`
                : `${nextImmune.stats.high} high-severity finding(s) detected`,
            )
          } else {
            lastNotifiedImmuneAt = Math.max(lastNotifiedImmuneAt, nextImmune.updatedAt)
          }
        } else {
          lastNotifiedImmuneAt = Math.max(lastNotifiedImmuneAt, nextImmune.updatedAt)
          if (nextImmune.toast) {
            lastImmuneToastAt = Math.max(lastImmuneToastAt, nextImmune.updatedAt)
          }
        }
      }

      const nextSession = readSessionSnapshot(sessionStatePath)
      if (nextSession) {
        setSessionStore((draft) => {
          draft.updatedAt = nextSession.updatedAt
          draft.staged = nextSession.staged
          draft.verify = nextSession.verify
          draft.checkpoints = nextSession.checkpoints
          draft.peers = nextSession.peers
          draft.toast = nextSession.toast
        })
        if (emitNotifications) {
          lastSessionToastAt = maybeShowToast(nextSession, lastSessionToastAt)
          if (
            nextSession.updatedAt > lastNotifiedVerifyAt &&
            nextSession.verify.status === "failed"
          ) {
            lastNotifiedVerifyAt = nextSession.updatedAt
            const tool = nextSession.verify.tool ?? "check"
            notifyBlurred(
              `Basalt ${tool} failed`,
              nextSession.verify.summary ?? `${nextSession.verify.errorCount || 1} error(s)`,
            )
          } else {
            lastNotifiedVerifyAt = Math.max(lastNotifiedVerifyAt, nextSession.updatedAt)
          }
        } else {
          lastNotifiedVerifyAt = Math.max(lastNotifiedVerifyAt, nextSession.updatedAt)
          if (nextSession.toast) {
            lastSessionToastAt = Math.max(lastSessionToastAt, nextSession.updatedAt)
          }
        }
      }
    }

    // Load initial snapshots silently (no toast or blurred sound on startup).
    syncFromDisk(false)

    const resolveWorkspaceTarget = (): string =>
      sessionsStore.workspace || workspaceRoot || (typeof process !== "undefined" ? process.cwd() : ".")

    const refreshWorkspaceSessions = async (): Promise<TuiWorkspaceSession[]> => {
      const ws = resolveWorkspaceTarget()
      try {
        const res = await cliRunner(["session", "list", "-w", ws, "--json"])
        const parsed = parseSessionListJson(res.stdout)
        setSessionsStore((draft) => {
          draft.updatedAt = Date.now()
          draft.workspace = ws
          draft.sessions = parsed
          draft.error = undefined
        })
        return parsed
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setSessionsStore((draft) => {
          draft.updatedAt = Date.now()
          draft.workspace = ws
          draft.error = truncateText(msg, 120)
        })
        return sessionsStore.sessions
      }
    }

    if (lobbyMode === "lobby" || workspaceRoot) {
      void refreshWorkspaceSessions()
    }

    const requestTuiExit = () => {
      if (deps?.requestExit) {
        deps.requestExit()
        return
      }
      try {
        const cmds = ctx.keymap?.commands?.() ?? []
        const exitCmd = cmds.find(
          (c) => c.id && /^(app\.(exit|quit)|quit|exit)$/i.test(c.id),
        )
        if (exitCmd?.id && ctx.keymap?.dispatch) {
          ctx.keymap.dispatch(exitCmd.id)
          return
        }
      } catch {
        // Fall through to renderer destroy + process.exit.
      }
      setTimeout(() => {
        try {
          ;(ctx.renderer as { destroy?: () => void } | undefined)?.destroy?.()
        } catch {
          // Ignore teardown error.
        }
        if (typeof process !== "undefined" && typeof process.exit === "function") {
          process.exit(0)
        }
      }, 150)
    }

    const triggerHandoff = (payload: LobbyHandoffPayload) => {
      if (!handoffPath) return false
      if (!writeLobbyHandoff(handoffPath, payload)) {
        ctx.ui.toast.show({
          title: "Basalt Lobby",
          message: "Failed to write handoff file",
          variant: "error",
        })
        return false
      }
      requestTuiExit()
      return true
    }

    const showDetailModal = (title: string, lines: Array<{ label: string; value: string; tone?: keyof TuiPalette }>) => {
      const palette = getPalette()
      if (ctx.ui.dialog?.show) {
        ctx.ui.dialog.set?.({ size: "large" })
        ctx.ui.dialog.show(() => (
          <box flexDirection="column" padding={1} gap={1} backgroundColor={palette.backgroundPanel}>
            <text fg={palette.primary}>{title}</text>
            {lines.map((row) => (
              <box flexDirection="column">
                <text fg={palette.textMuted}>{row.label}</text>
                <text fg={row.tone ? palette[row.tone] : palette.text}>{row.value}</text>
              </box>
            ))}
          </box>
        ))
        return
      }
      if (ctx.ui.dialog?.alert) {
        const message = lines.map((l) => `${l.label}: ${l.value}`).join("\n\n")
        void ctx.ui.dialog.alert({ title, message })
        return
      }
      ctx.ui.toast.show({
        title,
        message: truncateText(lines.map((l) => l.value).join(" · "), 120),
        variant: "info",
      })
    }

    const setPanelTab = (tab: PanelTab) => {
      setUiStore((draft) => {
        draft.panelTab = tab
        draft.selectedIndex = 0
      })
    }

    const openInspectorTab = (tab?: PanelTab) => {
      syncFromDisk(false)
      if (tab === "sessions") {
        void refreshWorkspaceSessions()
      }
      if (tab) {
        setPanelTab(tab)
      }
      ctx.ui.panel?.open?.("basalt")
    }

    const attachToSession = async (session: TuiWorkspaceSession) => {
      if (handoffPath) {
        triggerHandoff({
          action: session.remoteAgentUrl ? "attach" : "open",
          session_id: session.sessionId,
          ...(session.remoteAgentUrl ? { agent_url: session.remoteAgentUrl } : {}),
          shadow_path: session.shadowPath,
        })
        return
      }
      const cliHint = session.remoteAgentUrl
        ? `opencode attach ${session.remoteAgentUrl}`
        : `basalt open --agent opencode --session ${session.sessionId} -w "${resolveWorkspaceTarget()}"`
      showDetailModal(`Attach Session #${session.sessionId}`, [
        { label: "Status & Sandbox", value: `${session.liveStatus} · ${session.confinement}`, tone: "info" },
        { label: "Attach Command (run in another terminal or launch via `basalt open --lobby`)", value: cliHint, tone: "primary" },
        { label: "Shadow Path", value: session.shadowPath, tone: "textMuted" },
      ])
    }

    const startConfinedSession = async (opts: { minimalShadow: boolean; immune: boolean }) => {
      const ws = resolveWorkspaceTarget()
      ctx.ui.toast.show({
        title: "Basalt Sessions",
        message: "Starting confined OpenCode session...",
        variant: "info",
        duration: 2500,
      })
      try {
        const args = [
          "session",
          "start",
          "-w",
          ws,
          "--agent",
          "opencode",
          "--bind",
          "127.0.0.1",
          "--force",
          "--json",
          ...(opts.minimalShadow ? ["--minimal-shadow"] : []),
          ...(opts.immune ? ["--immune"] : []),
        ]
        const res = await cliRunner(args)
        const started = parseStartedSessionJson(res.stdout)
        await refreshWorkspaceSessions()
        if (!started) {
          ctx.ui.toast.show({
            title: "Basalt Sessions",
            message: "Started session (check /sessions list)",
            variant: "success",
          })
          return
        }
        ctx.ui.toast.show({
          title: "Basalt Sessions",
          message: `Started #${started.sessionId} (${started.confinement})`,
          variant: "success",
        })
        if (handoffPath && lobbyMode === "attached" && ctx.ui.dialog?.confirm) {
          const shouldSwitch = await ctx.ui.dialog.confirm({
            title: "Switch Session?",
            message: `Session #${started.sessionId} is ready (${started.confinement}). Attach to it now?`,
            label: { confirm: "Attach", cancel: "Stay Here" },
          })
          if (!shouldSwitch) return
        }
        await attachToSession(started)
      } catch (err) {
        ctx.ui.toast.show({
          title: "Basalt Sessions",
          message: truncateText(err instanceof Error ? err.message : String(err), 120),
          variant: "error",
        })
      }
    }

    const approveSessionAll = async (session: TuiWorkspaceSession) => {
      const ws = resolveWorkspaceTarget()
      if (ctx.ui.dialog?.confirm) {
        const ok = await ctx.ui.dialog.confirm({
          title: `Approve Session #${session.sessionId}?`,
          message: `Apply all pending changes from session #${session.sessionId} into ${ws}?`,
          label: { confirm: "Approve All", cancel: "Cancel" },
        })
        if (!ok) return
      }
      try {
        await cliRunner(["session", "approve", "--all", "--session", session.sessionId, "-w", ws])
        await refreshWorkspaceSessions()
        ctx.ui.toast.show({
          title: "Basalt Sessions",
          message: `Approved all changes from #${session.sessionId}`,
          variant: "success",
        })
      } catch (err) {
        ctx.ui.toast.show({
          title: "Basalt Sessions",
          message: truncateText(err instanceof Error ? err.message : String(err), 120),
          variant: "error",
        })
      }
    }

    const rejectSessionAll = async (session: TuiWorkspaceSession) => {
      const ws = resolveWorkspaceTarget()
      if (ctx.ui.dialog?.confirm) {
        const ok = await ctx.ui.dialog.confirm({
          title: `Reject Changes in #${session.sessionId}?`,
          message: `Discard all staged changes in shadow session #${session.sessionId}?`,
          label: { confirm: "Reject All", cancel: "Cancel" },
        })
        if (!ok) return
      }
      try {
        await cliRunner(["session", "reject", "--all", "--session", session.sessionId, "-w", ws])
        await refreshWorkspaceSessions()
        ctx.ui.toast.show({
          title: "Basalt Sessions",
          message: `Rejected all changes in #${session.sessionId}`,
          variant: "warning",
        })
      } catch (err) {
        ctx.ui.toast.show({
          title: "Basalt Sessions",
          message: truncateText(err instanceof Error ? err.message : String(err), 120),
          variant: "error",
        })
      }
    }

    const stopWorkspaceSession = async (session: TuiWorkspaceSession) => {
      const ws = resolveWorkspaceTarget()
      if (ctx.ui.dialog?.confirm) {
        const ok = await ctx.ui.dialog.confirm({
          title: `Stop Session #${session.sessionId}?`,
          message: `Stop session #${session.sessionId} (${session.confinement}) and clean up its shadow?`,
          label: { confirm: "Stop Session", cancel: "Cancel" },
        })
        if (!ok) return
      }
      try {
        await cliRunner(["session", "stop", "--session", session.sessionId, "-w", ws])
        await refreshWorkspaceSessions()
        ctx.ui.toast.show({
          title: "Basalt Sessions",
          message: `Stopped session #${session.sessionId}`,
          variant: "info",
        })
        if (lobbyMode === "attached" && attachedSessionId === session.sessionId && handoffPath) {
          triggerHandoff({ action: "lobby" })
        }
      } catch (err) {
        ctx.ui.toast.show({
          title: "Basalt Sessions",
          message: truncateText(err instanceof Error ? err.message : String(err), 120),
          variant: "error",
        })
      }
    }

    const openSessionsDialog = async () => {
      const list = await refreshWorkspaceSessions()
      const select = ctx.ui.dialog?.select
      if (!select) {
        openInspectorTab("sessions")
        return
      }
      const options: Array<{
        title: string
        value: string
        category?: string
        description?: string
        footer?: string
        disabled?: boolean
      }> = [
        {
          title: "+ Start confined session (minimal shadow)",
          value: "__start_minimal__",
          category: "New Confined Session",
          description: "Spawns confined `opencode serve` via `basalt session start --bind 127.0.0.1`",
        },
        {
          title: "+ Start confined session (minimal + immune)",
          value: "__start_minimal_immune__",
          category: "New Confined Session",
          description: "Spawns confined `opencode serve` with Tier 2 Immune Peer enabled",
        },
        {
          title: "+ Start confined session (full shadow)",
          value: "__start_full__",
          category: "New Confined Session",
          description: "Spawns confined `opencode serve` with full shadow tree",
        },
      ]

      for (const s of list) {
        const isCurrent = Boolean(attachedSessionId && s.sessionId === attachedSessionId)
        const pendingStr = typeof s.pendingCount === "number" ? `${s.pendingCount} pending` : ""
        const attachTag = s.remoteAgentUrl ? "confined serve" : "shadow"
        options.push({
          title: `#${s.sessionId} · ${s.liveStatus}${isCurrent ? " (current)" : ""}`,
          value: `sess:${s.sessionId}`,
          category: s.liveStatus.toLowerCase() === "running" ? "Running Sessions" : "Other Sessions",
          description: [s.confinement, pendingStr, attachTag].filter(Boolean).join(" · "),
          footer: s.agent ?? "opencode",
        })
      }

      const picked = await select<string>({
        title:
          lobbyMode === "lobby"
            ? `Basalt Lobby (${list.filter((s) => s.liveStatus === "running").length} running)`
            : `Basalt Sessions (${list.length} total)`,
        placeholder: "Start a confined session or select an existing session...",
        options,
        actions: [
          {
            bind: "ctrl+o",
            title: "Open Panel",
            selection: "none",
            onTrigger: () => {
              ctx.ui.dialog?.clear?.()
              openInspectorTab("sessions")
            },
          },
        ],
      })
      if (!picked) return
      if (picked === "__start_minimal__") {
        await startConfinedSession({ minimalShadow: true, immune: false })
        return
      }
      if (picked === "__start_minimal_immune__") {
        await startConfinedSession({ minimalShadow: true, immune: true })
        return
      }
      if (picked === "__start_full__") {
        await startConfinedSession({ minimalShadow: false, immune: false })
        return
      }
      if (!picked.startsWith("sess:")) return
      const id = picked.slice("sess:".length)
      const chosen = list.find((s) => s.sessionId === id)
      if (!chosen) return

      const isRunning = chosen.liveStatus.toLowerCase() === "running"
      const actionPicked = await select<string>({
        title: `Session #${chosen.sessionId} (${chosen.liveStatus})`,
        placeholder: "Choose an action for this session...",
        options: [
          ...(isRunning
            ? [
                {
                  title: chosen.remoteAgentUrl
                    ? handoffPath
                      ? "Attach to confined session"
                      : "Show `opencode attach` command"
                    : "Open session",
                  value: "attach",
                  description: `${chosen.confinement}${chosen.remoteAgentUrl ? ` · ${chosen.remoteAgentUrl}` : ""}`,
                },
                {
                  title: "Approve all pending changes",
                  value: "approve",
                  description:
                    typeof chosen.pendingCount === "number"
                      ? `${chosen.pendingCount} pending file(s)`
                      : "Apply shadow changes to real workspace",
                },
                {
                  title: "Reject all pending changes",
                  value: "reject",
                  description: "Discard shadow modifications",
                },
                {
                  title: "Stop session",
                  value: "stop",
                  description: "Terminate session and clean up shadow",
                },
              ]
            : []),
          {
            title: "Inspect session details",
            value: "inspect",
            description: chosen.shadowPath,
          },
        ],
      })
      if (!actionPicked) return
      if (actionPicked === "attach") await attachToSession(chosen)
      else if (actionPicked === "approve") await approveSessionAll(chosen)
      else if (actionPicked === "reject") await rejectSessionAll(chosen)
      else if (actionPicked === "stop") await stopWorkspaceSession(chosen)
      else if (actionPicked === "inspect") {
        showDetailModal(`Session #${chosen.sessionId}`, [
          { label: "Status", value: `${chosen.liveStatus} (${chosen.status})`, tone: isRunning ? "success" : "textMuted" },
          { label: "Sandbox", value: chosen.confinement, tone: "info" },
          ...(chosen.remoteAgentUrl
            ? [{ label: "Confined Serve URL", value: chosen.remoteAgentUrl, tone: "primary" as const }]
            : []),
          { label: "Shadow Path", value: chosen.shadowPath, tone: "secondary" },
        ])
      }
    }

    const openMemoriesDialog = async () => {
      syncFromDisk(false)
      const select = ctx.ui.dialog?.select
      if (!select) {
        openInspectorTab("memory")
        return
      }
      const sorted = sortMemoryRecords(store.records)
      const options =
        sorted.length > 0
          ? sorted.map((rec) => {
              const badge = rec.status === "stale" ? "[STALE] " : rec.status === "candidate" ? "[STAGED] " : ""
              const pct = `${Math.round((rec.importance ?? 0) * 100)}%`
              return {
                title: `${badge}${rec.headline}`,
                value: rec.id,
                category: rec.kind,
                description:
                  rec.paths.length > 0
                    ? `importance ${pct} · ${rec.paths.slice(0, 3).join(", ")}`
                    : `importance ${pct}`,
                footer: rec.status,
              }
            })
          : [
              {
                title: "No workspace memories recorded yet",
                value: "__empty__",
                description: "Memories populate automatically on idle or via memory_write",
                disabled: true,
              },
            ]

      const picked = await select<string>({
        title: `Basalt Memories (${store.stats.total} total, ${store.stats.stale} stale)`,
        placeholder: "Search memories by headline, kind, or path...",
        options,
        actions: [
          {
            bind: "ctrl+o",
            title: "Open Panel",
            selection: "none",
            onTrigger: () => {
              ctx.ui.dialog?.clear?.()
              openInspectorTab("memory")
            },
          },
        ],
      })
      if (!picked || picked === "__empty__") return
      const rec = sorted.find((r) => r.id === picked)
      if (!rec) return
      const details: Array<{ label: string; value: string; tone?: keyof TuiPalette }> = [
        { label: "Headline", value: rec.headline, tone: "text" },
        {
          label: "Kind & Status",
          value: `${rec.kind} · ${rec.status} · importance ${Math.round((rec.importance ?? 0) * 100)}%` +
            (rec.confidence !== undefined ? ` · confidence ${Math.round(rec.confidence * 100)}%` : ""),
          tone: rec.status === "stale" ? "warning" : "info",
        },
      ]
      if (rec.body) {
        details.push({ label: "Details", value: rec.body })
      }
      if (rec.paths.length > 0) {
        details.push({ label: "Paths", value: rec.paths.join("\n"), tone: "secondary" })
      }
      if (rec.symbols && rec.symbols.length > 0) {
        details.push({ label: "Symbols", value: rec.symbols.join(", "), tone: "accent" })
      }
      if (rec.tags && rec.tags.length > 0) {
        details.push({ label: "Tags", value: rec.tags.join(", ") })
      }
      showDetailModal(`Memory: ${rec.kind}`, details)
    }

    const openImmuneDialog = async () => {
      syncFromDisk(false)
      const select = ctx.ui.dialog?.select
      if (!select) {
        openInspectorTab("immune")
        return
      }
      const sorted = sortImmuneFindings(immuneStore.findings)
      const options =
        sorted.length > 0
          ? sorted.map((f) => ({
              title: `[${f.severity.toUpperCase()}] ${f.filePath}`,
              value: f.id,
              category: f.severity,
              description: f.summary,
              footer: f.symbol ?? f.source,
            }))
          : [
              {
                title: immuneStore.enabled
                  ? `Immune Peer (${immuneStore.status}) — no findings`
                  : "Immune Peer is disabled (enable with BASALT_IMMUNE_PEER=1)",
                value: "__empty__",
                disabled: true,
              },
            ]

      const picked = await select<string>({
        title: `Basalt Immune (${immuneStore.stats.total} findings, ${immuneStore.stats.high} high)`,
        placeholder: "Search findings by file, symbol, or summary...",
        options,
        actions: [
          {
            bind: "ctrl+o",
            title: "Open Panel",
            selection: "none",
            onTrigger: () => {
              ctx.ui.dialog?.clear?.()
              openInspectorTab("immune")
            },
          },
        ],
      })
      if (!picked || picked === "__empty__") return
      const finding = sorted.find((f) => f.id === picked)
      if (!finding) return
      const details: Array<{ label: string; value: string; tone?: keyof TuiPalette }> = [
        {
          label: "Severity & Source",
          value: `${finding.severity.toUpperCase()} (${finding.source})`,
          tone: finding.severity === "high" ? "error" : finding.severity === "medium" ? "warning" : "info",
        },
        {
          label: "Location",
          value: finding.symbol ? `${finding.filePath} :: ${finding.symbol}` : finding.filePath,
          tone: "secondary",
        },
        { label: "Summary", value: finding.summary },
      ]
      if (finding.counterexample) {
        details.push({ label: "Counterexample", value: finding.counterexample, tone: "warning" })
      }
      showDetailModal(`Immune Finding (${finding.severity.toUpperCase()})`, details)
    }

    const openCheckpointsDialog = async () => {
      syncFromDisk(false)
      const select = ctx.ui.dialog?.select
      if (!select) {
        openInspectorTab("session")
        return
      }
      const items: readonly TuiSessionCheckpoint[] = sessionStore.checkpoints.items ?? []
      const stagedFiles: readonly TuiSessionStagedFile[] = sessionStore.staged.files ?? []
      const options: Array<{
        title: string
        value: string
        category?: string
        description?: string
        footer?: string
        disabled?: boolean
      }> = []

      for (const ckpt of items) {
        options.push({
          title: ckpt.label ? `${ckpt.label} (#${ckpt.id})` : `Checkpoint #${ckpt.id}`,
          value: `ckpt:${ckpt.id}`,
          category: "Checkpoints",
          description: ckpt.createdAt ? `created ${String(ckpt.createdAt)}` : "Basalt workspace snapshot",
        })
      }
      if (items.length === 0 && sessionStore.checkpoints.count > 0) {
        options.push({
          title: sessionStore.checkpoints.latestLabel
            ? `${sessionStore.checkpoints.latestLabel} (${sessionStore.checkpoints.count} total)`
            : `${sessionStore.checkpoints.count} checkpoint(s)`,
          value: "ckpt:latest",
          category: "Checkpoints",
          description: "Latest checkpoint summary",
        })
      }
      for (const file of stagedFiles) {
        const tag = file.kind === "created" ? "A" : file.kind === "deleted" ? "D" : "M"
        options.push({
          title: `[${tag}] ${file.path}`,
          value: `file:${file.path}`,
          category: "Staged Files",
          description: `+${file.additions}/-${file.deletions}${file.conflict ? " · CONFLICT" : ""}`,
          footer: file.kind,
        })
      }
      if (options.length === 0) {
        options.push({
          title: "No checkpoints or staged files yet",
          value: "__empty__",
          disabled: true,
        })
      }

      const picked = await select<string>({
        title: `Basalt Checkpoints (${sessionStore.checkpoints.count}) & Staged (${sessionStore.staged.count})`,
        placeholder: "Search checkpoints or staged files...",
        options,
        actions: [
          {
            bind: "ctrl+o",
            title: "Open Panel",
            selection: "none",
            onTrigger: () => {
              ctx.ui.dialog?.clear?.()
              openInspectorTab("session")
            },
          },
        ],
      })
      if (!picked || picked === "__empty__") return
      if (picked.startsWith("ckpt:")) {
        const id = picked.slice("ckpt:".length)
        const ckpt = items.find((c) => c.id === id)
        showDetailModal("Basalt Checkpoint", [
          { label: "ID", value: ckpt?.id ?? id, tone: "primary" },
          { label: "Label", value: ckpt?.label ?? sessionStore.checkpoints.latestLabel ?? "(unlabeled)" },
          ...(ckpt?.createdAt !== undefined
            ? [{ label: "Created", value: String(ckpt.createdAt), tone: "textMuted" as const }]
            : []),
        ])
        return
      }
      if (picked.startsWith("file:")) {
        const path = picked.slice("file:".length)
        const file = stagedFiles.find((f) => f.path === path)
        if (!file) return
        showDetailModal("Staged File", [
          { label: "Path", value: file.path, tone: "secondary" },
          {
            label: "Diff",
            value: `${file.kind} · +${file.additions} / -${file.deletions}` +
              (file.conflict ? " · CONFLICT" : ""),
            tone: file.conflict ? "error" : "success",
          },
        ])
      }
    }

    // Watch sibling directory for memory/immune/session state JSON updates.
    let watcher: FSWatcher | undefined
    try {
      watcher = watch(dirname(statePath), (_eventType, filename) => {
        if (
          filename &&
          !String(filename).endsWith("memory-state.json") &&
          !String(filename).endsWith("immune-state.json") &&
          !String(filename).endsWith("session-state.json")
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

    // Global keymap + slash commands + command palette entries.
    if (ctx.keymap?.layer) {
      ctx.keymap.layer(() => ({
        mode: "global",
        priority: 10,
        commands: [
          {
            id: "basalt.panel.toggle",
            title: "Toggle Basalt Inspector",
            description: "Open or close the Basalt Inspector panel (session, memory, immune, peers)",
            group: "Basalt",
            palette: true,
            bind: "ctrl+x b",
            suggested: true,
            slash: { name: "basalt", arguments: true },
            run: (input) => {
              const requestedTab = parsePanelTabArg(input)
              if (requestedTab) {
                openInspectorTab(requestedTab)
                return
              }
              const current = ctx.ui.panel?.current?.()
              if (current?.name === "basalt") {
                ctx.ui.panel?.close?.()
              } else {
                openInspectorTab()
              }
            },
          },
          {
            id: "basalt.memories",
            title: "Inspect Basalt Memories",
            description: "Search workspace memories by kind, status, or path",
            group: "Basalt",
            palette: true,
            slash: { name: "memories", aliases: ["mem"] },
            run: () => openMemoriesDialog(),
          },
          {
            id: "basalt.immune",
            title: "Inspect Basalt Immune Findings",
            description: "Browse Tier 2 Immune Peer findings and counterexamples",
            group: "Basalt",
            palette: true,
            slash: { name: "immune" },
            run: () => openImmuneDialog(),
          },
          {
            id: "basalt.checkpoints",
            title: "Inspect Basalt Checkpoints & Diff",
            description: "Browse Basalt checkpoints and staged file diffs",
            group: "Basalt",
            palette: true,
            slash: { name: "checkpoints", aliases: ["ckpt"] },
            run: () => openCheckpointsDialog(),
          },
          {
            id: "basalt.sessions",
            title: "Manage Basalt Sessions (Lobby / Confined Attach)",
            description: "List, start, attach, approve, reject, or stop Basalt sessions",
            group: "Basalt",
            palette: true,
            suggested: true,
            slash: { name: "sessions", aliases: ["sess"] },
            run: () => openSessionsDialog(),
          },
          {
            id: "basalt.lobby.detach",
            title: "Detach to Basalt Lobby",
            description: "Leave the confined session running and return to Basalt Lobby",
            group: "Basalt",
            palette: true,
            enabled: () => lobbyMode === "attached" && Boolean(handoffPath),
            slash: { name: "detach" },
            run: () => {
              triggerHandoff({ action: "lobby" })
            },
          },
          {
            id: "basalt.alert.dismiss",
            title: "Dismiss Basalt Alert Banner",
            description: "Hide the composer alert banner until a newer failure or finding arrives",
            group: "Basalt",
            palette: true,
            enabled: () =>
              Boolean(computeUrgentAlert(sessionStore, immuneStore, uiStore.dismissedAlertAt)),
            run: () => {
              const alert = computeUrgentAlert(sessionStore, immuneStore, uiStore.dismissedAlertAt)
              if (!alert) return
              setUiStore((draft) => {
                draft.dismissedAlertAt = alert.timestamp
              })
            },
          },
        ],
      }))

      // Panel-scoped navigation layer active only while the Basalt Inspector is open & focused.
      ctx.keymap.layer(() => ({
        mode: "global",
        priority: 40,
        enabled: () =>
          ctx.ui.panel?.current?.()?.name === "basalt" && Boolean(activePanelControls?.focused),
        commands: [
          {
            id: "basalt.panel.tab.1",
            title: "Basalt Panel: Session Tab",
            group: "Basalt Inspector",
            bind: "1",
            run: () => setPanelTab("session"),
          },
          {
            id: "basalt.panel.tab.2",
            title: "Basalt Panel: Memory Tab",
            group: "Basalt Inspector",
            bind: "2",
            run: () => setPanelTab("memory"),
          },
          {
            id: "basalt.panel.tab.3",
            title: "Basalt Panel: Immune Tab",
            group: "Basalt Inspector",
            bind: "3",
            run: () => setPanelTab("immune"),
          },
          {
            id: "basalt.panel.tab.4",
            title: "Basalt Panel: Peers Tab",
            group: "Basalt Inspector",
            bind: "4",
            run: () => setPanelTab("peers"),
          },
          {
            id: "basalt.panel.tab.5",
            title: "Basalt Panel: Sessions Tab",
            group: "Basalt Inspector",
            bind: "5",
            run: () => {
              setPanelTab("sessions")
              void refreshWorkspaceSessions()
            },
          },
          {
            id: "basalt.panel.tab.prev",
            title: "Basalt Panel: Previous Tab",
            group: "Basalt Inspector",
            bind: "h",
            run: () => {
              const idx = PANEL_TABS.indexOf(uiStore.panelTab)
              const prev = PANEL_TABS[(idx - 1 + PANEL_TABS.length) % PANEL_TABS.length]
              setPanelTab(prev)
            },
          },
          {
            id: "basalt.panel.tab.prev.arrow",
            group: "Basalt Inspector",
            bind: "left",
            run: () => {
              const idx = PANEL_TABS.indexOf(uiStore.panelTab)
              const prev = PANEL_TABS[(idx - 1 + PANEL_TABS.length) % PANEL_TABS.length]
              setPanelTab(prev)
            },
          },
          {
            id: "basalt.panel.tab.prev.shifttab",
            group: "Basalt Inspector",
            bind: "shift+tab",
            run: () => {
              const idx = PANEL_TABS.indexOf(uiStore.panelTab)
              const prev = PANEL_TABS[(idx - 1 + PANEL_TABS.length) % PANEL_TABS.length]
              setPanelTab(prev)
            },
          },
          {
            id: "basalt.panel.tab.next",
            title: "Basalt Panel: Next Tab",
            group: "Basalt Inspector",
            bind: "l",
            run: () => {
              const idx = PANEL_TABS.indexOf(uiStore.panelTab)
              const next = PANEL_TABS[(idx + 1) % PANEL_TABS.length]
              setPanelTab(next)
            },
          },
          {
            id: "basalt.panel.tab.next.arrow",
            group: "Basalt Inspector",
            bind: "right",
            run: () => {
              const idx = PANEL_TABS.indexOf(uiStore.panelTab)
              const next = PANEL_TABS[(idx + 1) % PANEL_TABS.length]
              setPanelTab(next)
            },
          },
          {
            id: "basalt.panel.tab.next.tab",
            group: "Basalt Inspector",
            bind: "tab",
            run: () => {
              const idx = PANEL_TABS.indexOf(uiStore.panelTab)
              const next = PANEL_TABS[(idx + 1) % PANEL_TABS.length]
              setPanelTab(next)
            },
          },
          {
            id: "basalt.panel.select.next",
            title: "Basalt Panel: Next Item",
            group: "Basalt Inspector",
            bind: "j",
            run: () => {
              const items = getPanelItems(
                uiStore.panelTab,
                sessionStore,
                store,
                immuneStore,
                uiStore.memoryFilter,
                sessionsStore.sessions,
              )
              if (items.length === 0) return
              setUiStore((draft) => {
                draft.selectedIndex = Math.min(items.length - 1, draft.selectedIndex + 1)
              })
            },
          },
          {
            id: "basalt.panel.select.next.arrow",
            group: "Basalt Inspector",
            bind: "down",
            run: () => {
              const items = getPanelItems(
                uiStore.panelTab,
                sessionStore,
                store,
                immuneStore,
                uiStore.memoryFilter,
                sessionsStore.sessions,
              )
              if (items.length === 0) return
              setUiStore((draft) => {
                draft.selectedIndex = Math.min(items.length - 1, draft.selectedIndex + 1)
              })
            },
          },
          {
            id: "basalt.panel.select.prev",
            title: "Basalt Panel: Previous Item",
            group: "Basalt Inspector",
            bind: "k",
            run: () => {
              setUiStore((draft) => {
                draft.selectedIndex = Math.max(0, draft.selectedIndex - 1)
              })
            },
          },
          {
            id: "basalt.panel.select.prev.arrow",
            group: "Basalt Inspector",
            bind: "up",
            run: () => {
              setUiStore((draft) => {
                draft.selectedIndex = Math.max(0, draft.selectedIndex - 1)
              })
            },
          },
          {
            id: "basalt.panel.memory.filter",
            title: "Basalt Panel: Cycle Memory Filter",
            group: "Basalt Inspector",
            bind: "m",
            enabled: () => uiStore.panelTab === "memory",
            run: () => {
              const idx = MEMORY_FILTERS.indexOf(uiStore.memoryFilter)
              const next = MEMORY_FILTERS[(idx + 1) % MEMORY_FILTERS.length]
              setUiStore((draft) => {
                draft.memoryFilter = next
                draft.selectedIndex = 0
              })
            },
          },
          {
            id: "basalt.panel.fullscreen",
            title: "Basalt Panel: Toggle Fullscreen",
            group: "Basalt Inspector",
            bind: "f",
            run: () => {
              activePanelControls?.toggleFullscreen()
            },
          },
          {
            id: "basalt.panel.refresh",
            title: "Basalt Panel: Refresh Snapshots",
            group: "Basalt Inspector",
            bind: "r",
            run: () => {
              syncFromDisk(false)
              if (lobbyMode === "lobby" || workspaceRoot || uiStore.panelTab === "sessions") {
                void refreshWorkspaceSessions()
              }
              ctx.ui.toast.show({
                title: "Basalt Inspector",
                message: "Refreshed snapshots from disk",
                variant: "info",
                duration: 2000,
              })
            },
          },
          {
            id: "basalt.panel.close.q",
            title: "Basalt Panel: Close",
            group: "Basalt Inspector",
            bind: "q",
            run: () => {
              if (activePanelControls) activePanelControls.close()
              else ctx.ui.panel?.close?.()
            },
          },
          {
            id: "basalt.panel.close.esc",
            group: "Basalt Inspector",
            bind: "escape",
            run: () => {
              if (activePanelControls) activePanelControls.close()
              else ctx.ui.panel?.close?.()
            },
          },
        ],
      }))
    }

    // Slot 1: Themed sidebar overview (`sidebar.content`).
    const unslotSidebar = ctx.ui.slot({
      append: "sidebar.content",
      render: () => {
        const palette = getPalette()
        const showSession = sessionStore.updatedAt > 0
        const showImmune = immuneStore.enabled || immuneStore.findings.length > 0
        const showLobby =
          lobbyMode === "lobby" || (sessionsStore.sessions.length > 0 && !showSession)
        const workspaceSessionsList: readonly TuiWorkspaceSession[] = sessionsStore.sessions ?? []
        const runningSessions = workspaceSessionsList.filter(
          (s: TuiWorkspaceSession) => s.liveStatus.toLowerCase() === "running",
        )

        const sessionDotColor =
          sessionStore.verify.status === "failed"
            ? palette.error
            : sessionStore.peers.conflicts > 0 || sessionStore.staged.conflicts > 0
              ? palette.warning
              : sessionStore.verify.status === "passed" || sessionStore.staged.count > 0
                ? palette.success
                : palette.textMuted

        const memDotColor =
          store.stats.stale > 0
            ? palette.warning
            : store.stats.total > 0
              ? palette.info
              : palette.textMuted

        const immuneSorted = sortImmuneFindings(immuneStore.findings)
        const immuneDotColor =
          immuneStore.stats.high > 0
            ? palette.error
            : immuneStore.stats.total > 0
              ? palette.warning
              : immuneStore.status === "clean"
                ? palette.success
                : palette.textMuted

        const visibleStaged = sessionStore.staged.files.slice(0, 5)
        const hiddenStagedCount = Math.max(0, sessionStore.staged.count - visibleStaged.length)
        const visiblePeers = sessionStore.peers.active.slice(0, 3)

        const sortedMemories = sortMemoryRecords(store.records)
        const visibleMemories = sortedMemories.slice(0, 6)
        const hiddenMemoryCount = Math.max(0, store.stats.total - visibleMemories.length)

        const visibleFindings = immuneSorted.slice(0, 5)
        const hiddenFindingCount = Math.max(0, immuneSorted.length - visibleFindings.length)

        return (
          <box flexDirection="column" paddingTop={1} gap={1}>
            {showLobby ? (
              <box flexDirection="column">
                <box flexDirection="row" gap={1}>
                  <text fg={runningSessions.length > 0 ? palette.success : palette.info}>●</text>
                  <text fg={palette.primary}>BASALT LOBBY</text>
                  <text fg={palette.textMuted}>
                    {`${runningSessions.length} running`}
                  </text>
                </box>
                {workspaceSessionsList.slice(0, 5).map((s: TuiWorkspaceSession) => {
                  const isRunning = s.liveStatus.toLowerCase() === "running"
                  const isCurrent = Boolean(attachedSessionId && s.sessionId === attachedSessionId)
                  return (
                    <box flexDirection="row" gap={1} paddingLeft={2}>
                      <text fg={isRunning ? palette.success : palette.textMuted}>
                        {isCurrent ? "*" : "●"}
                      </text>
                      <text fg={palette.text}>{`#${s.sessionId}`}</text>
                      <text fg={palette.info}>{truncateText(s.confinement, 18)}</text>
                      {typeof s.pendingCount === "number" && s.pendingCount > 0 ? (
                        <text fg={palette.warning}>{`${s.pendingCount}p`}</text>
                      ) : null}
                    </box>
                  )
                })}
                {workspaceSessionsList.length === 0 ? (
                  <box paddingLeft={2}>
                    <text fg={palette.textMuted}>
                      {sessionsStore.error
                        ? `cli error: ${truncateText(sessionsStore.error, 26)}`
                        : "No sessions yet (/sessions)"}
                    </text>
                  </box>
                ) : null}
              </box>
            ) : null}
            {showSession ? (
              <box flexDirection="column">
                <box flexDirection="row" gap={1}>
                  <text fg={sessionDotColor}>●</text>
                  <text fg={palette.primary}>BASALT SESSION</text>
                  {sessionStore.staged.count > 0 ? (
                    <box flexDirection="row" gap={1}>
                      <text fg={palette.text}>{`${sessionStore.staged.count} staged`}</text>
                      <text fg={palette.diffAdded}>{`+${sessionStore.staged.additions}`}</text>
                      <text fg={palette.diffRemoved}>{`-${sessionStore.staged.deletions}`}</text>
                    </box>
                  ) : (
                    <text fg={palette.textMuted}>clean</text>
                  )}
                </box>

                {sessionStore.verify.status !== "idle" || sessionStore.checkpoints.count > 0 ? (
                  <box flexDirection="row" gap={1} paddingLeft={2}>
                    {sessionStore.verify.status !== "idle" ? (
                      <text
                        fg={sessionStore.verify.status === "passed" ? palette.success : palette.error}
                      >
                        {`${sessionStore.verify.tool ?? "check"} ${
                          sessionStore.verify.status === "passed" ? "✓" : "✗"
                        }`}
                      </text>
                    ) : null}
                    {sessionStore.checkpoints.count > 0 ? (
                      <text fg={palette.textMuted}>
                        {`${sessionStore.checkpoints.count} ckpt` +
                          (sessionStore.checkpoints.latestLabel
                            ? ` (${truncateText(sessionStore.checkpoints.latestLabel, 14)})`
                            : "")}
                      </text>
                    ) : null}
                  </box>
                ) : null}

                {visibleStaged.map((f: TuiSessionStagedFile) => {
                  const tag = f.kind === "created" ? "A" : f.kind === "deleted" ? "D" : "M"
                  const tagColor =
                    f.kind === "created"
                      ? palette.diffAdded
                      : f.kind === "deleted"
                        ? palette.diffRemoved
                        : palette.warning
                  return (
                    <box flexDirection="row" gap={1} paddingLeft={2}>
                      <text fg={tagColor}>{`[${tag}]`}</text>
                      <text fg={palette.text}>{truncatePath(f.path, 22)}</text>
                      <text fg={palette.diffAdded}>{`+${f.additions}`}</text>
                      <text fg={palette.diffRemoved}>{`-${f.deletions}`}</text>
                      {f.conflict ? <text fg={palette.error}>!</text> : null}
                    </box>
                  )
                })}
                {hiddenStagedCount > 0 ? (
                  <box paddingLeft={2}>
                    <text fg={palette.textMuted}>{`+${hiddenStagedCount} more staged`}</text>
                  </box>
                ) : null}

                {sessionStore.verify.status === "failed" && sessionStore.verify.summary ? (
                  <box paddingLeft={2}>
                    <text fg={palette.error}>
                      {`✗ ${truncateText(sessionStore.verify.summary, 36)}`}
                    </text>
                  </box>
                ) : null}

                {sessionStore.peers.active.length > 0 || sessionStore.peers.conflicts > 0 ? (
                  <box flexDirection="column" paddingLeft={2}>
                    <text fg={sessionStore.peers.conflicts > 0 ? palette.warning : palette.info}>
                      {`Peers: ${sessionStore.peers.active.length} active` +
                        (sessionStore.peers.conflicts > 0
                          ? ` · ${sessionStore.peers.conflicts} conflict(s)`
                          : "")}
                    </text>
                    {visiblePeers.map((p: TuiSessionPeer) => (
                      <text fg={palette.textMuted}>
                        {`  - ${truncateText(p.name, 22)} (${p.status})`}
                      </text>
                    ))}
                  </box>
                ) : null}
              </box>
            ) : null}

            <box flexDirection="column">
              <box flexDirection="row" gap={1}>
                <text fg={memDotColor}>●</text>
                <text fg={palette.secondary}>MEMORIES</text>
                <text fg={palette.textMuted}>
                  {store.stats.total === 0
                    ? "(empty)"
                    : `${store.stats.total}` +
                      (store.stats.stale > 0 ? ` · ${store.stats.stale} stale` : "") +
                      (store.stats.pending > 0 ? ` · ${store.stats.pending} staged` : "")}
                </text>
              </box>
              {visibleMemories.map((rec: TuiMemoryRecord) => {
                const isStale = rec.status?.toLowerCase() === "stale"
                const tagColor = isStale
                  ? palette.warning
                  : rec.kind === "gotcha"
                    ? palette.error
                    : rec.kind === "decision"
                      ? palette.accent
                      : palette.info
                const label = isStale ? `*${rec.kind}` : rec.kind
                return (
                  <box flexDirection="row" gap={1} paddingLeft={2}>
                    <text fg={tagColor}>{`[${label}]`}</text>
                    <text fg={isStale ? palette.warning : palette.text}>
                      {truncateText(rec.headline, 28)}
                    </text>
                  </box>
                )
              })}
              {hiddenMemoryCount > 0 ? (
                <box paddingLeft={2}>
                  <text fg={palette.textMuted}>{`+${hiddenMemoryCount} more (/memories)`}</text>
                </box>
              ) : null}
            </box>

            {showImmune ? (
              <box flexDirection="column">
                <box flexDirection="row" gap={1}>
                  <text fg={immuneDotColor}>●</text>
                  <text fg={palette.accent}>IMMUNE</text>
                  <text fg={palette.textMuted}>
                    {immuneStore.stats.total > 0
                      ? `${immuneStore.stats.total} finding${immuneStore.stats.total === 1 ? "" : "s"}` +
                        (immuneStore.stats.high > 0 ? ` (${immuneStore.stats.high} high)` : "")
                      : immuneStore.status}
                  </text>
                </box>
                {visibleFindings.map((f: TuiImmuneFinding) => {
                  const sevColor =
                    f.severity === "high"
                      ? palette.error
                      : f.severity === "medium"
                        ? palette.warning
                        : palette.info
                  const sevTag =
                    f.severity === "high" ? "HIGH" : f.severity === "medium" ? "MED" : "LOW"
                  return (
                    <box flexDirection="row" gap={1} paddingLeft={2}>
                      <text fg={sevColor}>{`[${sevTag}]`}</text>
                      <text fg={palette.text}>
                        {`${truncatePath(f.filePath, 16)}: ${truncateText(f.summary, 22)}`}
                      </text>
                    </box>
                  )
                })}
                {hiddenFindingCount > 0 ? (
                  <box paddingLeft={2}>
                    <text fg={palette.textMuted}>{`+${hiddenFindingCount} more (/immune)`}</text>
                  </box>
                ) : null}
              </box>
            ) : null}

            <text fg={palette.textMuted}>
              {lobbyMode === "attached"
                ? "/sessions · /detach · ctrl+x b"
                : lobbyMode === "lobby"
                  ? "/sessions · ctrl+x b to manage"
                  : "ctrl+x b or /basalt to inspect"}
            </text>
          </box>
        )
      },
    })

    // Slot 2: Always-visible 1-line status pill (`prompt.footer.status`).
    const unslotFooter = ctx.ui.slot({
      append: "prompt.footer.status",
      render: () => {
        const hasSnapshot =
          sessionStore.updatedAt > 0 ||
          store.updatedAt > 0 ||
          immuneStore.updatedAt > 0
        if (!hasSnapshot && lobbyMode !== "lobby") {
          return null
        }
        const palette = getPalette()
        if (!hasSnapshot && lobbyMode === "lobby") {
          const runCount = (sessionsStore.sessions as readonly TuiWorkspaceSession[]).filter(
            (s: TuiWorkspaceSession) => s.liveStatus.toLowerCase() === "running",
          ).length
          return (
            <box flexDirection="row" gap={1}>
              <text fg={runCount > 0 ? palette.success : palette.info}>●</text>
              <text fg={palette.primary}>Basalt Lobby</text>
              <text fg={palette.textMuted}>·</text>
              <text fg={palette.text}>{`${runCount} running`}</text>
              <text fg={palette.textMuted}>· /sessions</text>
            </box>
          )
        }
        const hasError =
          immuneStore.stats.high > 0 || sessionStore.verify.status === "failed"
        const hasWarning =
          sessionStore.peers.conflicts > 0 ||
          sessionStore.staged.conflicts > 0 ||
          store.stats.stale > 0
        const dotColor = hasError
          ? palette.error
          : hasWarning
            ? palette.warning
            : palette.success

        return (
          <box flexDirection="row" gap={1}>
            <text fg={dotColor}>●</text>
            <text fg={palette.primary}>Basalt</text>
            {sessionStore.staged.count > 0 ? (
              <box flexDirection="row" gap={1}>
                <text fg={palette.textMuted}>·</text>
                <text fg={palette.text}>{`${sessionStore.staged.count} staged`}</text>
                <text fg={palette.diffAdded}>{`+${sessionStore.staged.additions}`}</text>
                <text fg={palette.diffRemoved}>{`-${sessionStore.staged.deletions}`}</text>
              </box>
            ) : null}
            {sessionStore.verify.status !== "idle" ? (
              <box flexDirection="row" gap={1}>
                <text fg={palette.textMuted}>·</text>
                <text
                  fg={sessionStore.verify.status === "passed" ? palette.success : palette.error}
                >
                  {`${sessionStore.verify.tool ?? "check"} ${
                    sessionStore.verify.status === "passed" ? "✓" : "✗"
                  }`}
                </text>
              </box>
            ) : null}
            {store.stats.total > 0 ? (
              <box flexDirection="row" gap={1}>
                <text fg={palette.textMuted}>·</text>
                <text fg={store.stats.stale > 0 ? palette.warning : palette.textMuted}>
                  {`${store.stats.total} mem` +
                    (store.stats.stale > 0 ? ` (${store.stats.stale} stale)` : "")}
                </text>
              </box>
            ) : null}
            {immuneStore.stats.high > 0 ? (
              <box flexDirection="row" gap={1}>
                <text fg={palette.textMuted}>·</text>
                <text fg={palette.error}>{`${immuneStore.stats.high} high!`}</text>
              </box>
            ) : null}
            {sessionStore.peers.conflicts > 0 ? (
              <box flexDirection="row" gap={1}>
                <text fg={palette.textMuted}>·</text>
                <text fg={palette.warning}>{`${sessionStore.peers.conflicts} conflict`}</text>
              </box>
            ) : null}
            {lobbyMode === "attached" ? (
              <box flexDirection="row" gap={1}>
                <text fg={palette.textMuted}>· /detach</text>
              </box>
            ) : null}
          </box>
        )
      },
    })

    // Slot 3: Contextual composer alert banner (`session.composer.top`).
    const unslotBanner = ctx.ui.slot({
      append: "session.composer.top",
      render: () => {
        const alert = computeUrgentAlert(sessionStore, immuneStore, uiStore.dismissedAlertAt)
        if (!alert) return null
        const palette = getPalette()
        const accentColor = alert.severity === "error" ? palette.error : palette.warning
        const icon = alert.severity === "error" ? "✗" : "⚠"

        return (
          <box
            border
            borderStyle="rounded"
            borderColor={accentColor}
            backgroundColor={palette.backgroundPanel}
            paddingLeft={1}
            paddingRight={1}
            flexDirection="row"
            justifyContent="space-between"
            gap={1}
          >
            <box flexDirection="row" gap={1}>
              <text fg={accentColor}>{`${icon} ${alert.title}`}</text>
              <text fg={palette.text}>{truncateText(alert.message, 64)}</text>
            </box>
            <text fg={palette.textMuted}>{`/basalt ${alert.targetTab} · ctrl+p dismiss`}</text>
          </box>
        )
      },
    })

    // Slot 4: Interactive "Basalt Inspector" (`session.panel`).
    const unslotPanel = ctx.ui.slot({
      append: "session.panel",
      render: (input) => {
        if (input.name !== "basalt") return null
        activePanelControls = {
          focused: input.focused,
          close: input.close,
          toggleFullscreen: input.toggleFullscreen,
        }

        const palette = getPalette()
        const tab = uiStore.panelTab
        const isWide = input.presentation === "fullscreen" || input.width >= 100
        const items = getPanelItems(
          tab,
          sessionStore,
          store,
          immuneStore,
          uiStore.memoryFilter,
          sessionsStore.sessions,
        )
        const clampedIndex =
          items.length > 0 ? Math.min(Math.max(0, uiStore.selectedIndex), items.length - 1) : 0
        const selected = items[clampedIndex]

        const renderTabPill = (target: PanelTab, num: string, label: string, count?: number) => {
          const active = tab === target
          const text = count !== undefined ? `[${num}] ${label} (${count})` : `[${num}] ${label}`
          return (
            <text fg={active ? palette.primary : palette.textMuted}>
              {active ? `*${text}` : text}
            </text>
          )
        }

        const renderItemRow = (item: InspectorItem, idx: number) => {
          const isSel = idx === clampedIndex
          const prefix = isSel ? ">" : " "
          const rowBg = isSel ? palette.backgroundPanel : undefined
          if (item.kind === "staged") {
            const f = item.file
            const tag = f.kind === "created" ? "A" : f.kind === "deleted" ? "D" : "M"
            const tagColor =
              f.kind === "created"
                ? palette.diffAdded
                : f.kind === "deleted"
                  ? palette.diffRemoved
                  : palette.warning
            return (
              <box flexDirection="row" gap={1} backgroundColor={rowBg}>
                <text fg={isSel ? palette.primary : palette.textMuted}>{prefix}</text>
                <text fg={tagColor}>{`[${tag}]`}</text>
                <text fg={palette.text}>{truncatePath(f.path, isWide ? 34 : 26)}</text>
                <text fg={palette.diffAdded}>{`+${f.additions}`}</text>
                <text fg={palette.diffRemoved}>{`-${f.deletions}`}</text>
                {f.conflict ? <text fg={palette.error}>!</text> : null}
              </box>
            )
          }
          if (item.kind === "checkpoint") {
            const c = item.checkpoint
            return (
              <box flexDirection="row" gap={1} backgroundColor={rowBg}>
                <text fg={isSel ? palette.primary : palette.textMuted}>{prefix}</text>
                <text fg={palette.info}>[ckpt]</text>
                <text fg={palette.text}>
                  {truncateText(c.label ? `${c.label} (#${c.id})` : `#${c.id}`, 36)}
                </text>
              </box>
            )
          }
          if (item.kind === "memory") {
            const r = item.record
            const isStale = r.status?.toLowerCase() === "stale"
            return (
              <box flexDirection="row" gap={1} backgroundColor={rowBg}>
                <text fg={isSel ? palette.primary : palette.textMuted}>{prefix}</text>
                <text fg={isStale ? palette.warning : palette.secondary}>
                  {`[${isStale ? `*${r.kind}` : r.kind}]`}
                </text>
                <text fg={isStale ? palette.warning : palette.text}>
                  {truncateText(r.headline, isWide ? 38 : 28)}
                </text>
              </box>
            )
          }
          if (item.kind === "immune") {
            const f = item.finding
            const sevColor =
              f.severity === "high"
                ? palette.error
                : f.severity === "medium"
                  ? palette.warning
                  : palette.info
            return (
              <box flexDirection="row" gap={1} backgroundColor={rowBg}>
                <text fg={isSel ? palette.primary : palette.textMuted}>{prefix}</text>
                <text fg={sevColor}>{`[${f.severity.toUpperCase()}]`}</text>
                <text fg={palette.text}>
                  {`${truncatePath(f.filePath, 18)}: ${truncateText(f.summary, 24)}`}
                </text>
              </box>
            )
          }
          if (item.kind === "peer") {
            const p = item.peer
            return (
              <box flexDirection="row" gap={1} backgroundColor={rowBg}>
                <text fg={isSel ? palette.primary : palette.textMuted}>{prefix}</text>
                <text fg={palette.info}>[peer]</text>
                <text fg={palette.text}>{`${truncateText(p.name, 22)} (${p.status})`}</text>
              </box>
            )
          }
          if (item.kind === "workspace_session") {
            const wsSess = item.session
            const isRun = wsSess.liveStatus.toLowerCase() === "running"
            const isCur = Boolean(attachedSessionId && wsSess.sessionId === attachedSessionId)
            return (
              <box flexDirection="row" gap={1} backgroundColor={rowBg}>
                <text fg={isSel ? palette.primary : palette.textMuted}>{prefix}</text>
                <text fg={isRun ? palette.success : palette.textMuted}>
                  {`[${wsSess.liveStatus}${isCur ? "*" : ""}]`}
                </text>
                <text fg={palette.text}>{`#${wsSess.sessionId}`}</text>
                <text fg={palette.info}>{truncateText(wsSess.confinement, 18)}</text>
              </box>
            )
          }
          const d = item.detail
          return (
            <box flexDirection="row" gap={1} backgroundColor={rowBg}>
              <text fg={isSel ? palette.primary : palette.textMuted}>{prefix}</text>
              <text fg={palette.warning}>[conflict]</text>
              <text fg={palette.text}>{truncatePath(d.path, 30)}</text>
            </box>
          )
        }

        const renderDetailPane = () => {
          if (tab === "session" && (!selected || selected.kind === "staged")) {
            return (
              <box flexDirection="column" gap={1}>
                <text fg={palette.primary}>Verify & Staged Summary</text>
                <text
                  fg={
                    sessionStore.verify.status === "failed"
                      ? palette.error
                      : sessionStore.verify.status === "passed"
                        ? palette.success
                        : palette.textMuted
                  }
                >
                  {`Verify (${sessionStore.verify.tool ?? "check"}): ${sessionStore.verify.status}` +
                    (sessionStore.verify.errorCount > 0
                      ? ` (${sessionStore.verify.errorCount} errors)`
                      : "")}
                </text>
                {sessionStore.verify.summary ? (
                  <text fg={palette.text}>{sessionStore.verify.summary}</text>
                ) : null}
                {((sessionStore.verify.errorLines ?? []) as readonly string[])
                  .slice(0, 6)
                  .map((line: string) => (
                    <text fg={palette.error}>{`  ${line}`}</text>
                  ))}
                {selected?.kind === "staged" ? (
                  <box flexDirection="column" paddingTop={1}>
                    <text fg={palette.secondary}>{`File: ${selected.file.path}`}</text>
                    <text fg={palette.text}>
                      {`${selected.file.kind} · +${selected.file.additions} / -${selected.file.deletions}` +
                        (selected.file.conflict ? " · CONFLICT" : "")}
                    </text>
                  </box>
                ) : null}
              </box>
            )
          }
          if (selected?.kind === "checkpoint") {
            return (
              <box flexDirection="column" gap={1}>
                <text fg={palette.primary}>{`Checkpoint #${selected.checkpoint.id}`}</text>
                <text fg={palette.text}>
                  {`Label: ${selected.checkpoint.label ?? "(unlabeled)"}`}
                </text>
                {selected.checkpoint.createdAt !== undefined ? (
                  <text fg={palette.textMuted}>
                    {`Created: ${String(selected.checkpoint.createdAt)}`}
                  </text>
                ) : null}
              </box>
            )
          }
          if (selected?.kind === "memory") {
            const r = selected.record
            return (
              <box flexDirection="column" gap={1}>
                <text fg={palette.primary}>{r.headline}</text>
                <text fg={r.status === "stale" ? palette.warning : palette.info}>
                  {`${r.kind} · ${r.status} · importance ${Math.round((r.importance ?? 0) * 100)}%` +
                    (r.confidence !== undefined
                      ? ` · confidence ${Math.round(r.confidence * 100)}%`
                      : "")}
                </text>
                {r.body ? <text fg={palette.text}>{r.body}</text> : null}
                {r.paths.length > 0 ? (
                  <text fg={palette.secondary}>{`Paths: ${r.paths.join(", ")}`}</text>
                ) : null}
                {r.symbols && r.symbols.length > 0 ? (
                  <text fg={palette.accent}>{`Symbols: ${r.symbols.join(", ")}`}</text>
                ) : null}
                {r.tags && r.tags.length > 0 ? (
                  <text fg={palette.textMuted}>{`Tags: ${r.tags.join(", ")}`}</text>
                ) : null}
              </box>
            )
          }
          if (selected?.kind === "immune") {
            const f = selected.finding
            return (
              <box flexDirection="column" gap={1}>
                <text fg={f.severity === "high" ? palette.error : palette.warning}>
                  {`[${f.severity.toUpperCase()}] ${f.filePath}${f.symbol ? ` :: ${f.symbol}` : ""}`}
                </text>
                <text fg={palette.textMuted}>{`Source: ${f.source}`}</text>
                <text fg={palette.text}>{f.summary}</text>
                {f.counterexample ? (
                  <box flexDirection="column" paddingTop={1}>
                    <text fg={palette.warning}>Counterexample:</text>
                    <text fg={palette.text}>{f.counterexample}</text>
                  </box>
                ) : null}
              </box>
            )
          }
          if (selected?.kind === "peer") {
            const p = selected.peer
            return (
              <box flexDirection="column" gap={1}>
                <text fg={palette.primary}>{p.name}</text>
                <text fg={palette.text}>{`Session ID: ${p.sessionId}`}</text>
                <text fg={palette.info}>{`Status: ${p.status}`}</text>
              </box>
            )
          }
          if (selected?.kind === "conflict") {
            const d = selected.detail
            return (
              <box flexDirection="column" gap={1}>
                <text fg={palette.warning}>{`Conflict: ${d.path}`}</text>
                {d.symbol ? <text fg={palette.accent}>{`Symbol: ${d.symbol}`}</text> : null}
                {d.peers && d.peers.length > 0 ? (
                  <text fg={palette.text}>{`Peers: ${d.peers.join(", ")}`}</text>
                ) : null}
                {d.summary ? <text fg={palette.text}>{d.summary}</text> : null}
              </box>
            )
          }
          if (selected?.kind === "workspace_session") {
            const s = selected.session
            return (
              <box flexDirection="column" gap={1}>
                <text fg={palette.primary}>{`Session #${s.sessionId}`}</text>
                <text fg={s.liveStatus.toLowerCase() === "running" ? palette.success : palette.textMuted}>
                  {`Status: ${s.liveStatus} · Sandbox: ${s.confinement}`}
                </text>
                {s.remoteAgentUrl ? (
                  <text fg={palette.info}>{`Confined Serve: ${s.remoteAgentUrl}`}</text>
                ) : null}
                {typeof s.pendingCount === "number" ? (
                  <text fg={palette.text}>{`Pending files: ${s.pendingCount}`}</text>
                ) : null}
                <text fg={palette.textMuted}>{`Shadow: ${s.shadowPath}`}</text>
                <text fg={palette.accent}>Run /sessions to start, attach, approve, reject, or stop</text>
              </box>
            )
          }
          return <text fg={palette.textMuted}>No item selected</text>
        }

        return (
          <box flexDirection="column" padding={1} gap={1}>
            <box
              backgroundColor={palette.backgroundPanel}
              border
              borderColor={input.focused ? palette.borderActive : palette.border}
              paddingLeft={1}
              paddingRight={1}
              flexDirection="row"
              justifyContent="space-between"
              gap={1}
            >
              <text fg={palette.primary}>BASALT INSPECTOR</text>
              <box flexDirection="row" gap={2}>
                {renderTabPill("session", "1", "Session", sessionStore.staged.count)}
                {renderTabPill("memory", "2", "Memory", store.stats.total)}
                {renderTabPill("immune", "3", "Immune", immuneStore.stats.total)}
                {renderTabPill("peers", "4", "Peers", sessionStore.peers.active.length)}
                {renderTabPill("sessions", "5", "Sessions", sessionsStore.sessions.length)}
              </box>
              <text fg={palette.textMuted}>
                {input.presentation === "fullscreen" ? "fullscreen" : "panel"}
              </text>
            </box>

            {tab === "memory" ? (
              <box flexDirection="row" gap={1}>
                <text fg={palette.textMuted}>Filter:</text>
                {MEMORY_FILTERS.map((f) => (
                  <text fg={uiStore.memoryFilter === f ? palette.accent : palette.textMuted}>
                    {uiStore.memoryFilter === f ? `[${f}]` : f}
                  </text>
                ))}
              </box>
            ) : tab === "immune" && immuneStore.summary ? (
              <text fg={palette.textMuted}>{immuneStore.summary}</text>
            ) : null}

            <box flexDirection={isWide ? "row" : "column"} gap={1} flexGrow={1}>
              <box
                border
                borderColor={palette.border}
                padding={1}
                flexDirection="column"
                flexGrow={1}
              >
                {items.length > 0 ? (
                  items.slice(0, 18).map((item, idx) => renderItemRow(item, idx))
                ) : (
                  <text fg={palette.textMuted}>{`No items in ${tab} view`}</text>
                )}
              </box>

              <box
                border
                borderColor={palette.border}
                backgroundColor={palette.backgroundPanel}
                padding={1}
                flexDirection="column"
                flexGrow={1}
              >
                {renderDetailPane()}
              </box>
            </box>

            <text fg={palette.textMuted}>
              {tab === "memory"
                ? "1-5/Tab: tabs · j/k: select · m: filter · f: fullscreen · r: refresh · q/Esc: close"
                : "1-5/Tab: tabs · j/k: select · f: fullscreen · r: refresh · q/Esc: close"}
            </text>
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
      activePanelControls = undefined
      unlisten()
      unslotSidebar()
      unslotFooter()
      unslotBanner()
      unslotPanel()
    }
  }
}

export default {
  id: "basalt",
  setup: createTuiSetup(),
}
