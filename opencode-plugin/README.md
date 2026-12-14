# opencode-basalt-plugin

Basalt integration for OpenCode (**`basalt open --agent opencode .`** and managed sessions). Runs inside the OpenCode server and provides:

1. **Native Basalt tool proxy** (`ctx.tool.transform`): connects to `BASALT_MCP_URL` via HTTP JSON-RPC (`initialize` + `tools/list` + `tools/call`) and registers Basalt's session tools natively in OpenCode (so `mcp.basalt` does not need to be duplicated in `opencode.json`).
2. **Built-in tool scoping** (`hideTools`): removes overlapping OpenCode built-ins (`read`, `edit`, `write`, `patch`, `grep`, `glob`, `list` by default) while keeping `bash` governed by `opencode.json` permissions.
3. **Tail-window observation masking** (`context` hook): implements the Complexity-Trap strategy (arXiv 2508.21433) — keeps the last `tail` assistant steps verbatim and replaces older Basalt tool outputs with placeholders pointing back to `orient` / `read_file(delta)`. Tracks `maskedThrough` per session so intermediate turns between `maskEveryNSteps` advances preserve provider prompt caches.
4. **Deterministic compaction** (`compaction` hook): supplies `event.result.summary` with a zero-LLM-call digest (goal echo, tool-usage ledger, files touched, last assistant state).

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
| `debug` | `false` | When `true`, registers the `basalt_probe` diagnostic tool. |

## Distribution

`src/index.ts` is self-contained (only `@opencode/plugin` and Node built-ins) and embedded into `plugin-agent-opencode` (`src/lib.rs`) via `include_str!`. When `basalt open --agent opencode .` or a managed session launches OpenCode with `plugin-agent-opencode` installed, Basalt materializes `.opencode/plugins/basalt/index.ts` and `.opencode/plugins/basalt/config.json` into the shadow workspace automatically.

## Development & Tests

```sh
bun install
bun run typecheck
bun test
```
