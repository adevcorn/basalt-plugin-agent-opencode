# opencode-basalt-plugin

Basalt integration for OpenCode (**`basalt open --agent opencode .`** and managed sessions). Runs inside the OpenCode server and provides:

1. **Native Basalt tool proxy** (`ctx.tool.transform`): connects to `BASALT_MCP_URL` via HTTP JSON-RPC (`initialize` + `tools/list` + `tools/call`) and registers Basalt's session tools natively in OpenCode (so `mcp.basalt` does not need to be duplicated in `opencode.json`).
2. **Built-in tool scoping** (`hideTools`): removes overlapping OpenCode built-ins (`read`, `edit`, `write`, `patch`, `grep`, `glob`, `list` by default) while keeping `bash` governed by `opencode.json` permissions.
3. **Cache-safe bulk observation masking** (`context` hook): keeps the prompt prefix strictly append-only until `maskThresholdChars` (default `480000` chars), then performs a bulk sweep up to `tail` steps from the end.
4. **Deterministic compaction** (`compaction` hook): supplies `event.result.summary` with a zero-LLM-call digest (goal echo, tool-usage ledger, files touched, last assistant state).
5. **Automatic workspace memory + TUI sidebar/toasts** (`execute.after`, `experimental.idle`, `tui.tsx`): tracks edited files and fail→fix pairs off-turn, refreshes affected/stale records (`memory_write`), extracts high-signal `gotcha`/`decision`/`convention` candidates with `memory_search` dedup, stages deterministic `run_summary`, consolidates (`memory_consolidate`), and updates `memory-state.json`.
6. **Opt-in Tier 2 Immune Peer (`immunePeer: true` / `BASALT_IMMUNE_PEER=1`)**: runs off-turn adversarial review via `ctx.experimental.generate.text` over `session_diff`, workspace invariants, and deterministic `get_verifier_report` findings, optionally steers (`immuneAction: "steer"`), and writes `immune-state.json`.
7. **Live Basalt Session dashboard + optional idle `check` (`sessionDashboard`, `autoCheckOnIdle`, `autoCheckAction`)**: surfaces staged files (`session_diff`), latest `verify`/`check` status, checkpoint count/items (`basalt_checkpoint_list`), active peer fleet (`list_sessions`), and `peer_conflict_radar` details in `session-state.json`.
8. **Automatic steer-queue delivery (`autoSteerDelivery`)**: drains `get_steer_queue` on `prompt` / `experimental.idle` and captures piggybacked `steers` from background MCP calls, forwarding them into the active OpenCode session via `ctx.session.synthetic` (`delivery: "steer", resume: false`).
9. **Multi-surface themed TUI (`src/tui.tsx`)**:
   - **`sidebar.content`**: color-coded `BASALT SESSION`, `MEMORIES`, and `IMMUNE` sections using `ctx.theme` (`resolvePalette` with dark/light fallbacks).
   - **`prompt.footer.status`**: always-visible 1-line status pill (`Basalt · N staged +add/-del · check ✓/✗ · N mem`) shown even when the sidebar is collapsed.
   - **`session.composer.top`**: dismissible alert banner shown only on high-severity Immune findings, failed `check`/`verify`, or peer conflicts.
   - **`session.panel` ("Basalt Inspector")**: tabbed interactive side/fullscreen panel (`Session`, `Memory`, `Immune`, `Peers`, `Sessions`) with responsive side-by-side or stacked layout.
   - **Slash commands, command palette & dialogs**: `/basalt [tab]` (or `ctrl+x b`), `/memories` (`/mem`), `/immune`, `/checkpoints` (`/ckpt`), `/sessions` (`/sess`), `/detach` (in `--lobby` attached mode), and `Dismiss Basalt Alert Banner` with fuzzy-searchable `ui.dialog.select` pickers and detail modals.
   - **Blurred desktop alerts**: triggers `ctx.attention.notify` (`when: "blurred"`) on new high Immune findings or failed idle checks.
   - **Basalt Lobby mode (`basalt open --lobby --agent opencode .`)**: launches OpenCode without an initial session; manage running sessions, start **confined** loopback `opencode serve` sessions, attach in the same terminal (`opencode attach <url>`), approve/reject/stop sessions, and `/detach` back to the Lobby.

### Basalt Inspector (`session.panel`) Keybindings

Active when the `Basalt Inspector` panel is focused:

- `1`–`5`, `h`/`l`, `left`/`right`, `tab`/`shift+tab`: switch between `Session`, `Memory`, `Immune`, `Peers`, and `Sessions` tabs
- `j`/`k`, `down`/`up`: move selection in the list pane
- `m`: cycle memory filter (`all` → `stale` → `staged`) on the `Memory` tab
- `f`: toggle panel / fullscreen presentation
- `r`: refresh snapshots (and workspace sessions) from disk
- `q` / `Esc`: close the Inspector panel

## Options

Precedence: **defaults < sibling `config.json` < `BASALT_PLUGIN_OPTIONS` env JSON < `ctx.options`**. `mcpUrl` falls back to `BASALT_MCP_URL`.

| Option | Default | Meaning |
| --- | --- | --- |
| `mcpUrl` | `BASALT_MCP_URL` | Basalt session MCP HTTP endpoint. |
| `tail` | `10` | Assistant steps kept verbatim when bulk masking runs. |
| `minMaskBytes` | `2048` | Only mask tool outputs at least this size. |
| `maskThresholdChars` | `480000` | Bulk-masking threshold in message chars (~120k tokens). Keeps prefix strictly append-only below threshold; `0` disables masking. |
| `scope` | `"basalt"` | `"basalt"` masks only Basalt tool outputs; `"all"` masks every tool output. |
| `maskEveryNSteps` | `1` | Advance mask boundary at most every N steps once over `maskThresholdChars`. |
| `deterministicCompaction` | `true` | Replace the LLM compaction summarizer. |
| `hideTools` | `["read","edit","write","patch","grep","glob","list"]` | Tool names removed from the request entirely. |
| `directTools` | `[]` | Basalt tools promoted to top-level (`codemode: false`); empty by default so all Basalt tools stay in Code Mode. |
| `pinnedTools` | `["orient","read_file","replace_file_content","write_file","search_code","verify","check"]` | Basalt tools pinned in Code Mode (`codemode: { pinned: true }`). |
| `autoMemory` | `true` | Automatically refresh stale memories, extract candidates, stage `run_summary`, and update TUI `memory-state.json` on `experimental.idle`. |
| `memoryLlmExtract` | `true` | Use `ctx.experimental.generate.text` for staleness verdicts and candidate extraction (`false` = deterministic `run_summary` + consolidate only). |
| `memoryModel` | `undefined` | Optional `"providerID/modelID"` or `{ providerID, id }` override for off-turn memory calls (also via `BASALT_MEMORY_MODEL`). When unset, picks the cheapest/fast chat model from the same provider as the active session model (falling back to the session model). |
| `immunePeer` | `false` | Opt-in off-turn Tier 2 adversarial Immune Peer (also via `BASALT_IMMUNE_PEER=1`). |
| `immuneModel` | `undefined` | Optional `"providerID/modelID"` or `{ providerID, id }` override for off-turn immune calls (also via `BASALT_IMMUNE_MODEL`). When unset, uses the active session model. |
| `immuneAction` | `"warn"` | `"warn"` updates TUI sidebar + toast; `"steer"` also notifies the agent via `basalt_steer_peer` on high-severity findings. |
| `sessionDashboard` | `true` | Surface live staged diff, verify/check status, checkpoints, and active peer fleet in TUI `Basalt Session` (`session-state.json`). |
| `autoCheckOnIdle` | `false` | Opt-in zero-token `check` on `experimental.idle` after edits settle (also via `BASALT_AUTO_CHECK=1`). |
| `autoCheckAction` | `"warn"` | `"warn"` updates TUI sidebar + toast; `"steer"` also notifies the agent via `ctx.session.synthetic` on idle check failure (also via `BASALT_AUTO_CHECK_ACTION`). |
| `autoSteerDelivery` | `true` | Automatically deliver Basalt steers (and `get_steer_queue` / piggybacked steers) into OpenCode via `ctx.session.synthetic` without manual polling. |
| `debug` | `false` | When `true`, registers the `basalt_probe` diagnostic tool. |
| `planTool` | `true` | Registers the native `basalt_plan` tool: bounded plan dispatch (`review` → `create` → `next` → `record` → `replan`/`status`/`abort`) with DAG ordering, parallel/peer caps, write-set serialization, retry/replan budgets, and evidence-gated success. |

## Distribution

`src/index.ts` and `src/tui.tsx` are self-contained (type-only `@opencode/plugin` + Node built-ins) and embedded into `plugin-agent-opencode` (`src/lib.rs`) via `include_str!`. When `basalt open --agent opencode .` or a managed session launches OpenCode with `plugin-agent-opencode` installed, Basalt materializes `.opencode/plugins/basalt/{index.ts,tui.tsx,config.json}` into the shadow workspace automatically.

## Development & Tests

```sh
bun install
bun run typecheck
bun test
```
