# freegpu — Memory Snapshot (Updated 2026-11-29)

## 1. Project Overview & Current Release (`v1.1.0`)
- **Repository**: `https://github.com/Anigunda/freegpu` (MIT License).
- **Current Release (`v1.1.0`)**:
  - Commit `8e08cf7`, git tag `v1.1.0`.
  - GitHub Release live at `https://github.com/Anigunda/freegpu/releases/tag/v1.1.0` with `FreeGPU-v1.1.0-arm64.dmg` (`4,077,176` bytes, SHA-256 `ef1307d70a6553c3d8371494404ff0ed5b49379c99629c7dff21ccadb9804e58`).
- **Distribution Decision (Intentional)**:
  - Keep GitHub-backed `npx -y github:Anigunda/freegpu` (no npm publish of `freegpu-mcp`).
  - `mcp/dist/cli.cjs` is tracked in git and `package.json` `"files"` explicitly allowlists only runtime/plugin assets (`mcp/dist`, `internal/worker/agent.py`, `skills`, `plugin.json`, `mcp_config.json`, `.claude-plugin`, `assets/logo.svg`, `README.md`, `LICENSE`).
- **Antigravity Plugin Marketplace**:
  - Submitted; `agy plugin validate --strict` passes with 0 errors and 0 warnings (`skills 1 · mcpServers 1`).

---

## 2. Architecture & Verified Capabilities

### Universal Zero-Binary MCP Server (`mcp/`)
- **Bundled CLI**: Built via `mcp/scripts/build.mjs` → `mcp/dist/cli.cjs` (`package.json` `bin: {"freegpu-mcp": "./mcp/dist/cli.cjs"}`, zero runtime npm dependencies).
- **`mcp/src/core/config.ts`**:
  - 10 curated GGUF presets matching Go (`qwen3.6-35b-a3b`, `inkling-2-mini-q8`, `inkling-2-mini`, `qwen3-coder-next`, `qwen3-coder-30b-a3b`, `nemotron-3.5-30b-a3b`, `glm-4.7-flash`, `gpt-oss-20b`, `devstral-small-2-24b`, `qwen2.5-coder-32b`).
  - Config dir `FREEGPU_CONFIG_DIR || ~/.freegpu`.
  - Strips `proxy_token` before `0600` disk save.
  - Embeds `internal/worker/agent.py` via `mcp/scripts/sync-agent.mjs` → `mcp/src/core/agent-py.generated.ts` (gitignored).
- **`mcp/src/core/auth.ts`**:
  - PKCE OAuth2 (`crypto.timingSafeEqual` for `state`, `server.closeAllConnections?.()`, truncated callback error HTML).
  - macOS Keychain via `security -i` stdin (no argv secret exposure), `oauth_token.json` fallback, pure-Node ADC refresh (macOS/Linux/Windows), and `gcloud` CLI fallback.
- **`mcp/src/core/colab.ts`**:
  - `ws` WebSocket terminal bootstrap (zero host `python3`), `isValidRuntimeName`, `assertTrustedColabUrl`, CCU lookup, headless runtime spin-up/teardown, telemetry, and streaming inference.
- **`mcp/src/core/gateway.ts`**:
  - Singleton attach-or-host HTTP gateway on `127.0.0.1:11435` (`FREEGPU_PORT` override).
  - Host/Origin guards, cross-process `reloadConfig()` + stale `proxy_token` rehydration, JSON `"stream"` detection, and `directInfer()`.
- **`mcp/src/core/agent-setup.ts`**:
  - `stripJSONC`, `detectInstalledAgents()`, and `configureAgent` for `opencode`, `antigravity`, `codex`, `claude`, `cursor`, `cline`, and `all`.
  - Preview-first (`apply: false` default) with `.bak` backups when `apply: true`.
- **`mcp/src/mcp/server.ts`**:
  - 9 MCP tools (`freegpu_auth_status`, `freegpu_login`, `freegpu_models`, `freegpu_start`, `freegpu_status`, `freegpu_ccu`, `freegpu_stop`, `freegpu_infer` with `reasoning_content` + `finish_reason`, `freegpu_setup_agent`) with MCP annotations + 2 resources (`freegpu://status`, `freegpu://models`).
- **`mcp/src/cli.ts`**:
  - Commands: `init [--agent <name|all>] [--local] [--dry-run] [--login] [--port N]`, `serve [--port N]` / `--gateway-only`, default `mcp` stdio, `--version`, `--help`.

### Go Desktop App & Multi-Protocol Gateway (`main.go`, `internal/`)
- **`internal/server/proxy.go` & `internal/server/server.go`**:
  - POST allowlist for 6 endpoints (`/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/responses`), `GET /v1/models`, and unauthenticated read-only `GET /health`.
- **Security Hardening**:
  - `isAllowedLocalHost` & `guardLocalProxyRequest` (Host + Origin anti-DNS-rebinding/CSRF `403`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`).
  - `isValidRuntimeName` & `isTrustedColabURL` in `internal/provider/colab_api.go` (`https:` + `colab.dev`, `*.colab.dev`, `*.googleusercontent.com`, `*.colab.research.google.com`).
- **Tests**: Unit tests in `internal/server/proxy_test.go`.

### Multi-Agent Manifests & Visual Assets
- `plugin.json` (Antigravity schema v1, `version: "1.1.0"`, `logo: "assets/logo.svg"`, `suggestedPrompts`), `mcp_config.json`, `.claude-plugin/plugin.json` (inline `mcpServers` using `${CLAUDE_PLUGIN_ROOT}/mcp/dist/cli.cjs`), `skills/freegpu/SKILL.md`, `assets/logo.svg`, and `assets/architecture.svg` (embedded in `README.md`).

---

## 3. Verified Local Integrations & Live E2E State (2026-11-29)
- **Antigravity plugin**: Installed & enabled at `~/.gemini/config/plugins/freegpu` (`1.1.0`).
- **OpenCode MCP**: Wired in `~/.config/opencode/opencode.jsonc` (`mcp.servers.freegpu`, `type: "local"`).
- **Default local `~/.freegpu/config.json` preferences**: `preferred_gpu: "A100"`, `active_model_preset: "inkling-2-mini-q8"`, `0` active Colab runtimes running.
- **Live Colab E2E**: Verified Colab T4 + `gpt-oss-20b` (`52.1 tok/s` via `freegpu_infer`, native Anthropic `POST /v1/messages` `200`, `opencode run --standalone --model freegpu/gpt-oss-20b`, full teardown verified).

---

## 4. Build, Validation & Release Commands
- `npm run build:mcp && npm test`
- `go vet ./... && go test -count=1 ./...`
- `python3 -m py_compile internal/worker/agent.py`
- `agy plugin validate --strict .`
- `make dmg` (outputs `dist/FreeGPU-v<version>-arm64.dmg`)

---

## 5. Critical Gotchas & Invariants (Do Not Regress)
- **Anchored `.gitignore` rules**: Keep `/freegpu` and `/dist/` anchored with leading slashes so `skills/freegpu/SKILL.md` and `mcp/dist/cli.cjs` stay tracked for GitHub `npx` installs.
- **No root `.mcp.json`**: Keep Claude Code's `mcpServers` inline in `.claude-plugin/plugin.json` so `agy plugin validate --strict` stays at 0 warnings alongside `mcp_config.json`.
- **MCP stdio purity**: Never use `console.log()` in `mcp/src/`; stdout is reserved exclusively for JSON-RPC frames.
- **Token hygiene**: Never persist `proxy_token` or OAuth secrets to `~/.freegpu/config.json` or git; `proxy_token` stays ephemeral in memory.
- **Thinking models (`gpt-oss-20b`, etc.)**: Reasoning tokens can appear in `choices[0].message.reasoning_content` while `content` is empty at low `max_tokens`; `freegpu_infer` preserves `reasoning_content` and `finish_reason`.
- **GPU cost safety**: Always confirm before allocating Colab GPUs and run `freegpu_stop` when finished to preserve Compute Units.

---

## 6. Optional Future Enhancements (Not Blocking)
- Optional future `npm publish` of `freegpu-mcp` if a shorter `npx -y freegpu-mcp` command is ever desired (currently intentionally kept on `github:Anigunda/freegpu`).
- Manual GitHub profile UI polish on `github.com/Anigunda` (pinning top 6 repos + adding bio/website/LinkedIn, which lack public API/token scope).
