import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENT_PY_SOURCE } from "./agent-py.generated.js";

export interface ModelPreset {
  id: string;
  name: string;
  hf_repo: string;
  hf_file: string;
  size_gb: number;
  min_vram_gb: number;
  default_ctx: number;
  recommended_on: string;
}

export const DEFAULT_PRESETS: ModelPreset[] = [
  {
    id: "qwen3.6-35b-a3b",
    name: "Qwen 3.6 35B",
    hf_repo: "unsloth/Qwen3.6-35B-A3B-GGUF",
    hf_file: "Qwen3.6-35B-A3B-UD-Q4_K_M.gguf",
    size_gb: 20.6,
    min_vram_gb: 22,
    default_ctx: 131072,
    recommended_on: "A100 (80GB) / L4 (24GB)",
  },
  {
    id: "inkling-2-mini-q8",
    name: "Inkling 2 Mini Q8",
    hf_repo: "unsloth/Inkling-2-Mini-GGUF",
    hf_file: "Inkling-2-Mini-UD-Q8_K_XL.gguf",
    size_gb: 21.3,
    min_vram_gb: 26,
    default_ctx: 131072,
    recommended_on: "A100 (80GB VRAM)",
  },
  {
    id: "inkling-2-mini",
    name: "Inkling 2 Mini Q4-XL",
    hf_repo: "unsloth/Inkling-2-Mini-GGUF",
    hf_file: "Inkling-2-Mini-UD-Q4_K_XL.gguf",
    size_gb: 16.4,
    min_vram_gb: 19,
    default_ctx: 131072,
    recommended_on: "L4 (24GB) / A100 (80GB)",
  },
  {
    id: "qwen3-coder-next",
    name: "Qwen 3 Coder Next 80B",
    hf_repo: "unsloth/Qwen3-Coder-Next-GGUF",
    hf_file: "Qwen3-Coder-Next-UD-Q4_K_S.gguf",
    size_gb: 42.9,
    min_vram_gb: 48,
    default_ctx: 131072,
    recommended_on: "A100 (80GB VRAM)",
  },
  {
    id: "qwen3-coder-30b-a3b",
    name: "Qwen 3 Coder 30B",
    hf_repo: "unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF",
    hf_file: "Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf",
    size_gb: 17.3,
    min_vram_gb: 20,
    default_ctx: 131072,
    recommended_on: "A100 / L4 (24GB)",
  },
  {
    id: "nemotron-3.5-30b-a3b",
    name: "Nemotron 3.5 30B",
    hf_repo: "unsloth/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-GGUF",
    hf_file: "NVIDIA-Nemotron-3.5-Lightning-30B-A3B-MXFP4_MOE.gguf",
    size_gb: 21.6,
    min_vram_gb: 24,
    default_ctx: 131072,
    recommended_on: "A100 (80GB) / L4 (24GB)",
  },
  {
    id: "glm-4.7-flash",
    name: "GLM 4.7 Flash 30B",
    hf_repo: "unsloth/GLM-4.7-Flash-GGUF",
    hf_file: "GLM-4.7-Flash-Q4_K_M.gguf",
    size_gb: 17.1,
    min_vram_gb: 20,
    default_ctx: 131072,
    recommended_on: "A100 / L4 (24GB)",
  },
  {
    id: "gpt-oss-20b",
    name: "gpt-oss 20B",
    hf_repo: "unsloth/gpt-oss-20b-GGUF",
    hf_file: "gpt-oss-20b-Q4_K_M.gguf",
    size_gb: 10.8,
    min_vram_gb: 14,
    default_ctx: 131072,
    recommended_on: "T4 (16GB) / L4 / A100",
  },
  {
    id: "devstral-small-2-24b",
    name: "Devstral Small 2 24B",
    hf_repo: "unsloth/Devstral-Small-2-24B-Instruct-2512-GGUF",
    hf_file: "Devstral-Small-2-24B-Instruct-2512-Q4_K_M.gguf",
    size_gb: 13.3,
    min_vram_gb: 16,
    default_ctx: 131072,
    recommended_on: "L4 (24GB) / A100 (80GB)",
  },
  {
    id: "qwen2.5-coder-32b",
    name: "Qwen 2.5 Coder 32B",
    hf_repo: "bartowski/Qwen2.5-Coder-32B-Instruct-GGUF",
    hf_file: "Qwen2.5-Coder-32B-Instruct-Q4_K_M.gguf",
    size_gb: 19.8,
    min_vram_gb: 22,
    default_ctx: 32768,
    recommended_on: "A100 (80GB) / L4 (24GB)",
  },
];

export interface GPUDevice {
  index: number;
  name: string;
  vram_used_mb: number;
  vram_total_mb: number;
  util_percent: number;
  temp_c: number;
  power_watts: number;
}

export interface WorkerTelemetry {
  runtime_name: string;
  jupyter_url: string;
  /** Ephemeral Colab JWT proxy token — kept strictly in memory, NEVER persisted to disk. */
  proxy_token?: string;
  status: string;
  status_detail: string;
  active_model: string;
  hf_repo: string;
  hf_file: string;
  context_size: number;
  gpus: GPUDevice[];
  uptime_seconds: number;
  llama_healthy: boolean;
  last_seen: string;
  recent_logs?: string[];
}

export interface QuotaState {
  colab_total_cu: number;
  colab_remaining_cu: number;
  live_burn_rate_hourly: number;
  synced_from_colab: boolean;
  colab_burn_rate_t4: number;
  colab_burn_rate_l4: number;
  colab_burn_rate_a100: number;
}

export interface ProxyMetrics {
  total_requests: number;
  total_tokens: number;
  last_tokens_per_sec: number;
  last_latency_ms: number;
}

export interface AppConfig {
  port: number;
  preferred_gpu: string;
  active_model_preset: string;
  context_size: number;
  quota: QuotaState;
  metrics: ProxyMetrics;
  active_worker?: WorkerTelemetry;
}

export function defaultPresets(): ModelPreset[] {
  return DEFAULT_PRESETS;
}

export function configDir(): string {
  const override = process.env.FREEGPU_CONFIG_DIR?.trim();
  if (override) {
    return override;
  }
  const home = process.env.HOME?.trim() || os.homedir();
  if (!home) {
    return ".freegpu";
  }
  return path.join(home, ".freegpu");
}

export function configFilePath(): string {
  return path.join(configDir(), "config.json");
}

function createDefaultConfig(): AppConfig {
  return {
    port: 11435,
    preferred_gpu: "A100",
    active_model_preset: "qwen3.6-35b-a3b",
    context_size: 131072,
    quota: {
      colab_total_cu: 100.0,
      colab_remaining_cu: 100.0,
      live_burn_rate_hourly: 0,
      synced_from_colab: false,
      colab_burn_rate_t4: 1.96,
      colab_burn_rate_l4: 4.82,
      colab_burn_rate_a100: 11.76,
    },
    metrics: {
      total_requests: 0,
      total_tokens: 0,
      last_tokens_per_sec: 0,
      last_latency_ms: 0,
    },
  };
}

export function sanitizeWorkerForDisk(worker?: WorkerTelemetry): WorkerTelemetry | undefined {
  if (!worker) return undefined;
  const { proxy_token: _omitted, ...safe } = worker;
  return safe;
}

export function saveConfig(cfg: AppConfig): void {
  const dir = configDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // ignore chmod failures on non-POSIX filesystems
  }

  const serializable: Record<string, unknown> = {
    port: cfg.port,
    preferred_gpu: cfg.preferred_gpu,
    active_model_preset: cfg.active_model_preset,
    context_size: cfg.context_size,
    quota: cfg.quota,
    metrics: cfg.metrics,
  };
  if (cfg.active_worker) {
    serializable.active_worker = sanitizeWorkerForDisk(cfg.active_worker);
  }

  const filePath = configFilePath();
  writeFileSync(filePath, JSON.stringify(serializable, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // ignore chmod failures
  }
}

export function loadOrCreateConfig(): AppConfig {
  const dir = configDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // ignore
  }

  const cfg = createDefaultConfig();
  const filePath = configFilePath();
  if (existsSync(filePath)) {
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<AppConfig>;
      if (typeof parsed.port === "number") cfg.port = parsed.port;
      if (typeof parsed.preferred_gpu === "string") cfg.preferred_gpu = parsed.preferred_gpu;
      if (typeof parsed.active_model_preset === "string") {
        cfg.active_model_preset = parsed.active_model_preset;
      }
      if (typeof parsed.context_size === "number") cfg.context_size = parsed.context_size;
      if (parsed.quota && typeof parsed.quota === "object") {
        cfg.quota = { ...cfg.quota, ...parsed.quota };
      }
      if (parsed.metrics && typeof parsed.metrics === "object") {
        cfg.metrics = { ...cfg.metrics, ...parsed.metrics };
      }
      if (parsed.active_worker && typeof parsed.active_worker === "object") {
        // Never hydrate proxy_token from disk even if a legacy/corrupt file contained one
        const { proxy_token: _ignored, ...rest } = parsed.active_worker;
        cfg.active_worker = rest as WorkerTelemetry;
      }
    } catch {
      // Keep defaults if config.json is unreadable or malformed
    }
  }

  if (!cfg.port || cfg.port <= 0) {
    cfg.port = 11435;
  }
  if (!cfg.preferred_gpu) {
    cfg.preferred_gpu = "A100";
  }
  if (!cfg.active_model_preset) {
    cfg.active_model_preset = "qwen3.6-35b-a3b";
  }
  if (!cfg.context_size || cfg.context_size <= 32768) {
    cfg.context_size = 131072;
  }
  if (!cfg.quota.colab_burn_rate_t4 || cfg.quota.colab_burn_rate_t4 <= 0) {
    cfg.quota.colab_burn_rate_t4 = 1.96;
    cfg.quota.colab_burn_rate_l4 = 4.82;
    cfg.quota.colab_burn_rate_a100 = 11.76;
  }
  if (!cfg.quota.colab_total_cu || cfg.quota.colab_total_cu <= 0) {
    cfg.quota.colab_total_cu = 100.0;
  }

  try {
    saveConfig(cfg);
  } catch {
    // ignore save error during load
  }
  return cfg;
}

export interface ActiveModelSpec {
  id: string;
  hf_repo: string;
  hf_file: string;
  context_size: number;
}

export function getActiveModelSpec(cfg: AppConfig): ActiveModelSpec {
  const ctxSize = cfg.context_size > 0 ? cfg.context_size : 32768;
  const match = DEFAULT_PRESETS.find((p) => p.id === cfg.active_model_preset);
  const preset = match ?? DEFAULT_PRESETS[0];
  return {
    id: preset.id,
    hf_repo: preset.hf_repo,
    hf_file: preset.hf_file,
    context_size: ctxSize,
  };
}

export interface BootOptions {
  model_id: string;
  hf_repo: string;
  hf_file: string;
  context_size: number;
}

export function currentAgentPy(): string {
  const localPath = path.resolve(process.cwd(), "internal", "worker", "agent.py");
  try {
    if (existsSync(localPath)) {
      const content = readFileSync(localPath, "utf8");
      if (content.length > 100) {
        return content;
      }
    }
  } catch {
    // fallback to embedded source
  }
  return AGENT_PY_SOURCE;
}

export function generateBootScript(opts: BootOptions): string {
  const header = [
    "#!/usr/bin/env python3",
    "import os",
    `os.environ.setdefault("FREEGPU_MODEL_ID", ${JSON.stringify(opts.model_id)})`,
    `os.environ.setdefault("FREEGPU_HF_REPO", ${JSON.stringify(opts.hf_repo)})`,
    `os.environ.setdefault("FREEGPU_HF_FILE", ${JSON.stringify(opts.hf_file)})`,
    `os.environ.setdefault("FREEGPU_CTX_SIZE", ${JSON.stringify(String(opts.context_size))})`,
    "",
  ].join("\n");
  return `${header}\n${currentAgentPy()}`;
}

export function accountTelemetryTick(
  cfg: AppConfig,
  telemetry: WorkerTelemetry,
  lastAccountedMs: number
): number {
  const nowMs = Date.now();
  const nextTelemetry: WorkerTelemetry = {
    ...telemetry,
    last_seen: new Date(nowMs).toISOString(),
  };

  if (cfg.active_worker && lastAccountedMs > 0) {
    const elapsedHours = (nowMs - lastAccountedMs) / 3_600_000;
    if (elapsedHours > 0 && elapsedHours < 2.0 / 60.0) {
      let burnRate = cfg.quota.colab_burn_rate_l4;
      for (const g of nextTelemetry.gpus ?? []) {
        const lower = (g.name ?? "").toLowerCase();
        if (lower.includes("a100")) {
          burnRate = cfg.quota.colab_burn_rate_a100;
          break;
        }
        if (lower.includes("t4")) {
          burnRate = cfg.quota.colab_burn_rate_t4;
          break;
        }
      }
      cfg.quota.colab_remaining_cu = Math.max(
        0,
        cfg.quota.colab_remaining_cu - elapsedHours * burnRate
      );
    }
  }

  cfg.active_worker = nextTelemetry;
  try {
    saveConfig(cfg);
  } catch {
    // ignore save error
  }
  return nowMs;
}
