import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  acquireDownloadLock,
  checkUsageQuota,
  clampRateSettings,
  defaultSettings,
  downloadLiterature,
  expectedPdfPath,
  listDownloads,
  loadSettings,
  parseItemEntry,
  readUsageEvents,
  recordUsageEvent,
  userActionFor,
  VENDOR_BATCH_SCRIPT,
} from "../lib/core.mjs";
import { ensureProfileDownloadPreferences } from "../lib/browser.mjs";
import { decodeTextBuffer, parseGetArgs, readItemListFile } from "../litfetch.mjs";
import {
  encodeDoiPath,
  isSubstantialFullTextHtml,
  isValidSiFileBytes,
} from "../vendor/nature-downloader/scripts/lib/litfetch-patches.mjs";
import { isPdfHead } from "../vendor/nature-downloader/scripts/lib/pdf-utils.mjs";
import { safeArticleBasename } from "../vendor/nature-downloader/scripts/lib/direct-download.mjs";
import { downloadOpenAccessArticle } from "../vendor/nature-downloader/scripts/lib/open-access-provider.mjs";
import { findCrossrefByTitle } from "../vendor/nature-downloader/scripts/lib/metadata.mjs";
import { parseArgs as parseVendorArgs } from "../vendor/nature-downloader/scripts/batch_download.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, "..");
const TMP_BASE = path.join(ROOT, ".runtime-test", `core-r2b-${process.pid}`);

function makeSandbox(name) {
  const dir = path.join(TMP_BASE, `${name}-${Math.random().toString(36).slice(2, 8)}`);
  const runtimeDir = path.join(dir, "runtime");
  const outDir = path.join(dir, "downloads");
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  return { dir, runtimeDir, outDir };
}

test.after(() => {
  if (fs.existsSync(TMP_BASE)) {
    fs.rmSync(TMP_BASE, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. S4: Cross-process mutex (download.lock)
// ---------------------------------------------------------------------------
test("S4: download.lock rejects concurrent active run, reclaims dead PID and >2h stale lock", () => {
  const { runtimeDir } = makeSandbox("lock");
  let now = 1_700_000_000_000;

  const lock1 = acquireDownloadLock({
    runtimeDir,
    total: 5,
    nowImpl: () => now,
    isPidAliveImpl: () => true,
    pid: 11111,
  });
  lock1.update(2, 5);

  // Concurrent active lock must reject immediately with progress n/m
  assert.throws(
    () =>
      acquireDownloadLock({
        runtimeDir,
        total: 3,
        nowImpl: () => now + 5000,
        isPidAliveImpl: () => true,
        pid: 22222,
      }),
    /已有下载在进行（第 2\/5 篇）/
  );

  // Dead PID -> lock reclaimed
  const lock2 = acquireDownloadLock({
    runtimeDir,
    total: 3,
    nowImpl: () => now + 5000,
    isPidAliveImpl: (p) => p !== 11111,
    pid: 22222,
  });
  assert.equal(JSON.parse(fs.readFileSync(lock2.lockPath, "utf8")).pid, 22222);

  // > 2 hours old -> stale lock reclaimed even if PID alive
  const lock3 = acquireDownloadLock({
    runtimeDir,
    total: 4,
    nowImpl: () => now + 2 * 60 * 60 * 1000 + 60_000,
    isPidAliveImpl: () => true,
    pid: 33333,
  });
  assert.equal(JSON.parse(fs.readFileSync(lock3.lockPath, "utf8")).pid, 33333);

  // Releasing lock1 (old owner) must not remove lock3
  lock1.release();
  assert.equal(fs.existsSync(lock3.lockPath), true);

  // Releasing lock3 removes it
  lock3.release();
  assert.equal(fs.existsSync(lock3.lockPath), false);
});

// ---------------------------------------------------------------------------
// 2. S4: Usage sliding window (usage.json) — institutional only, OA/API excluded
// ---------------------------------------------------------------------------
test("S4: usage sliding window enforces hourly/daily institutional limits and excludes OA/API", async () => {
  const { runtimeDir, outDir } = makeSandbox("usage");
  let now = 1_700_000_000_000;
  const slept = [];

  const settings = {
    ...defaultSettings(), access_mode: "webvpn",
    download_dir: outDir,
    pace_seconds: 3,
    institutional_per_hour: 2,
    institutional_per_day: 5,
    desktop_notify: false,
  };

  // Pass 1 returns proxy-unavailable for institutional DOIs; OA succeeds directly in pass 1.
  const calls = [];
  const res = await downloadLiterature(
    [
      "10.1000/oa1",
      "10.1000/inst1",
      "10.1000/api1",
      "10.1000/inst2",
      "10.1000/inst3",
    ],
    {
      settings,
      runtimeDir,
      outDir,
      skipSchoolCheck: true,
      nowImpl: () => now,
      sleepImpl: async (ms) => {
        slept.push(ms);
        now += ms;
      },
      isProxyAliveImpl: async () => false,
      ensureBrowserImpl: async () => ({ proxyUrl: "http://127.0.0.1:3466" }),
      probeWebVpnImpl: async () => ({ logged_in: true }),
      gcProxyImpl: async () => null,
      runJob: async (job, _idx, ctx) => {
        const doi = job.dois[0];
        calls.push({ doi, siOnly: ctx.siOnly });
        if (doi === "10.1000/oa1") {
          return [{ doi, status: "open_access_downloaded", route: "open_access", file: "oa1.pdf" }];
        }
        if (doi === "10.1000/api1") {
          return [{ doi, status: "downloaded", route: "elsevier", accessMode: "publisher_api", file: "api1.pdf" }];
        }
        if (ctx.institutionalBlock) return [{ doi, ...ctx.institutionalBlock }]; // free copies only, none found
        // First pass: trigger browser startup
        if (calls.filter((c) => c.doi === doi).length === 1) {
          return [{ doi, status: "failed_after_retry", err: "CDP proxy not reachable at http://127.0.0.1:3466" }];
        }
        return [{ doi, status: "downloaded", route: "web_access", accessMode: "institution_browser", file: `${doi}.pdf` }];
      },
    }
  );

  // Results preserve input order (#7):
  assert.deepEqual(
    res.results.map((r) => [r.doi, r.status]),
    [
      ["10.1000/oa1", "open_access_downloaded"],
      ["10.1000/inst1", "downloaded"],
      ["10.1000/api1", "downloaded"],
      ["10.1000/inst2", "downloaded"],
      ["10.1000/inst3", "rate_limited_local"],
    ]
  );
  assert.match(res.results[4].reason, /每小时上限（2\/2 篇）/);

  // Only the 2 institutional papers were recorded in usage.json (OA and API excluded)
  const events = readUsageEvents(runtimeDir, now);
  assert.equal(events.length, 2);

  // Advancing fake clock past 1 hour frees the hourly window
  const quotaAfterHour = checkUsageQuota(events, now + 3600_001, { perHour: 2, perDay: 5 });
  assert.equal(quotaAfterHour.allowed, true);

  // CNKI also counts toward institutional usage
  recordUsageEvent(runtimeDir, now + 3600_001);
  const events2 = readUsageEvents(runtimeDir, now + 3600_001);
  assert.equal(events2.length, 3);
});

// ---------------------------------------------------------------------------
// 3. S4: Hard bounds on pace_seconds (>= 3) and max_batch (<= 50)
// ---------------------------------------------------------------------------
test("S4: clampRateSettings enforces pace_seconds >= 3 and max_batch <= 50 with warnings", async () => {
  const logs = [];
  const clamped = clampRateSettings({ pace_seconds: 0, max_batch: 200 }, (m) => logs.push(m));
  assert.equal(clamped.paceSeconds, 3);
  assert.equal(clamped.maxBatch, 50);
  assert.equal(logs.length, 2);

  const { runtimeDir, outDir } = makeSandbox("bounds");
  const slept = [];
  await downloadLiterature(["10.1000/p1", "10.1000/p2"], {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, pace_seconds: 1, max_batch: 99, desktop_notify: false },
    runtimeDir,
    outDir,
    skipSchoolCheck: true,
    onLog: (m) => logs.push(m),
    sleepImpl: async (ms) => { slept.push(ms); },
    isProxyAliveImpl: async () => false,
    runJob: async (job) => [{ doi: job.dois[0], status: "open_access_downloaded", route: "open_access" }],
  });
  assert.deepEqual(slept, [3000], "pace must be clamped to at least 3000 ms");

  // 51 items must be rejected even if config asks for max_batch: 99
  const fiftyOne = Array.from({ length: 51 }, (_, i) => `10.1000/item-${i}`);
  await assert.rejects(
    downloadLiterature(fiftyOne, {
      settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, max_batch: 99 },
      runtimeDir,
      outDir,
      skipSchoolCheck: true,
    }),
    /一次最多支持 50 条/
  );
});

// ---------------------------------------------------------------------------
// 4. S4 + #2: batch_download.mjs guard & --topic disabled
// ---------------------------------------------------------------------------
test("S4 & #2: batch_download.mjs refuses direct run without LITFETCH_CORE=1 and disables --topic", () => {
  const env = { ...process.env };
  delete env.LITFETCH_CORE;
  const run = spawnSync(process.execPath, [VENDOR_BATCH_SCRIPT, "--dois", "10.1000/a", "--no-si"], {
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /拒绝直接运行|litfetch/i);

  assert.throws(
    () => parseVendorArgs(["node", "batch_download.mjs", "--topic", "lithium", "--no-si"]),
    /LitFetch 不支持 --topic/
  );
  assert.throws(() => parseGetArgs(["--topic", "lithium"]), /LitFetch 不支持 --topic/);
});

// ---------------------------------------------------------------------------
// 5. G12 + #10 + #12 + #13: Already-downloaded skip, --force, PDF head, filename unification
// ---------------------------------------------------------------------------
test("G12: skips valid existing PDFs by default and re-downloads with force=true", async () => {
  const { runtimeDir, outDir } = makeSandbox("skip");
  const doi = "10.1021/cm504257m";
  const pdfFile = expectedPdfPath(outDir, doi);
  fs.mkdirSync(path.dirname(pdfFile), { recursive: true });
  fs.writeFileSync(pdfFile, Buffer.from("%PDF-1.7\nfake-content"));

  const corruptDoi = "10.1021/corrupt01";
  const corruptFile = expectedPdfPath(outDir, corruptDoi);
  fs.writeFileSync(corruptFile, Buffer.from("<html>not a pdf</html>"));

  const ran = [];
  const res1 = await downloadLiterature([doi, corruptDoi], {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, desktop_notify: false },
    runtimeDir,
    outDir,
    skipSchoolCheck: true,
    sleepImpl: async () => {},
    isProxyAliveImpl: async () => false,
    runJob: async (job) => {
      ran.push(job.dois[0]);
      return [{ doi: job.dois[0], status: "open_access_downloaded", route: "open_access", file: corruptFile }];
    },
  });
  assert.deepEqual(ran, [corruptDoi], "valid PDF must be skipped while corrupt file is downloaded");
  assert.equal(res1.results[0].status, "already_downloaded");
  assert.equal(res1.summary.skipped, 1);
  assert.equal(res1.summary.downloaded, 2);

  // force=true re-downloads even valid existing PDF
  ran.length = 0;
  const res2 = await downloadLiterature([doi], {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, desktop_notify: false },
    runtimeDir,
    outDir,
    force: true,
    skipSchoolCheck: true,
    sleepImpl: async () => {},
    isProxyAliveImpl: async () => false,
    runJob: async (job) => {
      ran.push(job.dois[0]);
      return [{ doi: job.dois[0], status: "open_access_downloaded", route: "open_access", file: pdfFile }];
    },
  });
  assert.deepEqual(ran, [doi]);
  assert.equal(res2.results[0].status, "open_access_downloaded");

  // #10 BOM/whitespace before %PDF- & #12/#13 unified <DOI>.pdf naming
  assert.equal(isPdfHead(Buffer.from([0xef, 0xbb, 0xbf, 0x20, 0x25, 0x50, 0x44, 0x46, 0x2d])), true);
  assert.equal(safeArticleBasename("Li<sub>2</sub>CO<sub>3</sub> Review", "10.1021/cm504257m"), "10.1021_cm504257m");
  assert.equal(safeArticleBasename("Li<sub>2</sub>CO<sub>3</sub>\\Review", ""), "Li2CO3Review");
});

// ---------------------------------------------------------------------------
// 6. G17: Input parsing, encodeDoiPath, UTF-16 --file
// ---------------------------------------------------------------------------
test("G17: parseItemEntry handles doi: prefix, publisher URLs, encoded DOIs, trailing punctuation, and SICI #", () => {
  assert.equal(parseItemEntry("doi:10.1021/cm504257m").value, "10.1021/cm504257m");
  assert.equal(parseItemEntry("DOI: 10.1021/CM504257M").value, "10.1021/cm504257m");
  assert.equal(parseItemEntry("https://doi.org/10.1021%2Fcm504257m?utm=x").value, "10.1021/cm504257m");
  assert.equal(parseItemEntry("https://pubs.acs.org/doi/10.1021/cm504257m?ref=abc").value, "10.1021/cm504257m");
  assert.equal(parseItemEntry("https://onlinelibrary.wiley.com/doi/full/10.1002/aenm.202300001).").value, "10.1002/aenm.202300001");
  assert.equal(parseItemEntry("https://link.springer.com/article/10.1007/s12274-023-0001-x").value, "10.1007/s12274-023-0001-x");
  // Balanced parentheses in DOI are preserved
  assert.equal(parseItemEntry("10.1016/S0378-7753(00)00432-8").value, "10.1016/s0378-7753(00)00432-8");
  assert.equal(parseItemEntry("10.1016/S0378-7753(00)00432-8).").value, "10.1016/s0378-7753(00)00432-8");

  // SICI '#' encoded while keeping '/'
  const sici = "10.1002/(SICI)1521-4095(200001)12:1<1::AID-ADMA1>3.0.CO;2-#";
  const encoded = encodeDoiPath(sici);
  assert.ok(encoded.startsWith("10.1002/"));
  assert.ok(encoded.includes("%23"));
  assert.ok(!encoded.includes("#"));
});

test("G17: --file reader auto-detects UTF-16LE/BE (BOM or NUL heuristic) and UTF-8 BOM", () => {
  const { dir } = makeSandbox("utf16");
  const sample = "# comment\r\n10.1021/cm504257m\r\n锂电池正极材料\r\n";

  // UTF-16LE with BOM (PowerShell 5.1 default)
  const leBomFile = path.join(dir, "le-bom.txt");
  fs.writeFileSync(leBomFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(sample, "utf16le")]));
  assert.deepEqual(readItemListFile(leBomFile), ["10.1021/cm504257m", "锂电池正极材料"]);

  // UTF-16LE without BOM
  const leNoBom = Buffer.from("10.1021/cm504257m\n", "utf16le");
  assert.equal(decodeTextBuffer(leNoBom).trim(), "10.1021/cm504257m");

  // UTF-16BE with BOM
  const leBytes = Buffer.from(sample, "utf16le");
  const beBytes = Buffer.alloc(leBytes.length);
  for (let i = 0; i < leBytes.length; i += 2) {
    beBytes[i] = leBytes[i + 1];
    beBytes[i + 1] = leBytes[i];
  }
  const beBomFile = path.join(dir, "be-bom.txt");
  fs.writeFileSync(beBomFile, Buffer.concat([Buffer.from([0xfe, 0xff]), beBytes]));
  assert.deepEqual(readItemListFile(beBomFile), ["10.1021/cm504257m", "锂电池正极材料"]);
});

// ---------------------------------------------------------------------------
// 7. G18: default_si takes effect when CLI/MCP omit includeSi
// ---------------------------------------------------------------------------
test("G18: default_si setting applies when --si/--no-si is omitted", async () => {
  assert.equal(parseGetArgs(["10.1021/cm504257m"]).includeSi, undefined);
  assert.equal(parseGetArgs(["10.1021/cm504257m", "--si"]).includeSi, true);
  assert.equal(parseGetArgs(["10.1021/cm504257m", "--no-si"]).includeSi, false);

  const { runtimeDir, outDir } = makeSandbox("default-si");
  const res = await downloadLiterature(["10.1021/cm504257m"], {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, default_si: true, desktop_notify: false },
    runtimeDir,
    outDir,
    includeSi: undefined,
    skipSchoolCheck: true,
    isProxyAliveImpl: async () => false,
    runJob: async (job) => [{ doi: job.dois[0], status: "open_access_downloaded", route: "open_access", si_requested: true }],
  });
  assert.equal(res.include_si, true);
});

// ---------------------------------------------------------------------------
// 8. G3 + G4: SI failures never pollute main PDF; SI verification surfaces; SI-only pass
// ---------------------------------------------------------------------------
test("G3 & G4: SI fetch failure preserves main PDF, SI verification joins user_actions, OA+SI triggers si-only pass", async () => {
  const { runtimeDir, outDir } = makeSandbox("si-iso");
  const seenCalls = [];

  const res = await downloadLiterature(["10.1000/oa-with-si", "10.1001/si-verify"], {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, desktop_notify: false },
    runtimeDir,
    outDir,
    includeSi: true,
    skipSchoolCheck: true,
    sleepImpl: async () => {},
    isProxyAliveImpl: async () => false,
    ensureBrowserImpl: async () => ({ proxyUrl: "http://127.0.0.1:3466" }),
    probeWebVpnImpl: async () => ({ logged_in: true }),
    gcProxyImpl: async () => null,
    runJob: async (job, _idx, ctx) => {
      const doi = job.dois[0];
      seenCalls.push({ doi, siOnly: Boolean(ctx.siOnly) });
      if (doi === "10.1000/oa-with-si" && !ctx.siOnly) {
        return [{
          doi,
          status: "open_access_downloaded",
          route: "open_access",
          file: "oa.pdf",
          bytes: 12345,
          si_requested: true,
          si: { status: "fetch_failed", count: 0, reason: "CDP proxy not reachable at http://127.0.0.1:3466" },
        }];
      }
      if (doi === "10.1000/oa-with-si" && ctx.siOnly) {
        return [{
          doi,
          status: "downloaded",
          si_only: true,
          si: { status: "downloaded", count: 2, downloaded: 2, found: 2, files: [{ file: "si1.pdf" }, { file: "si2.zip" }] },
        }];
      }
      // Main PDF succeeded; SI hit verification wall
      return [{
        doi,
        status: "downloaded",
        route: "web_access",
        file: "main.pdf",
        bytes: 99999,
        si_requested: true,
        si: {
          status: "sciencedirect_robot_check",
          count: 0,
          found: 0,
          url: "https://www.sciencedirect.com/science/article/pii/S123",
          reason: "ScienceDirect robot check",
        },
      }];
    },
  });

  // Pass 2 ran ONLY siOnly for oa-with-si, upgrading status to downloaded_with_si while preserving file
  assert.deepEqual(seenCalls, [
    { doi: "10.1000/oa-with-si", siOnly: false },
    { doi: "10.1001/si-verify", siOnly: false },
    { doi: "10.1000/oa-with-si", siOnly: true },
  ]);
  assert.equal(res.results[0].status, "downloaded_with_si");
  assert.equal(res.results[0].file, "oa.pdf");
  assert.equal(res.results[0].si.downloaded, 2);

  // Main PDF for si-verify stays "downloaded", while SI verification enters user_actions
  assert.equal(res.results[1].status, "downloaded");
  assert.equal(res.results[1].file, "main.pdf");
  assert.equal(res.user_actions.length, 1);
  assert.equal(res.user_actions[0].stage, "si");
  assert.equal(res.user_actions[0].doi, "10.1001/si-verify");

  // #11 isValidSiFileBytes rejects BOM HTML, XML error, JSON error, and tiny files
  assert.equal(isValidSiFileBytes(Buffer.from("\uFEFF<html><body>error</body></html>")).ok, false);
  assert.equal(isValidSiFileBytes(Buffer.from("<?xml version=\"1.0\"?><error>denied</error>")).ok, false);
  assert.equal(isValidSiFileBytes(Buffer.from('{"error":"unauthorized","code":403}')).ok, false);
  assert.equal(isValidSiFileBytes(Buffer.from("tiny")).ok, false);
  assert.equal(isValidSiFileBytes(Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(64, 65)])).ok, true);
});

// ---------------------------------------------------------------------------
// 9. G5 + G6 + G7: User actions, HTML strictness, OA pdfOnly/deferNonPublished, Crossref type
// ---------------------------------------------------------------------------
test("G5/G6/G7: blocked user action, unknown WebVPN text, HTML full-text guard, OA version preference, Crossref journal-article", async () => {
  // G5: publisher_blocked_waiting_user in userActionFor & null webvpn_logged_in wording
  const blockedAction = userActionFor({
    doi: "10.1000/b1",
    status: "publisher_blocked_waiting_user",
    url: "https://pubs.acs.org/doi/10.1000/b1",
  });
  assert.ok(blockedAction);
  assert.match(blockedAction.message, /拦截/);

  const unknownVpn = userActionFor({
    doi: "10.1000/v1",
    status: "carsi_waiting_user",
    webvpn_logged_in: null,
  });
  assert.match(unknownVpn.message, /无法确认 WebVPN 状态/);

  // G6: HTML full-text strictness
  assert.equal(isSubstantialFullTextHtml({ textLength: 1200, abstractLength: 800, headingCount: 1 }), false);
  assert.equal(isSubstantialFullTextHtml({ textLength: 5000, abstractLength: 1000, headingCount: 2 }), false);
  assert.equal(isSubstantialFullTextHtml({ textLength: 8000, abstractLength: 1000, headingCount: 4 }), true);

  // G6 + G7: downloadOpenAccessArticle pdfOnly rejects HTML and deferNonPublished defers acceptedVersion
  const { outDir } = makeSandbox("oa-g67");
  const mockFetch = async (url) => {
    const s = String(url);
    if (s.includes("europepmc")) {
      return new Response(JSON.stringify({ resultList: { result: [] } }), { status: 200 });
    }
    if (s.includes("unpaywall")) {
      return new Response(
        JSON.stringify({
          is_oa: true,
          best_oa_location: {
            url_for_pdf: "https://repo.example/accepted.pdf",
            host_type: "repository",
            version: "acceptedVersion",
          },
          oa_locations: [
            {
              url: "https://pub.example/landing.html",
              host_type: "publisher",
              version: "publishedVersion",
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (s.includes("landing.html")) {
      return new Response("<!doctype html><article><h1>Title</h1><p>Full text</p></article>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    return new Response(Buffer.from("%PDF-1.7\nbody"), {
      status: 200,
      headers: { "content-type": "application/pdf" },
    });
  };
  const oaRes = await downloadOpenAccessArticle(
    { doi: "10.1000/preprint-test", title: "Test Paper" },
    { email: "a@b.com", outDir, fetchImpl: mockFetch, pdfOnly: true, deferNonPublished: true }
  );
  assert.equal(oaRes.status, "oa_not_found");
  assert.equal(oaRes.deferredOaCandidates?.length, 1);
  assert.equal(oaRes.deferredOaCandidates[0].version, "acceptedVersion");

  // G7: Crossref title lookup prefers journal-article over posted-content preprint
  const crossrefRes = await findCrossrefByTitle("Direct Regeneration of Cathodes", {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          message: {
            items: [
              { DOI: "10.26434/chemrxiv-preprint", title: ["Direct Regeneration of Cathodes"], type: "posted-content" },
              { DOI: "10.1021/journal-version", title: ["Direct Regeneration of Cathodes"], type: "journal-article" },
            ],
          },
        }),
        { status: 200 }
      ),
  });
  assert.equal(crossrefRes?.doi, "10.1021/journal-version");
});

// ---------------------------------------------------------------------------
// 10. G11 + Item 8: WebVPN pre-check, ensureBrowser failure isolation, index.json, notification dedup
// ---------------------------------------------------------------------------
test("G11 & Item 8: WebVPN pre-check aborts remaining institutional items once, ensureBrowser error keeps OA, notify deduplicates", async () => {
  const { runtimeDir, outDir } = makeSandbox("notify-g11");
  const notifications = [];
  const logs = [];

  // Case A: WebVPN pre-check logged out -> 3 institutional papers -> 1 notification, 0 pass-2 runJob calls
  let pass2Calls = 0;
  let browserStartedFlag = false;
  const resA = await downloadLiterature(["10.1000/w1", "10.1000/w2", "10.1000/w3"], {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, desktop_notify: true },
    runtimeDir,
    outDir,
    skipSchoolCheck: true,
    sleepImpl: async () => {},
    onLog: (m) => logs.push(m),
    notifyImpl: async (title, body) => {
      notifications.push({ title, body });
      return true;
    },
    isProxyAliveImpl: async () => false,
    ensureBrowserImpl: async () => {
      browserStartedFlag = true;
      return { proxyUrl: "http://127.0.0.1:3466" };
    },
    probeWebVpnImpl: async () => ({ logged_in: false }),
    gcProxyImpl: async () => null,
    runJob: async (job, _idx, ctx) => {
      if (ctx.institutionalBlock) return [{ doi: job.dois[0], ...ctx.institutionalBlock }]; // free copies only, none found
      if (browserStartedFlag) pass2Calls++;
      return [{ doi: job.dois[0], status: "failed_after_retry", err: "CDP proxy not reachable" }];
    },
  });
  assert.equal(pass2Calls, 0, "no paper may go to the school route once logged out");
  assert.deepEqual(resA.results.map((r) => r.status), [
    "carsi_waiting_user",
    "carsi_waiting_user",
    "carsi_waiting_user",
  ]);
  assert.equal(notifications.length, 1, "WebVPN logout must notify only once per batch");
  assert.match(notifications[0].title, /LitFetch/);
  assert.match(notifications[0].body, /WebVPN/);

  // Case B: Notification deduplication per publisher + failing notifyImpl does not break download
  notifications.length = 0;
  const resB = await downloadLiterature(["10.1000/sd1", "10.1000/sd2", "10.1000/acs1"], {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, desktop_notify: true },
    runtimeDir,
    outDir,
    skipSchoolCheck: true,
    sleepImpl: async () => {},
    isProxyAliveImpl: async () => false,
    notifyImpl: async (title, body) => {
      notifications.push({ title, body });
      throw new Error("simulated toast failure");
    },
    runJob: async (job) => {
      const doi = job.dois[0];
      if (doi.includes("sd")) {
        return [{ doi, status: "sciencedirect_robot_check", url: "https://www.sciencedirect.com/science/article/pii/S1" }];
      }
      return [{ doi, status: "publisher_verification_waiting_user", url: "https://pubs.acs.org/doi/10.1000/acs1" }];
    },
  });
  assert.equal(resB.results.length, 3);
  assert.equal(notifications.length, 2, "two ScienceDirect events dedup to 1, plus 1 ACS event = 2");
  assert.match(notifications[0].body, /ScienceDirect/);
  assert.match(notifications[1].body, /ACS/);

  // Case C: ensureBrowserAndProxy failure does not throw; preserves OA results & updates index.json
  const resC = await downloadLiterature(["10.1000/oa-ok", "10.1000/need-browser"], {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, desktop_notify: false },
    runtimeDir,
    outDir,
    skipSchoolCheck: true,
    sleepImpl: async () => {},
    isProxyAliveImpl: async () => false,
    ensureBrowserImpl: async () => {
      throw new Error("Chrome not found");
    },
    runJob: async (job) => {
      const doi = job.dois[0];
      if (doi === "10.1000/oa-ok") {
        return [{ doi, status: "open_access_downloaded", route: "open_access", file: "ok.pdf" }];
      }
      return [{ doi, status: "failed_after_retry", err: "CDP proxy not reachable" }];
    },
  });
  assert.equal(resC.results[0].status, "open_access_downloaded");
  assert.equal(resC.results[1].status, "failed_after_retry");
  assert.match(resC.results[1].err, /Chrome not found/);
  assert.match(path.basename(resC.manifest), /^manifest-\d{8}-\d{6}/);

  // Cumulative index.json read by listDownloads deduplicates across batches
  const listed = listDownloads({ outDir });
  assert.equal(listed.exists, true);
  assert.ok(listed.index.endsWith("index.json"));
  assert.ok(listed.results.some((r) => r.doi === "10.1000/oa-ok" && r.status === "open_access_downloaded"));
  assert.ok(listed.results.some((r) => r.doi === "10.1000/w1"));
});

// ---------------------------------------------------------------------------
// 11. Item 8 + G8 + #8: notify.mjs has no Bypass, Preferences merge, settings JSON error
// ---------------------------------------------------------------------------
test("Item 8, G8, #8: notify.mjs omits -ExecutionPolicy Bypass, Preferences preserves keys, bad settings.json shows line", () => {
  const notifySrc = fs.readFileSync(path.join(ROOT, "lib", "notify.mjs"), "utf8");
  assert.doesNotMatch(notifySrc, /ExecutionPolicy\s+Bypass|"-ExecutionPolicy"/i);

  // G8: ensureProfileDownloadPreferences creates minimal JSON and preserves existing keys on merge
  const { dir, outDir } = makeSandbox("prefs");
  const profileDir = path.join(dir, "profile");
  const r1 = ensureProfileDownloadPreferences(profileDir, outDir);
  assert.equal(r1.ok, true);
  const p1 = JSON.parse(fs.readFileSync(r1.path, "utf8"));
  assert.equal(p1.download.default_directory, path.join(outDir, "_browser"));
  assert.equal(p1.download.prompt_for_download, false);

  // Add unrelated field and re-run: must preserve it
  p1.profile = { name: "KeepMe" };
  p1.download.extensions_to_open = "pdf";
  fs.writeFileSync(r1.path, JSON.stringify(p1), "utf8");
  ensureProfileDownloadPreferences(profileDir, outDir);
  const p2 = JSON.parse(fs.readFileSync(r1.path, "utf8"));
  assert.equal(p2.profile.name, "KeepMe");
  assert.equal(p2.download.extensions_to_open, "pdf");
  assert.equal(p2.download.prompt_for_download, false);

  // #8: broken settings.json produces clear error mentioning file path
  const badFile = path.join(dir, "bad-settings.json");
  fs.writeFileSync(badFile, '{\n  "download_dir": "E:\\bad\\path"\n}\n', "utf8");
  assert.throws(() => loadSettings(badFile), /bad-settings\.json/);
});

// ---------------------------------------------------------------------------
// 12. G14: MCP server rejects relative out_dir and emits pure JSON-RPC on stdout
// ---------------------------------------------------------------------------
test("G14: MCP server rejects relative out_dir with -32602 and exits cleanly on stdin end", async () => {
  const serverPath = path.join(ROOT, "mcp", "server.mjs");
  const child = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const lines = [];
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) lines.push(JSON.parse(line));
    }
  });

  const sendMsg = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
  sendMsg({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  sendMsg({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  sendMsg({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "literature_download", arguments: { items: ["10.1000/a"], out_dir: "relative/dir" } },
  });
  sendMsg({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "literature_list_downloads", arguments: { out_dir: "relative/dir" } },
  });
  sendMsg({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 999 } });

  const deadline = Date.now() + 8000;
  while (lines.length < 4 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  child.stdin.end();
  const exitCode = await new Promise((resolve) => child.on("close", resolve));

  assert.equal(exitCode, 0);
  assert.equal(lines.length, 4);
  assert.equal(lines[0].id, 1);
  assert.equal(lines[1].id, 2);
  const dlTool = lines[1].result.tools.find((t) => t.name === "literature_download");
  assert.ok(dlTool.inputSchema.properties.force, "MCP literature_download must expose force param");
  assert.equal(lines[2].error.code, -32602);
  assert.match(lines[2].error.message, /绝对路径/);
  assert.equal(lines[3].error.code, -32602);
  assert.match(lines[3].error.message, /绝对路径/);
});

// ---------------------------------------------------------------------------
// 13. G13 + S4: No duplicate retry when verification page handed off; AbortSignal stops batch
// ---------------------------------------------------------------------------
test("G13 & S4: retryTransientOnce skips handed-off verification page; AbortSignal cancels remaining items", async () => {
  const { runtimeDir, outDir } = makeSandbox("handoff-cancel");
  let callCount = 0;
  const res = await downloadLiterature(["10.1000/v-handoff"], {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, desktop_notify: false },
    runtimeDir,
    outDir,
    skipSchoolCheck: true,
    sleepImpl: async () => {},
    isProxyAliveImpl: async () => false,
    runJob: async (job) => {
      callCount++;
      return [{
        doi: job.dois[0],
        status: "publisher_verification_waiting_user",
        url: "https://pubs.acs.org/doi/10.1000/v-handoff",
        handed_off: true,
      }];
    },
  });
  assert.equal(callCount, 1, "must not retry when verification tab is already handed off");
  assert.equal(res.results[0].status, "publisher_verification_waiting_user");

  // AbortSignal stops subsequent items and emits progress notifications
  const ac = new AbortController();
  const progressEvents = [];
  const ranDois = [];
  const res2 = await downloadLiterature(["10.1000/c1", "10.1000/c2", "10.1000/c3"], {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, desktop_notify: false },
    runtimeDir,
    outDir,
    skipSchoolCheck: true,
    sleepImpl: async () => {},
    isProxyAliveImpl: async () => false,
    signal: ac.signal,
    onProgress: (p) => progressEvents.push(p),
    runJob: async (job) => {
      ranDois.push(job.dois[0]);
      if (job.dois[0] === "10.1000/c1") ac.abort();
      return [{ doi: job.dois[0], status: "open_access_downloaded", route: "open_access" }];
    },
  });
  assert.deepEqual(ranDois, ["10.1000/c1"]);
  assert.equal(res2.cancelled, true);
  assert.equal(fs.existsSync(path.join(runtimeDir, "download.lock")), false, "lock must be released after cancel");
});
