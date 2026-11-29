import crypto from "node:crypto";
import WebSocket from "ws";
import type { WorkerTelemetry } from "./config.js";
import { findGcloudBin, getGcloudTokenAndProject, type AccessTokenResult } from "./auth.js";

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const RUNTIME_NAME_RE = /^(?:runtimes\/)?[a-zA-Z0-9_-]{1,128}$/;

export function isValidRuntimeName(name: string): boolean {
  return RUNTIME_NAME_RE.test(name);
}

export function assertTrustedColabUrl(rawUrl: string): URL {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error("Untrusted Colab runtime URL");
  }
  const host = u.hostname.toLowerCase();
  const isTrustedHost =
    host === "colab.dev" ||
    host.endsWith(".colab.dev") ||
    host.endsWith(".googleusercontent.com") ||
    host.endsWith(".colab.research.google.com");
  if (u.protocol !== "https:" || !isTrustedHost) {
    throw new Error("Untrusted Colab runtime URL");
  }
  return u;
}

const COLAB_API_BASE = "https://colaboratory.googleapis.com/v1beta";
const COLAB_OPS_BASE = "https://colaboratory.googleapis.com/v1";

export interface ColabCCUInfo {
  currentBalance: number;
  consumptionRateHourly: number;
  assignmentsCount: number;
  eligibleGpus: string[];
}

export interface ColabRuntimeSpec {
  key: {
    variant: string;
    accelerator: string;
    shape: string;
  };
  eligible: boolean;
}

export interface ColabRuntime {
  name: string;
  runtimeSpec: {
    variant: string;
    accelerator: string;
    shape: string;
  };
  connectionInfo?: {
    url: string;
    token?: string;
    expireTime?: string;
  };
}

export interface ColabAPIStatus {
  gcloud_found: boolean;
  project_id: string;
  authorized: boolean;
  needs_scope_auth: boolean;
  subscription_tier: string;
  eligible_gpus: string[];
  active_runtimes: ColabRuntime[];
  error_message?: string;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<Response> {
  const { timeoutMs = 20_000, signal: externalSignal, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);

  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  try {
    return await fetch(url, { ...rest, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

async function colabRequest(
  method: string,
  url: string,
  token: string,
  project: string,
  body?: unknown,
  timeoutMs = 20_000
): Promise<{ status: number; data: Uint8Array; text: string }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (project) {
    headers["x-goog-user-project"] = project;
  }

  const resp = await fetchWithTimeout(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    timeoutMs,
  });
  const buf = new Uint8Array(await resp.arrayBuffer());
  const text = Buffer.from(buf).toString("utf8");
  return { status: resp.status, data: buf, text };
}

export async function fetchColabCCUInfo(): Promise<ColabCCUInfo> {
  const { token } = await getGcloudTokenAndProject();
  const resp = await fetchWithTimeout("https://colab.research.google.com/tun/m/ccu-info?authuser=0", {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "X-Colab-Tunnel": "Google",
      Accept: "application/json",
    },
    timeoutMs: 45_000,
  });
  if (resp.status !== 200) {
    throw new Error(`ccu-info HTTP ${resp.status}`);
  }
  const raw = await resp.text();
  let trimmed = raw.trim();
  if (trimmed.startsWith(")]}'")) {
    trimmed = trimmed.slice(4).trim();
  }
  return JSON.parse(trimmed) as ColabCCUInfo;
}

export function sanitizeRuntimeForPublic(rt: ColabRuntime): ColabRuntime {
  if (!rt.connectionInfo) return rt;
  const { token: _omitted, ...safeConn } = rt.connectionInfo;
  return {
    ...rt,
    connectionInfo: safeConn,
  };
}

export async function inspectColabAPI(): Promise<ColabAPIStatus> {
  const st: ColabAPIStatus = {
    gcloud_found: Boolean(findGcloudBin()),
    project_id: "",
    authorized: false,
    needs_scope_auth: false,
    subscription_tier: "",
    eligible_gpus: [],
    active_runtimes: [],
  };

  let token = "";
  let project = "";
  try {
    const res = await getGcloudTokenAndProject();
    token = res.token;
    project = res.project;
    st.project_id = project;
  } catch (err) {
    st.needs_scope_auth = true;
    st.error_message = err instanceof Error ? err.message : String(err);
    return st;
  }

  let specRes: { status: number; text: string };
  try {
    specRes = await colabRequest("GET", `${COLAB_API_BASE}/runtimespecs`, token, project);
  } catch (err) {
    st.error_message = err instanceof Error ? err.message : String(err);
    return st;
  }

  if (specRes.status === 401 || specRes.status === 403) {
    st.needs_scope_auth = true;
    st.error_message = "Colab OAuth scope required";
    return st;
  }

  st.authorized = true;
  try {
    const parsed = JSON.parse(specRes.text) as { runtimeSpecs?: ColabRuntimeSpec[] };
    const seen = new Set<string>();
    for (const sp of parsed.runtimeSpecs ?? []) {
      if (
        sp.eligible &&
        sp.key?.variant === "VARIANT_GPU" &&
        sp.key?.accelerator &&
        !seen.has(sp.key.accelerator)
      ) {
        seen.add(sp.key.accelerator);
        st.eligible_gpus.push(sp.key.accelerator);
      }
    }
  } catch {
    // ignore parse error
  }

  try {
    const subRes = await colabRequest("GET", `${COLAB_API_BASE}/subscription`, token, project);
    if (subRes.status === 200) {
      const sub = JSON.parse(subRes.text) as { tier?: string };
      st.subscription_tier = sub.tier ?? "";
    }
  } catch {
    // ignore
  }

  try {
    const rtRes = await colabRequest("GET", `${COLAB_API_BASE}/runtimes`, token, project);
    if (rtRes.status === 200) {
      const parsed = JSON.parse(rtRes.text) as { runtimes?: ColabRuntime[] };
      const runtimes = parsed.runtimes ?? [];
      for (let i = 0; i < runtimes.length; i++) {
        try {
          const fullRes = await colabRequest(
            "GET",
            `${COLAB_API_BASE}/${runtimes[i].name}`,
            token,
            project
          );
          if (fullRes.status === 200) {
            runtimes[i] = JSON.parse(fullRes.text) as ColabRuntime;
          }
        } catch {
          // keep summary runtime
        }
      }
      st.active_runtimes = runtimes.map(sanitizeRuntimeForPublic);
    }
  } catch {
    // ignore
  }

  return st;
}

async function executeScriptOnColabJupyter(
  jupyterURL: string,
  proxyToken: string,
  oauthToken: string,
  bootScript: string
): Promise<void> {
  assertTrustedColabUrl(jupyterURL);
  const baseURL = jupyterURL.replace(/\/+$/, "");
  const putPayload = JSON.stringify({
    type: "file",
    format: "text",
    content: bootScript,
  });

  let termName = "";
  let lastErr = "";
  const deadline = Date.now() + 60_000;

  while (Date.now() < deadline) {
    try {
      const putResp = await fetchWithTimeout(`${baseURL}/api/contents/freegpu_boot.py`, {
        method: "PUT",
        headers: {
          "X-Colab-Runtime-Proxy-Token": proxyToken,
          Authorization: `Bearer ${oauthToken}`,
          "Content-Type": "application/json",
        },
        body: putPayload,
        timeoutMs: 20_000,
      });
      if (putResp.status >= 400) {
        lastErr = `PUT boot.py HTTP ${putResp.status}`;
      }
      await putResp.arrayBuffer();
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }

    try {
      const tResp = await fetchWithTimeout(`${baseURL}/api/terminals`, {
        method: "POST",
        headers: {
          "X-Colab-Runtime-Proxy-Token": proxyToken,
          Authorization: `Bearer ${oauthToken}`,
        },
        timeoutMs: 20_000,
      });
      const tText = await tResp.text();
      if (tResp.status >= 400) {
        lastErr = `POST /api/terminals HTTP ${tResp.status}`;
      } else {
        const term = JSON.parse(tText) as { name?: string };
        if (term.name) {
          termName = term.name;
          break;
        }
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }

    await sleep(2000);
  }

  if (!termName) {
    throw new Error(
      lastErr
        ? `timed out waiting for Colab Jupyter server (${lastErr})`
        : "timed out waiting for Colab Jupyter server"
    );
  }

  const wsBase = baseURL.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://");
  const wsTermURL = `${wsBase}/terminals/websocket/${termName}`;
  const originHost = new URL(baseURL).hostname;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(wsTermURL, {
      headers: {
        Origin: `https://${originHost}`,
        "X-Colab-Runtime-Proxy-Token": proxyToken,
        Authorization: `Bearer ${oauthToken}`,
      },
      handshakeTimeout: 15_000,
    });

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        reject(new Error("WebSocket terminal bootstrap timed out"));
      }
    }, 15_000);

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        ws.close();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve();
    };

    ws.once("error", (err) => {
      finish(new Error(`terminal exec failed: ${err.message}`));
    });

    ws.once("open", () => {
      setTimeout(() => {
        if (settled) return;
        const cmdStr = "nohup python3 /freegpu_boot.py > /tmp/freegpu.log 2>&1 &\r\n";
        const payload = JSON.stringify(["stdin", cmdStr]);
        ws.send(payload, (sendErr) => {
          if (sendErr) {
            finish(new Error(`terminal send failed: ${sendErr.message}`));
            return;
          }
          setTimeout(() => finish(), 1500);
        });
      }, 1000);
    });
  });
}

export async function spinUpColabRuntimeHeadless(
  accelerator: string,
  bootScript: string
): Promise<ColabRuntime> {
  const { token, project } = await getGcloudTokenAndProject();
  const requestedAcc = (accelerator || "A100").toUpperCase();

  let targetRuntime: ColabRuntime | null = null;
  try {
    const rtRes = await colabRequest("GET", `${COLAB_API_BASE}/runtimes`, token, project);
    if (rtRes.status === 200) {
      const parsed = JSON.parse(rtRes.text) as { runtimes?: ColabRuntime[] };
      for (const rt of parsed.runtimes ?? []) {
        if (rt.runtimeSpec?.variant === "VARIANT_GPU") {
          if ((rt.runtimeSpec.accelerator ?? "").toUpperCase() === requestedAcc) {
            targetRuntime = rt;
            break;
          } else {
            await colabRequest("DELETE", `${COLAB_API_BASE}/${rt.name}`, token, project).catch(
              () => undefined
            );
          }
        }
      }
    }
  } catch {
    // proceed to allocate
  }

  const tryAllocate = async (
    acc: string,
    shape: string,
    waitSec: number
  ): Promise<ColabRuntime | null> => {
    const createPayload = {
      runtimeSpec: {
        variant: "VARIANT_GPU",
        accelerator: acc.toUpperCase(),
        shape,
      },
    };
    const createRes = await colabRequest(
      "POST",
      `${COLAB_API_BASE}/runtimes`,
      token,
      project,
      createPayload
    );
    if (createRes.status >= 400) {
      return null;
    }
    let opName = "";
    try {
      const op = JSON.parse(createRes.text) as { name?: string };
      opName = op.name ?? "";
    } catch {
      // ignore
    }

    const deadline = Date.now() + waitSec * 1000;
    while (Date.now() < deadline) {
      await sleep(2000);

      if (opName) {
        try {
          const opRes = await colabRequest("GET", `${COLAB_OPS_BASE}/${opName}`, token, project);
          if (opRes.status === 200) {
            const opState = JSON.parse(opRes.text) as {
              done?: boolean;
              error?: { code?: number; message?: string };
            };
            if (opState.done && opState.error) {
              return null;
            }
          }
        } catch {
          // ignore transient poll error
        }
      }

      try {
        const listRes = await colabRequest("GET", `${COLAB_API_BASE}/runtimes`, token, project);
        if (listRes.status === 200) {
          const listParsed = JSON.parse(listRes.text) as { runtimes?: ColabRuntime[] };
          const runtimes = listParsed.runtimes ?? [];
          if (runtimes.length > 0) {
            const rt = runtimes[runtimes.length - 1];
            if (rt.connectionInfo?.url) {
              return rt;
            }
            const fullRes = await colabRequest("GET", `${COLAB_API_BASE}/${rt.name}`, token, project);
            if (fullRes.status === 200) {
              const fullRT = JSON.parse(fullRes.text) as ColabRuntime;
              if (fullRT.connectionInfo?.url) {
                return fullRT;
              }
            }
          }
        }
      } catch {
        // ignore transient poll error
      }
    }
    return null;
  };

  if (!targetRuntime) {
    const shape = requestedAcc === "A100" ? "SHAPE_HIGHMEM" : "SHAPE_STANDARD";
    targetRuntime = await tryAllocate(requestedAcc, shape, 45);
    if (!targetRuntime && requestedAcc === "A100") {
      targetRuntime = await tryAllocate("A100", "SHAPE_STANDARD", 30);
      if (!targetRuntime) {
        targetRuntime = await tryAllocate("L4", "SHAPE_STANDARD", 30);
      }
    }
  } else {
    try {
      const fullRes = await colabRequest(
        "GET",
        `${COLAB_API_BASE}/${targetRuntime.name}`,
        token,
        project
      );
      if (fullRes.status === 200) {
        const fullRT = JSON.parse(fullRes.text) as ColabRuntime;
        if (fullRT.connectionInfo?.url) {
          targetRuntime = fullRT;
        }
      }
    } catch {
      // keep existing runtime
    }
  }

  if (!targetRuntime || !targetRuntime.connectionInfo?.url) {
    throw new Error("timed out waiting for Colab GPU runtime");
  }

  try {
    await executeScriptOnColabJupyter(
      targetRuntime.connectionInfo.url,
      targetRuntime.connectionInfo.token ?? "",
      token,
      bootScript
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`runtime allocated (${targetRuntime.name}), bootstrap error: ${msg}`);
  }

  return targetRuntime;
}

export async function deleteColabRuntimes(runtimeName = ""): Promise<number> {
  if (runtimeName && !isValidRuntimeName(runtimeName)) {
    throw new Error("Invalid Colab runtime name");
  }
  const { token, project } = await getGcloudTokenAndProject();
  const toDelete: string[] = [];

  if (runtimeName) {
    toDelete.push(runtimeName.startsWith("runtimes/") ? runtimeName : `runtimes/${runtimeName}`);
  } else {
    const rtRes = await colabRequest("GET", `${COLAB_API_BASE}/runtimes`, token, project);
    if (rtRes.status === 200) {
      const parsed = JSON.parse(rtRes.text) as { runtimes?: ColabRuntime[] };
      for (const r of parsed.runtimes ?? []) {
        if (r.name) toDelete.push(r.name);
      }
    }
  }

  let deleted = 0;
  for (const name of toDelete) {
    try {
      const res = await colabRequest("DELETE", `${COLAB_API_BASE}/${name}`, token, project);
      if (res.status < 300) {
        deleted++;
      }
    } catch {
      // continue deleting remaining runtimes
    }
  }
  return deleted;
}

export async function fetchDirectColabTelemetry(
  runtimeName: string,
  jupyterURL: string,
  proxyToken: string
): Promise<WorkerTelemetry> {
  const { token: oauthToken, project } = await getGcloudTokenAndProject();

  let rtName = runtimeName;
  let jURL = jupyterURL;
  let pTok = proxyToken;

  if (!jURL || !pTok) {
    if (!rtName) {
      const rtRes = await colabRequest("GET", `${COLAB_API_BASE}/runtimes`, oauthToken, project);
      if (rtRes.status === 200) {
        const parsed = JSON.parse(rtRes.text) as { runtimes?: ColabRuntime[] };
        if (parsed.runtimes && parsed.runtimes.length > 0) {
          rtName = parsed.runtimes[0].name;
        }
      }
    }
    if (rtName) {
      const fullRes = await colabRequest("GET", `${COLAB_API_BASE}/${rtName}`, oauthToken, project);
      if (fullRes.status === 200) {
        const fullRT = JSON.parse(fullRes.text) as ColabRuntime;
        jURL = fullRT.connectionInfo?.url ?? jURL;
        pTok = fullRT.connectionInfo?.token ?? pTok;
      }
    }
  }

  if (!jURL) {
    throw new Error("no active Colab runtime");
  }
  assertTrustedColabUrl(jURL);

  let baseURL = jURL.replace(/\/+$/, "");
  const fetchTelemetryOnce = async () =>
    fetchWithTimeout(`${baseURL}/api/contents/tmp/freegpu_telemetry.json`, {
      method: "GET",
      headers: {
        "X-Colab-Runtime-Proxy-Token": pTok,
        Authorization: `Bearer ${oauthToken}`,
      },
      timeoutMs: 5000,
    });

  let resp = await fetchTelemetryOnce();

  if (resp.status === 401 || resp.status === 403) {
    await resp.arrayBuffer();
    if (rtName) {
      const fullRes = await colabRequest("GET", `${COLAB_API_BASE}/${rtName}`, oauthToken, project);
      if (fullRes.status === 200) {
        const fullRT = JSON.parse(fullRes.text) as ColabRuntime;
        if (fullRT.connectionInfo?.token) {
          pTok = fullRT.connectionInfo.token;
          jURL = fullRT.connectionInfo.url ?? jURL;
          assertTrustedColabUrl(jURL);
          baseURL = jURL.replace(/\/+$/, "");
          resp = await fetchTelemetryOnce();
        }
      }
    }
  }

  if (resp.status !== 200) {
    await resp.arrayBuffer();
    throw new Error(`HTTP ${resp.status}`);
  }

  const fileObj = (await resp.json()) as { content?: string };
  if (!fileObj.content) {
    throw new Error("empty telemetry content");
  }
  const parsed = JSON.parse(fileObj.content) as WorkerTelemetry;
  parsed.runtime_name = rtName;
  parsed.jupyter_url = jURL;
  parsed.proxy_token = pTok;

  // Touch /api/kernels every poll to reset Colab's idle timer
  fetchWithTimeout(`${baseURL}/api/kernels`, {
    method: "GET",
    headers: {
      "X-Colab-Runtime-Proxy-Token": pTok,
      Authorization: `Bearer ${oauthToken}`,
    },
    timeoutMs: 5000,
  })
    .then((r) => r.arrayBuffer())
    .catch(() => undefined);

  return parsed;
}

export interface StreamInferenceOptions {
  jupyterURL: string;
  proxyToken: string;
  method: string;
  path: string;
  reqBody: Buffer | Uint8Array | string;
  signal?: AbortSignal;
  onChunk: (chunk: Buffer) => void;
}

export interface StreamInferenceResult {
  status: number;
  error?: Error;
}

export async function streamInferenceOverColab(
  opts: StreamInferenceOptions
): Promise<StreamInferenceResult> {
  try {
    assertTrustedColabUrl(opts.jupyterURL);
  } catch (err) {
    return { status: 502, error: err instanceof Error ? err : new Error(String(err)) };
  }

  let oauthToken: string;
  try {
    const authRes = await getGcloudTokenAndProject();
    oauthToken = authRes.token;
  } catch (err) {
    return { status: 502, error: err instanceof Error ? err : new Error(String(err)) };
  }

  const baseURL = opts.jupyterURL.replace(/\/+$/, "");
  const reqID = `r${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  const bodyStr =
    typeof opts.reqBody === "string"
      ? opts.reqBody
      : Buffer.from(opts.reqBody).toString("utf8");

  const reqEnvelope = JSON.stringify({
    id: reqID,
    method: opts.method,
    path: opts.path,
    body: bodyStr,
  });

  const putPayload = JSON.stringify({
    type: "file",
    format: "text",
    content: reqEnvelope,
  });

  const reqFileURL = `${baseURL}/api/contents/tmp/freegpu_req_${reqID}.json`;

  let putErr: Error | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (opts.signal?.aborted) {
      return { status: 499, error: new Error("request aborted") };
    }
    try {
      const putResp = await fetchWithTimeout(reqFileURL, {
        method: "PUT",
        headers: {
          "X-Colab-Runtime-Proxy-Token": opts.proxyToken,
          Authorization: `Bearer ${oauthToken}`,
          "Content-Type": "application/json",
        },
        body: putPayload,
        signal: opts.signal,
        timeoutMs: 45_000,
      });
      await putResp.arrayBuffer();
      if (putResp.status >= 400) {
        putErr = new Error(`Colab PUT HTTP ${putResp.status}`);
        if (putResp.status >= 500) {
          await sleep((attempt + 1) * 400);
          continue;
        }
        return { status: 502, error: putErr };
      }
      putErr = null;
      break;
    } catch (err) {
      if (opts.signal?.aborted) {
        return { status: 499, error: new Error("request aborted") };
      }
      putErr = err instanceof Error ? err : new Error(String(err));
      await sleep((attempt + 1) * 400);
    }
  }

  if (putErr) {
    return { status: 502, error: new Error(`submit request to Colab: ${putErr.message}`) };
  }

  const respURL = `${baseURL}/api/contents/tmp/freegpu_resp_${reqID}.txt`;
  const cleanupResp = () => {
    fetchWithTimeout(respURL, {
      method: "DELETE",
      headers: {
        "X-Colab-Runtime-Proxy-Token": opts.proxyToken,
        Authorization: `Bearer ${oauthToken}`,
      },
      timeoutMs: 10_000,
    })
      .then((r) => r.arrayBuffer())
      .catch(() => undefined);
  };

  let sentOffset = 0;
  const deadline = Date.now() + 8 * 60 * 1000;
  let pollIntervalMs = 120;

  while (Date.now() < deadline) {
    if (opts.signal?.aborted) {
      cleanupResp();
      return { status: 499, error: new Error("request aborted") };
    }
    await sleep(pollIntervalMs, opts.signal).catch(() => undefined);
    if (opts.signal?.aborted) {
      cleanupResp();
      return { status: 499, error: new Error("request aborted") };
    }

    let resp: Response;
    try {
      resp = await fetchWithTimeout(respURL, {
        method: "GET",
        headers: {
          "X-Colab-Runtime-Proxy-Token": opts.proxyToken,
          Authorization: `Bearer ${oauthToken}`,
        },
        signal: opts.signal,
        timeoutMs: 45_000,
      });
    } catch {
      if (opts.signal?.aborted) {
        cleanupResp();
        return { status: 499, error: new Error("request aborted") };
      }
      continue;
    }

    if (resp.status !== 200) {
      await resp.arrayBuffer().catch(() => undefined);
      continue;
    }

    let content = "";
    try {
      const fileObj = (await resp.json()) as { content?: string };
      content = fileObj.content ?? "";
    } catch {
      continue;
    }
    if (!content) {
      continue;
    }

    if (content.length > 256 * 1024) {
      pollIntervalMs = 600;
    } else if (content.length > 128 * 1024) {
      pollIntervalMs = 400;
    } else if (content.length > 32 * 1024) {
      pollIntervalMs = 250;
    } else {
      pollIntervalMs = 120;
    }

    const eofIdx = content.indexOf("__FREEGPU_EOF__");
    if (eofIdx !== -1) {
      const clean = content.slice(0, eofIdx).replace(/\n$/, "");
      cleanupResp();

      if (sentOffset === 0 && clean.startsWith("__FREEGPU_ERR__:")) {
        const rest = clean.slice("__FREEGPU_ERR__:".length);
        const colonIdx = rest.indexOf(":");
        let errMsg = rest;
        if (colonIdx !== -1) {
          const code = rest.slice(0, colonIdx);
          const body = rest.slice(colonIdx + 1).trim();
          errMsg = `llama-server HTTP ${code}: ${body}`;
        }
        return { status: 502, error: new Error(errMsg) };
      }

      if (clean.length > sentOffset) {
        opts.onChunk(Buffer.from(clean.slice(sentOffset), "utf8"));
      }
      return { status: 200 };
    }

    if (sentOffset === 0 && content.startsWith("__FREEGPU_ERR__")) {
      continue;
    }

    if (content.length > sentOffset) {
      const delta = content.slice(sentOffset);
      const lastNL = delta.lastIndexOf("\n");
      if (lastNL !== -1) {
        const emit = delta.slice(0, lastNL + 1);
        opts.onChunk(Buffer.from(emit, "utf8"));
        sentOffset += emit.length;
      }
    }
  }

  cleanupResp();
  return { status: 504, error: new Error("timed out waiting for llama-server response") };
}

export function extractPredictedPerSecond(s: string): number {
  const key = '"predicted_per_second":';
  const idx = s.lastIndexOf(key);
  if (idx === -1) return 0;
  const rest = s.slice(idx + key.length).trimStart();
  const m = /^(\d+(?:\.\d+)?)/.exec(rest);
  if (!m) return 0;
  const val = Number.parseFloat(m[1]);
  return Number.isFinite(val) && val > 0 ? val : 0;
}
