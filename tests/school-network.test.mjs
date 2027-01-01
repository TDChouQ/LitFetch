// On the school's own network papers open without WebVPN; checks hold back only their own publisher; nothing unfinished is lost.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildVendorEnv, defaultSettings, downloadLiterature, resumeUnfinished } from "../lib/core.mjs";
import { waitForUserCheck } from "../lib/direct-publishers.mjs";
import { onSchoolNetwork } from "../lib/school-network.mjs";
import { readRetryQueue, runRetryWorker } from "../lib/retry.mjs";
import { transformEntryUrl, useWebVpnSettings } from "../lib/webvpn.mjs";

const BASE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".runtime-test", `net-${process.pid}`);
test.after(() => fs.rmSync(BASE, { recursive: true, force: true }));

function sandbox(name, { network = true, loggedIn = true } = {}) {
  const runtimeDir = path.join(BASE, name, "runtime");
  const outDir = path.join(BASE, name, "out");
  for (const d of [runtimeDir, outDir]) fs.mkdirSync(d, { recursive: true });
  const notices = [];
  return { notices, runtimeDir, outDir, opts: {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir },
    runtimeDir, outDir, skipSchoolCheck: true,
    sleepImpl: async () => {}, isProxyAliveImpl: async () => true, ensureBrowserImpl: async () => {},
    gcProxyImpl: async () => {}, probeWebVpnImpl: async () => ({ logged_in: loggedIn }),
    notifyImpl: async (_t, body) => { notices.push(body); }, startRetryWorkerImpl: () => {},
    schoolNetworkImpl: async () => network,
  } };
}
const got = (job, extra = {}) => [{ doi: job.dois?.[0], title: job.title, status: "downloaded", ...extra }];
const CHECK = { status: "publisher_verification_waiting_user", url: "https://pubs.acs.org/x", handed_off: true };

test("the school's network is recognised by its name on Springer's home page", async () => {
  const page = (text) => async () => new Response(text, { headers: { "content-type": "text/html" } });
  const s = { school_names: ["Example University"] };
  assert.equal(await onSchoolNetwork(s, { fetchImpl: page("… Example University …") }), true);
  assert.equal(await onSchoolNetwork(s, { fetchImpl: page("no school here") }), false);
  assert.equal(await onSchoolNetwork({ ...s, use_school_network: false }, { fetchImpl: page("Example University") }), false);
  assert.equal(await onSchoolNetwork({ school_names: [] }, { fetchImpl: page("Example University") }), false);
  assert.equal(await onSchoolNetwork(s, { fetchImpl: async () => { throw new Error("offline"); } }), false);
  assert.equal(buildVendorEnv(defaultSettings(), { schoolNetwork: true }).LITFETCH_SCHOOL_NETWORK, "1");
});

test("on the school's network an expired WebVPN sign-in does not matter; Chinese titles still need it", async () => {
  const { opts } = sandbox("expired", { loggedIn: false });
  const seen = [];
  const res = await downloadLiterature(["10.1016/a", "锂离子电池回收"], { ...opts, runJob: async (job, _i, ctx) => {
    seen.push([job.dois[0], Boolean(ctx.direct), ctx.institutionalBlock]);
    return got(job);
  } });
  assert.deepEqual(seen, [["10.1016/a", true, null]]);
  assert.deepEqual(res.results.map((r) => r.status), ["downloaded", "carsi_waiting_user"]);
});

test("WebVPN is the second try when the direct page gives no PDF, but not when it is logged out", async () => {
  const run = async (name, loggedIn) => {
    const { opts } = sandbox(name, { loggedIn });
    const routes = [];
    const res = await downloadLiterature(["10.1149/a"], { ...opts, runJob: async (job, _i, ctx) => {
      routes.push(ctx.direct ? "direct" : "webvpn");
      return ctx.direct ? got(job, { status: "no_authorized_pdf_found" }) : got(job);
    } });
    return [routes, res.results[0].status];
  };
  assert.deepEqual(await run("second", true), [["direct", "webvpn"], "downloaded"]);
  assert.deepEqual(await run("second-out", false), [["direct"], "no_authorized_pdf_found"]);
});

test("while one publisher waits for a check the others go on, and its papers follow once it is passed", async () => {
  const { opts, notices } = sandbox("check");
  const order = [];
  let pass;
  let passed = false;
  const progress = [];
  const res = await downloadLiterature(["10.1021/a", "10.1021/b", "10.1002/c"], { ...opts,
    onProgress: (p) => progress.push(p.need_user.length),
    waitForCheckImpl: () => new Promise((r) => { pass = () => { passed = true; r("passed"); }; }),
    runJob: async (job, _i, ctx) => {
      const doi = job.dois[0];
      order.push(`${doi}${ctx.institutionalBlock ? " held" : ""}`);
      if (ctx.institutionalBlock) return got(job, ctx.institutionalBlock);
      if (doi === "10.1002/c") setTimeout(pass, 5);
      return doi.startsWith("10.1021") && !passed ? got(job, CHECK) : got(job);
    } });
  assert.deepEqual(order, ["10.1021/a", "10.1021/b held", "10.1002/c", "10.1021/a", "10.1021/b"]);
  assert.deepEqual(res.results.map((r) => [r.doi, r.status]), [["10.1021/a", "downloaded"], ["10.1021/b", "downloaded"], ["10.1002/c", "downloaded"]]);
  assert.equal(notices.length, 1);
  assert.equal(progress[0], 1);
  assert.deepEqual([res.user_actions, res.auto_retry], [[], []]);
});

test("a publisher that keeps asking is not followed forever", async () => {
  const { opts } = sandbox("again");
  let runs = 0;
  const res = await downloadLiterature(["10.1021/a"], { ...opts, waitForCheckImpl: async () => "passed",
    runJob: async (job) => { runs++; return got(job, CHECK); } });
  assert.equal(runs, 4);
  assert.equal(res.results[0].status, CHECK.status);
});

test("cancelling while waiting for a check ends the batch", async () => {
  const { opts } = sandbox("cancel");
  const stop = new AbortController();
  const res = await downloadLiterature(["10.1021/a"], { ...opts, signal: stop.signal,
    waitForCheckImpl: () => { setTimeout(() => stop.abort(), 5); return new Promise(() => {}); },
    runJob: async (job) => got(job, CHECK) });
  assert.equal(res.cancelled, true);
});

test("unanswered checks, used-up quota and expired logins are kept, and resume finishes them in their own folder", async () => {
  const { opts, runtimeDir, outDir } = sandbox("keep", { network: false, loggedIn: false });
  const statuses = { "10.1021/a": CHECK, "10.1016/b": { status: "rate_limited_local" }, "10.1002/c": { status: "carsi_waiting_user" } };
  const res = await downloadLiterature(Object.keys(statuses), { ...opts, includeSi: false, runJob: async (job) => got(job, statuses[job.dois[0]]) });
  assert.deepEqual(res.auto_retry.map((x) => x.waits_for), ["check", "quota", "login"]);
  const queue = Object.fromEntries(readRetryQueue(runtimeDir).map((x) => [x.item, x]));
  assert.deepEqual([queue["10.1021/a"].state, queue["10.1021/a"].next_at], ["needs_user", null]);
  assert.equal(queue["10.1016/b"].state, "waiting");
  const dirs = [];
  const done = await resumeUnfinished({ ...opts, outDir: undefined, probeWebVpnImpl: async () => ({ logged_in: true }), runJob: async (job) => { dirs.push(job.dois[0]); return got(job); } });
  assert.deepEqual([done.summary.total, done.summary.downloaded, dirs.length], [3, 3, 3]);
  assert.equal(path.dirname(done.manifests[0]), outDir);
  assert.equal(readRetryQueue(runtimeDir).length, 0);
});

test("the background worker leaves checks to the user and postpones everything that waits for the same login", async () => {
  const { opts, runtimeDir } = sandbox("worker", { network: false, loggedIn: false });
  await downloadLiterature(["10.1002/a", "10.1002/b", "10.1021/c"], { ...opts,
    runJob: async (job) => got(job, job.dois[0].startsWith("10.1021") ? CHECK : { status: "carsi_waiting_user" }) });
  let clock = Date.now();
  const tried = [];
  await runRetryWorker(runtimeDir, async (entry) => { tried.push(entry.item); return tried.length === 1 ? "not_now" : "done"; },
    { now: () => clock, sleep: async (ms) => { clock += ms; } });
  assert.equal(tried.length, 3);
  assert.equal(tried.includes("10.1021/c"), false);
  assert.deepEqual(readRetryQueue(runtimeDir, clock).map((x) => x.item), ["10.1021/c"]);
});

test("behind WebVPN only the same publisher's tabs count, and waiting can go on past the limit", async () => {
  useWebVpnSettings({ base: "https://webvpn.example.edu" });
  const env = { ...process.env, LITFETCH_ACCESS_MODE: "webvpn", LITFETCH_WEBVPN_BASE: "https://webvpn.example.edu" };
  const acs = transformEntryUrl("https://pubs.acs.org/doi/10.1021/x", env);
  const other = { targetId: "o", url: transformEntryUrl("https://www.science.org/doi/1", env), title: "Robot arms in science" };
  const tab = (title) => ({ targetId: "t", url: acs, title });
  let now = 0;
  let i = 0;
  const frames = [[other, tab("请稍候…")], [other, tab("请稍候…")], [other, tab("请稍候…")], [other, tab("Robotic disassembly of cells")]];
  const wait = (keepWaiting) => { now = 0; i = 0; return waitForUserCheck({ url: acs, timeoutMs: 3000, pollMs: 2000, nowImpl: () => now, keepWaiting,
    sleepImpl: async (ms) => { now += ms; }, listTargets: async () => frames[Math.min(i++, 3)] }); };
  assert.equal(await wait(() => false), "");
  assert.equal(await wait(() => true), "t");
});
