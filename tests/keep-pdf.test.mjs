// A PDF opened behind a check is saved as it arrives, without asking the publisher again. Own Chrome, own ports.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RUNTIME = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".runtime-test", "keep-pdf");
process.env.LITFETCH_RUNTIME_DIR = RUNTIME;
const CHROME = 9434;
const PROXY = 3557;
const PROXY_URL = `http://127.0.0.1:${PROXY}`;
const { startBrowser, startProxyProcess, stopManagedProcesses, isChromePortAlive, isProxyPortAlive, readProxyToken } = await import("../lib/browser.mjs");
const { newTab, navigate, listTargets, proxyGet } = await import("../vendor/nature-downloader/scripts/lib/cdp-utils.mjs");
const { fetchToFile } = await import("../vendor/nature-downloader/scripts/lib/pdf-utils.mjs");
if ((await isChromePortAlive(CHROME)) || (await isProxyPortAlive(PROXY))) throw new Error("test ports are in use");

const PDF = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");

test("PDF tabs are saved while loading, also after a check, and never a PDF from another address", async () => {
  const hits = {};
  let passed = false;
  let linkedFrom = "";
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, "http://x").pathname;
    hits[p] = (hits[p] || 0) + 1;
    const topLevel = req.headers["sec-fetch-mode"] === "navigate";
    const pdf = () => res.writeHead(200, { "Content-Type": "application/pdf", "Content-Security-Policy": "default-src 'none'" }).end(PDF);
    const html = (s) => res.writeHead(200, { "Content-Type": "text/html" }).end(s);
    if (p === "/article") return html("<title>Article</title>");
    if (p === "/go") return res.writeHead(302, { Location: "/plain.pdf" }).end();
    if (p === "/plain.pdf" || p === "/other.pdf") return topLevel ? pdf() : html("no");
    if (p === "/linked.pdf") { linkedFrom = req.headers.referer; return pdf(); }
    if (p === "/checked.pdf") return topLevel && passed ? pdf() : html("<title>Just a moment...</title><form id='challenge-form'></form>");
    return res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const site = `http://127.0.0.1:${server.address().port}`;
  const out = path.join(RUNTIME, "out");
  await startBrowser({ chromePort: CHROME, initialUrl: "about:blank", headless: true });
  await startProxyProcess({ proxyPort: PROXY, chromePort: CHROME });
  try {
    const article = (await newTab(PROXY_URL, `${site}/article`)).targetId;
    // 1. through a redirect; the publisher is asked for the file once by the page and once by the tab
    const plain = path.join(out, "plain.pdf");
    const a = await fetchToFile(PROXY_URL, article, `${site}/go`, plain);
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.deepEqual(fs.readFileSync(plain), PDF);
    assert.equal(hits["/plain.pdf"], 2);

    // 2. a check appears, the user passes it, the same address then gives the PDF
    const checked = path.join(out, "checked.pdf");
    const waiting = fetchToFile(PROXY_URL, article, `${site}/checked.pdf`, checked);
    const b = await waiting;
    assert.equal(b.ok, false);
    assert.ok(b.waitingTab, JSON.stringify(b));
    assert.equal(fs.existsSync(checked), false);
    await navigate(PROXY_URL, b.waitingTab, `${site}/other.pdf`); // the user looks at something else first
    assert.equal(fs.existsSync(checked), false);
    passed = true;
    const before = hits["/checked.pdf"];
    await navigate(PROXY_URL, b.waitingTab, `${site}/checked.pdf`);
    assert.deepEqual(fs.readFileSync(checked), PDF);
    assert.equal(hits["/checked.pdf"], before + 1);
    assert.equal((await proxyGet(PROXY_URL, "/keep-pdf", { target: b.waitingTab })).saved, true);
    assert.ok((await listTargets(PROXY_URL)).length >= 2);

    // 3. opened like a link on the article page: asked for once, with that page as the referrer
    const linked = path.join(out, "linked.pdf");
    const c = await fetchToFile(PROXY_URL, article, `${site}/linked.pdf`, linked, { openedFrom: `${site}/article` });
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.equal(hits["/linked.pdf"], 1);
    assert.equal(linkedFrom, `${site}/article`);
    passed = false;
    const d = await fetchToFile(PROXY_URL, article, `${site}/checked.pdf`, path.join(out, "again.pdf"), { openedFrom: `${site}/article` });
    assert.equal(d.checkHost, "127.0.0.1");
    assert.ok(d.waitingTab);

    // 4. an older proxy is replaced, the browser stays
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const health = await (await fetch(PROXY_URL)).json();
    assert.equal(health.version, pkg.version);
    assert.equal((await startProxyProcess({ proxyPort: PROXY, chromePort: CHROME })).alreadyRunning, true);
    assert.ok(readProxyToken());
  } finally {
    server.close();
    server.closeAllConnections();
    await stopManagedProcesses();
    fs.rmSync(RUNTIME, { recursive: true, force: true });
  }
});
