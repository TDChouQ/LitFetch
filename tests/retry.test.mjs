import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildVendorEnv, defaultSettings, downloadLiterature, retryOutcome } from "../lib/core.mjs";
import { RETRY_DELAYS_MS, dequeueRetry, enqueueRetry, readRetryQueue, runRetryWorker } from "../lib/retry.mjs";
import { RELOAD_LOOP_REASON } from "../vendor/nature-downloader/scripts/lib/status-codes.mjs";

const BASE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".runtime-test", `retry-${process.pid}`);
test.after(() => fs.rmSync(BASE, { recursive: true, force: true }));
const HOUR = 3600_000;
const T0 = 1_800_000_000_000;
const stuck = (doi) => ({ doi, status: "publisher_blocked_waiting_user", reason: RELOAD_LOOP_REASON });

test("a stuck paper gives no notification and no user action, and is planned for later", async () => {
  const dir = path.join(BASE, "quiet");
  const outDir = path.join(dir, "out");
  const toasts = [];
  const logs = [];
  let started = 0;
  const run = (result) => downloadLiterature(["10.1039/stuck"], {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, desktop_notify: true },
    runtimeDir: dir, outDir, skipSchoolCheck: true, onLog: (m) => logs.push(m),
    sleepImpl: async () => {}, isProxyAliveImpl: async () => false, probeWebVpnImpl: async () => ({ logged_in: true }),
    notifyImpl: async (...a) => { toasts.push(a); }, startRetryWorkerImpl: () => { started++; },
    runJob: async () => [result],
  });
  const res = await run(stuck("10.1039/stuck"));
  assert.deepEqual(toasts, []);
  assert.deepEqual(res.user_actions, []);
  assert.doesNotMatch(logs.join("\n"), /需要你操作/);
  assert.match(res.auto_retry[0].message, /不用操作/);
  assert.equal(started, 1);
  assert.equal(readRetryQueue(dir).length, 1);
  await run({ doi: "10.1039/stuck", status: "downloaded" });
  assert.equal(readRetryQueue(dir).length, 0);
});

test("the worker waits longer each time, does not count 'not now', and stops after the last try", async () => {
  const dir = path.join(BASE, "worker");
  let clock = T0;
  const opts = { now: () => clock, sleep: async (ms) => { clock += ms; }, id: "w1" };
  enqueueRetry(dir, { item: "10.1039/a", outDir: dir }, T0);
  const tried = [];
  const outcomes = ["not_now", "failed", "failed", "failed", "failed"];
  assert.equal(await runRetryWorker(dir, async () => { tried.push((clock - T0) / HOUR); return outcomes.shift(); }, opts), "empty");
  assert.deepEqual(tried.map((h) => Math.round(h * 10) / 10), [1, 1.5, 4.5, 12.5, 36.5]);
  const [left] = readRetryQueue(dir, clock);
  assert.deepEqual([left.state, left.attempts], ["gave_up", RETRY_DELAYS_MS.length]);
  assert.equal(fs.existsSync(path.join(dir, "retry-worker.json")), false);
});

test("a retry that works empties the queue; asking again keeps the planned time", async () => {
  const dir = path.join(BASE, "done");
  let clock = T0;
  enqueueRetry(dir, { item: "10.1039/a", outDir: dir }, T0);
  const again = enqueueRetry(dir, { item: "10.1039/A", outDir: dir, includeSi: true }, T0 + HOUR / 2);
  assert.deepEqual([again.next_at, again.include_si], [T0 + HOUR, true]);
  let calls = 0;
  await runRetryWorker(dir, async () => { calls++; return "done"; }, { now: () => clock, sleep: async (ms) => { clock += ms; } });
  assert.deepEqual([calls, readRetryQueue(dir, clock).length], [1, 0]);
  enqueueRetry(dir, { item: "b", outDir: dir }, clock);
  dequeueRetry(dir, "B", dir, clock);
  assert.equal(readRetryQueue(dir, clock).length, 0);
});

test("a second worker takes over instead of running beside the first", async () => {
  const dir = path.join(BASE, "two");
  enqueueRetry(dir, { item: "a", outDir: dir }, T0);
  const first = runRetryWorker(dir, async () => "failed", {
    now: () => T0, id: "first",
    sleep: async () => { fs.writeFileSync(path.join(dir, "retry-worker.json"), JSON.stringify({ id: "second", seen_at: T0 })); },
  });
  assert.equal(await first, "replaced");
});

test("outcome of a background try, and background runs are marked for the downloader", () => {
  const of = (r) => retryOutcome({ results: [r] });
  assert.equal(of({ status: "downloaded" }), "done");
  assert.equal(of({ status: "library_no_permission" }), "done");
  assert.equal(of({ status: "carsi_waiting_user" }), "not_now");
  assert.equal(of({ status: "rate_limited_local" }), "not_now");
  assert.equal(of(stuck("x")), "failed");
  assert.equal(of({ status: "already_downloaded", si: stuck("x") }), "failed");
  assert.equal(buildVendorEnv(defaultSettings(), { background: true }).LITFETCH_BACKGROUND, "1");
  assert.equal("LITFETCH_BACKGROUND" in buildVendorEnv(defaultSettings()), false);
});
