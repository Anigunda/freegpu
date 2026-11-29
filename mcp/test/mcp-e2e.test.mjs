import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const cliPath = path.join(repoRoot, "mcp", "dist", "cli.cjs");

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

function createMcpClient(proc) {
  let buffer = "";
  const pending = new Map();
  const stdoutLines = [];
  const stderrLines = [];

  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      stdoutLines.push(line);
      const msg = JSON.parse(line); // throws immediately if any non-JSON hits stdout
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(JSON.stringify(msg.error)));
        } else {
          resolve(msg.result);
        }
      }
    }
  });

  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk) => {
    stderrLines.push(chunk);
  });

  let nextId = 1;
  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (id=${id}). stderr=${stderrLines.join("")}`));
      }, 10_000);
      pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  function notify(method, params = {}) {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  return { request, notify, stdoutLines, stderrLines };
}

test("bundled freegpu-mcp CLI speaks strict JSON-RPC over stdio and exposes all tools/resources", async () => {
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), "freegpu-mcp-e2e-"));
  const port = await getFreePort();

  const proc = spawn(process.execPath, [cliPath], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: tmpHome,
      FREEGPU_CONFIG_DIR: path.join(tmpHome, ".freegpu"),
      FREEGPU_PORT: String(port),
      FREEGPU_DISABLE_KEYCHAIN: "1",
      GOOGLE_APPLICATION_CREDENTIALS: path.join(tmpHome, "nonexistent-adc.json"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const client = createMcpClient(proc);

  try {
    const initRes = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "freegpu-e2e-test", version: "1.0.0" },
    });
    assert.equal(initRes.serverInfo.name, "freegpu");
    client.notify("notifications/initialized");

    const toolsRes = await client.request("tools/list");
    const toolNames = toolsRes.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "freegpu_auth_status",
      "freegpu_ccu",
      "freegpu_infer",
      "freegpu_login",
      "freegpu_models",
      "freegpu_setup_agent",
      "freegpu_start",
      "freegpu_status",
      "freegpu_stop",
    ]);

    const toolsByName = Object.fromEntries(toolsRes.tools.map((t) => [t.name, t]));
    for (const roTool of ["freegpu_auth_status", "freegpu_models", "freegpu_status", "freegpu_ccu"]) {
      assert.equal(toolsByName[roTool].annotations?.readOnlyHint, true, `${roTool} readOnlyHint`);
    }
    assert.equal(toolsByName.freegpu_stop.annotations?.destructiveHint, true);
    assert.equal(toolsByName.freegpu_setup_agent.annotations?.idempotentHint, true);

    const resList = await client.request("resources/list");
    const resUris = resList.resources.map((r) => r.uri).sort();
    assert.deepEqual(resUris, ["freegpu://models", "freegpu://status"]);

    const modelsCall = await client.request("tools/call", {
      name: "freegpu_models",
      arguments: {},
    });
    const modelsData = JSON.parse(modelsCall.content[0].text);
    assert.equal(modelsData.presets.length, 10);

    const setupCall = await client.request("tools/call", {
      name: "freegpu_setup_agent",
      arguments: { agent: "all" },
    });
    const setupData = JSON.parse(setupCall.content[0].text);
    assert.equal(setupData.ok, true);
    assert.equal(setupData.configured.length, 6);
    for (const entry of setupData.configured) {
      assert.equal(entry.applied, false);
      assert.deepEqual(entry.updated_paths, []);
    }
    assert.equal(existsSync(path.join(tmpHome, ".codex", "config.toml")), false);
    assert.equal(existsSync(path.join(tmpHome, ".claude.json")), false);
    const byAgent = Object.fromEntries(setupData.configured.map((e) => [e.agent, e]));
    assert.match(byAgent.claude.snippet, /ANTHROPIC_BASE_URL/);
    assert.match(byAgent.codex.snippet, /\[model_providers\.freegpu\]/);
    assert.match(byAgent.opencode.snippet, /127\.0\.0\.1/);
    assert.match(byAgent.cursor.snippet, /mcpServers/);

    const authCall = await client.request("tools/call", {
      name: "freegpu_auth_status",
      arguments: { inspect_colab: false },
    });
    const authData = JSON.parse(authCall.content[0].text);
    assert.equal(typeof authData.signed_in, "boolean");

    assert.ok(client.stdoutLines.length >= 6);
  } finally {
    const exited = new Promise((resolve) => proc.once("exit", resolve));
    proc.kill("SIGTERM");
    await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
    if (proc.exitCode === null) {
      proc.kill("SIGKILL");
    }
    rmSync(tmpHome, { recursive: true, force: true });
  }
});
