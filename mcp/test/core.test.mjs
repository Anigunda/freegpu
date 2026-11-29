import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

let tmpRoot;
let core;
let prevHome;
let prevConfigDir;

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

before(async () => {
  tmpRoot = mkdtempSync(path.join(os.tmpdir(), "freegpu-core-test-"));
  prevHome = process.env.HOME;
  prevConfigDir = process.env.FREEGPU_CONFIG_DIR;
  process.env.HOME = tmpRoot;
  process.env.FREEGPU_CONFIG_DIR = path.join(tmpRoot, ".freegpu");

  // Bundle the TS modules into tmpRoot so Node can import them directly without polluting mcp/dist
  const entryPath = path.join(tmpRoot, "core-entry.ts");
  const outPath = path.join(tmpRoot, "core-bundle.cjs");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(
    entryPath,
    [
      `export * from ${JSON.stringify(path.join(repoRoot, "mcp/src/core/config.ts"))};`,
      `export * from ${JSON.stringify(path.join(repoRoot, "mcp/src/core/agent-setup.ts"))};`,
      `export * from ${JSON.stringify(path.join(repoRoot, "mcp/src/core/gateway.ts"))};`,
      `export * from ${JSON.stringify(path.join(repoRoot, "mcp/src/core/colab.ts"))};`,
    ].join("\n"),
    "utf8"
  );

  await esbuild.build({
    entryPoints: [entryPath],
    outfile: outPath,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    external: ["bufferutil", "utf-8-validate"],
  });

  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  core = req(outPath);
});

after(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevConfigDir === undefined) delete process.env.FREEGPU_CONFIG_DIR;
  else process.env.FREEGPU_CONFIG_DIR = prevConfigDir;
  if (tmpRoot) {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("defaultPresets includes all 10 curated models and generateBootScript injects env vars", () => {
  const presets = core.defaultPresets();
  assert.equal(presets.length, 10);
  const ids = new Set(presets.map((p) => p.id));
  for (const expected of [
    "qwen3.6-35b-a3b",
    "inkling-2-mini-q8",
    "inkling-2-mini",
    "qwen3-coder-next",
    "qwen3-coder-30b-a3b",
    "nemotron-3.5-30b-a3b",
    "glm-4.7-flash",
    "gpt-oss-20b",
    "devstral-small-2-24b",
    "qwen2.5-coder-32b",
  ]) {
    assert.ok(ids.has(expected), `missing preset ${expected}`);
  }

  const script = core.generateBootScript({
    model_id: "qwen3.6-35b-a3b",
    hf_repo: "unsloth/Qwen3.6-35B-A3B-GGUF",
    hf_file: "Qwen3.6-35B-A3B-UD-Q4_K_M.gguf",
    context_size: 131072,
  });
  assert.match(script, /FREEGPU_MODEL_ID/);
  assert.match(script, /qwen3\.6-35b-a3b/);
  assert.match(script, /TELEMETRY_FILE/);
});

test("saveConfig strips proxy_token so Colab JWTs never hit disk", () => {
  const cfg = core.loadOrCreateConfig();
  cfg.active_worker = {
    runtime_name: "runtimes/test",
    jupyter_url: "https://example.colab.dev",
    proxy_token: "super-secret-jwt-should-not-persist",
    status: "ready",
    status_detail: "ok",
    active_model: "qwen3.6-35b-a3b",
    hf_repo: "unsloth/Qwen3.6-35B-A3B-GGUF",
    hf_file: "Qwen3.6-35B-A3B-UD-Q4_K_M.gguf",
    context_size: 131072,
    gpus: [],
    uptime_seconds: 1,
    llama_healthy: true,
    last_seen: new Date().toISOString(),
  };
  core.saveConfig(cfg);
  const onDisk = readFileSync(core.configFilePath(), "utf8");
  assert.equal(onDisk.includes("super-secret-jwt-should-not-persist"), false);
  assert.equal(onDisk.includes("proxy_token"), false);
});

test("stripJSONC and configureAgent preview & apply cleanly in isolated temp HOME", () => {
  const stripped = core.stripJSONC(`{\n// comment\n"a": "http://127.0.0.1:11435", /* block */\n"b": [1, 2,],\n}`);
  const parsed = JSON.parse(stripped);
  assert.equal(parsed.a, "http://127.0.0.1:11435");
  assert.deepEqual(parsed.b, [1, 2]);

  const preview = core.configureAgent("all", { port: 11435 });
  assert.equal(preview.length, 6);
  for (const item of preview) {
    assert.equal(item.applied, false);
    assert.deepEqual(item.updated_paths, []);
    assert.ok(item.snippet.length > 0);
  }
  assert.equal(existsSync(path.join(tmpRoot, ".codex", "config.toml")), false);
  assert.equal(existsSync(path.join(tmpRoot, ".claude.json")), false);
  assert.equal(existsSync(path.join(tmpRoot, ".config", "opencode", "config.json")), false);
  assert.equal(existsSync(path.join(tmpRoot, ".gemini", "config", "mcp_config.json")), false);
  assert.equal(existsSync(path.join(tmpRoot, ".cursor", "mcp.json")), false);

  const applied = core.configureAgent("all", { port: 11435, apply: true });
  assert.equal(applied.length, 6);

  const ocCfg = JSON.parse(readFileSync(path.join(tmpRoot, ".config", "opencode", "config.json"), "utf8"));
  assert.equal(ocCfg.provider.freegpu.options.baseURL, "http://127.0.0.1:11435/v1");
  assert.equal(ocCfg.mcp.freegpu.type, "local");

  const agyCfg = JSON.parse(readFileSync(path.join(tmpRoot, ".gemini", "config", "mcp_config.json"), "utf8"));
  assert.ok(agyCfg.mcpServers.freegpu);

  const detected = core.detectInstalledAgents();
  assert.ok(detected.includes("opencode"));
  assert.ok(detected.includes("antigravity"));
  assert.ok(detected.includes("codex"));
  assert.ok(detected.includes("claude"));
  assert.ok(detected.includes("cursor"));

  const codexToml = readFileSync(path.join(tmpRoot, ".codex", "config.toml"), "utf8");
  assert.match(codexToml, /\[model_providers\.freegpu\]/);
  assert.match(codexToml, /wire_api = "responses"/);
  assert.match(codexToml, /\[mcp_servers\.freegpu\]/);

  const claudeMcp = JSON.parse(readFileSync(path.join(tmpRoot, ".claude.json"), "utf8"));
  assert.ok(claudeMcp.mcpServers.freegpu);
});

test("FreeGPUGateway hosts HTTP routes, enforces allowlist, and second instance attaches cleanly", async () => {
  const port = await getFreePort();
  const cfg = core.loadOrCreateConfig();
  cfg.port = port;
  cfg.active_worker = undefined;
  core.saveConfig(cfg);

  const gw1 = new core.FreeGPUGateway(cfg);
  const gw2 = new core.FreeGPUGateway({ ...cfg });

  try {
    const mode1 = await gw1.ensureStarted(port);
    assert.equal(mode1, "hosted");

    const mode2 = await gw2.ensureStarted(port);
    assert.equal(mode2, "attached");

    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.app, "freegpu");
    assert.equal(health.status, "standby");

    const modelsRes = await fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(modelsRes.status, 200);
    const models = await modelsRes.json();
    assert.ok(models.data.length >= 10);

    for (const p of [
      "/v1/chat/completions",
      "/v1/completions",
      "/v1/embeddings",
      "/v1/messages",
      "/v1/messages/count_tokens",
      "/v1/responses",
    ]) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(r.status, 503, `expected 503 offline on ${p}`);
      const errJson = await r.json();
      assert.equal(errJson.error.type, "gpu_offline");
    }

    const getMessages = await fetch(`http://127.0.0.1:${port}/v1/messages`);
    assert.equal(getMessages.status, 405);

    const adminPost = await fetch(`http://127.0.0.1:${port}/v1/admin`, { method: "POST" });
    assert.equal(adminPost.status, 404);
    assert.equal(await adminPost.text(), "unsupported inference endpoint");
    assert.equal(adminPost.headers.get("x-content-type-options"), "nosniff");
    assert.equal(adminPost.headers.get("cache-control"), "no-store");

    const badOriginRes = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Origin: "https://evil.com" },
    });
    assert.equal(badOriginRes.status, 403);
    const badOriginJson = await badOriginRes.json();
    assert.equal(badOriginJson.error.type, "forbidden_origin");

    const badHostRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/health",
          method: "GET",
          headers: { Host: "evil.example.com" },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            resolve({
              status: res.statusCode,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(badHostRes.status, 403);
    assert.equal(JSON.parse(badHostRes.body).error.type, "forbidden_host");
  } finally {
    await gw2.stop();
    await gw1.stop();
  }
});

test("isValidRuntimeName and assertTrustedColabUrl enforce strict validation", () => {
  assert.equal(core.isValidRuntimeName("runtimes/abc-123_XYZ"), true);
  assert.equal(core.isValidRuntimeName("rt_1"), true);
  assert.equal(core.isValidRuntimeName(""), false);
  assert.equal(core.isValidRuntimeName("../etc/passwd"), false);
  assert.equal(core.isValidRuntimeName("runtimes/a/b"), false);
  assert.equal(core.isValidRuntimeName("runtimes/foo?bar=1"), false);
  assert.equal(core.isValidRuntimeName("a".repeat(129)), false);

  assert.equal(core.assertTrustedColabUrl("https://colab.dev").hostname, "colab.dev");
  assert.equal(
    core.assertTrustedColabUrl("https://sub.colab.dev/api").hostname,
    "sub.colab.dev"
  );
  assert.equal(
    core.assertTrustedColabUrl("https://8080-m-s-abc.us-central1-a.prod.colab.research.google.com")
      .protocol,
    "https:"
  );
  assert.equal(
    core.assertTrustedColabUrl("https://proxy.googleusercontent.com/path").hostname,
    "proxy.googleusercontent.com"
  );

  for (const untrusted of [
    "http://sub.colab.dev",
    "https://evil.com",
    "https://colab.dev.evil.com",
    "https://googleusercontent.com.evil.com",
    "ftp://sub.colab.dev",
    "not-a-url",
  ]) {
    assert.throws(() => core.assertTrustedColabUrl(untrusted), /Untrusted Colab runtime URL/);
  }
});
