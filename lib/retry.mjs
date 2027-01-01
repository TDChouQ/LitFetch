// Papers that could not be finished wait in <runtime>/retry-queue.json. `waits_for` says for what:
//   ""      a publisher check that got stuck (nothing to click): tried again quietly, a few times
//   "quota" the local hourly/daily limit, "login" an expired WebVPN sign-in: tried once that may be over
//   "check" a check only the user can pass: tried once its tab (`tab`) has left the verification page,
//           or by `litfetch resume`
// A small hidden worker process picks them up.
// The worker exits when the queue is empty; if it was killed (reboot, client closed), the next
// LitFetch command or MCP server start brings it back.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { withFileLock, writeJsonFile as writeJson } from "./files.mjs";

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

const VERSION = readJson(new URL("../package.json", import.meta.url), {}).version || "";
const doneFile = (dir) => path.join(dir, "background-done.json");
const publisherOf = (item) => (/^10\.\d{4,9}\//.test(String(item)) ? String(item).split("/")[0] : "");

export function readRetryQueue(runtimeDir, nowMs = Date.now()) {
  const items = readJson(queueFile(runtimeDir), {}).items;
  return (Array.isArray(items) ? items : []).filter((x) => x?.key && nowMs - x.added_at < KEEP_MS);
}

function changeQueue(runtimeDir, nowMs, change) {
  return withFileLock(queueFile(runtimeDir), () => {
    const before = readRetryQueue(runtimeDir, nowMs);
    const after = change(before);
    if (before.length || after.length) writeJson(queueFile(runtimeDir), { items: after });
    return after;
  });
}

export function enqueueRetry(runtimeDir, { item, outDir, includeSi = false, direct = false, reason = "", waitsFor = "", nextAt = 0, tab = "" }, nowMs = Date.now()) {
  const key = keyOf(item, outDir);
  const entry = {
    key, item, out_dir: outDir, include_si: includeSi, direct, reason,
    ...(tab ? { tab } : {}), waits_for: waitsFor, state: waitsFor === "check" ? "needs_user" : "waiting",
    attempts: 0, added_at: nowMs, next_at: waitsFor === "check" ? null : nextAt || nowMs + RETRY_DELAYS_MS[0],
  };
  changeQueue(runtimeDir, nowMs, (items) => {
    const old = items.find((x) => x.key === key && x.state === "waiting" && (x.waits_for || "") === waitsFor);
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

/** What these papers were waiting for (such as "login") has just happened: try them now. */
export function wakeRetries(runtimeDir, waitsFor, nowMs = Date.now()) {
  const ready = (x) => x.state === "waiting" && x.waits_for === waitsFor && x.next_at > nowMs;
  if (!readRetryQueue(runtimeDir, nowMs).some(ready)) return;
  changeQueue(runtimeDir, nowMs, (items) => items.map((x) => (ready(x) ? { ...x, next_at: nowMs } : x)));
}

/** Papers that arrived in the background during the last day or so, newest last. */
export function readBackgroundDone(runtimeDir, nowMs = Date.now()) {
  const list = readJson(doneFile(runtimeDir), {}).items;
  return (Array.isArray(list) ? list : []).filter((x) => nowMs - x.at < 2 * 24 * HOUR);
}

const isWatched = (x) => x.state === "needs_user" && Boolean(x.tab);

/** Start the hidden worker if something is waiting and none is running. One from an older version is replaced. */
export function ensureRetryWorker(runtimeDir, cliScript, nowMs = Date.now()) {
  if (!readRetryQueue(runtimeDir, nowMs).some((x) => x.state === "waiting" || isWatched(x))) return false;
  const worker = readJson(workerFile(runtimeDir), {});
  if (worker.version === VERSION && nowMs - (worker.seen_at || 0) < HEARTBEAT_STALE_MS) return false;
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
 * outcome: "done" | "not_now" (login, quota, busy: does not count) | "needs_user" | "failed"
 */
export function nextRetryState(entry, outcome, nowMs) {
  if (outcome === "done") return null;
  if (outcome === "not_now") return { ...entry, next_at: nowMs + 30 * MINUTE };
  if (outcome === "needs_user") return { ...entry, waits_for: "check", state: "needs_user", next_at: null };
  const attempts = entry.attempts + 1;
  if (attempts >= RETRY_DELAYS_MS.length) return { ...entry, attempts, state: "gave_up", next_at: null };
  return { ...entry, attempts, next_at: nowMs + RETRY_DELAYS_MS[attempts] };
}

/** tryOnce(entry) -> outcome, or { outcome, tab } with the tab of a new check. Runs until nothing is waiting or another worker has taken over. */
export async function runRetryWorker(runtimeDir, tryOnce, {
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  id = `${process.pid}-${now()}`,
  paceMs = 0,
  checkTab = async () => "gone", // -> "open" (still a verification page) | "passed" | "gone" | "unknown"
} = {}) {
  const beat = () => writeJson(workerFile(runtimeDir), { id, pid: process.pid, version: VERSION, seen_at: now() });
  beat();
  const timer = setInterval(() => {
    if (readJson(workerFile(runtimeDir), {}).id === id) beat();
  }, MINUTE);
  timer.unref();
  try {
    for (;;) {
      if (readJson(workerFile(runtimeDir), {}).id !== id) return "replaced";
      // The user may pass a check long after the batch has ended: then its publisher's papers can go on.
      for (const x of readRetryQueue(runtimeDir, now()).filter(isWatched)) {
        const seen = await checkTab(x.tab).catch(() => "unknown");
        if (seen === "passed") {
          changeQueue(runtimeDir, now(), (items) => items.map((y) => (y.state === "needs_user" && publisherOf(y.item) === publisherOf(x.item)
            ? { ...y, tab: "", waits_for: "", state: "waiting", attempts: 0, next_at: now() } : y)));
        } else if (seen === "gone") {
          changeQueue(runtimeDir, now(), (items) => items.map((y) => (y.key === x.key ? { ...y, tab: "" } : y)));
        }
      }
      const queue = readRetryQueue(runtimeDir, now());
      const waiting = queue.filter((x) => x.state === "waiting");
      if (!waiting.length && !queue.some(isWatched)) return "empty";
      if (!waiting.length) {
        await sleep(MINUTE / 2);
        continue;
      }
      waiting.sort((a, b) => a.next_at - b.next_at);
      const entry = waiting[0];
      if (entry.next_at > now()) {
        await sleep(Math.min(MINUTE / 2, entry.next_at - now()));
        continue;
      }
      const tried = await tryOnce(entry).catch(() => "failed");
      const outcome = tried?.outcome || tried;
      changeQueue(runtimeDir, now(), (items) =>
        items.flatMap((x) => {
          // Still no quota or login: that holds for every paper waiting for the same thing.
          const same = outcome === "not_now" && entry.waits_for && x.waits_for === entry.waits_for && x.state === "waiting";
          // A check stands in front of all papers of that publisher, and a refusal now means "not yet" for all.
          const shared = ["needs_user", "failed"].includes(outcome) && x.state === "waiting" && !x.waits_for
            && publisherOf(x.item) && publisherOf(x.item) === publisherOf(entry.item);
          if (x.key !== entry.key && shared && outcome === "failed") return { ...x, next_at: Math.max(x.next_at, now() + 30 * MINUTE) };
          if (x.key !== entry.key && !same && !shared) return x;
          const next = nextRetryState(x, outcome, now());
          return next ? { ...next, ...(x.key === entry.key && tried?.tab ? { tab: tried.tab } : {}) } : [];
        }));
      if (outcome === "done") {
        const list = [...readBackgroundDone(runtimeDir, now()), { item: entry.item, out_dir: entry.out_dir, at: now() }];
        writeJson(doneFile(runtimeDir), { items: list.slice(-100) });
      }
      if (paceMs) await sleep(paceMs);
    }
  } finally {
    clearInterval(timer);
    if (readJson(workerFile(runtimeDir), {}).id === id) fs.rmSync(workerFile(runtimeDir), { force: true });
  }
}
