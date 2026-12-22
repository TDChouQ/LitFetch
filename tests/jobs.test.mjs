import test from "node:test";
import assert from "node:assert/strict";
import { createJobs } from "../lib/jobs.mjs";

const later = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));

test("a quick job returns its result; a slow one answers early and can be asked again", async () => {
  const jobs = createJobs();
  const quick = await jobs.wait(jobs.start(async () => "ok"), 5);
  assert.deepEqual([quick.state, quick.result], ["finished", "ok"]);
  const slow = jobs.start(async ({ onProgress }) => { onProgress({ completed: 1, total: 2 }); return later(150, "done"); });
  await jobs.wait(slow, 0.02);
  assert.equal(slow.state, "running");
  assert.equal(slow.progress.completed, 1);
  await jobs.wait(jobs.get(slow.id), 5);
  assert.equal(slow.result, "done");
  assert.equal(jobs.get("nope"), null);
});

test("cancelling the waiting call stops the job, and a failure is reported, not thrown", async () => {
  const jobs = createJobs();
  const c = new AbortController();
  const job = jobs.start(({ signal }) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("stopped")))));
  setTimeout(() => c.abort(), 20);
  await jobs.wait(job, 5, c.signal);
  assert.deepEqual([job.state, job.error], ["failed", "stopped"]);
});
