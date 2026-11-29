import http from "node:http";
import {
  accountTelemetryTick,
  defaultPresets,
  getActiveModelSpec,
  loadOrCreateConfig,
  saveConfig,
  type AppConfig,
  type WorkerTelemetry,
} from "./config.js";
import {
  extractPredictedPerSecond,
  fetchDirectColabTelemetry,
  streamInferenceOverColab,
} from "./colab.js";

const MAX_BODY_BYTES = 64 * 1024 * 1024; // 64 MiB

const ALLOWED_POST_PATHS = new Set([
  "/v1/chat/completions",
  "/v1/completions",
  "/v1/embeddings",
  "/v1/responses",
  "/v1/messages",
  "/v1/messages/count_tokens",
]);

export function isAllowedLocalHost(hostHeader: string): boolean {
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return false;
  let host = trimmed;
  if (trimmed.startsWith("[")) {
    const endBracket = trimmed.indexOf("]");
    if (endBracket === -1) return false;
    const after = trimmed.slice(endBracket + 1);
    if (after && !/^:\d+$/.test(after)) return false;
    host = trimmed.slice(1, endBracket);
  } else if (trimmed !== "::1") {
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx !== -1) {
      const portPart = trimmed.slice(colonIdx + 1);
      if (!/^\d+$/.test(portPart)) return false;
      host = trimmed.slice(0, colonIdx);
    }
  }
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

export function isAllowedOrigin(origin: string, port: number): boolean {
  const normalized = origin.trim().toLowerCase();
  return normalized === `http://127.0.0.1:${port}` || normalized === `http://localhost:${port}`;
}

export type GatewayMode = "stopped" | "hosted" | "attached";

export interface HealthResponse {
  ok: boolean;
  app: string;
  port: number;
  status: string;
  active_model: string;
  llama_healthy: boolean;
}

export interface DirectInferParams {
  messages: Array<{ role: string; content: string }>;
  model?: string;
  temperature?: number;
  max_tokens?: number;
}

export interface DirectInferResult {
  status: number;
  body: unknown;
  raw_text: string;
  latency_ms: number;
  tokens_per_sec: number;
}

export class FreeGPUGateway {
  private cfg: AppConfig;
  private server: http.Server | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private mode: GatewayMode = "stopped";
  private lastAccountedMs = 0;
  private stoppingUntilMs = 0;
  private pollInFlight = false;

  constructor(cfg?: AppConfig) {
    this.cfg = cfg ?? loadOrCreateConfig();
  }

  getConfig(): AppConfig {
    return this.cfg;
  }

  reloadConfig(): AppConfig {
    const prevWorker = this.cfg.active_worker;
    const loaded = loadOrCreateConfig();
    if (
      prevWorker?.proxy_token &&
      loaded.active_worker &&
      loaded.active_worker.runtime_name === prevWorker.runtime_name
    ) {
      loaded.active_worker.proxy_token = prevWorker.proxy_token;
    }
    this.cfg = loaded;
    return this.cfg;
  }

  getMode(): GatewayMode {
    return this.mode;
  }

  getPort(): number {
    return this.cfg.port;
  }

  setStoppingCooldown(ms = 25_000): void {
    this.stoppingUntilMs = Date.now() + ms;
    this.cfg.active_worker = undefined;
    this.cfg.metrics.last_tokens_per_sec = 0;
    this.cfg.metrics.last_latency_ms = 0;
    try {
      saveConfig(this.cfg);
    } catch {
      // ignore
    }
  }

  clearStoppingCooldown(): void {
    this.stoppingUntilMs = 0;
    this.cfg.metrics.last_tokens_per_sec = 0;
    this.cfg.metrics.last_latency_ms = 0;
  }

  setActiveWorker(worker: WorkerTelemetry): void {
    this.lastAccountedMs = accountTelemetryTick(this.cfg, worker, this.lastAccountedMs);
  }

  private async probeExistingGateway(port: number): Promise<boolean> {
    for (const probePath of ["/health", "/v1/models"]) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1200);
        const resp = await fetch(`http://127.0.0.1:${port}${probePath}`, {
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (resp.ok) {
          const text = await resp.text();
          if (probePath === "/health") {
            const data = JSON.parse(text) as Partial<HealthResponse>;
            if (data.ok && data.app === "freegpu") {
              return true;
            }
          } else if (text.includes("freegpu-colab")) {
            return true;
          }
        }
      } catch {
        // try next probe
      }
    }
    return false;
  }

  async ensureStarted(portOverride?: number): Promise<GatewayMode> {
    if (portOverride && portOverride > 0) {
      this.cfg.port = portOverride;
    } else {
      const envPort = Number.parseInt(process.env.FREEGPU_PORT ?? "", 10);
      if (Number.isFinite(envPort) && envPort > 0 && envPort <= 65535) {
        this.cfg.port = envPort;
      }
    }

    if (this.mode === "hosted" && this.server) {
      return "hosted";
    }

    const port = this.cfg.port;
    if (await this.probeExistingGateway(port)) {
      this.mode = "attached";
      return "attached";
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, "127.0.0.1");
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EADDRINUSE" && (await this.probeExistingGateway(port))) {
        this.mode = "attached";
        return "attached";
      }
      throw err;
    }

    this.server = server;
    this.mode = "hosted";
    this.startKeepaliveLoop();
    console.error(`[gateway] FreeGPU OpenAI gateway listening on http://127.0.0.1:${port}`);
    return "hosted";
  }

  private startKeepaliveLoop(): void {
    if (this.keepaliveTimer) return;
    this.keepaliveTimer = setInterval(() => {
      void this.pollTelemetryTick();
    }, 4000);
    this.keepaliveTimer.unref();
  }

  async pollTelemetryTick(discoverIfEmpty = false): Promise<WorkerTelemetry | null> {
    if (this.pollInFlight || Date.now() < this.stoppingUntilMs) {
      return null;
    }
    this.pollInFlight = true;
    try {
      if (!this.cfg.active_worker) {
        this.reloadConfig();
      }
      const w = this.cfg.active_worker;
      const rtName = w?.runtime_name ?? "";
      const jURL = w?.jupyter_url ?? "";
      const pTok = w?.proxy_token ?? "";
      if (!discoverIfEmpty && !rtName && !jURL) {
        return null;
      }
      const telemetry = await fetchDirectColabTelemetry(rtName, jURL, pTok);
      if (telemetry.status && Date.now() >= this.stoppingUntilMs) {
        this.lastAccountedMs = accountTelemetryTick(this.cfg, telemetry, this.lastAccountedMs);
        return telemetry;
      }
    } catch {
      // ignore offline or transient polling errors
    } finally {
      this.pollInFlight = false;
    }
    return null;
  }

  async stop(): Promise<void> {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    const srv = this.server;
    this.server = null;
    this.mode = "stopped";
    if (srv) {
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
        if (typeof srv.closeAllConnections === "function") {
          srv.closeAllConnections();
        }
      });
    }
  }

  private isWorkerFresh(): boolean {
    const w = this.cfg.active_worker;
    if (!w || !w.jupyter_url) return false;
    const lastSeenMs = Date.parse(w.last_seen);
    if (!Number.isFinite(lastSeenMs)) return false;
    return Date.now() - lastSeenMs < 60_000;
  }

  private handleHealth(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("GET required");
      return;
    }
    this.reloadConfig();
    const active = getActiveModelSpec(this.cfg);
    let status = "standby";
    let llamaHealthy = false;
    if (this.cfg.active_worker && this.isWorkerFresh()) {
      status = this.cfg.active_worker.status || "standby";
      llamaHealthy = Boolean(this.cfg.active_worker.llama_healthy);
    }
    const payload: HealthResponse = {
      ok: true,
      app: "freegpu",
      port: this.cfg.port,
      status,
      active_model: active.id,
      llama_healthy: llamaHealthy,
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(JSON.stringify(payload));
  }

  private handleModels(res: http.ServerResponse): void {
    const active = getActiveModelSpec(this.cfg);
    const now = Math.floor(Date.now() / 1000);
    const list: Array<{ id: string; object: string; created: number; owned_by: string }> = [];
    const seen = new Set<string>();

    if (active.id) {
      list.push({ id: active.id, object: "model", created: now, owned_by: "freegpu-colab" });
      seen.add(active.id);
    }
    for (const p of defaultPresets()) {
      if (!seen.has(p.id)) {
        list.push({ id: p.id, object: "model", created: now, owned_by: "freegpu-colab" });
        seen.add(p.id);
      }
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: list }));
  }

  private async readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        throw new Error("request body exceeds 64 MiB limit");
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");

    if (req.headers.host && !isAllowedLocalHost(req.headers.host)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Forbidden host", type: "forbidden_host" } }));
      return;
    }

    const originHeader = req.headers.origin;
    const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    if (origin && !isAllowedOrigin(origin, this.cfg.port)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Forbidden origin", type: "forbidden_origin" } }));
      return;
    }

    const urlObj = new URL(req.url ?? "/", `http://127.0.0.1:${this.cfg.port}`);
    const pathname = urlObj.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "OPTIONS") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("Method Not Allowed");
      return;
    }

    if (pathname === "/health") {
      this.handleHealth(req, res);
      return;
    }

    if (pathname === "/v1/models" && method === "GET") {
      this.handleModels(res);
      return;
    }

    if (!ALLOWED_POST_PATHS.has(pathname)) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("unsupported inference endpoint");
      return;
    }

    if (method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("POST required");
      return;
    }

    if (!this.cfg.active_worker || !this.isWorkerFresh()) {
      this.reloadConfig();
    }
    let worker = this.cfg.active_worker;
    if (
      worker &&
      (worker.runtime_name || worker.jupyter_url) &&
      (!this.isWorkerFresh() || !worker.proxy_token)
    ) {
      await this.pollTelemetryTick(false);
      worker = this.cfg.active_worker;
    }
    const workerFresh = this.isWorkerFresh();
    if (!worker?.jupyter_url || !workerFresh) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: "Colab GPU is offline. Start a GPU first with freegpu_start.",
            type: "gpu_offline",
          },
        })
      );
      return;
    }

    if (worker.status !== "ready") {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: `Colab GPU is warming up (${(worker.status || "booting").toUpperCase()}: ${worker.status_detail || ""}). Retry in a few seconds.`,
            type: "gpu_warming_up",
          },
        })
      );
      return;
    }

    let bodyBytes: Buffer;
    try {
      bodyBytes = await this.readRequestBody(req);
    } catch (err) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(err instanceof Error ? err.message : "Bad request");
      return;
    }

    const bodyText = bodyBytes.toString("utf8");
    let isStream = false;
    try {
      isStream = (JSON.parse(bodyText) as { stream?: unknown })?.stream === true;
    } catch {
      isStream = /"stream"\s*:\s*true/.test(bodyText);
    }

    const targetPath = pathname + (urlObj.search || "");
    const abortCtrl = new AbortController();
    req.once("close", () => {
      if (!res.writableEnded) {
        abortCtrl.abort();
      }
    });

    const startMs = Date.now();
    let firstByteMs = 0;
    let chunkEvents = 0;
    let tailBuf = "";
    let headersSent = false;

    const result = await streamInferenceOverColab({
      jupyterURL: worker.jupyter_url,
      proxyToken: worker.proxy_token ?? "",
      method,
      path: targetPath,
      reqBody: bodyBytes,
      signal: abortCtrl.signal,
      onChunk: (chunk) => {
        if (!headersSent) {
          headersSent = true;
          if (isStream) {
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            });
          } else {
            res.writeHead(200, { "Content-Type": "application/json" });
          }
        }
        if (firstByteMs === 0) {
          firstByteMs = Date.now();
        }
        const str = chunk.toString("utf8");
        let idx = 0;
        while ((idx = str.indexOf("data: {", idx)) !== -1) {
          chunkEvents++;
          idx += 7;
        }
        tailBuf += str;
        if (tailBuf.length > 4096) {
          tailBuf = tailBuf.slice(-2048);
        }
        res.write(chunk);
      },
    });

    if (result.error && firstByteMs === 0 && !headersSent) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: `Colab kernel stream error: ${result.error.message}`,
          },
        })
      );
      return;
    }

    if (!res.writableEnded) {
      res.end();
    }

    const exactTPS = extractPredictedPerSecond(tailBuf);
    const nowMs = Date.now();
    const elapsedSec = (nowMs - startMs) / 1000;
    let genWindowSec = elapsedSec;
    if (firstByteMs > 0) {
      const wSec = (nowMs - firstByteMs) / 1000;
      genWindowSec = wSec < 0.05 ? elapsedSec : wSec;
    }
    const countedEvents = chunkEvents === 0 ? 28 : chunkEvents;

    this.cfg.metrics.total_requests += 1;
    this.cfg.metrics.total_tokens += countedEvents;
    if (firstByteMs > 0) {
      this.cfg.metrics.last_latency_ms = firstByteMs - startMs;
    }
    if (exactTPS > 0) {
      this.cfg.metrics.last_tokens_per_sec = Math.floor(exactTPS * 10) / 10;
    } else if (genWindowSec > 0.05 && countedEvents > 1) {
      const tps = countedEvents / genWindowSec;
      this.cfg.metrics.last_tokens_per_sec = Math.floor(tps * 10) / 10;
    }
  }

  async directInfer(params: DirectInferParams): Promise<DirectInferResult> {
    const active = getActiveModelSpec(this.cfg);
    const payload = JSON.stringify({
      model: params.model || active.id,
      messages: params.messages,
      temperature: params.temperature ?? 0.2,
      max_tokens: params.max_tokens ?? 2048,
      stream: false,
    });

    const startMs = Date.now();

    if (this.mode === "attached") {
      const resp = await fetch(`http://127.0.0.1:${this.cfg.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
      });
      const text = await resp.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        // leave as raw text
      }
      if (!resp.ok) {
        const msg =
          typeof parsed === "object" && parsed && "error" in parsed
            ? JSON.stringify((parsed as { error: unknown }).error)
            : text;
        throw new Error(`Gateway HTTP ${resp.status}: ${msg}`);
      }
      const latencyMs = Date.now() - startMs;
      return {
        status: resp.status,
        body: parsed,
        raw_text: text,
        latency_ms: latencyMs,
        tokens_per_sec: extractPredictedPerSecond(text),
      };
    }

    // Ensure fresh telemetry/proxy_token if possible
    if (!this.cfg.active_worker?.jupyter_url || !this.cfg.active_worker?.proxy_token) {
      await this.pollTelemetryTick();
    }

    const worker = this.cfg.active_worker;
    if (!worker?.jupyter_url) {
      throw new Error("Colab GPU is offline. Run freegpu_start first.");
    }
    if (worker.status !== "ready") {
      throw new Error(
        `Colab GPU is warming up (${worker.status}: ${worker.status_detail}). Retry shortly.`
      );
    }

    const chunks: Buffer[] = [];
    const res = await streamInferenceOverColab({
      jupyterURL: worker.jupyter_url,
      proxyToken: worker.proxy_token ?? "",
      method: "POST",
      path: "/v1/chat/completions",
      reqBody: payload,
      onChunk: (chunk) => chunks.push(chunk),
    });

    const text = Buffer.concat(chunks).toString("utf8");
    if (res.error) {
      throw res.error;
    }

    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep raw text
    }

    const latencyMs = Date.now() - startMs;
    const tps = extractPredictedPerSecond(text);
    this.cfg.metrics.total_requests += 1;
    this.cfg.metrics.last_latency_ms = latencyMs;
    if (tps > 0) {
      this.cfg.metrics.last_tokens_per_sec = Math.floor(tps * 10) / 10;
    }

    return {
      status: res.status,
      body: parsed,
      raw_text: text,
      latency_ms: latencyMs,
      tokens_per_sec: tps,
    };
  }
}

let sharedGateway: FreeGPUGateway | null = null;

export function getSharedGateway(): FreeGPUGateway {
  if (!sharedGateway) {
    sharedGateway = new FreeGPUGateway();
  }
  return sharedGateway;
}
