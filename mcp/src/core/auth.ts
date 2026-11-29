import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { configDir } from "./config.js";

const execFileAsync = promisify(execFile);

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";

export const COLAB_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/colaboratory",
  "https://www.googleapis.com/auth/cloud-platform",
];

const KEYCHAIN_SERVICE = "com.anilgoudgunda.freegpu";
const KEYCHAIN_ACCOUNT = "oauth_token";

export interface OAuthClient {
  client_id: string;
  client_secret: string;
}

export interface StoredToken {
  access_token: string;
  refresh_token: string;
  expiry: string;
  email?: string;
  project_id?: string;
  client_id?: string;
}

export interface AuthStatus {
  signed_in: boolean;
  email?: string;
  source?: "oauth" | "adc" | "gcloud" | "";
  has_native_oauth: boolean;
  project_id?: string;
  gcloud_found: boolean;
}

export interface AccessTokenResult {
  token: string;
  project: string;
  source: "oauth" | "adc" | "gcloud";
}

interface CacheState {
  token: string;
  project: string;
  source: "oauth" | "adc" | "gcloud" | "";
  email: string;
  expiryMs: number;
}

const cache: CacheState = {
  token: "",
  project: "",
  source: "",
  email: "",
  expiryMs: 0,
};

function currentHomeDir(): string {
  return process.env.HOME?.trim() || os.homedir();
}

function useKeychain(): boolean {
  return (
    process.platform === "darwin" &&
    !process.env.FREEGPU_CONFIG_DIR?.trim() &&
    process.env.FREEGPU_DISABLE_KEYCHAIN !== "1"
  );
}

export function tokenFilePath(): string {
  return path.join(configDir(), "oauth_token.json");
}

export function clientFilePath(): string {
  return path.join(configDir(), "oauth_client.json");
}

export function resolveOAuthClient(): OAuthClient | null {
  const envId = process.env.FREEGPU_OAUTH_CLIENT_ID?.trim();
  if (envId) {
    return {
      client_id: envId,
      client_secret: process.env.FREEGPU_OAUTH_CLIENT_SECRET?.trim() ?? "",
    };
  }

  const cPath = clientFilePath();
  if (existsSync(cPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cPath, "utf8")) as {
        installed?: Partial<OAuthClient>;
        web?: Partial<OAuthClient>;
        client_id?: string;
        client_secret?: string;
      };
      if (parsed.installed?.client_id) {
        return {
          client_id: parsed.installed.client_id,
          client_secret: parsed.installed.client_secret ?? "",
        };
      }
      if (parsed.web?.client_id) {
        return {
          client_id: parsed.web.client_id,
          client_secret: parsed.web.client_secret ?? "",
        };
      }
      if (parsed.client_id) {
        return {
          client_id: parsed.client_id,
          client_secret: parsed.client_secret ?? "",
        };
      }
    } catch {
      // ignore malformed file
    }
  }

  return null;
}

export function hasNativeClient(): boolean {
  return resolveOAuthClient() !== null;
}

function randomURLSafe(numBytes: number): string {
  return crypto.randomBytes(numBytes).toString("base64url");
}

function sha256Base64URL(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("base64url");
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function exchangeToken(params: URLSearchParams): Promise<StoredToken> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const resp = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
      signal: controller.signal,
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${text.trim()}`);
    }
    const raw = JSON.parse(text) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!raw.access_token) {
      throw new Error("empty access_token in response");
    }
    const expiresIn = raw.expires_in && raw.expires_in > 0 ? raw.expires_in : 3600;
    return {
      access_token: raw.access_token,
      refresh_token: raw.refresh_token ?? "",
      expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchUserEmail(accessToken: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const resp = await fetch(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });
    if (!resp.ok) return "";
    const info = (await resp.json()) as { email?: string };
    return info.email ?? "";
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

export function saveStoredToken(tok: StoredToken): void {
  const jsonBytes = Buffer.from(JSON.stringify(tok), "utf8");
  if (useKeychain()) {
    try {
      const encoded = jsonBytes.toString("base64");
      execFileSync("security", ["-i"], {
        input: `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT} -w ${encoded}\n`,
        stdio: ["pipe", "ignore", "ignore"],
      });
      rmSync(tokenFilePath(), { force: true });
      return;
    } catch {
      // fall through to file storage
    }
  }

  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFilePath(), JSON.stringify(tok, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
}

export function loadStoredToken(): StoredToken | null {
  if (useKeychain()) {
    try {
      const raw = execFileSync(
        "security",
        [
          "find-generic-password",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          KEYCHAIN_ACCOUNT,
          "-w",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
      ).trim();
      if (raw) {
        const decoded = Buffer.from(raw, "base64").toString("utf8");
        const parsed = JSON.parse(decoded) as StoredToken;
        if (parsed && typeof parsed === "object") {
          return parsed;
        }
      }
    } catch {
      // fall through to file fallback
    }
  }

  const fPath = tokenFilePath();
  if (!existsSync(fPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(fPath, "utf8")) as StoredToken;
    if (useKeychain() && parsed) {
      try {
        saveStoredToken(parsed);
      } catch {
        // ignore migration error
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

export function adcFilePath(): string {
  const envPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (envPath) {
    return envPath;
  }
  const home = currentHomeDir();
  if (process.platform === "win32") {
    const appData = process.env.APPDATA?.trim() || path.join(home, "AppData", "Roaming");
    const winPath = path.join(appData, "gcloud", "application_default_credentials.json");
    if (existsSync(winPath)) {
      return winPath;
    }
  }
  if (!home) return "";
  return path.join(home, ".config", "gcloud", "application_default_credentials.json");
}

async function refreshADCFile(): Promise<{
  token: string;
  project: string;
  expiryMs: number;
} | null> {
  const p = adcFilePath();
  if (!p || !existsSync(p)) {
    return null;
  }
  try {
    const adc = JSON.parse(readFileSync(p, "utf8")) as {
      type?: string;
      client_id?: string;
      client_secret?: string;
      refresh_token?: string;
      quota_project_id?: string;
    };
    if (adc.type !== "authorized_user" || !adc.refresh_token || !adc.client_id) {
      return null;
    }
    const form = new URLSearchParams({
      client_id: adc.client_id,
      client_secret: adc.client_secret ?? "",
      refresh_token: adc.refresh_token,
      grant_type: "refresh_token",
    });
    const refreshed = await exchangeToken(form);
    return {
      token: refreshed.access_token,
      project: adc.quota_project_id ?? "",
      expiryMs: Date.parse(refreshed.expiry),
    };
  } catch {
    return null;
  }
}

export function findGcloudBin(): string {
  const pathEnv = process.env.PATH ?? "";
  const sep = process.platform === "win32" ? ";" : ":";
  const binNames = process.platform === "win32" ? ["gcloud.cmd", "gcloud.exe", "gcloud"] : ["gcloud"];
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue;
    for (const bin of binNames) {
      const candidate = path.join(dir, bin);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }

  const home = currentHomeDir();
  const candidates =
    process.platform === "win32"
      ? [
          path.join(
            process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"),
            "Google",
            "Cloud SDK",
            "google-cloud-sdk",
            "bin",
            "gcloud.cmd"
          ),
        ]
      : [
          path.join(home, "google-cloud-sdk", "bin", "gcloud"),
          "/opt/homebrew/bin/gcloud",
          "/usr/local/bin/gcloud",
        ];

  for (const c of candidates) {
    if (existsSync(c)) {
      return c;
    }
  }
  return "";
}

export async function getAccessToken(): Promise<AccessTokenResult> {
  const twoMinMs = 2 * 60 * 1000;
  if (cache.token && Date.now() + twoMinMs < cache.expiryMs && cache.source) {
    return {
      token: cache.token,
      project: cache.project,
      source: cache.source,
    };
  }

  // 1. Native FreeGPU OAuth token
  const stored = loadStoredToken();
  if (stored && (stored.access_token || stored.refresh_token)) {
    const expiryMs = Date.parse(stored.expiry);
    if (stored.access_token && Number.isFinite(expiryMs) && Date.now() + twoMinMs < expiryMs) {
      cache.token = stored.access_token;
      cache.project = stored.project_id ?? "";
      cache.source = "oauth";
      cache.email = stored.email ?? "";
      cache.expiryMs = expiryMs;
      return {
        token: stored.access_token,
        project: cache.project,
        source: "oauth",
      };
    }

    if (stored.refresh_token) {
      const client = resolveOAuthClient();
      if (client) {
        try {
          const form = new URLSearchParams({
            client_id: client.client_id,
            refresh_token: stored.refresh_token,
            grant_type: "refresh_token",
          });
          if (client.client_secret) {
            form.set("client_secret", client.client_secret);
          }
          const refreshed = await exchangeToken(form);
          stored.access_token = refreshed.access_token;
          stored.expiry = refreshed.expiry;
          if (refreshed.refresh_token) {
            stored.refresh_token = refreshed.refresh_token;
          }
          saveStoredToken(stored);
          cache.token = stored.access_token;
          cache.project = stored.project_id ?? "";
          cache.source = "oauth";
          cache.email = stored.email ?? "";
          cache.expiryMs = Date.parse(stored.expiry);
          return {
            token: stored.access_token,
            project: cache.project,
            source: "oauth",
          };
        } catch {
          // fall through to ADC / gcloud
        }
      }
    }
  }

  // 2. Pure-Node refresh of ADC JSON
  const adc = await refreshADCFile();
  if (adc && adc.token) {
    cache.token = adc.token;
    cache.project = adc.project;
    cache.source = "adc";
    cache.expiryMs = adc.expiryMs;
    return {
      token: adc.token,
      project: adc.project,
      source: "adc",
    };
  }

  throw new Error("not signed in");
}

export async function getGcloudTokenAndProject(): Promise<AccessTokenResult> {
  try {
    return await getAccessToken();
  } catch {
    // Fallback to gcloud CLI
  }

  const gcloud = findGcloudBin();
  if (!gcloud) {
    throw new Error("Not signed in to Google. Run freegpu_login or `gcloud auth application-default login`.");
  }

  let project = "";
  try {
    const { stdout } = await execFileAsync(gcloud, ["config", "get-value", "project"], {
      timeout: 10_000,
    });
    project = stdout.trim();
  } catch {
    project = "";
  }

  for (const args of [
    ["auth", "application-default", "print-access-token"],
    ["auth", "print-access-token"],
  ]) {
    try {
      const { stdout } = await execFileAsync(gcloud, args, { timeout: 10_000 });
      const tok = stdout.trim();
      if (tok) {
        cache.token = tok;
        cache.project = project;
        cache.source = "gcloud";
        cache.expiryMs = Date.now() + 5 * 60 * 1000;
        return { token: tok, project, source: "gcloud" };
      }
    } catch {
      // try next gcloud command
    }
  }

  throw new Error("gcloud token failed: run `gcloud auth application-default login`");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderCallbackHtml(ok: boolean, message: string): string {
  const accent = ok ? "#3ECF8E" : "#EF4444";
  const title = ok ? "FREEGPU // AUTHENTICATED" : "FREEGPU // AUTH ERROR";
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>
body{background:#0A0A0A;color:#EDEDED;font-family:"SF Mono",Menlo,monospace;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.box{border:1px solid ${accent};background:#111311;padding:24px 28px;max-width:460px}
.tag{display:inline-block;background:${accent};color:#0A0A0A;font-weight:700;padding:2px 8px;font-size:11px;letter-spacing:.08em;margin-bottom:14px}
p{margin:0;font-size:13px;line-height:1.6;color:#EDEDED}
</style></head>
<body><div class="box"><div class="tag">${title}</div><p>${escapeHtml(message)}</p></div></body></html>`;
}

function openBrowserURL(u: string): void {
  try {
    if (process.platform === "darwin") {
      const child = spawn("open", [u], { detached: true, stdio: "ignore" });
      child.unref();
    } else if (process.platform === "win32") {
      const child = spawn("cmd", ["/c", "start", "", u], { detached: true, stdio: "ignore" });
      child.unref();
    } else {
      const child = spawn("xdg-open", [u], { detached: true, stdio: "ignore" });
      child.unref();
    }
  } catch (err) {
    console.error(`[auth] Failed to open browser: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface InteractiveLoginResult {
  ok: boolean;
  email?: string;
  source: "oauth" | "gcloud";
  message: string;
  auth_url?: string;
}

export async function startInteractivePKCELogin(options?: {
  timeoutMs?: number;
  openBrowser?: boolean;
}): Promise<InteractiveLoginResult> {
  const client = resolveOAuthClient();
  if (!client) {
    const gcloud = findGcloudBin();
    if (!gcloud) {
      throw new Error(
        "No native OAuth client configured (set FREEGPU_OAUTH_CLIENT_ID or place Google Desktop OAuth JSON at ~/.freegpu/oauth_client.json) and gcloud CLI not found."
      );
    }
    const scopes = COLAB_SCOPES.join(",");
    await execFileAsync(
      gcloud,
      ["auth", "application-default", "login", `--scopes=${scopes}`],
      { timeout: options?.timeoutMs ?? 120_000 }
    );
    const res = await getGcloudTokenAndProject();
    return {
      ok: Boolean(res.token),
      source: "gcloud",
      message: "Signed in via gcloud application-default login.",
    };
  }

  const state = randomURLSafe(24);
  const verifier = randomURLSafe(48);
  const challenge = sha256Base64URL(verifier);
  const timeoutMs = options?.timeoutMs ?? 120_000;

  return new Promise<InteractiveLoginResult>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        if (reqUrl.pathname !== "/auth/callback") {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Not found");
          return;
        }

        const errParam = reqUrl.searchParams.get("error");
        if (errParam) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderCallbackHtml(false, `Google sign-in cancelled: ${errParam}`));
          finish(new Error(`Google sign-in cancelled: ${errParam}`));
          return;
        }

        const cbState = reqUrl.searchParams.get("state") ?? "";
        const code = reqUrl.searchParams.get("code") ?? "";
        if (!cbState || !code || !timingSafeEqualStr(cbState, state)) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderCallbackHtml(false, "Invalid or missing OAuth state/code."));
          finish(new Error("Invalid or missing OAuth state/code."));
          return;
        }

        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const redirectURI = `http://127.0.0.1:${port}/auth/callback`;

        const form = new URLSearchParams({
          client_id: client.client_id,
          code,
          code_verifier: verifier,
          grant_type: "authorization_code",
          redirect_uri: redirectURI,
        });
        if (client.client_secret) {
          form.set("client_secret", client.client_secret);
        }

        const tok = await exchangeToken(form);
        tok.client_id = client.client_id;
        const email = await fetchUserEmail(tok.access_token);
        if (email) {
          tok.email = email;
        }
        saveStoredToken(tok);

        cache.token = tok.access_token;
        cache.project = tok.project_id ?? "";
        cache.source = "oauth";
        cache.email = tok.email ?? "";
        cache.expiryMs = Date.parse(tok.expiry);

        const msg = tok.email
          ? `Signed in as ${tok.email}. You can close this tab and return to FreeGPU.`
          : "Signed in to FreeGPU. You can close this tab and return to FreeGPU.";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderCallbackHtml(true, msg));

        finish(undefined, {
          ok: true,
          email: tok.email,
          source: "oauth",
          message: tok.email ? `Signed in as ${tok.email}` : "Signed in to FreeGPU",
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const safeErrMsg = errMsg.replace(/[\r\n\t]+/g, " ").trim().slice(0, 160);
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderCallbackHtml(false, `Token exchange failed: ${safeErrMsg}`));
        finish(err instanceof Error ? err : new Error(errMsg));
      }
    });

    const finish = (err?: Error, result?: InteractiveLoginResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      server.close();
      server.closeAllConnections?.();
      if (err) {
        reject(err);
      } else if (result) {
        resolve(result);
      }
    };

    server.on("error", (err) => finish(err));

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        finish(new Error("Failed to bind local OAuth callback port"));
        return;
      }
      const redirectURI = `http://127.0.0.1:${addr.port}/auth/callback`;
      const params = new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: redirectURI,
        response_type: "code",
        scope: COLAB_SCOPES.join(" "),
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        access_type: "offline",
        prompt: "consent",
      });
      const authURL = `${GOOGLE_AUTH_URL}?${params.toString()}`;
      console.error(`[auth] Opening browser for Google OAuth sign-in on 127.0.0.1:${addr.port}`);
      if (options?.openBrowser !== false) {
        openBrowserURL(authURL);
      }
      timer = setTimeout(() => {
        finish(new Error(`OAuth sign-in timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      timer.unref();
    });
  });
}

export async function getAuthStatus(): Promise<AuthStatus> {
  const st: AuthStatus = {
    signed_in: false,
    has_native_oauth: hasNativeClient(),
    gcloud_found: Boolean(findGcloudBin()),
  };
  try {
    const res = await getGcloudTokenAndProject();
    if (res.token) {
      st.signed_in = true;
      st.source = res.source;
      if (res.project) st.project_id = res.project;
      if (cache.email) st.email = cache.email;
    }
  } catch {
    // not signed in
  }
  return st;
}

export function logout(): void {
  cache.token = "";
  cache.project = "";
  cache.source = "";
  cache.email = "";
  cache.expiryMs = 0;

  if (useKeychain()) {
    try {
      execFileSync(
        "security",
        [
          "delete-generic-password",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          KEYCHAIN_ACCOUNT,
        ],
        { stdio: "ignore" }
      );
    } catch {
      // ignore if not found
    }
  }
  rmSync(tokenFilePath(), { force: true });
}
