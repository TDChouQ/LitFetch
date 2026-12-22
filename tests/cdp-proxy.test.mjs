import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Isolated runtime: own profile, own pids file, own ports. The user's live LitFetch
// browser (9333/3456/3466, .runtime/) holds their WebVPN login and must never be touched.
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
process.env.LITFETCH_RUNTIME_DIR = path.join(TEST_DIR, "..", ".runtime-test");
const TEST_CHROME_PORT = 9433;
const TEST_PROXY_PORT = 3556;

const {
  PIDS_FILE,
  readPids,
  readProxyToken,
  startBrowser,
  startProxyProcess,
  stopManagedProcesses,
  isChromePortAlive,
  isProxyPortAlive,
} = await import("../lib/browser.mjs");
const {
  healthCheck,
  listTargets,
  newTab,
  proxyGet,
  evalJs,
  navigate,
  scroll,
  waitForComplete,
  closeTab,
} = await import("../vendor/nature-downloader/scripts/lib/cdp-utils.mjs");

if ((await isChromePortAlive(TEST_CHROME_PORT)) || (await isProxyPortAlive(TEST_PROXY_PORT))) {
  throw new Error(`test ports ${TEST_CHROME_PORT}/${TEST_PROXY_PORT} are already in use; refusing to run`);
}
const PROXY_URL = `http://127.0.0.1:${TEST_PROXY_PORT}`;

function rawHttpRequest({ port, path: reqPath, method = "GET", headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

// Chrome acknowledges a close before the tab leaves its target list, so poll briefly.
async function isGone(targetId) {
  for (let i = 0; i < 20; i++) {
    if (!(await listTargets(PROXY_URL)).some((t) => t.targetId === targetId)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

test("CDP proxy security (token/Host/Origin/no /click), end-to-end ops, and graceful shutdown", async () => {
  const browserInfo = await startBrowser({
    chromePort: TEST_CHROME_PORT,
    initialUrl: "about:blank",
    headless: true,
  });
  await startProxyProcess({
    proxyPort: TEST_PROXY_PORT,
    chromePort: TEST_CHROME_PORT,
  });

  const token = readProxyToken();
  assert.ok(token && token.length === 48, "expected 48-char hex proxy token");

  // G10: browserId recorded in pids.json and checked by isChromePortAlive
  const pids = readPids();
  assert.ok(pids.browserId && pids.browserId === browserInfo.browserId, "expected browserId in pids.json");
  assert.equal(await isChromePortAlive(TEST_CHROME_PORT), true);
  assert.equal(await isProxyPortAlive(TEST_PROXY_PORT, { chromePort: TEST_CHROME_PORT }), true);
  assert.equal(await isProxyPortAlive(TEST_PROXY_PORT, { chromePort: 9999 }), false);

  let targetId = "";
  try {
    // Health check GET / (no token needed, must NOT leak token)
    const healthRes = await fetch(`${PROXY_URL}/`);
    assert.equal(healthRes.ok, true);
    const health = await healthRes.json();
    assert.equal(health.service, "litfetch-cdp-proxy");
    assert.equal(health.ok, true);
    assert.equal(health.chromePort, TEST_CHROME_PORT);
    assert.equal(health.chromeReachable, true);
    assert.equal("token" in health, false, "health check must never expose token");

    // S2: missing or wrong X-LitFetch-Token -> 401
    const noTok = await fetch(`${PROXY_URL}/targets`);
    assert.equal(noTok.status, 401);
    const badTok = await fetch(`${PROXY_URL}/targets`, { headers: { "X-LitFetch-Token": "wrong-token" } });
    assert.equal(badTok.status, 401);

    // G9: invalid Host header -> 403
    const badHost = await rawHttpRequest({
      port: TEST_PROXY_PORT,
      path: "/",
      headers: { Host: `evil.example:${TEST_PROXY_PORT}` },
    });
    assert.equal(badHost.status, 403);

    // G9: Origin header -> 403 (even with valid token and valid Host)
    const withOrigin = await rawHttpRequest({
      port: TEST_PROXY_PORT,
      path: "/targets",
      headers: {
        Host: `127.0.0.1:${TEST_PROXY_PORT}`,
        Origin: "https://evil.example",
        "X-LitFetch-Token": token,
      },
    });
    assert.equal(withOrigin.status, 403);

    // S2: /click endpoint is removed -> 404
    const clickRes = await fetch(`${PROXY_URL}/click?target=fake`, {
      method: "POST",
      headers: { "X-LitFetch-Token": token },
      body: "button",
    });
    assert.equal(clickRes.status, 404);

    // G10: cdp-utils healthCheck succeeds using proxy token
    assert.equal(await healthCheck(PROXY_URL), true);

    // Offline local data: URI test (no external network access needed)
    const htmlPage = "data:text/html;charset=utf-8," + encodeURIComponent(
      "<!doctype html><title>LitFetch Isolated Page</title><body style='height:3000px'><h1>Hello</h1></body>"
    );
    const created = await newTab(PROXY_URL, htmlPage);
    targetId = created.targetId;
    assert.ok(targetId, "expected targetId from /new");

    // GET /info
    const info = await waitForComplete(PROXY_URL, targetId, 15000);
    assert.equal(info?.ready, "complete");

    // GET /targets
    const targets = await listTargets(PROXY_URL);
    assert.ok(Array.isArray(targets));
    assert.ok(targets.some((t) => t.targetId === targetId));

    // POST /eval (normal + async + large >1MB payload)
    const titleVal = await evalJs(PROXY_URL, targetId, "document.title");
    assert.equal(titleVal, "LitFetch Isolated Page");

    const asyncVal = await evalJs(PROXY_URL, targetId, "(async()=>({ok:true,sum:2+3}))()");
    assert.deepEqual(asyncVal, { ok: true, sum: 5 });

    const bigLen = 1200000;
    const bigVal = await evalJs(PROXY_URL, targetId, `'A'.repeat(${bigLen})`);
    assert.equal(typeof bigVal, "string");
    assert.equal(bigVal.length, bigLen);

    // GET /scroll
    const sc = await scroll(PROXY_URL, targetId, "bottom");
    assert.equal(sc?.ok, true);

    // POST /navigate
    await navigate(PROXY_URL, targetId, `${htmlPage}#litfetch-test`);
    const navInfo = await proxyGet(PROXY_URL, "/info", { target: targetId }, 10000);
    assert.match(navInfo.url || "", /#litfetch-test/);

    // GET /close
    await closeTab(PROXY_URL, targetId);
    targetId = "";
    assert.ok(await isGone(created.targetId), "closed tab should disappear from /targets");

    // G13: POST /gc closes managed tabs exceeding maxAgeMin
    const gcTab = await newTab(PROXY_URL, htmlPage);
    const gcRes = await fetch(`${PROXY_URL}/gc?maxAgeMin=0&handoffMaxAgeMin=360`, {
      method: "POST",
      headers: { "X-LitFetch-Token": token },
    });
    assert.equal(gcRes.status, 200);
    const gcJson = await gcRes.json();
    assert.equal(gcJson.ok, true);
    assert.ok(gcJson.closedCount >= 1, "POST /gc?maxAgeMin=0 should close managed tab");
    assert.ok(await isGone(gcTab.targetId), "closed tab should disappear from /targets");

    // G8 / #14: POST /download returns early when URL opens a regular HTML page instead of downloading
    const dlStart = Date.now();
    const dlDir = path.join(process.env.LITFETCH_RUNTIME_DIR, "dl-test");
    const dlRes = await fetch(`${PROXY_URL}/download?dir=${encodeURIComponent(dlDir)}&timeout=20000`, {
      method: "POST",
      headers: { "X-LitFetch-Token": token },
      body: htmlPage,
    });
    assert.equal(dlRes.status, 200);
    const dlJson = await dlRes.json();
    assert.equal(dlJson.ok, false);
    assert.match(dlJson.err || "", /no download started/i);
    assert.ok(Date.now() - dlStart < 10000, "page-opened /download should return well before 20s timeout");

    // G1: POST /shutdown works with token and stops the proxy cleanly
    const shutRes = await fetch(`${PROXY_URL}/shutdown`, {
      method: "POST",
      headers: { "X-LitFetch-Token": token },
    });
    assert.equal(shutRes.status, 200);
    const shutJson = await shutRes.json();
    assert.equal(shutJson.ok, true);

    // Wait briefly and confirm proxy port is gone
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && (await isProxyPortAlive(TEST_PROXY_PORT, 300))) {
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(await isProxyPortAlive(TEST_PROXY_PORT, 300), false, "proxy should have exited after /shutdown");
  } finally {
    if (targetId) await closeTab(PROXY_URL, targetId).catch(() => {});
    const report = await stopManagedProcesses();
    assert.equal(report.browser.stopped, true, `expected headless browser to stop cleanly: ${JSON.stringify(report)}`);
    assert.equal(fs.existsSync(PIDS_FILE), false, "pids.json should be removed once processes are confirmed stopped");
  }
});
