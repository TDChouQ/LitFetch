// Shared CDP proxy client for nature-downloader scripts.
//
// All functions take the proxy URL as an explicit parameter (fixes the
// --proxy bug in batch_download.mjs where PROXY was a hard-coded const and
// args.proxy was parsed but never used).
//
// Endpoint reference (web-access CDP proxy v2.5.3+):
//   GET  /targets              -> [{targetId, url, title, ...}]
//   GET  /info?target=<id>     -> {targetId, url, title, ready, ...}
//   POST /new       (body=url) -> {targetId, ...}
//   POST /navigate  (body=url, ?target=id) -> {...}
//   POST /eval      (body=js,  ?target=id) -> {value, ...}
//   POST /click     (body=sel, ?target=id) -> {...}
//   GET  /close?target=<id>    -> {...}
//   GET  /scroll?target=<id>&direction=bottom -> {...}

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STATUS } from "./status-codes.mjs";

export const DEFAULT_PROXY = "http://127.0.0.1:3466";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const LITFETCH_ROOT = path.resolve(MODULE_DIR, "..", "..", "..", "..");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * LitFetch patch (S2): resolve proxy auth token from LITFETCH_PROXY_TOKEN,
 * else <LITFETCH_RUNTIME_DIR>/proxy-token, else <LitFetchRoot>/.runtime/proxy-token.
 */
export function getProxyToken() {
  const fromEnv = String(process.env.LITFETCH_PROXY_TOKEN || "").trim();
  if (fromEnv) return fromEnv;
  const runtimeDir = process.env.LITFETCH_RUNTIME_DIR
    ? path.resolve(process.env.LITFETCH_RUNTIME_DIR)
    : path.join(LITFETCH_ROOT, ".runtime");
  const tokenFile = path.join(runtimeDir, "proxy-token");
  try {
    if (fs.existsSync(tokenFile)) {
      return fs.readFileSync(tokenFile, "utf8").trim();
    }
  } catch {}
  return "";
}

/**
 * LitFetch patch (S2): build headers carrying X-LitFetch-Token when available.
 */
export function proxyHeaders(extra = {}) {
  const headers = { ...extra };
  const token = getProxyToken();
  if (token) headers["X-LitFetch-Token"] = token;
  return headers;
}

/**
 * Check that the LitFetch CDP proxy is reachable. Strictly requires
 * service === "litfetch-cdp-proxy" on GET / and authenticated /targets access.
 */
export async function healthCheck(proxy = DEFAULT_PROXY, timeoutMs = 5000) {
  let err;
  try {
    const healthRes = await fetch(new URL("/", proxy), {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!healthRes.ok) {
      err = `HTTP ${healthRes.status}`;
    } else {
      const data = await healthRes.json();
      if (data?.service !== "litfetch-cdp-proxy" || data?.ok !== true) {
        err = `unexpected service: ${data?.service || "unknown"}`;
      } else {
        const targetsRes = await fetch(new URL("/targets", proxy), {
          headers: proxyHeaders(),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!targetsRes.ok) {
          err = `/targets HTTP ${targetsRes.status}`;
        } else {
          await targetsRes.json();
          return true;
        }
      }
    }
  } catch (e) {
    err = e.code || e.name || String(e).split("\n")[0].slice(0, 80);
  }
  throw new Error(
    `CDP proxy not reachable at ${proxy} (${err}).\n` +
      `  Start: litfetch login\n` +
      `  Verify: litfetch status`
  );
}

/**
 * Fetch JSON from a URL with timeout. Throws on HTTP error with status + body slice.
 */
export async function httpJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: proxyHeaders(options.headers || {}),
    signal: AbortSignal.timeout(options.timeoutMs || 60000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url}: ${text.slice(0, 500)}`);
  }
  return JSON.parse(text);
}

/**
 * GET to a proxy endpoint with query params.
 */
export async function proxyGet(proxy, endpoint, params = {}, timeoutMs = 60000) {
  const u = new URL(endpoint, proxy);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return httpJson(u.toString(), { timeoutMs });
}

/**
 * POST to a proxy endpoint where the URL/payload goes in the body
 * (web-access CDP proxy v2.5.3+: /new and /navigate take URL in POST body
 * so query params with their own ? fragments don't get mis-split).
 */
export async function proxyPostUrl(proxy, endpoint, url, params = {}, timeoutMs = 60000) {
  const u = new URL(endpoint, proxy);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return httpJson(u.toString(), { method: "POST", body: url, timeoutMs });
}

/**
 * POST JS to /eval and return the full response object {value, ...}.
 */
export async function proxyEval(proxy, target, js, timeoutMs = 60000) {
  return proxyPostUrl(proxy, "/eval", js, { target }, timeoutMs);
}

/**
 * POST JS to /eval and return just the .value (the common case).
 */
export async function evalJs(proxy, target, js, timeoutMs = 60000) {
  const r = await proxyEval(proxy, target, js, timeoutMs);
  return r && r.value;
}

/**
 * Poll /info until ready === "complete" or maxMs elapsed.
 * Returns the last info object (may be null on persistent failure).
 */
export async function waitForComplete(proxy, target, maxMs = 45000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < maxMs) {
    try {
      last = await proxyGet(proxy, "/info", { target }, 10000);
      if (last.ready === "complete") return last;
    } catch (_) {}
    await sleep(1000);
  }
  return last;
}

/**
 * Open a new tab at the given URL. Returns {targetId, ...}.
 */
export async function newTab(proxy, url, timeoutMs = 60000) {
  return proxyPostUrl(proxy, "/new", url, {}, timeoutMs);
}

/**
 * Navigate an existing tab to a URL.
 */
export async function navigate(proxy, target, url, timeoutMs = 60000) {
  return proxyPostUrl(proxy, "/navigate", url, { target }, timeoutMs);
}

/**
 * Close a tab. Swallows errors (best-effort cleanup).
 */
export async function closeTab(proxy, target) {
  try {
    await proxyGet(proxy, "/close", { target }, 10000);
  } catch (_) {}
}

/**
 * List all open targets/tabs.
 */
export async function listTargets(proxy) {
  return proxyGet(proxy, "/targets");
}

/**
 * Click an element matching a CSS selector in the target tab.
 * Swallows errors (used for cookie consent, search button — non-critical).
 */
export async function click(proxy, target, selector, timeoutMs = 30000) {
  try {
    return await proxyPostUrl(proxy, "/click", selector, { target }, timeoutMs);
  } catch (_) {
    return null;
  }
}

/**
 * Scroll the target tab in a direction (default "bottom").
 * Swallows errors.
 */
export async function scroll(proxy, target, direction = "bottom") {
  try {
    return await proxyGet(proxy, "/scroll", { target, direction }, 30000);
  } catch (_) {
    return null;
  }
}
