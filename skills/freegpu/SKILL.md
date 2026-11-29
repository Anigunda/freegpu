---
name: freegpu
description: Allocate, monitor, query, and stop Google Colab GPUs (A100/L4/T4) running llama-server via FreeGPU MCP tools and configure Claude Code, Codex CLI, OpenCode, or Cursor to use the local gateway.
---

# FreeGPU Runbook

Use the FreeGPU MCP tools to provision a Google Colab GPU running `llama-server` behind the local OpenAI/Anthropic gateway at `http://127.0.0.1:11435`.

## Workflow

1. **Verify auth and Compute Units before allocating**
   - Call `freegpu_auth_status` to confirm Google Colab authentication is valid.
   - Call `freegpu_ccu` to check available Colab Compute Units (CCUs) and burn rate.

2. **Select a model that fits the target GPU's VRAM**
   - Call `freegpu_models` to inspect supported models and VRAM requirements:
     - **A100 (80GB):** Fits all models, including `qwen3-coder-next` and `inkling-2-mini-q8`.
     - **L4 (24GB):** Fits `qwen3.6-35b-a3b`, `inkling-2-mini`, `qwen3-coder-30b-a3b`, and `devstral-small-2-24b`.
     - **T4 (16GB):** Fits `gpt-oss-20b`.

3. **Start the GPU and wait until ready**
   - Call `freegpu_start` with the chosen GPU and model.
   - Poll `freegpu_status` until `status === "ready"` and `llama_healthy === true`.

4. **Run inference or wire up a coding agent**
   - Call `freegpu_infer` directly to send prompts to the running `llama-server`, **or**
   - Call `freegpu_setup_agent` to preview config snippets for Claude Code, Codex CLI, OpenCode, Cursor, or Cline (`apply` defaults to `false`). Pass `apply: true` to write the config files with `.bak` backups pointing at `http://127.0.0.1:11435`.

5. **Stop the GPU when finished**
   - Always call `freegpu_stop` (or remind the user to stop the runtime) as soon as work is done so Colab Compute Units are not burned while idle.
