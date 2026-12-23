// Papers whose publisher check got stuck (nothing to click) are tried again later, quietly:
// they wait in <runtime>/retry-queue.json and a small hidden worker process picks them up.
// The worker exits when the queue is empty; if it was killed (reboot, client closed), the next
// LitFetch command or MCP server start brings it back.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// Far apart on purpose: quick repeats make publishers block for longer.
export const RETRY_DELAYS_MS = [1 * HOUR, 3 * HOUR, 8 * HOUR, 24 * HOUR];
const KEEP_MS = 7 * 24 * HOUR;
const HEARTBEAT_STALE_MS = 3 * MINUTE;

const queueFile = (dir) => path.join(dir, "retry-queue.json");
const workerFile = (dir) => path.join(dir, "retry-worker.json");
const keyOf = (item, outDir) => `${path.resolve(outDir).toLowerCase()}|${String(item).trim().toLowerCase()}`;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

export function readRetryQueue(runtimeDir, nowMs = Date.now()) {
  const items = readJson(queueFile(runtimeDir), {}).items;
  return (Array.isArray(items) ? items : []).filter((x) => x?.key && nowMs - x.added_at < KEEP_MS);
}

function changeQueue(runtimeDir, nowMs, change) {
  const before = readRetryQueue(runtimeDir, nowMs);
  const after = change(before);
  if (before.length || after.length) writeJson(queueFile(runtimeDir), { items: after });
  return after;
}

export function enqueueRetry(runtimeDir, { item, outDir, includeSi = false, direct = false, reason = "" }, nowMs = Date.now()) {
  const key = keyOf(item, outDir);
  const entry = {
    key, item, out_dir: outDir, include_si: includeSi, direct, reason,
    state: "waiting", attempts: 0, added_at: nowMs, next_at: nowMs + RETRY_DELAYS_MS[0],
  };
  changeQueue(runtimeDir, nowMs, (items) => {
    const old = items.find((x) => x.key === key && x.state === "waiting");
    // Asking again must not push an already planned retry further away.
    if (old) return items.map((x) => (x === old ? { ...old, include_si: old.include_si || includeSi } : x));
    return [...items.filter((x) => x.key !== key), entry];
  });
  return readRetryQueue(runtimeDir, nowMs).find((x) => x.key === key);
}

export function dequeueRetry(runtimeDir, item, outDir, nowMs = Date.now()) {
  const key = keyOf(item, outDir);
  if (readRetryQueue(runtimeDir, nowMs).some((x) => x.key === key)) {
    changeQueue(runtimeDir, nowMs, (items) => items.filter((x) => x.key !== key));
  }
}

/** Start the hidden worker if something is waiting and none is running. */
export function ensureRetryWorker(runtimeDir, cliScript, nowMs = Date.now()) {
  if (!readRetryQueue(runtimeDir, nowMs).some((x) => x.state === "waiting")) return false;
  if (nowMs - (readJson(workerFile(runtimeDir), {}).seen_at || 0) < HEARTBEAT_STALE_MS) return false;
  try {
    const child = spawn(process.execPath, [cliScript, "retry-worker"], {
      cwd: path.dirname(cliScript),
      env: { ...process.env, LITFETCH_RUNTIME_DIR: runtimeDir },
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * What to do with an entry after one background try.
 * outcome: "done" | "not_now" (login, quota, busy: does not count) | "failed"
 */
export function nextRetryState(entry, outcome, nowMs) {
  if (outcome === "done") return null;
  if (outcome === "not_now") return { ...entry, next_at: nowMs + 30 * MINUTE };
  const attempts = entry.attempts + 1;
  if (attempts >= RETRY_DELAYS_MS.length) return { ...entry, attempts, state: "gave_up", next_at: null };
  return { ...entry, attempts, next_at: nowMs + RETRY_DELAYS_MS[attempts] };
}

/** tryOnce(entry) -> outcome. Runs until nothing is waiting or another worker has taken over. */
export async function runRetryWorker(runtimeDir, tryOnce, {
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  id = `${process.pid}-${now()}`,
} = {}) {
  const beat = () => writeJson(workerFile(runtimeDir), { id, pid: process.pid, seen_at: now() });
  beat();
  const timer = setInterval(() => {
    if (readJson(workerFile(runtimeDir), {}).id === id) beat();
  }, MINUTE);
  timer.unref();
  try {
    for (;;) {
      if (readJson(workerFile(runtimeDir), {}).id !== id) return "replaced";
      const waiting = readRetryQueue(runtimeDir, now()).filter((x) => x.state === "waiting");
      if (!waiting.length) return "empty";
      waiting.sort((a, b) => a.next_at - b.next_at);
      const entry = waiting[0];
      if (entry.next_at > now()) {
        await sleep(Math.min(MINUTE, entry.next_at - now()));
        continue;
      }
      const outcome = await tryOnce(entry).catch(() => "failed");
      changeQueue(runtimeDir, now(), (items) =>
        items.flatMap((x) => (x.key === entry.key ? nextRetryState(x, outcome, now()) || [] : x)));
    }
  } finally {
    clearInterval(timer);
    if (readJson(workerFile(runtimeDir), {}).id === id) fs.rmSync(workerFile(runtimeDir), { force: true });
  }
}
