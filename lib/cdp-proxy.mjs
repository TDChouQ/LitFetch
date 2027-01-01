#!/usr/bin/env node
// Pure Node 24 CDP HTTP proxy compatible with vendor/nature-downloader's
// scripts/lib/cdp-utils.mjs (web-access CDP proxy v2.5.3+ endpoints).
//
// Zero external dependencies. Listens ONLY on 127.0.0.1.
// Connects to LitFetch's dedicated Chrome/Edge DevTools port (default 9333).

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_PROXY_PORT = 3466;
export const DEFAULT_CHROME_PORT = 9333;
const LISTEN_HOST = "127.0.0.1";
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const LITFETCH_ROOT = path.resolve(MODULE_DIR, "..");

function resolveRuntimeDir(customDir = "") {
  if (customDir) return path.resolve(customDir);
  if (process.env.LITFETCH_RUNTIME_DIR) return path.resolve(process.env.LITFETCH_RUNTIME_DIR);
  return path.join(LITFETCH_ROOT, ".runtime");
}

function tokensEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

class CdpSession {
  constructor(wsUrl, timeoutMs = 60000) {
    this.wsUrl = wsUrl;
    this.defaultTimeoutMs = timeoutMs;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.connectPromise = null;
    this.closed = false;
    this.listeners = new Set();
  }

  // Subscribe to CDP events ({method, params}); returns an unsubscribe function.
  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  async ensureOpen() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch {}
          reject(new Error(`CDP WebSocket connect timeout: ${this.wsUrl}`));
        }
      }, 15000);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          this.closed = false;
          resolve();
        }
      });

      ws.addEventListener("message", (event) => {
        let msg;
        try {
          msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
        } catch {
          return;
        }
        if (msg.method && this.listeners.size) {
          for (const fn of this.listeners) {
            try { fn(msg); } catch {}
          }
        }
        if (typeof msg.id === "number" && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(`CDP error ${msg.error.code || ""}: ${msg.error.message || JSON.stringify(msg.error)}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      });

      ws.addEventListener("error", (err) => {
        clearTimeout(timer);
        const error = new Error(`CDP WebSocket error: ${err?.message || "connection failed"}`);
        if (!settled) {
          settled = true;
          reject(error);
        }
        this.#rejectAll(error);
      });

      ws.addEventListener("close", () => {
        clearTimeout(timer);
        this.closed = true;
        this.ws = null;
        this.connectPromise = null;
        if (!settled) {
          settled = true;
          reject(new Error("CDP WebSocket closed before open"));
        }
        this.#rejectAll(new Error("CDP WebSocket closed"));
      });
    });

    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  #rejectAll(error) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  async send(method, params = {}, timeoutMs = this.defaultTimeoutMs) {
    await this.ensureOpen();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timeout (${timeoutMs}ms): ${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    this.closed = true;
    this.#rejectAll(new Error("CDP session closed"));
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function fetchChromeJson(chromePort, pathname, { method = "GET", timeoutMs = 15000 } = {}) {
  const url = `http://${LISTEN_HOST}:${chromePort}${pathname}`;
  const res = await fetch(url, { method, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Chrome DevTools HTTP ${res.status} for ${pathname}: ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : null;
}

function mapTarget(raw) {
  return {
    targetId: raw.id,
    id: raw.id,
    type: raw.type || "page",
    url: raw.url || "",
    title: raw.title || "",
    webSocketDebuggerUrl: raw.webSocketDebuggerUrl || "",
  };
}

/** Lets a newer LitFetch notice that an older proxy is still running. */
export const PROXY_VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

export function createCdpProxyServer({
  chromePort = DEFAULT_CHROME_PORT,
  token = "",
  expectedPort = null,
  onShutdown = null,
} = {}) {
  const authToken = token || crypto.randomBytes(24).toString("hex");
  const sessions = new Map();
  // G13: Track tabs opened via /new so /gc can reclaim stale tabs.
  const managedTabs = new Map();
  // G8: Serialize /download calls so allowAndName/deny never overlap.
  let downloadQueue = Promise.resolve();
  function runDownloadExclusive(fn) {
    const next = downloadQueue.then(fn, fn);
    downloadQueue = next.then(() => {}, () => {});
    return next;
  }

  async function listPageTargets() {
    const raw = await fetchChromeJson(chromePort, "/json/list");
    return (Array.isArray(raw) ? raw : [])
      .filter((t) => t.type === "page")
      .map(mapTarget);
  }

  async function getTarget(targetId) {
    if (!targetId) throw new Error("Missing required query parameter: target");
    const targets = await listPageTargets();
    const found = targets.find((t) => t.targetId === targetId);
    if (!found) throw new Error(`Target not found: ${targetId}`);
    return found;
  }

  // Review #14: Reuse cached open CdpSession (targetId -> wsUrl) to avoid /json/list on every /eval.
  async function getSession(targetId) {
    if (!targetId) throw new Error("Missing required query parameter: target");
    let session = sessions.get(targetId);
    if (session && !session.closed) {
      return { session, target: { targetId, webSocketDebuggerUrl: session.wsUrl } };
    }
    if (session) {
      session.close();
      sessions.delete(targetId);
    }
    const target = await getTarget(targetId);
    if (!target.webSocketDebuggerUrl) {
      throw new Error(`Target has no webSocketDebuggerUrl: ${targetId}`);
    }
    session = new CdpSession(target.webSocketDebuggerUrl);
    sessions.set(targetId, session);
    return { session, target };
  }

  // Browser-level DevTools session (for Target.* and Browser.* commands).
  // G8 fail-closed: if Browser.setDownloadBehavior("deny") fails, throw instead of continuing.
  let browserSession = null;
  async function getBrowserSession() {
    if (browserSession && !browserSession.closed) return browserSession;
    const version = await fetchChromeJson(chromePort, "/json/version");
    if (!version.webSocketDebuggerUrl) throw new Error("Browser has no webSocketDebuggerUrl");
    const session = new CdpSession(version.webSocketDebuggerUrl);
    try {
      await session.send("Browser.setDownloadBehavior", { behavior: "deny" }, 10000);
    } catch (err) {
      session.close();
      throw new Error(`Failed to enforce browser download deny: ${err?.message || err}`);
    }
    browserSession = session;
    return browserSession;
  }

  // Minimize the window that holds the given target (or any page target).
  async function minimizeWindow(targetId) {
    const browser = await getBrowserSession();
    let id = targetId;
    if (!id) {
      const list = await fetchChromeJson(chromePort, "/json/list");
      id = (list.find((t) => t.type === "page") || {}).id;
    }
    if (!id) return { ok: false, err: "no page target" };
    const { windowId } = await browser.send("Browser.getWindowForTarget", { targetId: id }, 10000);
    await browser.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } }, 10000);
    return { ok: true, windowId };
  }

  function cleanupDownloadFragments(dir, guid) {
    if (!dir || !guid) return;
    try {
      const candidates = [
        path.join(dir, guid),
        path.join(dir, `${guid}.crdownload`),
      ];
      for (const p of candidates) {
        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      }
      if (fs.existsSync(dir)) {
        for (const name of fs.readdirSync(dir)) {
          if (name === guid || name.startsWith(`${guid}.`)) {
            fs.rmSync(path.join(dir, name), { force: true });
          }
        }
      }
    } catch {}
  }

  async function browserDownload(url, dir, timeoutMs) {
    return runDownloadExclusive(async () => {
      fs.mkdirSync(dir, { recursive: true });
      const browser = await getBrowserSession();
      let targetId = "";
      let unsubscribeBrowser = () => {};
      let unsubscribePage = () => {};
      let timeoutTimer = null;
      let loadGraceTimer = null;
      let startedGuid = "";
      let succeeded = false;
      try {
        const r = await browser.send("Target.createTarget", { url: "about:blank", background: true }, 15000);
        targetId = r.targetId;
        const { session } = await getSession(targetId);
        await session.send("Page.enable", {}, 10000);
        const frameTree = await session.send("Page.getFrameTree", {}, 10000).catch(() => null);
        const mainFrameId = frameTree?.frameTree?.frame?.id || "";

        await browser.send(
          "Browser.setDownloadBehavior",
          { behavior: "allowAndName", downloadPath: dir, eventsEnabled: true },
          10000
        );

        const done = new Promise((resolve) => {
          let suggested = "";
          let settled = false;
          const finish = (result) => {
            if (settled) return;
            settled = true;
            if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
            if (loadGraceTimer) { clearTimeout(loadGraceTimer); loadGraceTimer = null; }
            resolve(result);
          };

          unsubscribeBrowser = browser.onEvent((msg) => {
            if (msg.method === "Browser.downloadWillBegin" && !startedGuid) {
              // G8: Match only downloads triggered by this tab's frameId when available.
              if (mainFrameId && msg.params?.frameId && msg.params.frameId !== mainFrameId) {
                return;
              }
              startedGuid = msg.params.guid;
              suggested = msg.params.suggestedFilename || "";
              if (loadGraceTimer) { clearTimeout(loadGraceTimer); loadGraceTimer = null; }
            } else if (msg.method === "Browser.downloadProgress" && startedGuid && msg.params?.guid === startedGuid) {
              if (msg.params.state === "completed") finish({ ok: true, guid: startedGuid, suggested });
              else if (msg.params.state === "canceled") finish({ ok: false, guid: startedGuid, err: "download canceled" });
            }
          });

          // G8 / #14: If the URL opened a web page instead of starting a download, return
          // shortly after page load completes rather than waiting out the full timeout.
          const scheduleNoDownloadReturn = () => {
            if (startedGuid || loadGraceTimer || settled) return;
            const graceMs = Math.min(1500, Math.max(200, timeoutMs));
            loadGraceTimer = setTimeout(() => {
              if (!startedGuid) {
                finish({ ok: false, guid: "", err: "no download started (page opened instead)" });
              }
            }, graceMs);
          };

          unsubscribePage = session.onEvent((msg) => {
            if (msg.method === "Page.loadEventFired") {
              scheduleNoDownloadReturn();
            } else if (
              msg.method === "Page.frameStoppedLoading" &&
              (!mainFrameId || msg.params?.frameId === mainFrameId)
            ) {
              scheduleNoDownloadReturn();
            }
          });

          timeoutTimer = setTimeout(
            () => finish({ ok: false, guid: startedGuid, err: startedGuid ? "download timeout" : "no download started (page opened instead)" }),
            timeoutMs
          );
        });

        await session.send("Page.navigate", { url }, 60000).catch(() => {});
        const out = await done;
        if (!out.ok) return { ok: false, err: out.err };
        const file = path.join(dir, out.guid);
        const bytes = fs.existsSync(file) ? fs.statSync(file).size : 0;
        succeeded = bytes > 0;
        return { ok: succeeded, file, suggestedFilename: out.suggested, bytes, err: succeeded ? "" : "empty download" };
      } finally {
        if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
        if (loadGraceTimer) { clearTimeout(loadGraceTimer); loadGraceTimer = null; }
        unsubscribeBrowser();
        unsubscribePage();
        await browser.send("Browser.setDownloadBehavior", { behavior: "deny" }, 10000).catch(() => {});
        if (targetId) {
          await browser.send("Target.closeTarget", { targetId }, 10000).catch(() => {});
          dropSession(targetId);
        }
        if (!succeeded && startedGuid) {
          cleanupDownloadFragments(dir, startedGuid);
        }
      }
    });
  }

  // LitFetch addition: save the PDF a tab receives while it loads. Its viewer page does not let scripts read the
  // file, and asking for it again can bring up the publisher's next check. Nothing on the page is changed.
  const keptPdfs = new Map(); // targetId -> { file, path, saving, saved, bytes, err }
  async function keepPdf(targetId, file) {
    if (!path.isAbsolute(file) || !/\.pdf$/i.test(file)) throw new Error("keep-pdf needs an absolute .pdf path");
    const { session } = await getSession(targetId);
    const kept = { file, path: "", saving: false, saved: false, bytes: 0, err: "" };
    keptPdfs.set(targetId, kept);
    const stop = session.onEvent(async (msg) => {
      if (msg.method !== "Fetch.requestPaused") return;
      const p = msg.params;
      const type = (p.responseHeaders || []).find((h) => h.name.toLowerCase() === "content-type")?.value || "";
      const wanted = keptPdfs.get(targetId) === kept && !kept.saved && !kept.saving && p.frameId === targetId
        && p.responseStatusCode === 200 && /^application\/pdf/i.test(type)
        && (!kept.path || new URL(p.request.url).pathname === kept.path);
      if (wanted) {
        kept.saving = true;
        const part = `${file}.part-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
        try {
          const got = await session.send("Fetch.getResponseBody", { requestId: p.requestId }, 120000);
          const body = Buffer.from(got.body, got.base64Encoded ? "base64" : "utf8");
          if (!body.subarray(0, 1024).includes("%PDF-")) throw new Error("not a PDF");
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(part, body);
          fs.renameSync(part, file);
          Object.assign(kept, { saved: true, bytes: body.length });
        } catch (err) {
          kept.err = String(err?.message || err).slice(0, 200);
          fs.rmSync(part, { force: true });
        }
        kept.saving = false;
      }
      await session.send("Fetch.continueRequest", { requestId: p.requestId }, 10000).catch(() => {});
      if (kept.saved) {
        stop();
        await session.send("Fetch.disable", {}, 10000).catch(() => {});
      }
    });
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }] }, 10000);
  }

  function dropSession(targetId) {
    keptPdfs.delete(targetId);
    const session = sessions.get(targetId);
    if (session) {
      session.close();
      sessions.delete(targetId);
    }
  }

  async function evaluateExpression(targetId, expression, timeoutMs = 120000) {
    const { session } = await getSession(targetId);
    const result = await session.send(
      "Runtime.evaluate",
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      timeoutMs
    );
    if (result?.exceptionDetails) {
      const details = result.exceptionDetails;
      const desc =
        details.exception?.description ||
        details.text ||
        "JavaScript evaluation error";
      throw new Error(desc);
    }
    return { value: result?.result?.value };
  }

  const server = http.createServer(async (req, res) => {
    const addr = server.address();
    const boundPort = (typeof addr === "object" && addr && addr.port) || expectedPort || DEFAULT_PROXY_PORT;

    // G9: Reject any cross-origin browser request carrying an Origin header.
    if (req.headers.origin !== undefined) {
      sendJson(res, 403, { error: "Forbidden: Origin header is not allowed" });
      return;
    }

    // G9: Validate Host header strictly against 127.0.0.1:<port> or localhost:<port>.
    const hostHeader = String(req.headers.host || "").trim().toLowerCase();
    if (hostHeader !== `127.0.0.1:${boundPort}` && hostHeader !== `localhost:${boundPort}`) {
      sendJson(res, 403, { error: "Forbidden: invalid Host header" });
      return;
    }

    const reqUrl = new URL(req.url || "/", `http://${LISTEN_HOST}:${boundPort}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || "GET").toUpperCase();

    try {
      // GET / -> health check (does not require token, never exposes token)
      if (method === "GET" && pathname === "/") {
        let chromeReachable = false;
        let targetsCount = 0;
        try {
          const targets = await listPageTargets();
          chromeReachable = true;
          targetsCount = targets.length;
        } catch {
          chromeReachable = false;
        }
        sendJson(res, 200, {
          service: "litfetch-cdp-proxy",
          ok: true,
          version: PROXY_VERSION,
          chromePort,
          chromeReachable,
          targetsCount,
        });
        return;
      }

      // S2: All endpoints except GET / require matching X-LitFetch-Token.
      const providedToken = String(req.headers["x-litfetch-token"] || "");
      if (!tokensEqual(providedToken, authToken)) {
        sendJson(res, 401, { error: "Unauthorized: missing or invalid X-LitFetch-Token" });
        return;
      }

      // POST /shutdown -> graceful self-termination (G1)
      if (method === "POST" && pathname === "/shutdown") {
        sendJson(res, 200, { ok: true, shuttingDown: true }, { Connection: "close" });
        setTimeout(() => {
          if (typeof onShutdown === "function") {
            onShutdown();
          } else {
            server.close();
            if (typeof server.closeAllConnections === "function") server.closeAllConnections();
          }
        }, 20);
        return;
      }

      // GET /targets -> [{ targetId, url, title, type }]
      if (method === "GET" && pathname === "/targets") {
        const targets = await listPageTargets();
        sendJson(
          res,
          200,
          targets.map(({ targetId, url, title, type }) => ({ targetId, url, title, type }))
        );
        return;
      }

      // GET /info?target=<id> -> { targetId, url, title, ready }
      if (method === "GET" && pathname === "/info") {
        const targetId = reqUrl.searchParams.get("target") || "";
        const target = await getTarget(targetId);
        let url = target.url;
        let title = target.title;
        let ready = "loading";
        try {
          const evaluated = await evaluateExpression(
            targetId,
            "JSON.stringify({url:location.href,title:document.title||'',ready:document.readyState||'loading'})",
            8000
          );
          if (typeof evaluated.value === "string") {
            const parsed = JSON.parse(evaluated.value);
            url = parsed.url || url;
            title = parsed.title ?? title;
            ready = parsed.ready || ready;
          }
        } catch {
          // Page may be mid-navigation; fall back to DevTools target metadata.
        }
        sendJson(res, 200, { targetId, url, title, ready });
        return;
      }

      // POST /new (body=url) -> { targetId, url, title }
      if (method === "POST" && pathname === "/new") {
        const bodyUrl = (await readBody(req)).trim();
        const targetUrl = bodyUrl || reqUrl.searchParams.get("url") || "about:blank";
        // G8 fail-closed: always go through getBrowserSession() (which enforces download deny)
        // and Target.createTarget(background:true); never fall back to /json/new.
        const browser = await getBrowserSession();
        const r = await browser.send("Target.createTarget", { url: "about:blank", background: true }, 15000);
        const targetId = r.targetId;
        managedTabs.set(targetId, { createdAt: Date.now(), handoff: false });
        if (targetUrl && targetUrl !== "about:blank") {
          try {
            const { session } = await getSession(targetId);
            const nav = await session.send("Page.navigate", { url: targetUrl }, 60000);
            if (nav?.errorText) {
              throw new Error(`Navigation error: ${nav.errorText}`);
            }
          } catch (navErr) {
            // G13: close the freshly created tab if initial navigation fails.
            managedTabs.delete(targetId);
            dropSession(targetId);
            await browser.send("Target.closeTarget", { targetId }, 10000).catch(() => {});
            throw navErr;
          }
        }
        sendJson(res, 200, { targetId, url: targetUrl, title: "" });
        return;
      }

      // POST /gc?maxAgeMin=15&handoffMaxAgeMin=360 -> { ok, closedCount, closed, remaining }
      // G13: Reclaim stale tabs opened by this proxy via /new.
      if (method === "POST" && pathname === "/gc") {
        const maxAgeParam = reqUrl.searchParams.get("maxAgeMin");
        const handoffParam = reqUrl.searchParams.get("handoffMaxAgeMin");
        const maxAgeMin = maxAgeParam !== null && maxAgeParam !== "" ? Number(maxAgeParam) : 15;
        const handoffMaxAgeMin = handoffParam !== null && handoffParam !== "" ? Number(handoffParam) : 360;
        const maxAgeMs = Math.max(0, Number.isFinite(maxAgeMin) ? maxAgeMin : 15) * 60 * 1000;
        const handoffMaxAgeMs = Math.max(0, Number.isFinite(handoffMaxAgeMin) ? handoffMaxAgeMin : 360) * 60 * 1000;

        const liveTargets = await listPageTargets();
        const liveIds = new Set(liveTargets.map((t) => t.targetId));
        for (const id of [...managedTabs.keys()]) {
          if (!liveIds.has(id)) {
            managedTabs.delete(id);
            dropSession(id);
          }
        }

        const now = Date.now();
        const closed = [];
        for (const [id, meta] of [...managedTabs.entries()]) {
          const limit = meta.handoff ? handoffMaxAgeMs : maxAgeMs;
          if (now - meta.createdAt >= limit) {
            managedTabs.delete(id);
            dropSession(id);
            try {
              const closeRes = await fetch(
                `http://${LISTEN_HOST}:${chromePort}/json/close/${encodeURIComponent(id)}`,
                { signal: AbortSignal.timeout(5000) }
              );
              if (!closeRes.ok) {
                const browser = await getBrowserSession();
                await browser.send("Target.closeTarget", { targetId: id }, 10000);
              }
            } catch {
              try {
                const browser = await getBrowserSession();
                await browser.send("Target.closeTarget", { targetId: id }, 10000);
              } catch {}
            }
            closed.push({ targetId: id, handoff: Boolean(meta.handoff), ageMs: now - meta.createdAt });
          }
        }
        sendJson(res, 200, { ok: true, closedCount: closed.length, closed, remaining: managedTabs.size });
        return;
      }

      // POST /download?dir=<abs dir>[&timeout=ms] (body=url) -> { ok, file, suggestedFilename, bytes }
      // LitFetch addition: let the browser itself fetch a file (follows publisher/CDN redirects
      // exactly like a click) and save it into <dir>. Downloads are denied again afterwards.
      if (method === "POST" && pathname === "/download") {
        const targetUrl = (await readBody(req)).trim();
        const dir = reqUrl.searchParams.get("dir") || "";
        const timeoutMs = Number(reqUrl.searchParams.get("timeout") || 90000);
        if (!targetUrl || !dir) throw new Error("POST /download needs a URL body and ?dir=");
        sendJson(res, 200, await browserDownload(targetUrl, dir, timeoutMs));
        return;
      }

      // POST /keep-pdf?target=<id> (body=absolute .pdf path) -> { ok }: save the PDF this tab is about to open.
      // GET /keep-pdf?target=<id> -> { saving, saved, file, bytes, err }
      if (pathname === "/keep-pdf") {
        const targetId = reqUrl.searchParams.get("target") || "";
        if (method === "POST") {
          await keepPdf(targetId, (await readBody(req)).trim());
          sendJson(res, 200, { ok: true });
        } else {
          sendJson(res, 200, keptPdfs.get(targetId) || { saving: false, saved: false });
        }
        return;
      }

      // GET /front?target=<id> -> { ok }  (LitFetch addition: show a page that needs the user)
      if (method === "GET" && pathname === "/front") {
        const targetId = reqUrl.searchParams.get("target") || "";
        // From here on the user may browse in this tab: keep only the PDF at the address that is being checked.
        const kept = keptPdfs.get(targetId);
        if (kept) kept.path = new URL((await getTarget(targetId)).url).pathname;
        const browser = await getBrowserSession();
        const { windowId } = await browser.send("Browser.getWindowForTarget", { targetId }, 10000);
        await browser.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } }, 10000);
        await browser.send("Target.activateTarget", { targetId }, 10000);
        if (targetId) {
          const prev = managedTabs.get(targetId);
          managedTabs.set(targetId, { createdAt: prev?.createdAt || Date.now(), handoff: true });
        }
        sendJson(res, 200, { ok: true, windowId });
        return;
      }

      // GET /minimize[?target=<id>] -> { ok, windowId }  (LitFetch addition)
      if (method === "GET" && pathname === "/minimize") {
        const result = await minimizeWindow(reqUrl.searchParams.get("target") || "");
        sendJson(res, 200, result);
        return;
      }

      // POST /navigate (body=url, ?target=<id>) -> { ok, targetId, url, frameId }
      if (method === "POST" && pathname === "/navigate") {
        const targetId = reqUrl.searchParams.get("target") || "";
        const bodyUrl = (await readBody(req)).trim();
        const targetUrl = bodyUrl || reqUrl.searchParams.get("url") || "";
        if (!targetUrl) throw new Error("Missing URL in POST /navigate body");
        // G8 fail-closed: verify browser-level download deny is active before navigating.
        await getBrowserSession();
        const { session } = await getSession(targetId);
        // referrer = the page this link was found on, as when the link is opened from that page.
        const referrer = reqUrl.searchParams.get("referrer") || "";
        const nav = await session.send("Page.navigate", { url: targetUrl, ...(referrer ? { referrer } : {}) }, 60000);
        if (nav?.errorText) {
          throw new Error(`Navigation error: ${nav.errorText}`);
        }
        sendJson(res, 200, {
          ok: true,
          targetId,
          url: targetUrl,
          frameId: nav?.frameId || "",
        });
        return;
      }

      // POST /eval (body=js, ?target=<id>) -> { value }
      if (method === "POST" && pathname === "/eval") {
        const targetId = reqUrl.searchParams.get("target") || "";
        const js = await readBody(req);
        if (!js) throw new Error("Missing JavaScript expression in POST /eval body");
        const evaluated = await evaluateExpression(targetId, js, 120000);
        sendJson(res, 200, evaluated);
        return;
      }

      // GET /close?target=<id> -> { ok, targetId }
      if (method === "GET" && pathname === "/close") {
        const targetId = reqUrl.searchParams.get("target") || "";
        if (!targetId) throw new Error("Missing required query parameter: target");
        managedTabs.delete(targetId);
        dropSession(targetId);
        const url = `http://${LISTEN_HOST}:${chromePort}/json/close/${encodeURIComponent(targetId)}`;
        const closeRes = await fetch(url, { signal: AbortSignal.timeout(10000) });
        const text = await closeRes.text();
        sendJson(res, 200, { ok: closeRes.ok, targetId, message: text.trim() });
        return;
      }

      // GET /scroll?target=<id>&direction=<dir> -> { ok, direction }
      if (method === "GET" && pathname === "/scroll") {
        const targetId = reqUrl.searchParams.get("target") || "";
        const direction = (reqUrl.searchParams.get("direction") || "bottom").toLowerCase();
        let js;
        if (direction === "top") {
          js = "window.scrollTo(0, 0); true";
        } else if (direction === "up") {
          js = "window.scrollBy(0, -Math.round(window.innerHeight * 0.8)); true";
        } else if (direction === "down") {
          js = "window.scrollBy(0, Math.round(window.innerHeight * 0.8)); true";
        } else {
          js = "window.scrollTo(0, Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0)); true";
        }
        await evaluateExpression(targetId, js, 30000);
        sendJson(res, 200, { ok: true, direction });
        return;
      }

      sendJson(res, 404, { error: `Unknown endpoint: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: String(err?.message || err) });
    }
  });

  server.on("close", () => {
    for (const session of sessions.values()) {
      session.close();
    }
    sessions.clear();
    if (browserSession) {
      browserSession.close();
      browserSession = null;
    }
  });

  server.litfetchToken = authToken;
  return server;
}

export async function startCdpProxy({
  port = DEFAULT_PROXY_PORT,
  chromePort = DEFAULT_CHROME_PORT,
  token = "",
  runtimeDir = "",
  onShutdown = null,
} = {}) {
  const authToken = token || crypto.randomBytes(24).toString("hex");
  const rtDir = resolveRuntimeDir(runtimeDir);
  const tokenFile = path.join(rtDir, "proxy-token");

  let shutdownHandler = onShutdown;
  const server = createCdpProxyServer({
    chromePort,
    token: authToken,
    expectedPort: port,
    onShutdown: () => {
      if (typeof shutdownHandler === "function") shutdownHandler();
      else {
        server.close();
        if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      }
    },
  });

  server.on("close", () => {
    try {
      if (fs.existsSync(tokenFile) && fs.readFileSync(tokenFile, "utf8").trim() === authToken) {
        fs.unlinkSync(tokenFile);
      }
    } catch {}
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, LISTEN_HOST, resolve);
  });
  // Only after the port is ours: a second start that fails with EADDRINUSE must not
  // overwrite the token of the proxy that is already running.
  fs.mkdirSync(rtDir, { recursive: true });
  fs.writeFileSync(tokenFile, `${authToken}\n`, { encoding: "utf8", mode: 0o600 });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    server,
    port: actualPort,
    host: LISTEN_HOST,
    url: `http://${LISTEN_HOST}:${actualPort}`,
    token: authToken,
    tokenFile,
    setOnShutdown(fn) {
      shutdownHandler = fn;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      }),
  };
}

function parseCliArgs(argv) {
  const opts = {
    port: DEFAULT_PROXY_PORT,
    chromePort: DEFAULT_CHROME_PORT,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port") opts.port = Number(argv[++i]);
    else if (a === "--chrome-port") opts.chromePort = Number(argv[++i]);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseCliArgs(process.argv);
  startCdpProxy(opts)
    .then((proxy) => {
      process.stderr.write(`[cdp-proxy] listening on ${proxy.url} -> chrome ${LISTEN_HOST}:${opts.chromePort}\n`);
      let closing = false;
      const shutdown = () => {
        if (closing) return;
        closing = true;
        proxy.close().then(() => process.exit(0));
      };
      proxy.setOnShutdown(shutdown);
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      process.stderr.write(`[cdp-proxy] failed to start: ${err?.message || err}\n`);
      process.exit(1);
    });
}
