// What keeps a long batch from losing papers: pauses after refusals, late checks, locks, links, busy files.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PUBLISHER_BURST, acquireDownloadLock, publisherRestMs, defaultSettings, doiForPii, downloadLiterature, listDownloads, parseItemEntry } from "../lib/core.mjs";
import { waitForUserCheck } from "../lib/direct-publishers.mjs";
import { withFileLock, writeJsonFile } from "../lib/files.mjs";
import { enqueueRetry, readBackgroundDone, readRetryQueue, runRetryWorker, wakeRetries } from "../lib/retry.mjs";

const BASE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".runtime-test", `res-${process.pid}`);
test.after(() => fs.rmSync(BASE, { recursive: true, force: true }));
const dir = (name) => { const d = path.join(BASE, name); fs.mkdirSync(d, { recursive: true }); return d; };
const MIN = 60_000;

function options(name) {
  const runtimeDir = dir(`${name}/runtime`);
  const outDir = dir(`${name}/out`);
  return {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir },
    runtimeDir, outDir, skipSchoolCheck: true,
    sleepImpl: async () => {}, isProxyAliveImpl: async () => true, ensureBrowserImpl: async () => {},
    gcProxyImpl: async () => {}, probeWebVpnImpl: async () => ({ logged_in: true }),
    notifyImpl: async () => {}, startRetryWorkerImpl: () => {}, schoolNetworkImpl: async () => true,
  };
}

test("after two refusals in a row a publisher is left alone and its papers are queued", async () => {
  const opts = options("refused");
  const asked = [];
  const res = await downloadLiterature(["10.1016/a", "10.1016/b", "10.1016/c", "10.1021/d"], { ...opts, runJob: async (job, _i, ctx) => {
    const doi = job.dois[0];
    if (ctx.institutionalBlock) return [{ doi, ...ctx.institutionalBlock }];
    asked.push(doi);
    return [{ doi, status: doi.startsWith("10.1016") ? "pdf_fetch_failed" : "downloaded", route: "web_access" }];
  } });
  assert.equal(asked.includes("10.1016/c"), false);
  assert.equal(asked.includes("10.1021/d"), true);
  assert.deepEqual(res.results.map((r) => r.status), ["pdf_fetch_failed", "pdf_fetch_failed", "rate_limited", "downloaded"]);
  assert.deepEqual(readRetryQueue(opts.runtimeDir).map((x) => [x.item, x.state]), [["10.1016/a", "waiting"], ["10.1016/b", "waiting"], ["10.1016/c", "waiting"]]);
});

test("a known tab is followed to another host, and must look fine twice", async () => {
  const url = "https://www.sciencedirect.com/science/article/pii/S1";
  const page = (title) => [{ targetId: "t", url: "https://pdf.sciencedirectassets.com/x", title }];
  const run = async (frames, still = async () => false) => {
    let i = 0;
    let now = 0;
    const res = await waitForUserCheck({ url, tabId: "t", timeoutMs: 30_000, pollMs: 2000, nowImpl: () => now,
      sleepImpl: async (ms) => { now += ms; }, stillChecking: still, listTargets: async () => frames[Math.min(i++, frames.length - 1)] });
    return [res, i];
  };
  assert.deepEqual(await run([page("Just a moment..."), page(""), page("Just a moment..."), page("x.pdf"), page("x.pdf")]), ["t", 5]);
  assert.equal((await run([page("x.pdf")], async () => true))[0], "");
  assert.equal((await run([page("Just a moment..."), []]))[0], "");
  assert.equal((await run([[]]))[0], "passed");
});

test("a check passed long after the batch wakes that publisher's papers, and arrivals are listed", async () => {
  const runtimeDir = dir("late");
  const outDir = path.join(BASE, "late-out");
  let clock = Date.now();
  for (const [item, tab] of [["10.1016/a", "T1"], ["10.1016/b", ""], ["10.1021/c", ""]]) {
    enqueueRetry(runtimeDir, { item, outDir, waitsFor: "check", tab }, clock);
  }
  let looks = 0;
  const tried = [];
  const end = await runRetryWorker(runtimeDir, async (e) => { tried.push(e.item); return "done"; }, {
    now: () => clock, sleep: async (ms) => { clock += ms; }, checkTab: async (tab) => { assert.equal(tab, "T1"); return ++looks < 40 ? "open" : "passed"; },
  });
  assert.equal(end, "empty");
  assert.deepEqual(tried, ["10.1016/a", "10.1016/b"]);
  assert.deepEqual(readRetryQueue(runtimeDir, clock).map((x) => x.item), ["10.1021/c"]);
  assert.deepEqual(readBackgroundDone(runtimeDir, clock).map((x) => x.item), ["10.1016/a", "10.1016/b"]);
});

test("the worker does not wait for a tab that is gone, and follows the tab of a new check", async () => {
  const runtimeDir = dir("gone");
  let clock = Date.now();
  const opts = (checkTab) => ({ now: () => clock, sleep: async (ms) => { clock += ms; }, checkTab });
  enqueueRetry(runtimeDir, { item: "10.1016/a", outDir: BASE, waitsFor: "check", tab: "T1" }, clock);
  assert.equal(await runRetryWorker(runtimeDir, async () => assert.fail("must not be tried"), opts(async () => "gone")), "empty");
  enqueueRetry(runtimeDir, { item: "10.1016/a", outDir: BASE, waitsFor: "check", tab: "T2" }, clock);
  const seen = [];
  let tries = 0;
  await runRetryWorker(runtimeDir, async () => (++tries === 1 ? { outcome: "needs_user", tab: "T3" } : "done"),
    opts(async (tab) => { seen.push(tab); return "passed"; }));
  assert.deepEqual([seen, tries, readRetryQueue(runtimeDir, clock)], [["T2", "T3"], 2, []]);
});

test("signing in makes the papers that wait for it due at once", () => {
  const runtimeDir = dir("wake");
  const now = Date.now();
  enqueueRetry(runtimeDir, { item: "10.1002/a", outDir: BASE, waitsFor: "login", nextAt: now + 30 * MIN }, now);
  enqueueRetry(runtimeDir, { item: "10.1002/b", outDir: BASE, waitsFor: "quota", nextAt: now + 30 * MIN }, now);
  wakeRetries(runtimeDir, "login", now);
  assert.deepEqual(readRetryQueue(runtimeDir, now).map((x) => x.next_at - now), [0, 30 * MIN]);
});

test("a second batch waits for the first one; a lock file still being written counts as locked", async () => {
  const opts = options("lock");
  const first = acquireDownloadLock({ runtimeDir: opts.runtimeDir, total: 1 });
  const runJob = async (job) => [{ doi: job.dois[0], status: "downloaded" }];
  await assert.rejects(downloadLiterature(["10.1002/a"], { ...opts, runJob }), (err) => err.code === "DOWNLOAD_LOCKED");
  let waits = 0;
  const res = await downloadLiterature(["10.1002/a"], { ...opts, runJob, lockWaitMs: 10 * MIN, sleepImpl: async () => { if (++waits === 2) first.release(); } });
  assert.equal(res.results[0].status, "downloaded");
  assert.ok(waits >= 2);
  const file = path.join(opts.runtimeDir, "download.lock");
  assert.equal(fs.existsSync(file), false, "released afterwards");
  fs.writeFileSync(file, "");
  assert.throws(() => acquireDownloadLock({ runtimeDir: opts.runtimeDir }), (err) => err.code === "DOWNLOAD_LOCKED");
});

test("article links give their DOI; an unknown link is never searched as a title", async () => {
  const of = (u) => { const { kind, value } = parseItemEntry(u); return [kind, value]; };
  assert.deepEqual(of("https://www.nature.com/articles/s41586-024-07000-1.pdf"), ["doi", "10.1038/s41586-024-07000-1"]);
  assert.deepEqual(of("https://pubs.rsc.org/en/content/articlelanding/2024/ee/d3ee01234a"), ["doi", "10.1039/d3ee01234a"]);
  assert.deepEqual(of("https://www.sciencedirect.com/science/article/pii/S0378775324000123?via%3Dihub"), ["pii", "S0378775324000123"]);
  assert.equal(of("https://example.org/paper/1")[0], "url");
  const answer = (ids) => async () => Response.json({ message: { items: [{ DOI: "10.1016/J.X", "alternative-id": ids }] } });
  assert.equal(await doiForPii("S0378775324000123", { fetchImpl: answer(["S0378775324000123"]) }), "10.1016/j.x");
  assert.equal(await doiForPii("S0378775324000123", { fetchImpl: answer(["S0000000000000000"]) }), "");
  const opts = options("links");
  const res = await downloadLiterature(["https://www.sciencedirect.com/science/article/pii/S0378775324000123", "https://example.org/paper/1"], { ...opts,
    doiForPiiImpl: async () => "10.1016/j.x", runJob: async (job) => [{ doi: job.dois[0], status: "downloaded" }] });
  assert.deepEqual(res.results.map((r) => [r.doi, r.status]), [["10.1016/j.x", "downloaded"], ["", "metadata_ambiguous"]]);
});

test("the list of downloads can be narrowed and is cut to the newest", async () => {
  const opts = options("list");
  await downloadLiterature(["10.1002/a", "10.1002/b", "10.1002/c"], { ...opts, runJob: async (job) => [{ doi: job.dois[0], status: job.dois[0].endsWith("b") ? "library_no_permission" : "downloaded" }] });
  const list = (o) => { const r = listDownloads({ outDir: opts.outDir, ...o }); return [r.matched, r.shown, r.results.length]; };
  assert.deepEqual(list({ limit: 2 }), [3, 2, 2]);
  assert.deepEqual(list({ status: "missing" }), [1, 1, 1]);
  assert.deepEqual(list({ items: ["https://doi.org/10.1002/C"] }), [1, 1, 1]);
});

test("a file another program holds open for a moment is still written, and a stale lock is removed", (t) => {
  const file = path.join(dir("files"), "x.json");
  const rename = fs.renameSync;
  let fails = 2;
  t.mock.method(fs, "renameSync", (a, b) => { if (fails-- > 0) throw Object.assign(new Error("busy"), { code: "EPERM" }); return rename(a, b); });
  writeJsonFile(file, { ok: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ok: 1 });
  fs.mkdirSync(`${file}.lock`);
  const old = new Date(Date.now() - 10_000);
  fs.utimesSync(`${file}.lock`, old, old);
  assert.equal(withFileLock(file, () => 7), 7);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["x.json"]);
});

test("papers of one publisher are fetched one after the other, results keep the order asked for", async () => {
  const asked = [];
  const list = ["10.1016/a", "10.1021/b", "10.1016/c", "10.1021/d"];
  const res = await downloadLiterature(list, { ...options("grouped"), runJob: async (job) => {
    asked.push(job.dois[0]);
    return [{ doi: job.dois[0], status: "downloaded", route: "web_access" }];
  } });
  assert.deepEqual(asked, ["10.1016/a", "10.1016/c", "10.1021/b", "10.1021/d"]);
  assert.deepEqual(res.results.map((r) => r.doi), list);
});

test("the PDF saved by the tab the user has cleared is taken as it is, the held-back papers follow", async () => {
  const opts = options("kept");
  const asked = [];
  let passed = false;
  const res = await downloadLiterature(["10.1016/a", "10.1016/b"], {
    ...opts,
    waitForCheckImpl: async () => {
      fs.mkdirSync(path.join(opts.outDir, "PDFs"), { recursive: true });
      fs.writeFileSync(path.join(opts.outDir, "PDFs", "10.1016_a.pdf"), `%PDF-1.4\n${" ".repeat(20000)}\n%%EOF\n`);
      passed = true;
      return "passed";
    },
    runJob: async (job, _i, ctx) => {
      const doi = job.dois[0];
      if (ctx.institutionalBlock) return [{ doi, ...ctx.institutionalBlock }];
      asked.push(doi);
      return [passed ? { doi, status: "downloaded", route: "web_access" }
        : { doi, status: "sciencedirect_robot_check", url: "https://www.sciencedirect.com/x", waitingTab: "t1" }];
    },
  });
  assert.deepEqual(res.results.map((r) => r.status), ["downloaded", "downloaded"]);
  assert.deepEqual(asked, ["10.1016/a", "10.1016/b"]);
});

test("ScienceDirect gets a rest after a burst: other publishers go first, then the batch waits", async () => {
  const { max, windowMs } = PUBLISHER_BURST["10.1016"];
  const opts = options("burst");
  let now = Date.now();
  let slept = 0;
  const asked = [];
  const sd = Array.from({ length: max + 2 }, (_, i) => `10.1016/p${i}`);
  const run = (items, extra = {}) => downloadLiterature(items, {
    ...opts, nowImpl: () => now, sleepImpl: async (ms) => { now += ms; slept += ms; }, ...extra,
    runJob: async (job) => { asked.push(job.dois[0]); now += 1000; return [{ doi: job.dois[0], status: "downloaded", route: "web_access" }]; },
  });
  const res = await run([...sd, "10.1021/x"]);
  assert.deepEqual(asked, [...sd.slice(0, max), "10.1021/x", ...sd.slice(max)]);
  assert.equal(res.results.every((r) => r.status === "downloaded"), true);
  assert.ok(slept > windowMs - 60_000 && slept < windowMs + 60_000, String(slept));

  // the count is shared with the next batches, and a background try does not sit waiting
  await run(sd.slice(0, max - 2).map((d) => `${d}-b`));
  assert.ok(publisherRestMs(opts.runtimeDir, "10.1016", now) > 0);
  assert.equal(publisherRestMs(opts.runtimeDir, "10.1021", now), 0);
  const before = slept;
  const bg = await run(["10.1016/late"], { background: true });
  assert.equal(bg.results[0].status, "rate_limited_local");
  assert.equal(slept, before);
});

test("a second check on the publisher's PDF site is asked for by name", async () => {
  const opts = options("second");
  const log = [];
  let passes = 0;
  const res = await downloadLiterature(["10.1016/a"], {
    ...opts, onLog: (m) => log.push(m),
    waitForCheckImpl: async () => { passes++; return "passed"; },
    runJob: async (job) => [passes >= 2 ? { doi: job.dois[0], status: "downloaded", route: "web_access" }
      : { doi: job.dois[0], status: "sciencedirect_robot_check", url: "https://www.sciencedirect.com/x", waitingTab: `t${passes}`, check_host: passes ? "pdf.sciencedirectassets.com" : "" }],
  });
  assert.equal(res.results[0].status, "downloaded");
  const asked = log.filter((m) => m.includes("需要你操作"));
  assert.equal(asked.length, 2);
  assert.doesNotMatch(asked[0], /单独验证/);
  assert.match(asked[1], /单独验证/);
});
