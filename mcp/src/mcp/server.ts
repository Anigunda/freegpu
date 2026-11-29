import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { configureAgent, type AgentTarget } from "../core/agent-setup.js";
import { getAuthStatus, startInteractivePKCELogin } from "../core/auth.js";
import {
  deleteColabRuntimes,
  fetchColabCCUInfo,
  fetchDirectColabTelemetry,
  inspectColabAPI,
  sanitizeRuntimeForPublic,
  sleep,
  spinUpColabRuntimeHeadless,
} from "../core/colab.js";
import {
  defaultPresets,
  generateBootScript,
  getActiveModelSpec,
  loadOrCreateConfig,
  sanitizeWorkerForDisk,
  saveConfig,
} from "../core/config.js";
import { FreeGPUGateway, getSharedGateway } from "../core/gateway.js";

function buildStatusSnapshot(gateway: FreeGPUGateway) {
  const cfg = gateway.reloadConfig();
  const active = getActiveModelSpec(cfg);
  const worker = sanitizeWorkerForDisk(cfg.active_worker);
  const lastSeenMs = worker?.last_seen ? Date.parse(worker.last_seen) : 0;
  const workerOnline = Boolean(
    worker?.jupyter_url && Number.isFinite(lastSeenMs) && Date.now() - lastSeenMs < 45_000
  );

  return {
    gateway_mode: gateway.getMode(),
    port: cfg.port,
    local_openai_url: `http://127.0.0.1:${cfg.port}/v1`,
    preferred_gpu: cfg.preferred_gpu,
    active_model: active,
    worker_online: workerOnline,
    active_worker: worker ?? null,
    quota: cfg.quota,
    metrics: cfg.metrics,
  };
}

function jsonResult(data: unknown, isError = false) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createFreeGPUMcpServer(gateway: FreeGPUGateway = getSharedGateway()): McpServer {
  const server = new McpServer({
    name: "freegpu",
    version: "1.1.0",
  });

  // 1. freegpu_auth_status
  server.registerTool(
    "freegpu_auth_status",
    {
      title: "FreeGPU Auth Status",
      description:
        "Check Google authentication state for FreeGPU (native OAuth, ADC, or gcloud CLI) and optionally inspect Colab GPU eligibility.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        inspect_colab: z
          .boolean()
          .optional()
          .describe("Also query colaboratory.googleapis.com for eligible GPUs and active runtimes."),
      },
    },
    async ({ inspect_colab }) => {
      try {
        const auth = await getAuthStatus();
        if (!inspect_colab) {
          return jsonResult(auth);
        }
        const colab = await inspectColabAPI();
        return jsonResult({ auth, colab });
      } catch (err) {
        return jsonResult({ ok: false, error: errorMessage(err) }, true);
      }
    }
  );

  // 2. freegpu_login
  server.registerTool(
    "freegpu_login",
    {
      title: "FreeGPU Google Login",
      description:
        "Start interactive Google OAuth2 PKCE sign-in on an ephemeral localhost port (or gcloud application-default login fallback).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        timeout_seconds: z
          .number()
          .int()
          .min(10)
          .max(600)
          .optional()
          .describe("Timeout in seconds to wait for browser OAuth completion (default: 120)."),
      },
    },
    async ({ timeout_seconds }) => {
      try {
        const res = await startInteractivePKCELogin({
          timeoutMs: (timeout_seconds ?? 120) * 1000,
        });
        return jsonResult(res);
      } catch (err) {
        return jsonResult({ ok: false, error: errorMessage(err) }, true);
      }
    }
  );

  // 3. freegpu_models
  server.registerTool(
    "freegpu_models",
    {
      title: "FreeGPU Models",
      description:
        "List all 10 curated GGUF coding model presets, or set the active model preset for future/new GPU sessions.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        select: z
          .string()
          .optional()
          .describe("Optional model preset ID to set as active (e.g. qwen3.6-35b-a3b)."),
      },
    },
    async ({ select }) => {
      try {
        const cfg = gateway.reloadConfig();
        const presets = defaultPresets();
        if (select) {
          const match = presets.find((p) => p.id === select);
          if (!match) {
            return jsonResult(
              {
                ok: false,
                error: `Unknown model preset '${select}'. Available: ${presets.map((p) => p.id).join(", ")}`,
              },
              true
            );
          }
          cfg.active_model_preset = match.id;
          cfg.context_size = match.default_ctx;
          saveConfig(cfg);
        }
        const active = getActiveModelSpec(cfg);
        return jsonResult({
          active_model: active,
          preferred_gpu: cfg.preferred_gpu,
          presets,
        });
      } catch (err) {
        return jsonResult({ ok: false, error: errorMessage(err) }, true);
      }
    }
  );

  // 4. freegpu_start
  server.registerTool(
    "freegpu_start",
    {
      title: "Start Colab GPU",
      description:
        "Allocate a Google Colab GPU runtime (A100/L4/T4), bootstrap CUDA llama-server + GGUF model, and start the local OpenAI-compatible gateway.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        gpu: z
          .enum(["A100", "L4", "T4", "G4"])
          .optional()
          .describe("Preferred GPU accelerator (default from config, usually A100)."),
        model: z
          .string()
          .optional()
          .describe("Optional model preset ID (e.g. qwen3.6-35b-a3b, gpt-oss-20b)."),
        context_size: z
          .number()
          .int()
          .min(4096)
          .max(262144)
          .optional()
          .describe("Override context window size."),
        port: z
          .number()
          .int()
          .min(1)
          .max(65535)
          .optional()
          .describe("Local OpenAI gateway port (default: 11435)."),
        wait_for_ready: z
          .boolean()
          .optional()
          .describe("Wait until llama-server reports ready (default: false)."),
      },
    },
    async ({ gpu, model, context_size, port, wait_for_ready }) => {
      try {
        const cfg = gateway.reloadConfig();
        if (gpu) {
          cfg.preferred_gpu = gpu.toUpperCase();
        }
        if (model) {
          const match = defaultPresets().find((p) => p.id === model);
          if (!match) {
            return jsonResult({ ok: false, error: `Unknown model preset '${model}'` }, true);
          }
          cfg.active_model_preset = match.id;
        }
        if (context_size) {
          cfg.context_size = context_size;
        }
        if (port) {
          cfg.port = port;
        }
        saveConfig(cfg);

        const gatewayMode = await gateway.ensureStarted(cfg.port);
        gateway.clearStoppingCooldown();

        const spec = getActiveModelSpec(cfg);
        gateway.setActiveWorker({
          runtime_name: "",
          jupyter_url: "",
          status: "booting",
          status_detail: `Allocating Colab ${cfg.preferred_gpu} GPU...`,
          active_model: spec.id,
          hf_repo: spec.hf_repo,
          hf_file: spec.hf_file,
          context_size: spec.context_size,
          gpus: [],
          uptime_seconds: 0,
          llama_healthy: false,
          last_seen: new Date().toISOString(),
        });

        const bootScript = generateBootScript({
          model_id: spec.id,
          hf_repo: spec.hf_repo,
          hf_file: spec.hf_file,
          context_size: spec.context_size,
        });

        const rt = await spinUpColabRuntimeHeadless(cfg.preferred_gpu, bootScript);
        gateway.setActiveWorker({
          runtime_name: rt.name,
          jupyter_url: rt.connectionInfo?.url ?? "",
          proxy_token: rt.connectionInfo?.token ?? "",
          status: "booting",
          status_detail: `${cfg.preferred_gpu} allocated // starting llama-server...`,
          active_model: spec.id,
          hf_repo: spec.hf_repo,
          hf_file: spec.hf_file,
          context_size: spec.context_size,
          gpus: [],
          uptime_seconds: 0,
          llama_healthy: false,
          last_seen: new Date().toISOString(),
        });

        let latestTelemetry = sanitizeWorkerForDisk(gateway.getConfig().active_worker);
        if (wait_for_ready) {
          const deadline = Date.now() + 300_000;
          while (Date.now() < deadline) {
            await sleep(3000);
            try {
              const t = await fetchDirectColabTelemetry(
                rt.name,
                rt.connectionInfo?.url ?? "",
                rt.connectionInfo?.token ?? ""
              );
              gateway.setActiveWorker(t);
              latestTelemetry = sanitizeWorkerForDisk(t);
              if (t.status === "ready" || t.status === "error") {
                break;
              }
            } catch {
              // continue waiting while worker boots
            }
          }
        }

        return jsonResult({
          ok: true,
          gateway_mode: gatewayMode,
          local_openai_url: `http://127.0.0.1:${gateway.getPort()}/v1`,
          runtime: sanitizeRuntimeForPublic(rt),
          worker: latestTelemetry,
        });
      } catch (err) {
        return jsonResult({ ok: false, error: errorMessage(err) }, true);
      }
    }
  );

  // 5. freegpu_status
  server.registerTool(
    "freegpu_status",
    {
      title: "FreeGPU Status",
      description:
        "Get current FreeGPU gateway status, active Colab GPU telemetry, model config, and inference metrics.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        refresh: z
          .boolean()
          .optional()
          .describe("Poll Colab telemetry directly before returning status (default: true)."),
      },
    },
    async ({ refresh }) => {
      try {
        gateway.reloadConfig();
        if (refresh !== false) {
          await gateway.pollTelemetryTick(true);
        }
        return jsonResult(buildStatusSnapshot(gateway));
      } catch (err) {
        return jsonResult({ ok: false, error: errorMessage(err) }, true);
      }
    }
  );

  // 6. freegpu_ccu
  server.registerTool(
    "freegpu_ccu",
    {
      title: "FreeGPU Colab Compute Units",
      description:
        "Fetch live Google Colab Compute Units (CCU) balance, hourly burn rate, eligible GPUs, and estimated hours remaining.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const info = await fetchColabCCUInfo();
        const cfg = gateway.reloadConfig();
        cfg.quota.colab_remaining_cu = info.currentBalance;
        cfg.quota.live_burn_rate_hourly = info.consumptionRateHourly;
        cfg.quota.synced_from_colab = true;
        if (info.currentBalance > cfg.quota.colab_total_cu) {
          if (info.currentBalance <= 500) {
            cfg.quota.colab_total_cu = 500;
          } else {
            cfg.quota.colab_total_cu = (Math.floor(info.currentBalance / 100) + 1) * 100;
          }
        }
        saveConfig(cfg);

        const round1 = (v: number) => Math.round(v * 10) / 10;
        return jsonResult({
          current_balance: info.currentBalance,
          consumption_rate_hourly: info.consumptionRateHourly,
          assignments_count: info.assignmentsCount,
          eligible_gpus: info.eligibleGpus,
          estimated_hours: {
            t4: round1(info.currentBalance / cfg.quota.colab_burn_rate_t4),
            l4: round1(info.currentBalance / cfg.quota.colab_burn_rate_l4),
            a100: round1(info.currentBalance / cfg.quota.colab_burn_rate_a100),
          },
        });
      } catch (err) {
        return jsonResult({ ok: false, error: errorMessage(err) }, true);
      }
    }
  );

  // 7. freegpu_stop
  server.registerTool(
    "freegpu_stop",
    {
      title: "Stop Colab GPU",
      description:
        "Delete active Google Colab GPU runtime(s) to stop Compute Unit consumption immediately.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        runtime_name: z
          .string()
          .optional()
          .describe("Optional specific Colab runtime name to delete; omits to delete all runtimes."),
      },
    },
    async ({ runtime_name }) => {
      try {
        gateway.setStoppingCooldown(25_000);
        const deleted = await deleteColabRuntimes(runtime_name ?? "");
        gateway.setStoppingCooldown(25_000);
        return jsonResult({
          ok: true,
          deleted,
          message: `Stopped ${deleted} Colab GPU runtime(s)`,
        });
      } catch (err) {
        return jsonResult({ ok: false, error: errorMessage(err) }, true);
      }
    }
  );

  // 8. freegpu_infer
  server.registerTool(
    "freegpu_infer",
    {
      title: "FreeGPU Inference",
      description:
        "Run an OpenAI-compatible chat completion directly against the active Colab GPU llama-server (via direct bridge or attached local gateway).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        prompt: z.string().optional().describe("Single user prompt string."),
        system: z.string().optional().describe("Optional system prompt."),
        messages: z
          .array(
            z.object({
              role: z.string(),
              content: z.string(),
            })
          )
          .optional()
          .describe("Explicit chat messages array (overrides prompt if provided)."),
        model: z.string().optional().describe("Optional model ID override."),
        temperature: z.number().min(0).max(2).optional(),
        max_tokens: z.number().int().min(1).max(65536).optional(),
      },
    },
    async ({ prompt, system, messages, model, temperature, max_tokens }) => {
      try {
        const finalMessages: Array<{ role: string; content: string }> = [];
        if (messages && messages.length > 0) {
          if (system) {
            finalMessages.push({ role: "system", content: system });
          }
          finalMessages.push(...messages);
        } else if (prompt) {
          if (system) {
            finalMessages.push({ role: "system", content: system });
          }
          finalMessages.push({ role: "user", content: prompt });
        } else {
          return jsonResult(
            { ok: false, error: "Provide either 'prompt' or a non-empty 'messages' array." },
            true
          );
        }

        await gateway.ensureStarted();
        const result = await gateway.directInfer({
          messages: finalMessages,
          model,
          temperature,
          max_tokens,
        });

        let replyText = result.raw_text;
        let reasoningText: string | undefined = undefined;
        let finishReason: string | undefined = undefined;
        let usage: unknown = undefined;
        if (result.body && typeof result.body === "object") {
          const obj = result.body as {
            choices?: Array<{
              message?: { content?: string; reasoning_content?: string };
              finish_reason?: string;
            }>;
            usage?: unknown;
          };
          const choice = obj.choices?.[0];
          const content = choice?.message?.content;
          if (typeof content === "string") {
            replyText = content;
          }
          if (typeof choice?.message?.reasoning_content === "string" && choice.message.reasoning_content) {
            reasoningText = choice.message.reasoning_content;
          }
          if (typeof choice?.finish_reason === "string") {
            finishReason = choice.finish_reason;
          }
          usage = obj.usage;
        }

        return jsonResult({
          ok: true,
          content: replyText,
          ...(reasoningText !== undefined ? { reasoning_content: reasoningText } : {}),
          ...(finishReason !== undefined ? { finish_reason: finishReason } : {}),
          latency_ms: result.latency_ms,
          tokens_per_sec: result.tokens_per_sec,
          usage,
        });
      } catch (err) {
        return jsonResult({ ok: false, error: errorMessage(err) }, true);
      }
    }
  );

  // 9. freegpu_setup_agent
  server.registerTool(
    "freegpu_setup_agent",
    {
      title: "Setup Coding Agent",
      description:
        "Preview or safely merge FreeGPU configuration (with .bak backups) for opencode, antigravity, codex, claude, cursor, cline, or all. Defaults to apply: false (preview snippets only); pass apply: true to write config files.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        agent: z
          .enum(["opencode", "antigravity", "codex", "claude", "cursor", "cline", "all"])
          .describe("Target coding agent to configure."),
        port: z.number().int().min(1).max(65535).optional(),
        model: z.string().optional(),
        set_default_model: z.boolean().optional(),
        apply: z
          .boolean()
          .optional()
          .describe(
            "Write config files to disk with .bak backups (default: false, previews snippets only). Pass true to write config files."
          ),
      },
    },
    async ({ agent, port, model, set_default_model, apply }) => {
      try {
        const entries = configureAgent(agent as AgentTarget, {
          port,
          activeModelId: model,
          setDefaultModel: set_default_model,
          apply,
        });
        return jsonResult({
          ok: true,
          configured: entries,
        });
      } catch (err) {
        return jsonResult({ ok: false, error: errorMessage(err) }, true);
      }
    }
  );

  // Resource 1: freegpu://status
  server.registerResource(
    "freegpu-status",
    "freegpu://status",
    {
      title: "FreeGPU Status",
      description: "Live FreeGPU gateway configuration, worker telemetry, quota, and metrics.",
      mimeType: "application/json",
    },
    async (uri) => {
      const payload = buildStatusSnapshot(gateway);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
  );

  // Resource 2: freegpu://models
  server.registerResource(
    "freegpu-models",
    "freegpu://models",
    {
      title: "FreeGPU Model Presets",
      description: "Curated GGUF coding model presets supported by FreeGPU.",
      mimeType: "application/json",
    },
    async (uri) => {
      const cfg = loadOrCreateConfig();
      const payload = {
        active_model: getActiveModelSpec(cfg),
        presets: defaultPresets(),
      };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
  );

  return server;
}

export async function runMcpServer(): Promise<void> {
  const gateway = getSharedGateway();
  await gateway.ensureStarted().catch((err) => {
    console.error(`[mcp] Gateway attach/start warning: ${errorMessage(err)}`);
  });
  const server = createFreeGPUMcpServer(gateway);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[mcp] FreeGPU MCP server connected over stdio");
}
