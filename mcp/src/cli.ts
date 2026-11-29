import path from "node:path";
import {
  configureAgent,
  detectInstalledAgents,
  type AgentTarget,
} from "./core/agent-setup.js";
import { COLAB_SCOPES, getAuthStatus, startInteractivePKCELogin } from "./core/auth.js";
import { getSharedGateway } from "./core/gateway.js";
import { runMcpServer } from "./mcp/server.js";

const VERSION = "1.1.0";

function printHelp(): void {
  const text = `freegpu-mcp v${VERSION} — Universal MCP server & Colab GPU gateway (macOS / Linux / Windows)

Usage:
  freegpu-mcp init [flags]          1-command auto-setup for installed coding agents
  freegpu-mcp [mcp]                 Run MCP server over stdio (default)
  freegpu-mcp serve [--port N]      Run local OpenAI/Anthropic-compatible gateway only
  freegpu-mcp --gateway-only        Alias for 'serve'
  freegpu-mcp --version             Print version
  freegpu-mcp --help                Show this help

Init flags:
  --agent <name|all>    Configure specific agent (opencode, antigravity, claude, codex, cursor, cline, all)
  --local               Use local node + built cli.cjs instead of 'npx -y github:Anigunda/freegpu'
  --dry-run             Preview changes without writing files
  --login               Trigger Google login if not signed in
  --port <N>            Local gateway port (default: 11435)
`;
  process.stdout.write(text);
}

function parsePortFlag(args: string[]): number | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port" || args[i] === "-p") {
      const val = Number.parseInt(args[i + 1] ?? "", 10);
      if (Number.isFinite(val) && val > 0 && val <= 65535) {
        return val;
      }
      throw new Error(`Invalid port value: ${args[i + 1] ?? ""}`);
    }
    if (args[i].startsWith("--port=")) {
      const val = Number.parseInt(args[i].slice("--port=".length), 10);
      if (Number.isFinite(val) && val > 0 && val <= 65535) {
        return val;
      }
      throw new Error(`Invalid port value: ${args[i].slice("--port=".length)}`);
    }
  }
  return undefined;
}

function parseStringFlag(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1]) {
      return args[i + 1];
    }
    if (args[i].startsWith(`${flag}=`)) {
      return args[i].slice(flag.length + 1);
    }
  }
  return undefined;
}

async function runInit(args: string[]): Promise<void> {
  const dryRun = args.includes("--dry-run");
  const useLocal = args.includes("--local");
  const doLogin = args.includes("--login");
  const port = parsePortFlag(args);
  const agentArg = parseStringFlag(args, "--agent") as AgentTarget | undefined;

  const validAgents = new Set<AgentTarget>([
    "opencode",
    "antigravity",
    "codex",
    "claude",
    "cursor",
    "cline",
    "all",
  ]);
  if (agentArg && !validAgents.has(agentArg)) {
    throw new Error(`Unknown agent '${agentArg}'. Expected: opencode, antigravity, codex, claude, cursor, cline, or all.`);
  }

  const targets: Array<Exclude<AgentTarget, "all">> = agentArg
    ? agentArg === "all"
      ? ["opencode", "antigravity", "codex", "claude", "cursor", "cline"]
      : [agentArg]
    : detectInstalledAgents();

  if (targets.length === 0) {
    process.stdout.write(
      "No local coding agents auto-detected. Run with --agent all (or --agent claude|codex|opencode|antigravity|cursor|cline).\n"
    );
    return;
  }

  const cliScript = path.resolve(process.argv[1] || __filename);
  const mcpCommand = useLocal ? process.execPath : "npx";
  const mcpArgs = useLocal ? [cliScript] : ["-y", "github:Anigunda/freegpu"];

  process.stdout.write(
    `FreeGPU Universal Setup (${dryRun ? "dry-run" : "applying"} · ${targets.join(", ")})\n`
  );

  for (const target of targets) {
    const entries = configureAgent(target, {
      port,
      mcpCommand,
      mcpArgs,
      apply: !dryRun,
    });
    for (const entry of entries) {
      if (dryRun) {
        process.stdout.write(`  [preview] ${entry.agent}\n`);
      } else {
        process.stdout.write(`  [ok] ${entry.agent}: ${entry.updated_paths.join(", ")}\n`);
      }
      if (entry.notes) {
        process.stdout.write(`       ${entry.notes}\n`);
      }
    }
  }

  let auth = await getAuthStatus();
  if (!auth.signed_in && doLogin) {
    await startInteractivePKCELogin();
    auth = await getAuthStatus();
  }

  if (auth.signed_in) {
    process.stdout.write(
      `  [ok] Google auth ready (source: ${auth.source}${auth.project_id ? `, project: ${auth.project_id}` : ""})\n`
    );
  } else {
    process.stdout.write(
      `  [auth needed] Run:\n    gcloud auth application-default login --scopes=${COLAB_SCOPES.join(",")}\n` +
        `    (or place Google Desktop OAuth JSON at ~/.freegpu/oauth_client.json)\n`
    );
  }

  process.stdout.write("\nDone. Open your agent and ask: \"Start a FreeGPU Colab GPU\"\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`freegpu-mcp ${VERSION}\n`);
    return;
  }

  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    return;
  }

  const command = args[0];
  if (command === "init") {
    await runInit(args.slice(1));
    return;
  }

  if (command === "serve" || args.includes("--gateway-only")) {
    const port = parsePortFlag(args);
    const gateway = getSharedGateway();
    const mode = await gateway.ensureStarted(port);
    console.error(
      `[cli] FreeGPU gateway running in '${mode}' mode at http://127.0.0.1:${gateway.getPort()}/v1`
    );

    const shutdown = async () => {
      await gateway.stop();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());

    // Keep alive while gateway is running
    await new Promise(() => undefined);
    return;
  }

  if (!command || command === "mcp") {
    const gateway = getSharedGateway();
    const shutdown = async () => {
      await gateway.stop();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    await runMcpServer();
    return;
  }

  console.error(`[cli] Unknown argument '${command}'. Run with --help for usage.`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`[cli] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
