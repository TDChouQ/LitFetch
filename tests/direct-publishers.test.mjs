// Publishers that are opened without WebVPN (RSC): routing, waiting for the user's check, school sign-in.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildVendorEnv, defaultSettings, downloadLiterature } from "../lib/core.mjs";
import { directPublisherFor, waitForUserCheck } from "../lib/direct-publishers.mjs";
import { RELOAD_LOOP_REASON } from "../vendor/nature-downloader/scripts/lib/status-codes.mjs";

const BASE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".runtime-test", `direct-pub-${process.pid}`);
test.after(() => fs.rmSync(BASE, { recursive: true, force: true }));

function sandbox(name, settings = {}) {
  const runtimeDir = path.join(BASE, name, "runtime");
  const outDir = path.join(BASE, name, "out");
  for (const d of [runtimeDir, outDir]) fs.mkdirSync(d, { recursive: true });
  const notices = [];
  const signIns = [];
  return { notices, signIns, opts: {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, ...settings },
    runtimeDir, outDir, skipSchoolCheck: true,
    sleepImpl: async () => {}, isProxyAliveImpl: async () => true, ensureBrowserImpl: async () => {},
    gcProxyImpl: async () => {}, probeWebVpnImpl: async () => ({ logged_in: true }),
    notifyImpl: async (_t, body) => { notices.push(body); }, openSignInImpl: async (id) => { signIns.push(id); },
  } };
}

test("only RSC skips WebVPN, and settings can switch that off", async () => {
  const run = async (settings) => {
    const { opts } = sandbox(`route-${JSON.stringify(settings).length}`, settings);
    const seen = {};
    await downloadLiterature(["10.1039/a", "10.1021/b"], { ...opts, runJob: async (job, _i, ctx) => {
      seen[job.dois[0]] = Boolean(ctx.direct);
      return [{ doi: job.dois[0], status: "downloaded" }];
    } });
    return seen;
  };
  assert.deepEqual(await run({}), { "10.1039/a": true, "10.1021/b": false });
  assert.deepEqual(await run({ direct_publishers: [] }), { "10.1039/a": false, "10.1021/b": false });
  assert.equal(directPublisherFor("10.10399/x"), null);
});

test("an expired WebVPN sign-in does not hold back RSC papers", async () => {
  const { opts } = sandbox("vpn-out");
  const blocks = {};
  await downloadLiterature(["10.1039/a", "10.1021/b"], { ...opts, probeWebVpnImpl: async () => ({ logged_in: false }),
    runJob: async (job, _i, ctx) => {
      blocks[job.dois[0]] = ctx.institutionalBlock?.status || "";
      return [{ doi: job.dois[0], status: "downloaded" }];
    } });
  assert.deepEqual(blocks, { "10.1039/a": "", "10.1021/b": "carsi_waiting_user" });
});

const CHECK = { status: "publisher_verification_waiting_user", url: "https://pubs.rsc.org/x", handed_off: true };

test("after the user passes the check the same paper continues by itself", async () => {
  const { opts, notices } = sandbox("check-pass");
  let runs = 0;
  const res = await downloadLiterature(["10.1039/a"], { ...opts, waitForCheckImpl: async () => "tab1",
    runJob: async () => (++runs === 1 ? [{ doi: "10.1039/a", ...CHECK }] : [{ doi: "10.1039/a", status: "downloaded" }]) });
  assert.equal(res.results[0].status, "downloaded");
  assert.equal(notices.length, 1);
  assert.deepEqual(res.user_actions, []);
});

test("a check nobody answers is waited for once per batch and notified once", async () => {
  const { opts, notices } = sandbox("check-ignored");
  let waits = 0;
  const seen = [];
  const res = await downloadLiterature(["10.1039/a", "10.1039/b"], { ...opts, waitForCheckImpl: async () => { waits++; return ""; },
    runJob: async (job, _i, ctx) => {
      const doi = job.dois[0];
      seen.push(`${doi} ${ctx.institutionalBlock ? "held" : "open"}`);
      return [ctx.institutionalBlock ? { doi, ...ctx.institutionalBlock } : { doi, ...CHECK }];
    } });
  assert.equal(waits, 1);
  assert.equal(notices.length, 1);
  assert.deepEqual(seen, ["10.1039/a open", "10.1039/b held"]);
  assert.equal(res.user_actions.length, 2);
});

test("background retries never wait, notify or open a sign-in page", async () => {
  const { opts, notices, signIns } = sandbox("background");
  let waits = 0;
  const statuses = [CHECK, { status: "carsi_waiting_user" }];
  await downloadLiterature(["10.1039/a", "10.1039/b"], { ...opts, background: true, waitForCheckImpl: async () => { waits++; return "t"; },
    runJob: async (job) => [{ doi: job.dois[0], ...(job.dois[0].endsWith("a") ? statuses[0] : statuses[1]) }] });
  assert.deepEqual([waits, notices.length, signIns.length], [0, 0, 0]);
});

test("not signed in on RSC: opens its sign-in page once and never blames WebVPN", async () => {
  const { opts, notices, signIns } = sandbox("signin");
  let probes = 0;
  const res = await downloadLiterature(["10.1039/a", "10.1039/b", "10.1021/c"], { ...opts,
    probeWebVpnImpl: async () => { probes++; return { logged_in: true }; },
    runJob: async (job, _i, ctx) => [ctx.direct
      ? { doi: job.dois[0], status: "carsi_waiting_user", url: "https://pubs.rsc.org/x" }
      : { doi: job.dois[0], status: "downloaded" }] });
  assert.deepEqual(signIns, ["rsc"]);
  assert.equal(notices.length, 1);
  assert.equal(probes, 1); // only the usual one at the start
  assert.match(res.user_actions[0].message, /litfetch login rsc/);
  assert.doesNotMatch(res.user_actions[0].message + res.results[0].status_hint, /WebVPN/);
  assert.equal(res.results[2].status, "downloaded");
});

test("a paper given by title that turns out to be RSC moves to the direct route", async () => {
  const { opts } = sandbox("title");
  const routes = [];
  const res = await downloadLiterature(["Recycling of graphite anodes from spent cells"], { ...opts, runJob: async (_job, _i, ctx) => {
    routes.push(Boolean(ctx.direct));
    return [ctx.direct ? { doi: "10.1039/t", status: "downloaded" }
      : { doi: "10.1039/t", status: "publisher_blocked_waiting_user", reason: RELOAD_LOOP_REASON, oa_attempt: { assessment: "unknown" } }];
  } });
  assert.deepEqual(routes, [false, true]);
  assert.equal(res.results[0].status, "downloaded");
});

test("the sign-in check is switched on for the vendor script only when asked", () => {
  assert.equal(buildVendorEnv(defaultSettings(), { direct: true, publisherSignIn: true }).LITFETCH_PUBLISHER_SIGNIN, "1");
  assert.equal(buildVendorEnv(defaultSettings(), { direct: true }).LITFETCH_PUBLISHER_SIGNIN, undefined);
});

test("waitForUserCheck follows only the tab that shows the check", async () => {
  let now = 0;
  const wait = (frames) => {
    let i = 0;
    now = 0;
    return waitForUserCheck({ url: "https://pubs.rsc.org/x", timeoutMs: 20000, nowImpl: () => now,
      sleepImpl: async (ms) => { now += ms; }, listTargets: async () => frames[Math.min(i++, frames.length - 1)] });
  };
  const other = { targetId: "old", url: "https://pubs.rsc.org/old", title: "An older article" };
  const tab = (title) => ({ targetId: "t", url: "https://pubs.rsc.org/x", title });
  assert.equal(await wait([[other, tab("请稍候…")], [other, tab("pubs.rsc.org/x")], [other, tab("The article")]]), "t");
  assert.equal(await wait([[other, tab("Just a moment...")]]), "");
  assert.equal(await wait([[other, tab("Just a moment...")], [other]]), "");
  assert.equal(await wait([[tab("The article")]]), "passed");
});
