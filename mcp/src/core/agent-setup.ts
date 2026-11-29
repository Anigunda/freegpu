import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultPresets, getActiveModelSpec, loadOrCreateConfig } from "./config.js";

export type AgentTarget = "opencode" | "antigravity" | "codex" | "claude" | "cursor" | "cline" | "all";

export interface ConfigureAgentOptions {
  port?: number;
  activeModelId?: string;
  setDefaultModel?: boolean;
  mcpCommand?: string;
  mcpArgs?: string[];
  apply?: boolean;
}

export interface AgentSetupEntry {
  agent: Exclude<AgentTarget, "all">;
  applied: boolean;
  updated_paths: string[];
  snippet: string;
  notes?: string;
}

function resolveHomeDir(): string {
  return process.env.HOME?.trim() || os.homedir();
}

function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  renameSync(tmpPath, filePath);
}

function backupIfExists(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, "utf8");
  writeFileSync(`${filePath}.bak`, raw, { encoding: "utf8", mode: 0o600 });
  return raw;
}

/**
 * Strips // line comments, /* block comments * /, and trailing commas while preserving strings.
 */
export function stripJSONC(src: string): string {
  const out: string[] = [];
  let inStr = false;
  let esc = false;

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      out.push(c);
      if (esc) {
        esc = false;
      } else if (c === "\\") {
        esc = true;
      } else if (c === '"') {
        inStr = false;
      }
      continue;
    }

    if (c === '"') {
      inStr = true;
      out.push(c);
      continue;
    }

    if (c === "/" && i + 1 < src.length && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") {
        i++;
      }
      if (i < src.length) {
        out.push("\n");
      }
      continue;
    }

    if (c === "/" && i + 1 < src.length && src[i + 1] === "*") {
      i += 2;
      while (i + 1 < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        i++;
      }
      i++;
      continue;
    }

    out.push(c);
  }

  const intermediate = out.join("");
  const clean: string[] = [];
  inStr = false;
  esc = false;

  for (let i = 0; i < intermediate.length; i++) {
    const c = intermediate[i];
    if (inStr) {
      clean.push(c);
      if (esc) {
        esc = false;
      } else if (c === "\\") {
        esc = true;
      } else if (c === '"') {
        inStr = false;
      }
      continue;
    }

    if (c === '"') {
      inStr = true;
      clean.push(c);
      continue;
    }

    if (c === ",") {
      let j = i + 1;
      while (
        j < intermediate.length &&
        (intermediate[j] === " " ||
          intermediate[j] === "\t" ||
          intermediate[j] === "\n" ||
          intermediate[j] === "\r")
      ) {
        j++;
      }
      if (j < intermediate.length && (intermediate[j] === "}" || intermediate[j] === "]")) {
        continue;
      }
    }

    clean.push(c);
  }

  return clean.join("");
}

export function buildOpenCodeProviderBlock(port: number, activeModelID: string): Record<string, unknown> {
  const modelsMap: Record<string, unknown> = {};
  for (const p of defaultPresets()) {
    modelsMap[p.id] = {
      name: p.name,
      attachment: false,
      reasoning: false,
      temperature: true,
      tool_call: true,
      modalities: {
        input: ["text"],
        output: ["text"],
      },
    };
  }
  if (activeModelID && !modelsMap[activeModelID]) {
    modelsMap[activeModelID] = {
      name: activeModelID,
      attachment: false,
      reasoning: false,
      temperature: true,
      tool_call: true,
      modalities: {
        input: ["text"],
        output: ["text"],
      },
    };
  }
  return {
    npm: "@ai-sdk/openai-compatible",
    name: "FreeGPU",
    options: {
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: "freegpu-local",
    },
    models: modelsMap,
  };
}

export function buildOpenCodeJSONCProvidersBlock(
  port: number,
  activeModelID: string
): Record<string, unknown> {
  const modelsMap: Record<string, unknown> = {};
  for (const p of defaultPresets()) {
    modelsMap[p.id] = {
      modelID: p.id,
      name: p.name,
      limit: {
        context: p.default_ctx,
        output: 16384,
      },
      capabilities: {
        tools: true,
      },
    };
  }
  if (activeModelID && !modelsMap[activeModelID]) {
    modelsMap[activeModelID] = {
      modelID: activeModelID,
      name: activeModelID,
      limit: {
        context: 131072,
        output: 16384,
      },
      capabilities: {
        tools: true,
      },
    };
  }
  return {
    name: "FreeGPU",
    env: ["FREEGPU_API_KEY", "HOME"],
    package: "@opencode/ai/providers/openai-compatible",
    settings: {
      baseURL: `http://127.0.0.1:${port}/v1`,
    },
    models: modelsMap,
  };
}

function configureOpenCode(
  port: number,
  activeModelID: string,
  setDefaultModel: boolean,
  mcpCommand: string,
  mcpArgs: string[]
): string[] {
  const home = resolveHomeDir();
  const ocDir = path.join(home, ".config", "opencode");
  mkdirSync(ocDir, { recursive: true, mode: 0o755 });

  const updated: string[] = [];
  const jsoncPath = path.join(ocDir, "opencode.jsonc");
  const cfgPath = path.join(ocDir, "config.json");
  const mcpCommandArr = [mcpCommand, ...mcpArgs];

  const existingJSONC = backupIfExists(jsoncPath);
  if (existingJSONC !== null) {
    let root: Record<string, unknown>;
    try {
      root = JSON.parse(stripJSONC(existingJSONC)) as Record<string, unknown>;
    } catch (err) {
      throw new Error(
        `refusing to overwrite unparseable ${jsoncPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    const providers =
      root.providers && typeof root.providers === "object" && !Array.isArray(root.providers)
        ? (root.providers as Record<string, unknown>)
        : {};
    providers.freegpu = buildOpenCodeJSONCProvidersBlock(port, activeModelID);
    root.providers = providers;

    const mcpObj =
      root.mcp && typeof root.mcp === "object" && !Array.isArray(root.mcp)
        ? (root.mcp as Record<string, unknown>)
        : {};
    const mcpServers =
      mcpObj.servers && typeof mcpObj.servers === "object" && !Array.isArray(mcpObj.servers)
        ? (mcpObj.servers as Record<string, unknown>)
        : {};
    mcpServers.freegpu = {
      type: "local",
      command: mcpCommandArr,
    };
    mcpObj.servers = mcpServers;
    root.mcp = mcpObj;

    if (setDefaultModel) {
      root.model = `freegpu/${activeModelID}`;
    }
    writeFileAtomic(jsoncPath, JSON.stringify(root, null, 2) + "\n", 0o600);
    updated.push(jsoncPath);
  }

  let cfgRoot: Record<string, unknown> = {};
  const existingCfg = backupIfExists(cfgPath);
  if (existingCfg !== null) {
    try {
      cfgRoot = JSON.parse(stripJSONC(existingCfg)) as Record<string, unknown>;
    } catch (err) {
      throw new Error(
        `refusing to overwrite unparseable ${cfgPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  if (!cfgRoot.$schema) {
    cfgRoot.$schema = "https://opencode.ai/config.json";
  }
  const providerMap =
    cfgRoot.provider && typeof cfgRoot.provider === "object" && !Array.isArray(cfgRoot.provider)
      ? (cfgRoot.provider as Record<string, unknown>)
      : {};
  providerMap.freegpu = buildOpenCodeProviderBlock(port, activeModelID);
  cfgRoot.provider = providerMap;

  const cfgMcp =
    cfgRoot.mcp && typeof cfgRoot.mcp === "object" && !Array.isArray(cfgRoot.mcp)
      ? (cfgRoot.mcp as Record<string, unknown>)
      : {};
  cfgMcp.freegpu = {
    type: "local",
    command: mcpCommandArr,
    enabled: true,
  };
  cfgRoot.mcp = cfgMcp;

  if (setDefaultModel) {
    cfgRoot.model = `freegpu/${activeModelID}`;
  }
  writeFileAtomic(cfgPath, JSON.stringify(cfgRoot, null, 2) + "\n", 0o600);
  updated.push(cfgPath);

  const authDir = path.join(home, ".local", "share", "opencode");
  const authPath = path.join(authDir, "auth.json");
  mkdirSync(authDir, { recursive: true, mode: 0o700 });
  let authMap: Record<string, unknown> = {};
  if (existsSync(authPath)) {
    try {
      authMap = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
    } catch {
      authMap = {};
    }
  }
  authMap.freegpu = {
    type: "api",
    key: "freegpu-local",
  };
  writeFileAtomic(authPath, JSON.stringify(authMap, null, 2) + "\n", 0o600);
  updated.push(authPath);

  return updated;
}

function upsertTomlSection(src: string, sectionHeader: string, bodyLines: string[]): string {
  const lines = src ? src.split(/\r?\n/) : [];
  const headerRe = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
  const targetName = sectionHeader.replace(/^\[|\]$/g, "");
  const out: string[] = [];
  let skipping = false;

  for (const line of lines) {
    const match = headerRe.exec(line);
    if (match) {
      if (match[1].trim() === targetName) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) {
      out.push(line);
    }
  }

  while (out.length > 0 && out[out.length - 1].trim() === "") {
    out.pop();
  }
  if (out.length > 0) {
    out.push("");
  }
  out.push(sectionHeader, ...bodyLines, "");
  return out.join("\n");
}

function configureCodex(
  port: number,
  mcpCommand: string,
  mcpArgs: string[]
): string[] {
  const home = resolveHomeDir();
  const codexDir = path.join(home, ".codex");
  const configPath = path.join(codexDir, "config.toml");
  mkdirSync(codexDir, { recursive: true, mode: 0o700 });

  let content = backupIfExists(configPath) ?? "";
  const formattedArgs = mcpArgs.map((a) => JSON.stringify(a)).join(", ");

  content = upsertTomlSection(content, "[mcp_servers.freegpu]", [
    `command = ${JSON.stringify(mcpCommand)}`,
    `args = [${formattedArgs}]`,
  ]);

  content = upsertTomlSection(content, "[model_providers.freegpu]", [
    `name = "FreeGPU"`,
    `base_url = ${JSON.stringify(`http://127.0.0.1:${port}/v1`)}`,
    `wire_api = "responses"`,
  ]);

  writeFileAtomic(configPath, content, 0o600);
  return [configPath];
}

function mergeMcpJsonConfig(
  filePath: string,
  mcpCommand: string,
  mcpArgs: string[],
  extraServerFields?: Record<string, unknown>
): string[] {
  let root: Record<string, unknown> = {};
  const existing = backupIfExists(filePath);
  if (existing !== null && existing.trim() !== "") {
    try {
      root = JSON.parse(stripJSONC(existing)) as Record<string, unknown>;
    } catch (err) {
      throw new Error(
        `refusing to overwrite unparseable ${filePath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const mcpServers =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : {};
  mcpServers.freegpu = {
    command: mcpCommand,
    args: mcpArgs,
    ...(extraServerFields ?? {}),
  };
  root.mcpServers = mcpServers;

  writeFileAtomic(filePath, JSON.stringify(root, null, 2) + "\n", 0o600);
  return [filePath];
}

function clineSettingsPath(): string {
  const home = resolveHomeDir();
  if (process.platform === "darwin") {
    return path.join(
      home,
      "Library",
      "Application Support",
      "Code",
      "User",
      "globalStorage",
      "saoudrizwan.claude-dev",
      "settings",
      "cline_mcp_settings.json"
    );
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA?.trim() || path.join(home, "AppData", "Roaming");
    return path.join(
      appData,
      "Code",
      "User",
      "globalStorage",
      "saoudrizwan.claude-dev",
      "settings",
      "cline_mcp_settings.json"
    );
  }
  return path.join(
    home,
    ".config",
    "Code",
    "User",
    "globalStorage",
    "saoudrizwan.claude-dev",
    "settings",
    "cline_mcp_settings.json"
  );
}

function hasBinOnPath(names: string[]): boolean {
  const pathEnv = process.env.PATH ?? "";
  const sep = process.platform === "win32" ? ";" : ":";
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue;
    for (const bin of names) {
      if (existsSync(path.join(dir, bin))) return true;
    }
  }
  return false;
}

export function detectInstalledAgents(): Array<Exclude<AgentTarget, "all">> {
  const home = resolveHomeDir();
  const detected: Array<Exclude<AgentTarget, "all">> = [];

  if (
    existsSync(path.join(home, ".config", "opencode")) ||
    existsSync(path.join(home, ".opencode")) ||
    hasBinOnPath(["opencode"])
  ) {
    detected.push("opencode");
  }
  if (
    existsSync(path.join(home, ".gemini", "config")) ||
    existsSync(path.join(home, ".gemini")) ||
    hasBinOnPath(["agy"])
  ) {
    detected.push("antigravity");
  }
  if (existsSync(path.join(home, ".claude.json")) || hasBinOnPath(["claude"])) {
    detected.push("claude");
  }
  if (existsSync(path.join(home, ".codex")) || hasBinOnPath(["codex"])) {
    detected.push("codex");
  }
  if (existsSync(path.join(home, ".cursor")) || hasBinOnPath(["cursor"])) {
    detected.push("cursor");
  }
  if (existsSync(path.dirname(clineSettingsPath()))) {
    detected.push("cline");
  }

  return detected;
}

export function configureAgent(
  target: AgentTarget,
  options: ConfigureAgentOptions = {}
): AgentSetupEntry[] {
  const cfg = loadOrCreateConfig();
  const active = getActiveModelSpec(cfg);
  const port = options.port ?? cfg.port ?? 11435;
  const activeModelID = options.activeModelId ?? active.id;
  const setDefaultModel = options.setDefaultModel ?? true;
  const mcpCommand = options.mcpCommand ?? "npx";
  const mcpArgs = options.mcpArgs ?? ["-y", "github:Anigunda/freegpu"];
  const apply = options.apply ?? false;

  const targets: Array<Exclude<AgentTarget, "all">> =
    target === "all"
      ? ["opencode", "antigravity", "codex", "claude", "cursor", "cline"]
      : [target];

  const results: AgentSetupEntry[] = [];
  const home = resolveHomeDir();
  const formattedArgs = mcpArgs.map((a) => JSON.stringify(a)).join(", ");

  for (const agent of targets) {
    switch (agent) {
      case "opencode": {
        const snippet = JSON.stringify(
          {
            $schema: "https://opencode.ai/config.json",
            model: `freegpu/${activeModelID}`,
            mcp: {
              servers: {
                freegpu: {
                  type: "local",
                  command: [mcpCommand, ...mcpArgs],
                },
              },
            },
            providers: {
              freegpu: buildOpenCodeJSONCProvidersBlock(port, activeModelID),
            },
          },
          null,
          2
        );
        results.push({
          agent,
          applied: apply,
          updated_paths: apply
            ? configureOpenCode(port, activeModelID, setDefaultModel, mcpCommand, mcpArgs)
            : [],
          snippet,
        });
        break;
      }
      case "antigravity": {
        const snippet = JSON.stringify(
          {
            mcpServers: {
              freegpu: { command: mcpCommand, args: mcpArgs },
            },
          },
          null,
          2
        );
        const agyConfigPath = path.join(home, ".gemini", "config", "mcp_config.json");
        results.push({
          agent,
          applied: apply,
          updated_paths: apply ? mergeMcpJsonConfig(agyConfigPath, mcpCommand, mcpArgs) : [],
          snippet,
          notes: "Or run: agy plugin install https://github.com/Anigunda/freegpu",
        });
        break;
      }
      case "codex": {
        const snippet = [
          "[mcp_servers.freegpu]",
          `command = ${JSON.stringify(mcpCommand)}`,
          `args = [${formattedArgs}]`,
          "",
          "[model_providers.freegpu]",
          `name = "FreeGPU"`,
          `base_url = ${JSON.stringify(`http://127.0.0.1:${port}/v1`)}`,
          `wire_api = "responses"`,
        ].join("\n");
        results.push({
          agent,
          applied: apply,
          updated_paths: apply ? configureCodex(port, mcpCommand, mcpArgs) : [],
          snippet,
          notes: `Run: codex -c model_provider=freegpu -c model=${activeModelID}`,
        });
        break;
      }
      case "claude": {
        const mcpSnippet = JSON.stringify(
          {
            mcpServers: {
              freegpu: { command: mcpCommand, args: mcpArgs },
            },
          },
          null,
          2
        );
        const envSnippet = [
          `export ANTHROPIC_BASE_URL="http://127.0.0.1:${port}"`,
          `export ANTHROPIC_AUTH_TOKEN="freegpu-local"`,
          `export ANTHROPIC_API_KEY=""`,
          `claude --model ${activeModelID}`,
        ].join("\n");
        results.push({
          agent,
          applied: apply,
          updated_paths: apply
            ? mergeMcpJsonConfig(path.join(home, ".claude.json"), mcpCommand, mcpArgs)
            : [],
          snippet: `${envSnippet}\n\n# ~/.claude.json MCP block:\n${mcpSnippet}`,
        });
        break;
      }
      case "cursor": {
        const snippet = JSON.stringify(
          {
            mcpServers: {
              freegpu: { command: mcpCommand, args: mcpArgs },
            },
          },
          null,
          2
        );
        results.push({
          agent,
          applied: apply,
          updated_paths: apply
            ? mergeMcpJsonConfig(path.join(home, ".cursor", "mcp.json"), mcpCommand, mcpArgs)
            : [],
          snippet,
          notes: `In Cursor Settings -> Models -> OpenAI Base URL: http://127.0.0.1:${port}/v1 (API key: freegpu-local)`,
        });
        break;
      }
      case "cline": {
        const snippet = JSON.stringify(
          {
            mcpServers: {
              freegpu: { command: mcpCommand, args: mcpArgs, disabled: false },
            },
          },
          null,
          2
        );
        results.push({
          agent,
          applied: apply,
          updated_paths: apply
            ? mergeMcpJsonConfig(clineSettingsPath(), mcpCommand, mcpArgs, { disabled: false })
            : [],
          snippet,
          notes: `In Cline API Provider -> OpenAI Compatible -> Base URL: http://127.0.0.1:${port}/v1, Model ID: ${activeModelID}`,
        });
        break;
      }
    }
  }

  return results;
}
