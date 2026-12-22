// Background jobs for the MCP server: AI clients often give one tool call only about a minute,
// so a long download answers early with a job id and keeps running until it is asked about again.
import crypto from "node:crypto";

export const DEFAULT_WAIT_SECONDS = 50;

export function createJobs({ keep = 20 } = {}) {
  const jobs = new Map();

  function start(run) {
    const controller = new AbortController();
    const job = {
      id: crypto.randomBytes(4).toString("hex"),
      state: "running",
      progress: null,
      result: null,
      error: "",
      cancel: () => controller.abort(new Error("cancelled")),
    };
    job.done = Promise.resolve()
      .then(() => run({ signal: controller.signal, onProgress: (p) => { job.progress = p; job.listener?.(p); } }))
      .then(
        (result) => { job.state = "finished"; job.result = result; },
        (err) => { job.state = "failed"; job.error = String(err?.message || err); }
      );
    jobs.set(job.id, job);
    for (const [id, old] of jobs) {
      if (jobs.size <= keep) break;
      if (old.state !== "running") jobs.delete(id);
    }
    return job;
  }

  /** Wait until the job ends or the time is up. Aborting `signal` while waiting cancels the job. */
  async function wait(job, seconds = DEFAULT_WAIT_SECONDS, signal = null) {
    let timer;
    const timeUp = new Promise((r) => { timer = setTimeout(r, Math.max(0, seconds) * 1000); });
    signal?.addEventListener("abort", job.cancel, { once: true });
    if (signal?.aborted) job.cancel();
    try {
      await Promise.race([job.done, timeUp]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", job.cancel);
    }
    return job;
  }

  return {
    start,
    wait,
    get: (id) => jobs.get(String(id || "")) || null,
    cancelAll: () => { for (const j of jobs.values()) if (j.state === "running") j.cancel(); },
  };
}
