import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CHROME_PORT,
  DEFAULT_PROXY_PORT,
  LITFETCH_ROOT,
  RUNTIME_DIR,
  isChromePortAlive,
  isPidAlive,
  isProxyPortAlive,
  readPids,
  readProxyToken,
  startBrowser,
  startProxyProcess,
  stopManagedProcesses,
} from "./browser.mjs";
import {
  DEFAULT_WEBVPN_BASE,
  DEFAULT_WEBVPN_IV,
  DEFAULT_WEBVPN_KEY,
  isWebVpnUrl,
  isSchoolLoginUrl,
  isWebVpnConfigured,
  decode as decodeWebVpn,
  useWebVpnSettings,
} from "./webvpn.mjs";
import { notifyUser } from "./notify.mjs";
import { writeJsonFile } from "./files.mjs";
import { evalJs } from "../vendor/nature-downloader/scripts/lib/cdp-utils.mjs";
import { classifyWall, isCheckTitle, wallSignalsExpr } from "../vendor/nature-downloader/scripts/lib/status-codes.mjs";
import { directPublisherById, directPublisherFor, waitForUserCheck } from "./direct-publishers.mjs";
import { onSchoolNetwork } from "./school-network.mjs";
import { dequeueRetry, enqueueRetry, ensureRetryWorker, readBackgroundDone, readRetryQueue, wakeRetries, runRetryWorker } from "./retry.mjs";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const CONFIG_DIR = path.join(LITFETCH_ROOT, "config");
export const SETTINGS_FILE = path.join(CONFIG_DIR, "settings.json");
export const SCHOOL_FILE = path.join(CONFIG_DIR, "school.json");
export const CREDENTIALS_FILE = path.join(CONFIG_DIR, "credentials.json");
export const DOWNLOADS_DIR = path.join(LITFETCH_ROOT, "downloads");
export const VENDOR_DIR = path.join(LITFETCH_ROOT, "vendor", "nature-downloader");
export const VENDOR_BATCH_SCRIPT = path.join(VENDOR_DIR, "scripts", "batch_download.mjs");
export const VENDOR_SCHOOL_SCRIPT = path.join(VENDOR_DIR, "scripts", "configure_school.py");
export const VENDOR_CREDS_SCRIPT = path.join(VENDOR_DIR, "scripts", "configure_credentials.py");

// S4 / G12 hard safety limits
export const MIN_PACE_SECONDS = 3;
const SAME_PUBLISHER_PACE_MS = 15_000;
// ScienceDirect (10.1016) stopped giving PDFs after 17 papers in 6 minutes; 11 in 4 minutes and 15 in 16 went fine.
export const PUBLISHER_BURST = { "10.1016": { name: "ScienceDirect", max: 8, windowMs: 10 * 60_000 } };
export const MAX_BATCH_LIMIT = 50;
export const DEFAULT_INSTITUTIONAL_PER_HOUR = 60;
export const DEFAULT_INSTITUTIONAL_PER_DAY = 400;
export const LOCK_STALE_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_PAPER_TIMEOUT_MS = 4 * 60 * 1000;
const LOCK_WAIT_MS = 20 * 60 * 1000;
// Two papers in a row whose PDF link gives a web page: the publisher has stopped handing out PDFs for a while.
const REFUSALS_BEFORE_PAUSE = 2;

export function defaultSettings() {
  return {
    school: "",
    school_names: [],
    access_mode: "direct",
    direct_publishers: ["rsc"],
    use_school_network: true,
    webvpn: {
      base: DEFAULT_WEBVPN_BASE,
      login_url: `${DEFAULT_WEBVPN_BASE}/login`,
      key: DEFAULT_WEBVPN_KEY,
      iv: DEFAULT_WEBVPN_IV,
      login_hosts: [],
    },
    download_dir: DOWNLOADS_DIR,
    default_si: false,
    max_batch: 30,
    pace_seconds: 5,
    institutional_per_hour: DEFAULT_INSTITUTIONAL_PER_HOUR,
    institutional_per_day: DEFAULT_INSTITUTIONAL_PER_DAY,
    prefer_published_version: true,
    desktop_notify: true,
    auto_retry: true,
    chrome_path: "",
    chrome_port: DEFAULT_CHROME_PORT,
    proxy_port: DEFAULT_PROXY_PORT,
  };
}

function lineColFromPosition(text, pos) {
  if (!Number.isInteger(pos) || pos < 0) return null;
  const before = text.slice(0, pos);
  const lines = before.split("\n");
  return { line: lines.length, col: lines[lines.length - 1].length + 1 };
}

export function loadSettings(settingsFile = SETTINGS_FILE) {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  const defaults = defaultSettings();
  if (!fs.existsSync(settingsFile)) {
    fs.writeFileSync(settingsFile, `${JSON.stringify(defaults, null, 2)}\n`, "utf8");
    return defaults;
  }
  const text = fs.readFileSync(settingsFile, "utf8");
  let raw;
  try {
    raw = JSON.parse(text) || {};
  } catch (err) {
    // Review #8: helpful JSON parse error with file path and line number.
    const posMatch = /position\s+(\d+)/i.exec(err?.message || "");
    const lineMatch = /line\s+(\d+)/i.exec(err?.message || "");
    let loc = "";
    if (lineMatch) {
      loc = ` 第 ${lineMatch[1]} 行`;
    } else if (posMatch) {
      const lc = lineColFromPosition(text, Number(posMatch[1]));
      if (lc) loc = ` 第 ${lc.line} 行第 ${lc.col} 列`;
    }
    throw new Error(
      `配置文件 JSON 格式错误：${settingsFile}${loc}（提示：Windows 路径反斜杠需写成 \\\\）。详情：${err?.message || err}`
    );
  }
  const merged = {
    ...defaults,
    ...raw,
    webvpn: {
      ...defaults.webvpn,
      ...(raw.webvpn || {}),
    },
  };
  // Review #8: resolve relative download_dir against LITFETCH_ROOT.
  if (merged.download_dir) {
    merged.download_dir = path.isAbsolute(merged.download_dir)
      ? merged.download_dir
      : path.resolve(LITFETCH_ROOT, merged.download_dir);
  } else {
    merged.download_dir = DOWNLOADS_DIR;
  }
  return merged;
}

export function saveSettings(next) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

/**
 * S4: Enforce hard lower/upper bounds on pace_seconds (>= 3) and max_batch (<= 50),
 * plus institutional hourly/daily defaults. Logs a warning when config is clamped.
 */
export function clampRateSettings(settings = {}, onLog = null) {
  const rawPace = settings.pace_seconds ?? 5;
  let paceSeconds = Number(rawPace);
  if (!Number.isFinite(paceSeconds) || paceSeconds < MIN_PACE_SECONDS) {
    if (onLog) {
      onLog(`[限速边界] pace_seconds 配置值 (${rawPace}) 低于硬下限 ${MIN_PACE_SECONDS} 秒，已按 ${MIN_PACE_SECONDS} 秒执行`);
    }
    paceSeconds = MIN_PACE_SECONDS;
  }

  const rawMaxBatch = settings.max_batch ?? 30;
  let maxBatch = Number(rawMaxBatch);
  if (!Number.isFinite(maxBatch) || maxBatch < 1) {
    if (onLog) {
      onLog(`[限速边界] max_batch 配置值 (${rawMaxBatch}) 无效，已按默认值 30 执行`);
    }
    maxBatch = 30;
  } else if (maxBatch > MAX_BATCH_LIMIT) {
    if (onLog) {
      onLog(`[限速边界] max_batch 配置值 (${rawMaxBatch}) 超过硬上限 ${MAX_BATCH_LIMIT}，已按 ${MAX_BATCH_LIMIT} 执行`);
    }
    maxBatch = MAX_BATCH_LIMIT;
  } else {
    maxBatch = Math.floor(maxBatch);
  }

  const rawPerHour = settings.institutional_per_hour ?? DEFAULT_INSTITUTIONAL_PER_HOUR;
  let institutionalPerHour = Number(rawPerHour);
  if (!Number.isFinite(institutionalPerHour) || institutionalPerHour < 1) {
    institutionalPerHour = DEFAULT_INSTITUTIONAL_PER_HOUR;
  } else {
    institutionalPerHour = Math.floor(institutionalPerHour);
  }

  const rawPerDay = settings.institutional_per_day ?? DEFAULT_INSTITUTIONAL_PER_DAY;
  let institutionalPerDay = Number(rawPerDay);
  if (!Number.isFinite(institutionalPerDay) || institutionalPerDay < 1) {
    institutionalPerDay = DEFAULT_INSTITUTIONAL_PER_DAY;
  } else {
    institutionalPerDay = Math.floor(institutionalPerDay);
  }

  return { paceSeconds, maxBatch, institutionalPerHour, institutionalPerDay };
}

function resolveRuntimeDir(explicitDir = "") {
  if (explicitDir) return path.resolve(explicitDir);
  if (process.env.LITFETCH_RUNTIME_DIR) return path.resolve(process.env.LITFETCH_RUNTIME_DIR);
  return RUNTIME_DIR;
}

/**
 * S4: Cross-process download mutex (<RUNTIME_DIR>/download.lock) with stale detection
 * (dead PID or older than 2 hours). Rejects concurrent runs immediately.
 */
export function acquireDownloadLock({
  runtimeDir = "",
  total = 0,
  nowImpl = () => Date.now(),
  isPidAliveImpl = isPidAlive,
  pid = process.pid,
} = {}) {
  const rtDir = resolveRuntimeDir(runtimeDir);
  fs.mkdirSync(rtDir, { recursive: true });
  const lockPath = path.join(rtDir, "download.lock");

  const makePayload = (current = 1) => {
    const nowMs = nowImpl();
    return {
      pid,
      started_at: new Date(nowMs).toISOString(),
      started_ms: nowMs,
      current,
      total,
      updated_at: new Date(nowMs).toISOString(),
    };
  };

  const tryCreate = () => {
    const payload = makePayload(1);
    fs.writeFileSync(lockPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    return payload;
  };

  let lockData;
  try {
    lockData = tryCreate();
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    let existing = null;
    try {
      existing = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    } catch {
      existing = null;
    }
    const nowMs = nowImpl();
    // Another process may have created the file a moment ago and not filled it in yet.
    const justCreated = !existing && Date.now() - (fs.statSync(lockPath, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 10_000;
    if (justCreated) throw Object.assign(new Error("已有下载在进行，请等待当前任务完成后再试"), { code: "DOWNLOAD_LOCKED", lock: null });
    const existingPid = existing?.pid;
    const startedMs = Number(existing?.started_ms ?? Date.parse(existing?.started_at || ""));
    const updatedMs = Date.parse(existing?.updated_at || "");
    const lastSeenMs = Math.max(startedMs, Number.isFinite(updatedMs) ? updatedMs : -Infinity);
    const expiredByAge = !Number.isFinite(lastSeenMs) || nowMs - lastSeenMs > LOCK_STALE_MS;
    const deadPid = !Number.isInteger(existingPid) || existingPid <= 0 || !isPidAliveImpl(existingPid);

    if (!existing || expiredByAge || deadPid) {
      fs.rmSync(lockPath, { force: true });
      lockData = tryCreate();
    } else {
      const cur = existing.current || 1;
      const tot = existing.total || "?";
      throw Object.assign(
        new Error(`已有下载在进行（第 ${cur}/${tot} 篇），请等待当前任务完成后再试`),
        { code: "DOWNLOAD_LOCKED", lock: existing }
      );
    }
  }

  let released = false;
  return {
    lockPath,
    update(current, nextTotal = total) {
      if (released) return;
      try {
        const curFile = fs.existsSync(lockPath) ? JSON.parse(fs.readFileSync(lockPath, "utf8")) : null;
        if (curFile && curFile.pid !== pid) return;
        const updated = {
          ...lockData,
          current,
          total: nextTotal,
          updated_at: new Date(nowImpl()).toISOString(),
        };
        const tmp = `${lockPath}.tmp-${pid}`;
        fs.writeFileSync(tmp, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
        fs.renameSync(tmp, lockPath);
        lockData = updated;
      } catch {}
    },
    release() {
      if (released) return;
      released = true;
      try {
        if (!fs.existsSync(lockPath)) return;
        const curFile = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        if (curFile?.pid === pid) {
          fs.unlinkSync(lockPath);
        }
      } catch {}
    },
  };
}

function formatLocalDateTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function readUsageEvents(runtimeDir = "", nowMs = Date.now()) {
  const usagePath = path.join(resolveRuntimeDir(runtimeDir), "usage.json");
  if (!fs.existsSync(usagePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(usagePath, "utf8"));
    const list = Array.isArray(raw?.events) ? raw.events : (Array.isArray(raw) ? raw : []);
    return list
      .map((t) => Number(t))
      .filter((t) => Number.isFinite(t) && t <= nowMs + 60_000 && nowMs - t < 86400_000);
  } catch {
    return [];
  }
}

export function checkUsageQuota(events = [], nowMs = Date.now(), {
  perHour = DEFAULT_INSTITUTIONAL_PER_HOUR,
  perDay = DEFAULT_INSTITUTIONAL_PER_DAY,
} = {}) {
  const hourEvents = events.filter((t) => nowMs - t >= 0 && nowMs - t < 3600_000);
  const dayEvents = events.filter((t) => nowMs - t >= 0 && nowMs - t < 86400_000);

  if (hourEvents.length >= perHour) {
    const retryAtMs = Math.min(...hourEvents) + 3600_000;
    const retryAt = formatLocalDateTime(retryAtMs);
    const waitMin = Math.max(1, Math.ceil((retryAtMs - nowMs) / 60_000));
    return {
      allowed: false,
      limit: "hour",
      count: hourEvents.length,
      max: perHour,
      retryAtMs,
      retryAt,
      reason: `已达本地机构路线每小时上限（${hourEvents.length}/${perHour} 篇），请于 ${retryAt}（约 ${waitMin} 分钟后）再试`,
    };
  }
  if (dayEvents.length >= perDay) {
    const retryAtMs = Math.min(...dayEvents) + 86400_000;
    const retryAt = formatLocalDateTime(retryAtMs);
    const waitMin = Math.max(1, Math.ceil((retryAtMs - nowMs) / 60_000));
    return {
      allowed: false,
      limit: "day",
      count: dayEvents.length,
      max: perDay,
      retryAtMs,
      retryAt,
      reason: `已达本地机构路线每日上限（${dayEvents.length}/${perDay} 篇），请于 ${retryAt}（约 ${waitMin} 分钟后）再试`,
    };
  }
  return {
    allowed: true,
    hourCount: hourEvents.length,
    dayCount: dayEvents.length,
    perHour,
    perDay,
  };
}

function readPublisherEvents(runtimeDir, nowMs) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(resolveRuntimeDir(runtimeDir), "usage.json"), "utf8")).publishers || {};
    return Object.fromEntries(Object.entries(raw).map(([k, list]) => [k, list.filter((t) => t <= nowMs && nowMs - t < 3600_000)]));
  } catch {
    return {};
  }
}

/** How long this publisher still has to be left alone (0 = go ahead). Counted across batches and processes. */
export function publisherRestMs(runtimeDir, prefix, nowMs = Date.now()) {
  const limit = PUBLISHER_BURST[prefix];
  if (!limit) return 0;
  const recent = (readPublisherEvents(runtimeDir, nowMs)[prefix] || []).filter((t) => nowMs - t < limit.windowMs).sort((a, b) => a - b);
  return recent.length < limit.max ? 0 : recent[recent.length - limit.max] + limit.windowMs - nowMs;
}

export function recordUsageEvent(runtimeDir = "", nowMs = Date.now(), prefix = "") {
  const rtDir = resolveRuntimeDir(runtimeDir);
  fs.mkdirSync(rtDir, { recursive: true });
  const usagePath = path.join(rtDir, "usage.json");
  const events = readUsageEvents(rtDir, nowMs);
  events.push(nowMs);
  const publishers = readPublisherEvents(rtDir, nowMs);
  if (PUBLISHER_BURST[prefix]) publishers[prefix] = [...(publishers[prefix] || []), nowMs];
  const payload = {
    version: 1,
    publishers,
    updated_at: new Date(nowMs).toISOString(),
    events,
  };
  writeJsonFile(usagePath, payload);
  return events;
}

export function findPython() {
  const venvCandidates = [
    path.join(LITFETCH_ROOT, ".venv", "Scripts", "python.exe"),
    path.join(LITFETCH_ROOT, ".venv", "bin", "python"),
  ];
  for (const candidate of venvCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  for (const cmd of ["python", "python3"]) {
    const check = spawnSync(cmd, ["--version"], { encoding: "utf8", windowsHide: true });
    if (check.status === 0) return cmd;
  }
  throw new Error("未找到可用的 Python 3 解释器");
}

export function buildVendorEnv(
  settings = loadSettings(),
  { direct = false, unpaywallEmail = "", runtimeDir = "", institutionalBlock = null, background = false, publisherSignIn = false, schoolNetwork = false } = {}
) {
  const mode = direct ? "direct" : (settings.access_mode || "webvpn");
  const rtDir = resolveRuntimeDir(runtimeDir);
  const proxyToken = readProxyToken();
  const env = {
    ...process.env,
    LITFETCH_CORE: "1",
    LIT_DL_CONFIG_DIR: CONFIG_DIR,
    LITFETCH_ACCESS_MODE: mode,
    LITFETCH_WEBVPN_BASE: settings.webvpn?.base || DEFAULT_WEBVPN_BASE,
    LITFETCH_WEBVPN_KEY: settings.webvpn?.key || DEFAULT_WEBVPN_KEY,
    LITFETCH_WEBVPN_IV: settings.webvpn?.iv || DEFAULT_WEBVPN_IV,
    LITFETCH_LOGIN_HOSTS: (settings.webvpn?.login_hosts || []).join(","),
    LITFETCH_SCHOOL_NAMES: (settings.school_names || []).join("|"),
    LITFETCH_RUNTIME_DIR: rtDir,
    LITFETCH_PREFER_PUBLISHED_VERSION: settings.prefer_published_version === false ? "0" : "1",
    PYTHONUTF8: "1",
  };
  if (proxyToken) {
    env.LITFETCH_PROXY_TOKEN = proxyToken;
  }
  if (unpaywallEmail) {
    env.UNPAYWALL_EMAIL = unpaywallEmail;
  }
  if (publisherSignIn) env.LITFETCH_PUBLISHER_SIGNIN = "1";
  else delete env.LITFETCH_PUBLISHER_SIGNIN;
  if (schoolNetwork) env.LITFETCH_SCHOOL_NETWORK = "1";
  else delete env.LITFETCH_SCHOOL_NETWORK;
  if (background) env.LITFETCH_BACKGROUND = "1";
  else delete env.LITFETCH_BACKGROUND;
  if (institutionalBlock?.status) {
    env.LITFETCH_INSTITUTIONAL_BLOCKED_STATUS = institutionalBlock.status;
    env.LITFETCH_INSTITUTIONAL_BLOCKED_REASON = institutionalBlock.reason || "";
  } else {
    delete env.LITFETCH_INSTITUTIONAL_BLOCKED_STATUS;
    delete env.LITFETCH_INSTITUTIONAL_BLOCKED_REASON;
  }
  return env;
}

/** `litfetch school <url>`: point LitFetch at a school's WebVPN. */
export function applySchoolUrl(settings, rawUrl) {
  let url;
  try {
    url = new URL(/^https?:/i.test(rawUrl || "") ? rawUrl : `https://${rawUrl || ""}`);
  } catch {
    throw new Error("用法：litfetch school <学校 WebVPN 网址>，例如 https://webvpn.example.edu/login");
  }
  if (!url.hostname.includes(".") || !isWebVpnConfigured(url.origin)) {
    throw new Error("请填写你学校真实的 WebVPN 网址");
  }
  return {
    ...settings,
    school: url.hostname,
    access_mode: "webvpn",
    webvpn: { ...settings.webvpn, base: url.origin, login_url: `${url.origin}/login`, login_hosts: [] },
  };
}

export function runSchoolCommand(rawUrl) {
  const next = saveSettings(applySchoolUrl(loadSettings(), rawUrl));
  ensureSchoolConfig(next, { force: true });
  return `已设置学校 WebVPN：${next.webvpn.base}。接着运行 litfetch login 登录。`;
}

export function ensureSchoolConfig(settings = loadSettings(), { force = false } = {}) {
  if (!isWebVpnConfigured(settings.webvpn?.base)) {
    return { created: false, path: "" };
  }
  if (!force && fs.existsSync(SCHOOL_FILE)) {
    return { created: false, path: SCHOOL_FILE };
  }
  const python = findPython();
  const loginUrl = settings.webvpn?.login_url || `${DEFAULT_WEBVPN_BASE}/login`;
  const res = spawnSync(python, [VENDOR_SCHOOL_SCRIPT, "url", loginUrl], {
    env: buildVendorEnv(settings),
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`初始化 school.json 失败：${(res.stderr || res.stdout || "").trim()}`);
  }
  return { created: true, path: SCHOOL_FILE, output: (res.stdout || "").trim() };
}

export function maskSecret(value) {
  const s = String(value ?? "");
  if (!s) return "";
  if (s.length <= 4) return "*".repeat(s.length);
  return "*".repeat(s.length - 4) + s.slice(-4);
}

export function readMaskedCredentials() {
  if (!fs.existsSync(CREDENTIALS_FILE)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, "utf8")) || {};
    const masked = {};
    for (const [provider, values] of Object.entries(raw)) {
      if (!values || typeof values !== "object") continue;
      masked[provider] = {};
      for (const [k, v] of Object.entries(values)) {
        masked[provider][k] = k === "fulltext_endpoint" ? String(v) : maskSecret(v);
      }
    }
    return masked;
  } catch {
    return {};
  }
}

function safeDecodeUri(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function cleanDoiString(rawDoi) {
  let d = safeDecodeUri(String(rawDoi || "").trim());
  // Strip query string (?utm=...)
  d = d.replace(/\?.*$/, "");
  // Strip trailing sentence punctuation
  d = d.replace(/[.,;]+$/, "");
  // Strip trailing ')' only when unmatched (preserves balanced SICI/Elsevier DOIs like (00)00432-8)
  while (d.endsWith(")")) {
    const opens = (d.match(/\(/g) || []).length;
    const closes = (d.match(/\)/g) || []).length;
    if (closes > opens) {
      d = d.slice(0, -1).replace(/[.,;]+$/, "");
    } else {
      break;
    }
  }
  return d.replace(/[.,;]+$/, "").toLowerCase();
}

/** Article addresses that name the paper without spelling out its DOI. */
function doiFromArticleUrl(host, pathname) {
  const on = (domain) => host === domain || host.endsWith(`.${domain}`);
  let m;
  if (on("nature.com") && (m = pathname.match(/^\/articles\/([a-z0-9.-]+?)(?:\.pdf)?\/?$/i))) return { kind: "doi", value: `10.1038/${m[1].toLowerCase()}` };
  if (on("rsc.org") && (m = pathname.match(/\/articlelanding\/(?:\d{4}\/)?[a-z]{2}\/([a-z0-9]+)/i) || pathname.match(/\/article(?:pdf|html)\/\d{4}\/[a-z]{2}\/([a-z0-9]+)/i))) {
    return { kind: "doi", value: `10.1039/${m[1].toLowerCase()}` };
  }
  if ((on("sciencedirect.com") || on("elsevier.com")) && (m = pathname.match(/\/pii\/(S[0-9X]{16})/i))) return { kind: "pii", value: m[1].toUpperCase() };
  return null;
}

/** Elsevier article number -> DOI, asked from Crossref. */
export async function doiForPii(pii, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`https://api.crossref.org/works?filter=alternative-id:${encodeURIComponent(pii)}&select=DOI,alternative-id&rows=2`, {
    headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) return "";
  const items = (await res.json())?.message?.items || [];
  const hit = items.find((x) => (x["alternative-id"] || []).includes(pii));
  return String(hit?.DOI || "").toLowerCase();
}

export function parseItemEntry(raw) {
  let text = String(raw || "").trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
  }
  if (!text) return null;

  // G17: strip optional doi: / DOI: prefix
  const withoutDoiPrefix = text.replace(/^doi:\s*/i, "");

  // 1. https://doi.org/... or http://dx.doi.org/... (including %2F encoded DOIs & query params)
  const doiUrlMatch = withoutDoiPrefix.match(/^https?:\/\/(?:dx\.)?doi\.org\/(.+)$/i);
  if (doiUrlMatch) {
    const decoded = safeDecodeUri(doiUrlMatch[1].replace(/\?.*$/, ""));
    if (/^10\.\d{4,9}\/[^\s]+$/i.test(decoded)) {
      return { kind: "doi", value: cleanDoiString(decoded), raw: text };
    }
  }

  // 2. Publisher article URLs carrying a DOI in the path (e.g. pubs.acs.org/doi/10.1021/...,
  //    onlinelibrary.wiley.com/doi/full/10.1002/..., link.springer.com/article/10.1007/...)
  if (/^https?:\/\//i.test(withoutDoiPrefix)) {
    try {
      const u = new URL(withoutDoiPrefix);
      const decodedPath = safeDecodeUri(u.pathname);
      const pubDoiMatch =
        decodedPath.match(/(?:\/doi\/(?:(?:abs|full|pdf|pdfdirect|epdf|book)\/)?|\/article\/|\/abstract\/)(10\.\d{4,9}\/[^\s?#]+)/i) ||
        decodedPath.match(/\/(10\.\d{4,9}\/[^\s?#]+)/i);
      if (pubDoiMatch && pubDoiMatch[1]) {
        // Strip common trailing view suffixes like /pdf or /full when attached after DOI?
        // Only strip known IOP/Springer trailing /pdf or /meta segments if not part of suffix.
        const extracted = pubDoiMatch[1].replace(/\/(?:pdf|meta|full|epdf)$/i, "");
        if (/^10\.\d{4,9}\/[^\s]+$/i.test(extracted)) {
          return { kind: "doi", value: cleanDoiString(extracted), raw: text };
        }
      }
      const own = doiFromArticleUrl(u.hostname.toLowerCase(), decodedPath);
      if (own) return { ...own, raw: text };
      return { kind: "url", value: withoutDoiPrefix, raw: text };
    } catch {
      // Fall through to bare DOI / title matching
    }
  }

  // 3. Bare DOI (with or without doi: prefix)
  const bareCandidate = safeDecodeUri(withoutDoiPrefix.replace(/\?.*$/, ""));
  const bareDoiMatch = bareCandidate.match(/^(10\.\d{4,9}\/[^\s]+)$/i);
  if (bareDoiMatch) {
    return { kind: "doi", value: cleanDoiString(bareDoiMatch[1]), raw: text };
  }

  return { kind: "title", value: text, raw: text };
}

export function normalizeItems(items = []) {
  const parsed = [];
  for (const item of items) {
    const p = parseItemEntry(item);
    if (p) parsed.push(p);
  }
  return parsed;
}

const PDF_OR_NATIVE_SUCCESS_STATUSES = new Set([
  "downloaded",
  "downloaded_with_si",
  "open_access_downloaded",
  "native_fulltext_downloaded",
  "already_downloaded",
]);

const SUCCESS_STATUSES = new Set([
  ...PDF_OR_NATIVE_SUCCESS_STATUSES,
  "full_text_html_available",
]);

export function isSuccessStatus(status) {
  return SUCCESS_STATUSES.has(status);
}

export function isPdfOrNativeSuccess(status) {
  return PDF_OR_NATIVE_SUCCESS_STATUSES.has(status);
}

export function expectedPdfPath(outDir, doi) {
  const safe = String(doi || "").trim().toLowerCase().replace(/[\\/:*?"<>|]+/g, "_");
  return path.join(path.resolve(outDir), "PDFs", `${safe}.pdf`);
}

/**
 * Papers of one publisher one after the other (results keep the order asked for). A passed check only
 * lasts a while, so spreading a publisher over the whole batch means clicking again and again.
 */
export function groupByPublisher(jobs) {
  const groups = new Map();
  for (const job of jobs) {
    const key = job.dois?.[0]?.split("/")[0] || (looksChineseText(job.title || "") ? "cnki" : job.kind);
    groups.set(key, [...(groups.get(key) || []), job]);
  }
  return [...groups.values()].flat();
}

/** Path of a valid saved PDF for this DOI, or "". CNKI files are named by title, so also ask index.json. */
export function findSavedPdf(outDir, doi) {
  const byName = expectedPdfPath(outDir, doi);
  if (isValidPdfFile(byName)) return byName;
  try {
    const index = JSON.parse(fs.readFileSync(path.join(path.resolve(outDir), "index.json"), "utf8"));
    const hit = (index.results || []).find((r) => String(r.doi || "").toLowerCase() === doi.toLowerCase());
    return hit?.file && isValidPdfFile(hit.file) ? hit.file : "";
  } catch {
    return "";
  }
}

/** True when at least one SI file (<doi>__siN.ext) for this DOI is already on disk. */
export function hasSavedSi(outDir, doi) {
  const prefix = `${path.basename(expectedPdfPath(outDir, doi), ".pdf")}__si`;
  try {
    return fs.readdirSync(path.join(path.resolve(outDir), "SupportingInformation")).some((n) => n.startsWith(prefix));
  } catch {
    return false;
  }
}

export function isValidPdfFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 5) return false;
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(32);
      const n = fs.readSync(fd, buf, 0, 32, 0);
      const slice = buf.subarray(0, n);
      let offset = 0;
      if (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf) {
        offset = 3;
      }
      while (offset < slice.length && (slice[offset] === 0x20 || slice[offset] === 0x09 || slice[offset] === 0x0a || slice[offset] === 0x0d)) {
        offset++;
      }
      return offset + 5 <= slice.length && slice.subarray(offset, offset + 5).toString("ascii") === "%PDF-";
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function statusHint(status, fallbackReason = "") {
  switch (status) {
    case "downloaded":
      return "已下载正文 PDF";
    case "downloaded_with_si":
      return "已下载正文 PDF 及补充材料（SI）";
    case "open_access_downloaded":
      return "已通过开放获取（OA）下载正文 PDF";
    case "already_downloaded":
      return "本地已存在有效 PDF，已跳过（加 --force 可重新下载）";
    case "full_text_html_available":
      return "仅获取到 HTML 全文（无可用 PDF）";
    case "native_fulltext_downloaded":
      return "已下载原生全文文件";
    case "carsi_waiting_user":
      return "WebVPN 未登录或已过期，请运行 litfetch login";
    case "carsi_resolved_retry_needed":
      return "登录状态已更新，请重新运行下载";
    case "publisher_verification_waiting_user":
    case "sciencedirect_robot_check":
    case "verification_auto_failed":
      return "请在 LitFetch 浏览器里完成验证，然后运行 litfetch resume 接着下";
    case "publisher_blocked_waiting_user":
      if (NOTHING_TO_CLICK_RE.test(fallbackReason)) return "出版商的验证页卡住了，不用操作";
      return "出版商拦截了访问，请在 LitFetch 浏览器里检查页面后重试";
    case "library_no_permission":
      return "学校可能未订阅这篇（页面仅提供购买/租阅入口，可核对或走馆际互借）";
    case "api_fallback_confirmation_required":
      return "出版商 API 和开放获取均失败，如需走机构浏览器请确认后重试";
    case "credentials_missing":
      return "未配置对应出版商 API Key，可运行 litfetch keys set <provider>";
    case "credentials_invalid":
      return "出版商 API Key 无效，请检查后重新配置";
    case "oa_not_found":
      return "未找到合法开放获取全文";
    case "oa_resolution_inconclusive":
      return "无法确认是否为开放获取全文";
    case "metadata_ambiguous":
      return "题名未能精确匹配到 Crossref / arXiv / CNKI 记录，请核对题名或改用 DOI（candidates 里是最接近的几篇）";
    case "no_authorized_pdf_found":
      return "当前授权页面未找到可下载的 PDF 链接";
    case "pdf_fetch_failed":
      return "PDF 下载失败";
    case "rate_limited":
      return "出版商暂时不给 PDF 了，先停一停，稍后后台自动再试";
    case "rate_limited_local":
      return fallbackReason || "已达到本地机构路线用量上限，请稍后再试";
    case "si_confirmation_required":
      return "需要指定是否下载 SI";
    case "do_not_auto_retry":
      return fallbackReason || "该条无法自动重试，请检查错误信息";
    default:
      return fallbackReason || status || "未知状态";
  }
}

export function buildVendorArgs({
  dois = [],
  title = "",
  outDir,
  includeSi = false,
  siOnly = false,
  proxyUrl = `http://127.0.0.1:${DEFAULT_PROXY_PORT}`,
  unpaywallEmail = "",
  openAccessOnly = false,
  debug = false,
} = {}) {
  const args = [VENDOR_BATCH_SCRIPT];
  if (dois.length > 0) {
    args.push("--dois", dois.join(","));
  } else if (title) {
    args.push("--title", title);
  } else {
    throw new Error("buildVendorArgs requires dois or title");
  }
  args.push("--out", path.resolve(outDir));
  if (siOnly) {
    args.push("--si-only");
  } else {
    args.push(includeSi ? "--si" : "--no-si");
  }
  args.push("--proxy", proxyUrl);
  if (unpaywallEmail) args.push("--unpaywall-email", unpaywallEmail);
  if (openAccessOnly) args.push("--open-access");
  // The user chose institutional access when no publisher API works (decision D05).
  else args.push("--api-fallback-web-for", "elsevier,springer_nature,ieee");
  if (debug) args.push("--debug");
  return args;
}

export function killChildProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000,
      });
    } else {
      process.kill(child.pid, "SIGKILL");
    }
  } catch {
    try { child.kill(); } catch {}
  }
}

function runVendorBatchAsync(args, env, { timeoutMs = DEFAULT_PAPER_TIMEOUT_MS, signal = null, onChild = null } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: -1, stdout: "", stderr: "cancelled", parsed: null, aborted: true, timedOut: false });
      return;
    }
    const child = spawn(process.execPath, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    if (onChild) onChild(child);

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      if (onChild) onChild(null);
      resolve(res);
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          killChildProcessTree(child);
        }, timeoutMs)
      : null;

    const onAbort = () => {
      aborted = true;
      killChildProcessTree(child);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("close", (code) => {
      let parsed = null;
      const trimmed = stdout.trim();
      if (trimmed && !timedOut && !aborted) {
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          const start = trimmed.indexOf("{");
          const end = trimmed.lastIndexOf("}");
          if (start >= 0 && end > start) {
            try {
              parsed = JSON.parse(trimmed.slice(start, end + 1));
            } catch {}
          }
        }
      }
      finish({ code, stdout, stderr, parsed, timedOut, aborted });
    });
    child.on("error", (err) => {
      finish({ code: -1, stdout, stderr: `${stderr}\n${err.message}`, parsed: null, timedOut, aborted });
    });
  });
}

// Review #5: match dynamic proxyPort (or any localhost/127.0.0.1 port) rather than hardcoding 3456.
export function isProxyUnavailableResult(result, proxyPort = DEFAULT_PROXY_PORT) {
  const text = `${result?.err || ""} ${result?.reason || ""}`;
  if (/CDP proxy not reachable/i.test(text)) return true;
  if (/ECONNREFUSED/i.test(text)) {
    if (new RegExp(`(?:127\\.0\\.0\\.1|localhost|:${Number(proxyPort) || DEFAULT_PROXY_PORT})`, "i").test(text)) {
      return true;
    }
  }
  return false;
}

export function isSiProxyUnavailableResult(result, includeSi, proxyPort = DEFAULT_PROXY_PORT) {
  if (!includeSi || !result || !isSuccessStatus(result.status)) return false;
  if (result.si?.status !== "fetch_failed") return false;
  return isProxyUnavailableResult({ reason: result.si.reason || "" }, proxyPort);
}

export function isInstitutionalResult(r, proxyPort = DEFAULT_PROXY_PORT) {
  if (!r || typeof r !== "object") return false;
  if (r._precheck_skipped || r.held_back) return false;
  if (["already_downloaded", "rate_limited_local"].includes(r.status)) return false;
  if (isProxyUnavailableResult(r, proxyPort)) return false;
  if (r.timed_out) return true; // unknown route: count it, to stay on the safe side
  return (
    r.route === "web_access" ||
    r.route === "cnki" ||
    r.provider === "web_access" ||
    r.provider === "cnki" ||
    r.accessMode === "institution_browser" ||
    r.accessMode === "publisher_direct" ||
    r.source === "cnki"
  );
}

function formatManifestTimestamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function allocateBatchManifestPath(outDir, nowMs) {
  fs.mkdirSync(outDir, { recursive: true });
  const base = `manifest-${formatManifestTimestamp(nowMs)}`;
  let candidate = path.join(outDir, `${base}.json`);
  for (let i = 2; fs.existsSync(candidate); i++) {
    candidate = path.join(outDir, `${base}-${i}.json`);
  }
  return candidate;
}

function summarizeResults(results, seconds = 0) {
  const downloaded = results.filter((r) => isPdfOrNativeSuccess(r.status)).length;
  const html_only = results.filter((r) => r.status === "full_text_html_available").length;
  const skipped = results.filter((r) => r.status === "already_downloaded").length;
  return {
    total: results.length,
    downloaded,
    html_only,
    skipped,
    seconds: Number(seconds.toFixed(1)),
  };
}

function writeBatchManifest(manifestPath, { request, results, seconds, nowMs }) {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const summary = summarizeResults(results, seconds);
  const payload = {
    version: 2,
    generated_at: new Date(nowMs).toISOString(),
    tool: "litfetch",
    request,
    summary,
    results,
  };
  writeJsonFile(manifestPath, payload);
  return { manifestPath, summary };
}

function indexKeyFor(r) {
  const doi = String(r?.doi || "").trim().toLowerCase();
  if (doi) return `doi:${doi}`;
  const title = String(r?.title || "").trim().toLowerCase();
  if (title) return `title:${title}`;
  return "";
}

/**
 * G11: Maintain cumulative <download_dir>/index.json deduplicated by DOI
 * (falling back to title when no DOI is present).
 */
export function updateDownloadIndex(outDir, results = [], { manifestPath = "", nowMs = Date.now() } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const indexPath = path.join(outDir, "index.json");
  const byKey = new Map();
  if (fs.existsSync(indexPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(indexPath, "utf8"));
      const list = Array.isArray(existing?.results) ? existing.results : [];
      for (const item of list) {
        const k = indexKeyFor(item);
        if (k) byKey.set(k, item);
      }
    } catch {}
  }

  const nowIso = new Date(nowMs).toISOString();
  const manifestName = manifestPath ? path.basename(manifestPath) : "";
  for (const raw of results) {
    const formatted = formatResultItem(raw);
    const k = indexKeyFor(formatted);
    if (!k) continue;
    const prev = byKey.get(k);
    if (prev && formatted.status === "already_downloaded" && isPdfOrNativeSuccess(prev.status)) {
      byKey.set(k, {
        ...prev,
        file: formatted.file || prev.file,
        bytes: formatted.bytes ?? prev.bytes,
        updated_at: nowIso,
        ...(manifestName ? { last_manifest: manifestName } : {}),
      });
    } else {
      byKey.set(k, {
        ...formatted,
        updated_at: nowIso,
        ...(manifestName ? { last_manifest: manifestName } : {}),
      });
    }
  }

  const mergedResults = [...byKey.values()];
  const summary = {
    total: mergedResults.length,
    downloaded: mergedResults.filter((r) => isPdfOrNativeSuccess(r.status)).length,
    html_only: mergedResults.filter((r) => r.status === "full_text_html_available").length,
  };
  const payload = {
    version: 1,
    updated_at: nowIso,
    summary,
    results: mergedResults,
  };
  writeJsonFile(indexPath, payload);
  return { indexPath, summary, count: mergedResults.length };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function formatResultItem(r) {
  return {
    doi: r.doi || "",
    title: r.title || "",
    status: r.status || "failed_after_retry",
    status_hint: r.publisher_signin && r.status === "carsi_waiting_user"
      ? `${directPublisherById(r.publisher_signin)?.name || "出版商"} 上还没有登录学校，请运行 litfetch login ${r.publisher_signin}`
      : statusHint(r.status, r.reason || r.err || ""),
    file: r.file || "",
    bytes: r.bytes ?? null,
    format: r.format || "",
    route: r.route || r.provider || "",
    oa_version: r.oaEvidence?.version || r.oa_version || "",
    oa_source: r.oaEvidence?.source || r.oa_source || "",
    oa_resolver: r.oaEvidence?.resolver || r.oa_resolver || "",
    si_requested: Boolean(r.si_requested),
    si: r.si || null,
    url: r.url || r.via || "",
    pdf_url: r.pdf_url || "",
    reason: r.reason || "",
    err: r.err || "",
    ...(r.candidates?.length ? { candidates: r.candidates } : {}),
  };
}

export async function ensureBrowserAndProxy(settings = loadSettings(), { openUrl = "" } = {}) {
  const chromePort = settings.chrome_port || DEFAULT_CHROME_PORT;
  const proxyPort = settings.proxy_port || DEFAULT_PROXY_PORT;
  const browserRes = await startBrowser({
    chromePath: settings.chrome_path || "",
    chromePort,
    initialUrl: openUrl || (isWebVpnConfigured(settings.webvpn?.base) ? settings.webvpn.login_url : "") || "about:blank",
    downloadDir: settings.download_dir || DOWNLOADS_DIR,
  });
  const proxyRes = await startProxyProcess({ proxyPort, chromePort });
  return {
    browser: browserRes,
    proxy: proxyRes,
    proxyUrl: `http://127.0.0.1:${proxyPort}`,
  };
}

// The publisher's page opened on the school's network but gave no PDF: WebVPN may still have it.
const DIRECT_MISS_STATUSES = new Set(["carsi_waiting_user", "no_authorized_pdf_found", "pdf_fetch_failed", "publisher_blocked_waiting_user"]);

const VERIFICATION_STATUSES = new Set([
  "sciencedirect_robot_check",
  "publisher_verification_waiting_user",
  "verification_auto_failed",
]);

// A login/verification wall is often transient (a Cloudflare interstitial that had not
// cleared yet). Retry that paper once after a short pause ONLY if no verification tab
// is already left open waiting for the user (G13).
const TRANSIENT_STATUSES = new Set(["publisher_verification_waiting_user", "carsi_waiting_user"]);

async function retryTransientOnce(job, results, runJob, onLog, openAccessOnly, { sleepImpl = sleep } = {}) {
  if (openAccessOnly) return results;
  if (!(results || []).some((r) => TRANSIENT_STATUSES.has(r.status))) return results;
  // G13: if a verification page is already open & handed off to the user, do not open a second tab.
  if ((results || []).some((r) => r.handed_off || r.waitingTab || VERIFICATION_STATUSES.has(r.status))) {
    return results;
  }
  if ((results || []).some((r) => r._precheck_skipped || r.publisher_signin || r.webvpn_logged_in === false)) {
    return results;
  }
  if (onLog) onLog("出版商页面暂时拦了一下，10 秒后自动重试这一篇……");
  await sleepImpl(10000);
  return runJob(job, 1);
}

// If a paper still reports a login wall, check whether WebVPN itself is still logged in,
// so the user is not sent to re-login when the wall was the publisher's own sign-in page.
async function markLiveWebvpn(results, { probeWebVpnImpl = null, knownLoggedOut = false } = {}) {
  const needsCheck = (results || []).some(
    (r) => !r.publisher_signin && (r.status === "carsi_waiting_user" || r.si?.status === "carsi_waiting_user") && r.webvpn_logged_in === undefined
  );
  if (!needsCheck) return null;
  let loggedIn = knownLoggedOut ? false : null;
  if (!knownLoggedOut) {
    try {
      if (probeWebVpnImpl) {
        const probed = await probeWebVpnImpl();
        loggedIn = probed?.logged_in ?? null;
      } else {
        loggedIn = (await getAccessStatus())?.webvpn?.logged_in ?? null;
      }
    } catch {
      loggedIn = null;
    }
  }
  for (const r of results) {
    if (r.status === "carsi_waiting_user" && r.webvpn_logged_in === undefined) {
      r.webvpn_logged_in = loggedIn;
    }
    if (r.si?.status === "carsi_waiting_user" && r.si.webvpn_logged_in === undefined) {
      r.si.webvpn_logged_in = loggedIn;
    }
  }
  return loggedIn;
}

// Statuses that need the user to do something in the LitFetch browser right now (G5: includes blocked).
const USER_ACTION_STATUSES = new Set([
  "sciencedirect_robot_check",
  "publisher_verification_waiting_user",
  "verification_auto_failed",
  "publisher_blocked_waiting_user",
  "carsi_waiting_user",
]);

function hostOf(u) {
  try {
    return new URL(isWebVpnUrl(u) ? decodeWebVpn(u) : u).hostname;
  } catch {
    return "";
  }
}

function publisherLabelFromHost(host) {
  const h = String(host || "").toLowerCase();
  if (!h) return "出版商";
  if (h.includes("sciencedirect")) return "ScienceDirect";
  if (h.includes("acs.org")) return "ACS";
  if (h.includes("wiley.com")) return "Wiley";
  if (h.includes("springer.com") || h.includes("nature.com")) return "Springer/Nature";
  if (h.includes("ieee.org")) return "IEEE";
  if (h.includes("rsc.org")) return "RSC";
  if (h.includes("science.org")) return "Science";
  if (h.includes("aip.org")) return "AIP";
  if (h.includes("oup.com")) return "牛津（OUP）";
  if (h.includes("iop.org")) return "IOP";
  if (h.includes("cnki.")) return "中国知网（CNKI）";
  return host;
}

const NOTHING_TO_CLICK_RE = /没有可以手动操作的内容/;

/** The publisher's check got stuck with nothing to click: the user cannot help, only time can. */
export function isStuckResult(r) {
  const stuck = (x) => x?.status === "publisher_blocked_waiting_user" && NOTHING_TO_CLICK_RE.test(`${x.reason || ""} ${x.err || ""}`);
  return Boolean(r) && (stuck(r) || stuck(r.si));
}

function buildActionForStatus({ status, url, doi, title, webvpn_logged_in, publisher_signin, stage = "main" }) {
  if (!USER_ACTION_STATUSES.has(status)) return null;
  const host = hostOf(url || "");
  const label = publisherLabelFromHost(host);
  const stagePrefix = stage === "si" ? "补充材料（SI）阶段：" : "";
  let what;
  let eventKey;
  let notifySummary;

  const signIn = status === "carsi_waiting_user" ? directPublisherById(publisher_signin) : null;
  if (signIn) {
    what = `${stagePrefix}${signIn.name} 上还没有登录学校，或登录已过期：运行 litfetch login ${signIn.id}，在弹出的浏览器里选学校、自己登录，然后重新运行这篇`;
    eventKey = `signin:${signIn.id}`;
    notifySummary = `${signIn.name} 需要登录学校：请在 LitFetch 浏览器里选学校登录，然后重新下载`;
  } else if (status === "carsi_waiting_user" && webvpn_logged_in === true) {
    what = `${stagePrefix}WebVPN 仍然有效，但 ${label} 的页面要求登录：到 LitFetch 浏览器里打开这篇，找“机构登录 / Access through your institution”，或过几分钟重新运行`;
    eventKey = `pub_login:${host || "publisher"}`;
    notifySummary = `${label} 页面要求机构登录，请在 LitFetch 浏览器里核对后重新下载`;
  } else if (status === "carsi_waiting_user" && webvpn_logged_in === false) {
    what = `${stagePrefix}WebVPN 登录已失效：运行 litfetch login，在弹出的浏览器里重新登录；登录后没下完的会自动接着下`;
    eventKey = "webvpn_logged_out";
    notifySummary = "WebVPN 登录已失效，请运行 litfetch login 重新登录";
  } else if (status === "carsi_waiting_user") {
    // G5: webvpn_logged_in === null (probe failed)
    what = `${stagePrefix}无法确认 WebVPN 状态（探测失败）：请运行 litfetch status 检查代理和浏览器，或运行 litfetch login 重新登录`;
    eventKey = "webvpn_unknown";
    notifySummary = "无法确认 WebVPN 登录状态，请运行 litfetch status 检查或重新登录";
  } else if (status === "publisher_blocked_waiting_user") {
    what = `${stagePrefix}${label} 拦截了访问（403 / Access Denied）：请稍后再试，或在 LitFetch 浏览器里检查该页面`;
    eventKey = `blocked:${host || "publisher"}`;
    notifySummary = `${label} 拦截了访问，请稍后再试或在浏览器里检查页面`;
  } else {
    what = `${stagePrefix}${label} 弹出了人机验证：请到 LitFetch 浏览器（已弹到前台）里手动完成验证，然后运行 litfetch resume（AI 客户端调用 literature_resume），没下完的会一起接着下`;
    eventKey = `verify:${host || "publisher"}`;
    notifySummary = `${label} 弹出人机验证，浏览器已切到前台，请手动完成后重新下载`;
  }

  return {
    doi: doi || "",
    title: title || "",
    host,
    publisher: label,
    stage,
    status,
    event_key: eventKey,
    notify_summary: notifySummary,
    message: what,
  };
}

export function userActionFor(r) {
  if (!r || isStuckResult(r)) return null;
  const mainAction = buildActionForStatus({
    status: r.status,
    url: r.url || r.via || "",
    doi: r.doi,
    title: r.title,
    webvpn_logged_in: r.webvpn_logged_in,
    publisher_signin: r.publisher_signin,
    stage: "main",
  });
  if (mainAction) return mainAction;
  // G3: SI verification/login wall also surfaces as a user action.
  if (r.si && USER_ACTION_STATUSES.has(r.si.status)) {
    return buildActionForStatus({
      status: r.si.status,
      url: r.si.url || r.url || r.via || "",
      doi: r.doi,
      title: r.title,
      webvpn_logged_in: r.si.webvpn_logged_in ?? r.webvpn_logged_in,
      publisher_signin: r.publisher_signin,
      stage: "si",
    });
  }
  return null;
}

export function userActionsForResults(results = []) {
  const out = [];
  for (const r of results || []) {
    const a = userActionFor(r);
    if (a) out.push(a);
  }
  return out;
}

// Print a prominent notice and send a deduplicated Windows desktop toast (Item 8).
export function announceUserActions(
  results,
  onLog,
  { desktopNotify = true, notifyImpl = notifyUser, notifiedKeys = new Set(), announcedWebvpnOnce = { done: false } } = {}
) {
  const actions = userActionsForResults(results);
  if (!actions.length) return;

  // Group actions by event_key for deduplicated notifications.
  const groups = new Map();
  for (const a of actions) {
    if (!groups.has(a.event_key)) groups.set(a.event_key, []);
    groups.get(a.event_key).push(a);

    // G11: Only print WebVPN logout banner once per batch.
    if (a.event_key === "webvpn_logged_out") {
      if (announcedWebvpnOnce.done) continue;
      announcedWebvpnOnce.done = true;
    }

    if (onLog) {
      onLog("");
      onLog("!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!");
      onLog(`!! 需要你操作：${a.message}`);
      onLog(`!! 文献：${a.doi || a.title}`);
      onLog("!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!");
      onLog("");
    }
  }

  if (!desktopNotify || typeof notifyImpl !== "function") return;
  for (const [key, list] of groups.entries()) {
    if (notifiedKeys.has(key)) continue;
    notifiedKeys.add(key);
    const first = list[0];
    const countSuffix = list.length > 1 ? `（涉及 ${list.length} 篇文献）` : "";
    const body = `${first.notify_summary}${countSuffix}`;
    try {
      Promise.resolve(notifyImpl("LitFetch：需要你操作", body)).catch(() => false);
    } catch {
      // Never let notification failure break downloading.
    }
  }
}

export async function gcProxyTabs(proxyUrl, { maxAgeMin = 15, handoffMaxAgeMin = 360 } = {}) {
  try {
    const url = `${proxyUrl}/gc?maxAgeMin=${encodeURIComponent(maxAgeMin)}&handoffMaxAgeMin=${encodeURIComponent(handoffMaxAgeMin)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: proxyAuthHeaders(),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function looksChineseText(s = "") {
  return /[\u3400-\u9fff]/.test(String(s || ""));
}

/** Why an unfinished paper should wait instead of being given up: { waitsFor, nextAt, message } or null. */
function waitingReason(r, { nowMs, quotaFreeAt }) {
  const statuses = [r.status, r.si?.status];
  if (isStuckResult(r)) return { waitsFor: "", message: "验证页卡住了，不用操作；程序会在后台自动重试" };
  if (statuses.includes("rate_limited_local")) {
    return { waitsFor: "quota", nextAt: Math.max(quotaFreeAt || 0, nowMs) + 60_000, message: "到了本地用量上限，不用操作；到时间会在后台自动接着下" };
  }
  if (r.publisher_signin) {
    return { waitsFor: `login:${r.publisher_signin}`, nextAt: nowMs + 30 * 60_000, message: `在 ${directPublisherById(r.publisher_signin)?.name || "出版商"} 网站上登录学校后会在后台自动接着下，不用重新提交` };
  }
  if (r.webvpn_logged_in === false || r.si?.webvpn_logged_in === false) {
    return { waitsFor: "login", nextAt: nowMs + 30 * 60_000, message: "登录学校后会在后台自动接着下，不用重新提交" };
  }
  if (statuses.some((x) => VERIFICATION_STATUSES.has(x))) {
    return { waitsFor: "check", message: "在浏览器里完成验证后会自动接着下；想马上下就运行 litfetch resume（或调用 literature_resume）" };
  }
  if (["pdf_fetch_failed", "rate_limited", "failed_after_retry"].includes(r.status)) {
    return { waitsFor: "", message: "这次没下成，不用操作；程序会在后台再试几次" };
  }
  return null;
}

/** Remember unfinished papers for later; forget the ones that have arrived. */
function planAutoRetries({ jobs, slots, outDir, runtimeDir, includeSi, direct, enabled, nowMs, quotaFreeAt, startWorker }) {
  const planned = [];
  for (const job of jobs) {
    const r = slots[job.slotIndex];
    const item = job.dois?.[0] || job.title;
    if (!r) continue;
    const why = waitingReason(r, { nowMs, quotaFreeAt });
    if (!why) {
      // Arrived, or a final answer such as "not subscribed": nothing left to wait for.
      if (isSuccessStatus(r.status) || r.status === "library_no_permission") dequeueRetry(runtimeDir, item, outDir, nowMs);
      continue;
    }
    const entry = enabled || why.waitsFor === "check"
      ? enqueueRetry(runtimeDir, { item, outDir, includeSi, direct, reason: r.reason || r.si?.reason || "", waitsFor: why.waitsFor, nextAt: why.nextAt, tab: r.waitingTab || r.si?.waitingTab || "" }, nowMs)
      : null;
    const next = entry?.next_at ? formatLocalDateTime(entry.next_at) : "";
    planned.push({
      item,
      waits_for: why.waitsFor,
      next_at: next,
      message: entry ? `${why.message}${next ? `，下次约 ${next}` : ""}` : "过一段时间再下载这篇",
    });
  }
  if (enabled && planned.length) startWorker();
  return planned;
}

const CLI_SCRIPT = path.join(LITFETCH_ROOT, "litfetch.mjs");

/** Bring the hidden retry worker back if papers are waiting (after a reboot, for example). */
export function startRetryWorkerIfNeeded() {
  if (process.env.NODE_TEST_CONTEXT) return false;
  return ensureRetryWorker(RUNTIME_DIR, CLI_SCRIPT);
}

export function retryOutcome(res) {
  const r = res?.results?.[0];
  if (!r) return "failed";
  const statuses = [r.status, r.si?.status];
  if (statuses.some((s) => s === "carsi_waiting_user" || s === "rate_limited_local")) return "not_now";
  if (statuses.some((s) => VERIFICATION_STATUSES.has(s))) return "needs_user";
  if (isSuccessStatus(r.status) && !isStuckResult(r)) return "done";
  // Not subscribed: trying again will not change that.
  return r.status === "library_no_permission" ? "done" : "failed";
}

/** `litfetch retry-worker`: hidden background process, never opens or raises a window. */
export function runBackgroundRetries() {
  return runRetryWorker(RUNTIME_DIR, async (entry) => {
    const settings = loadSettings();
    if (settings.auto_retry === false) return "not_now";
    // Starting Chrome would pop up a window, so wait until the user has it open again.
    if (!(await isChromePortAlive(settings.chrome_port || DEFAULT_CHROME_PORT))) return "not_now";
    try {
      let tab = "";
      const res = await downloadLiterature([entry.item], {
        outDir: entry.out_dir,
        includeSi: Boolean(entry.include_si),
        direct: Boolean(entry.direct),
        background: true,
        onWaitingTab: (id) => { tab = id; },
      });
      return { outcome: retryOutcome(res), tab };
    } catch (err) {
      return err?.code === "DOWNLOAD_LOCKED" ? "not_now" : "failed";
    }
  }, {
    paceMs: MIN_PACE_SECONDS * 1000 + 2000,
    checkTab: async (tab) => {
      const proxyUrl = `http://127.0.0.1:${loadSettings().proxy_port || DEFAULT_PROXY_PORT}`;
      const page = (await proxyTargets(proxyUrl))?.find((t) => t.targetId === tab);
      if (!page) return "gone";
      return isCheckTitle(page.title) || (await tabShowsCheck(proxyUrl, tab)) ? "open" : "passed";
    },
  });
}

/** `litfetch resume`: the user is here now, so run everything that is still waiting, whatever it waits for. */
export async function resumeUnfinished(opts = {}) {
  const runtimeDir = resolveRuntimeDir(opts.runtimeDir || "");
  const { maxBatch } = clampRateSettings(opts.settings || loadSettings());
  const groups = new Map();
  for (const x of readRetryQueue(runtimeDir)) {
    const key = JSON.stringify([x.out_dir, Boolean(x.include_si), Boolean(x.direct)]);
    groups.set(key, [...(groups.get(key) || []), x]);
  }
  const runs = [];
  const errors = [];
  for (const entries of groups.values()) {
    for (let i = 0; i < entries.length && !opts.signal?.aborted; i += maxBatch) {
      const chunk = entries.slice(i, i + maxBatch);
      try {
        runs.push(await downloadLiterature(chunk.map((x) => x.item), {
          ...opts, outDir: chunk[0].out_dir, includeSi: Boolean(chunk[0].include_si), direct: Boolean(chunk[0].direct),
        }));
      } catch (err) {
        if (!runs.length) throw err;
        errors.push(`${chunk[0].out_dir}：${err?.message || err}`); // what has arrived already is still reported
      }
    }
  }
  const all = (key) => runs.flatMap((r) => r[key] || []);
  const sum = (key) => runs.reduce((n, r) => n + (r.summary[key] || 0), 0);
  return {
    summary: Object.fromEntries(["total", "downloaded", "html_only", "skipped", "seconds"].map((k) => [k, Number(sum(k).toFixed(1))])),
    manifests: runs.map((r) => r.manifest),
    cancelled: Boolean(opts.signal?.aborted),
    user_actions: all("user_actions"),
    auto_retry: all("auto_retry"),
    ...(errors.length ? { warnings: errors } : {}),
    results: all("results"),
  };
}

export async function downloadLiterature(rawItems, opts = {}) {
  const settings = opts.settings || loadSettings();
  useWebVpnSettings(settings.webvpn);
  if (!opts.skipSchoolCheck) {
    ensureSchoolConfig(settings);
  }

  const items = normalizeItems(rawItems);
  if (items.length === 0) {
    throw new Error("未提供有效的 DOI 或题名");
  }

  const { paceSeconds, maxBatch, institutionalPerHour, institutionalPerDay } = clampRateSettings(settings, opts.onLog);
  if (items.length > maxBatch) {
    throw new Error(`一次最多支持 ${maxBatch} 条（当前 ${items.length} 条），请分批提交`);
  }

  const includeSi = typeof opts.includeSi === "boolean" ? opts.includeSi : Boolean(settings.default_si);
  const force = Boolean(opts.force);
  const outDir = path.resolve(opts.outDir || settings.download_dir || DOWNLOADS_DIR);
  const direct = Boolean(opts.direct);
  const proxyPort = settings.proxy_port || DEFAULT_PROXY_PORT;
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  const unpaywallEmail = opts.unpaywallEmail || settings.open_access?.contact_email || "";
  const openAccessOnly = Boolean(opts.openAccessOnly);
  const debug = Boolean(opts.debug);
  const background = Boolean(opts.background);
  const desktopNotify = background ? false : opts.desktopNotify !== undefined ? Boolean(opts.desktopNotify) : settings.desktop_notify !== false;
  const paceMs = paceSeconds * 1000;
  const paperTimeoutMs = Number(opts.paperTimeoutMs ?? DEFAULT_PAPER_TIMEOUT_MS);
  const runtimeDir = resolveRuntimeDir(opts.runtimeDir || "");

  const nowImpl = opts.nowImpl || (() => Date.now());
  const sleepImpl = opts.sleepImpl || sleep;
  const isPidAliveImpl = opts.isPidAliveImpl || isPidAlive;
  const notifyImpl = opts.notifyImpl || notifyUser;
  const ensureBrowserImpl = opts.ensureBrowserImpl || ((s) => ensureBrowserAndProxy(s));
  const isProxyAliveImpl = opts.isProxyAliveImpl || (async () => {
    const ports = { proxyPort, chromePort: settings.chrome_port || DEFAULT_CHROME_PORT };
    // startProxyProcess swaps a proxy left over from an older LitFetch for the current one.
    return (await isProxyPortAlive(proxyPort, ports)) && Boolean(await startProxyProcess(ports).catch(() => null));
  });
  const probeWebVpnImpl = opts.probeWebVpnImpl || (() => probeWebVpnLogin(proxyUrl, settings.webvpn?.base || DEFAULT_WEBVPN_BASE, settings.webvpn?.login_hosts || []));
  const gcProxyImpl = opts.gcProxyImpl || ((u) => gcProxyTabs(u, { maxAgeMin: 15, handoffMaxAgeMin: 360 }));
  const signal = opts.signal || null;
  // Tests that replace runJob have no browser, so they get no waiting and no sign-in page either.
  const checksAbort = new AbortController();
  const waitForCheckImpl = opts.waitForCheckImpl || (opts.runJob ? async () => "" : (url, { keepWaiting, tabId }) => waitForUserCheck({
    url, tabId, sleepImpl, nowImpl, signal: checksAbort.signal, keepWaiting, listTargets: () => proxyTargets(proxyUrl),
    stillChecking: (id) => tabShowsCheck(proxyUrl, id),
  }));
  const schoolNetworkImpl = opts.schoolNetworkImpl || (opts.runJob ? async () => false : () => onSchoolNetwork(settings));
  const openSignInImpl = opts.openSignInImpl || (opts.runJob ? async () => {} : (id) => openPublisherLogin(id, settings));
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
  const onChild = typeof opts.onChild === "function" ? opts.onChild : null;

  // Build jobs preserving input order (Review #7), deduplicating DOIs.
  let jobs = [];
  const seenDois = new Set();
  const dois = [];
  const titles = [];
  for (const item of items) {
    if (item.kind === "pii") {
      const doi = await (opts.doiForPiiImpl || doiForPii)(item.value).catch(() => "");
      if (doi) Object.assign(item, { kind: "doi", value: doi });
      else item.kind = "url";
    }
    if (item.kind === "url") {
      jobs.push({ slotIndex: jobs.length, kind: "url", title: item.raw });
      titles.push(item.raw);
    } else if (item.kind === "doi") {
      if (seenDois.has(item.value)) continue;
      seenDois.add(item.value);
      dois.push(item.value);
      jobs.push({ slotIndex: jobs.length, kind: "dois", dois: [item.value] });
    } else {
      titles.push(item.value);
      jobs.push({ slotIndex: jobs.length, kind: "title", title: item.value });
    }
  }
  jobs = groupByPublisher(jobs);

  // Touches the output folder, so it can throw; keep it before the lock is taken.
  const t0 = nowImpl();
  const manifestPath = allocateBatchManifestPath(outDir, t0);

  // S4: Cross-process lock. A new request queues behind a running download; a background try gives way.
  const lockWaitMs = opts.lockWaitMs ?? (background || opts.runJob ? 0 : LOCK_WAIT_MS);
  let lock;
  for (const giveUpAt = nowImpl() + lockWaitMs; ;) {
    try {
      lock = acquireDownloadLock({ runtimeDir, total: jobs.length, nowImpl, isPidAliveImpl });
      break;
    } catch (err) {
      if (err?.code !== "DOWNLOAD_LOCKED" || nowImpl() >= giveUpAt || signal?.aborted) throw err;
      try { onProgress?.({ completed: 0, total: jobs.length, message: "前面还有一个下载在进行，正在排队", need_user: [] }); } catch {}
      await sleepImpl(3000);
    }
  }

  const requestMeta = {
    dois,
    titles,
    si_requested: includeSi,
    force,
    access_mode: direct ? "direct" : settings.access_mode,
    out_dir: outDir,
  };

  const slots = new Array(jobs.length).fill(null);
  const needBrowserJobs = [];
  let browserStarted = false;
  let webvpnLoggedOut = false;
  let webvpnChecked = false;
  let executedCount = 0;
  let touchedPublisher = true;
  let completedCount = 0;
  const notifiedKeys = new Set();
  const announcedWebvpnOnce = { done: false };

  const persistProgress = () => {
    if (background) return; // quiet retries leave a record only when something has arrived
    const present = slots.filter(Boolean);
    const secs = (nowImpl() - t0) / 1000;
    try {
      writeBatchManifest(manifestPath, {
        request: requestMeta,
        results: present,
        seconds: secs,
        nowMs: nowImpl(),
      });
    } catch (err) {
      // The papers themselves are saved; a record that cannot be written must not stop the batch.
      if (opts.onLog) opts.onLog(`清单暂时写不进去，不影响下载：${err?.message || err}`);
    }
  };

  const reportProgress = (label = "") => {
    if (!onProgress) return;
    try {
      onProgress({
        completed: completedCount, total: jobs.length, message: label,
        need_user: [...openChecks.values()].map((c) => c.message),
      });
    } catch {}
  };

  const currentQuota = () => {
    const events = readUsageEvents(runtimeDir, nowImpl());
    return checkUsageQuota(events, nowImpl(), {
      perHour: institutionalPerHour,
      perDay: institutionalPerDay,
    });
  };

  // Once a publisher asks for a check, hold back its other papers in this batch (same DOI
  // prefix): each would only open one more verification tab. OA is still tried for them.
  const waitingPublishers = new Map();
  const isChineseTitle = (job) => job?.kind === "title" && looksChineseText(job.title);
  const checkKey = (job, r = null) =>
    isChineseTitle(job) ? "cnki" : String(job?.dois?.[0] || r?.doi || "").split("/")[0];
  const needsCheck = (r) => VERIFICATION_STATUSES.has(r?.status) || VERIFICATION_STATUSES.has(r?.si?.status);
  const refusals = new Map();
  const noteWaitingPublisher = (job, r) => {
    const key = checkKey(job, r);
    if (r?.status === "pdf_fetch_failed" && key) {
      refusals.set(key, (refusals.get(key) || 0) + 1);
      if (refusals.get(key) >= REFUSALS_BEFORE_PAUSE && !waitingPublishers.has(key)) {
        waitingPublishers.set(key, { status: "rate_limited", reason: "这家出版社连续几篇都不给 PDF，可能是下得太密，先停一停，稍后后台自动再试", url: r.url || "", final: true });
      }
    } else if (!r?.held_back) refusals.delete(key);
    const shown = VERIFICATION_STATUSES.has(r?.si?.status) ? { ...r.si, url: r.si.url || r.url } : r;
    if (shown?.waitingTab && opts.onWaitingTab) opts.onWaitingTab(shown.waitingTab);
    if (!key || r?.held_back || !(needsCheck(r) || isStuckResult(r)) || waitingPublishers.has(key)) return;
    waitingPublishers.set(key, { status: shown.status, reason: shown.reason || "", url: shown.url || "" });
    startCheckWait(key, shown.url || "", shown.waitingTab || "", shown.check_host || "");
  };

  // A check only the user can pass. Other publishers' papers go on meanwhile; once it is passed, the papers
  // held back for it follow by themselves. Only what is left of the time is spent waiting at the end.
  const openChecks = new Map();
  const checkRounds = new Map();
  let mainPassRunning = true;
  const startCheckWait = (key, url, tabId, checkHost = "") => {
    const rounds = (checkRounds.get(key) || 0) + 1;
    if (background || openAccessOnly || !url || waitingPublishers.get(key).status === "publisher_blocked_waiting_user" || rounds > 3) return;
    checkRounds.set(key, rounds);
    const second = rounds > 1 && checkHost && checkHost !== hostOf(url);
    const label = `${publisherLabelFromHost(hostOf(url))}${second ? "（放 PDF 的网站要单独验证，还差这一次）" : ""}`;
    const check = { tabId, result: null, message: `${label} 弹出了人机验证：请到 LitFetch 浏览器里点一下，通过后会自动接着下（最多等 5 分钟）` };
    openChecks.set(key, check);
    if (opts.onLog) opts.onLog(`!! 需要你操作：${check.message}`);
    const noticeKey = `verify:${(second && checkHost) || hostOf(url) || "publisher"}`;
    if (desktopNotify && !notifiedKeys.has(noticeKey)) {
      Promise.resolve(notifyImpl("LitFetch：需要你操作", `${label} 弹出人机验证，请在浏览器里点一下，通过后会自动接着下载`)).catch(() => false);
    }
    notifiedKeys.add(noticeKey);
    check.wait = Promise.resolve(waitForCheckImpl(url, { tabId, keepWaiting: () => mainPassRunning }))
      .catch(() => "")
      .then((passed) => { check.result = passed || ""; });
  };

  const publisherFor = (job, r = null) => directPublisherFor(job?.dois?.[0] || r?.doi, settings);
  let schoolNetwork = null; // asked once, when the first paper really has to be fetched
  const viaSchoolNetwork = (job) => Boolean(schoolNetwork) && !direct && settings.access_mode === "webvpn" && !isChineseTitle(job);
  const goesDirect = (job) => direct || Boolean(publisherFor(job)) || viaSchoolNetwork(job);

  const currentInstitutionalBlock = (job = null) => {
    if (webvpnLoggedOut && !goesDirect(job)) {
      return {
        status: "carsi_waiting_user",
        reason: "WebVPN 未登录或已过期，请运行 litfetch login",
        webvpn_logged_in: false,
      };
    }
    const q = currentQuota();
    if (!q.allowed) {
      return {
        status: "rate_limited_local",
        reason: q.reason,
      };
    }
    const waiting = job && waitingPublishers.get(checkKey(job));
    if (waiting) {
      const stuck = waiting.final || NOTHING_TO_CLICK_RE.test(waiting.reason);
      return {
        status: waiting.status,
        reason: stuck ? waiting.reason : "同一出版社前面的文章正等你完成验证，这篇先放着，验证通过后接着下",
        url: waiting.url,
        held_back: true,
      };
    }
    return null;
  };

  let lastPublisher = "";
  const defaultRunJob = async (job, _index, ctx = {}) => {
    // The pause is for publishers: after a paper that only used free sources one second is enough.
    // Papers of one publisher come in a row, so it gets a longer one: ScienceDirect stops giving PDFs otherwise.
    const publisher = checkKey(job);
    const pause = publisher && publisher === lastPublisher ? Math.max(paceMs, SAME_PUBLISHER_PACE_MS) : paceMs;
    if (executedCount > 0 && paceMs > 0) await sleepImpl(touchedPublisher ? pause : Math.min(paceMs, 1000));
    lastPublisher = publisher;
    executedCount++;
    touchedPublisher = true;
    const env = buildVendorEnv(settings, {
      direct: direct || Boolean(ctx.direct),
      unpaywallEmail,
      runtimeDir,
      institutionalBlock: ctx.institutionalBlock || null,
      background,
      publisherSignIn: Boolean(ctx.publisher),
      schoolNetwork: Boolean(schoolNetwork),
    });
    const vendorArgs = buildVendorArgs({
      dois: job.kind === "dois" ? job.dois : [],
      title: job.kind === "title" ? job.title : "",
      outDir,
      includeSi,
      siOnly: Boolean(ctx.siOnly),
      proxyUrl,
      unpaywallEmail,
      openAccessOnly,
      debug,
    });
    const start = () => runVendorBatchAsync(vendorArgs, env, { timeoutMs: paperTimeoutMs, signal, onChild });
    let run = await start();
    // A crash without any answer is usually a one-off: once more before giving up.
    if (!run.parsed && !run.aborted && !run.timedOut) run = await start();
    if (run.aborted) {
      const base = job.kind === "dois" ? { doi: job.dois[0] } : { title: job.title };
      return [{ ...base, status: "failed_after_retry", si_requested: includeSi, err: "下载已取消" }];
    }
    if (run.timedOut) {
      const base = job.kind === "dois" ? { doi: job.dois[0] } : { title: job.title };
      return [{
        ...base,
        status: "failed_after_retry",
        si_requested: includeSi,
        timed_out: true,
        err: `单篇下载超时（超过 ${Math.round(paperTimeoutMs / 60000)} 分钟）`,
      }];
    }
    if (!run.parsed || !Array.isArray(run.parsed.results)) {
      // Review #4: take the tail of stderr where the actual error lives.
      const rawMsg = (run.stderr || run.stdout || `exit code ${run.code}`).trim();
      const msg = rawMsg.length > 800 ? `${rawMsg.slice(0, 500)} … ${rawMsg.slice(-300)}` : rawMsg;
      if (job.kind === "dois") {
        return job.dois.map((doi) => ({ doi, status: "failed_after_retry", si_requested: includeSi, err: msg }));
      }
      return [{ title: job.title, status: "failed_after_retry", si_requested: includeSi, err: msg }];
    }
    return run.parsed.results;
  };

  const runJobOnce = async (job, index, ctx = {}) => {
    if (typeof opts.runJob === "function") {
      if (executedCount > 0 && paceMs > 0) {
        await sleepImpl(paceMs);
      }
      executedCount++;
      return opts.runJob(job, index, ctx);
    }
    return defaultRunJob(job, index, ctx);
  };

  // Papers of DIRECT_PUBLISHERS always skip WebVPN. On the school's own network every publisher does,
  // and WebVPN is only the second try.
  const openedSignIn = new Set();
  const runJob = async (job, index, ctx = {}) => {
    const publisher = ctx.publisher || publisherFor(job);
    if (!publisher) {
      if (ctx.direct || !viaSchoolNetwork(job)) return runJobOnce(job, index, ctx);
      const first = await runJobOnce(job, index, { ...ctx, direct: true });
      const r = first?.[0];
      if (!DIRECT_MISS_STATUSES.has(r?.status) || ctx.institutionalBlock || webvpnLoggedOut || openAccessOnly || signal?.aborted
        || isProxyUnavailableResult(r, proxyPort)) return first;
      const second = await runJobOnce(job, index, ctx);
      const s = second?.[0]?.status;
      return isSuccessStatus(s) || VERIFICATION_STATUSES.has(s) || s === "library_no_permission" ? second : first;
    }
    const results = await runJobOnce(job, index, { ...ctx, direct: true, publisher });
    for (const r of results || []) {
      if (r.status !== "carsi_waiting_user" && r.si?.status !== "carsi_waiting_user") continue;
      r.publisher_signin = publisher.id;
      if (!background && !openedSignIn.has(publisher.id)) {
        openedSignIn.add(publisher.id);
        await openSignInImpl(publisher.id).catch(() => {});
      }
    }
    return results;
  };

  // An open-access paper needs no school access: if its publisher's check gets stuck behind
  // WebVPN, open the same page once without WebVPN. Subscription papers are never sent this way,
  // except for DIRECT_PUBLISHERS (reached here when the paper was given by title).
  const retryOpenAccessDirect = async (job, results) => {
    const r = results?.[0];
    const stuck = r && NOTHING_TO_CLICK_RE.test(r.reason || "") && !r.held_back;
    if (!stuck || goesDirect(job) || openAccessOnly || settings.access_mode !== "webvpn" || signal?.aborted) return results;
    const publisher = publisherFor(job, r);
    if (!publisher && r.oa_attempt?.assessment !== "confirmed_oa") return results;
    if (opts.onLog) opts.onLog("经 WebVPN 打开时验证页卡住了，改为不经 WebVPN 直接打开再试一次……");
    const again = await runJob(job, 1, { institutionalBlock: null, siOnly: false, direct: true, publisher });
    if (publisher && again?.[0]) return again;
    return isSuccessStatus(again?.[0]?.status) ? again : results;
  };

  const notifyOpts = { desktopNotify, notifyImpl, notifiedKeys, announcedWebvpnOnce };
  // While a check is open the user has already been told once; the rest would only repeat it.
  const announce = (job, r) => {
    if (!(needsCheck(r) && openChecks.has(checkKey(job, r)))) announceUserActions([r], opts.onLog, notifyOpts);
  };

  const detectSchoolNetwork = async () => {
    if (schoolNetwork !== null) return;
    schoolNetwork = openAccessOnly ? false : Boolean(await schoolNetworkImpl().catch(() => false));
    if (schoolNetwork && opts.onLog) opts.onLog("检测到正在使用学校网络：直接访问出版商，不经 WebVPN");
  };

  const restMs = (job) => (openAccessOnly || currentInstitutionalBlock(job) ? 0 : publisherRestMs(runtimeDir, checkKey(job), nowImpl()));
  /** Leave a publisher alone for as long as its limit asks. */
  const waitForTurn = async (job) => {
    const ms = restMs(job);
    if (ms <= 0) return;
    const message = `${PUBLISHER_BURST[checkKey(job)].name} 刚下得比较密，歇约 ${Math.ceil(ms / 60_000)} 分钟再接着下，不用操作`;
    if (opts.onLog) opts.onLog(message);
    for (let left = ms; left > 0 && !signal?.aborted; left -= 15_000) {
      reportProgress(message);
      await sleepImpl(Math.min(left, 15_000));
    }
  };

  /** One paper from start to finish, with its retries, quota count and check handling. */
  const fetchPaper = async (job, index, instBlock) => {
    let results = await runJob(job, index, { institutionalBlock: instBlock, siOnly: false });
    if (signal?.aborted) return null;
    results = await retryTransientOnce(job, results, (j, idx) => runJob(j, idx, { institutionalBlock: currentInstitutionalBlock(j), siOnly: false }), opts.onLog, openAccessOnly, { sleepImpl });
    results = await retryOpenAccessDirect(job, results);
    const liveState = await markLiveWebvpn(results, { probeWebVpnImpl, knownLoggedOut: webvpnLoggedOut });
    if (liveState === false) {
      webvpnLoggedOut = true;
      webvpnChecked = true;
    }
    const r = results?.[0] || {
      ...(job.kind === "dois" ? { doi: job.dois[0] } : { title: job.title }),
      status: "failed_after_retry",
      si_requested: includeSi,
    };
    if (instBlock?.held_back && r.status === instBlock.status && !r.url) {
      Object.assign(r, { url: instBlock.url, held_back: true });
    }
    touchedPublisher = isInstitutionalResult(r, proxyPort);
    if (touchedPublisher) recordUsageEvent(runtimeDir, nowImpl(), checkKey(job, r));
    noteWaitingPublisher(job, r);
    return r;
  };

  /** Supplements only, for a paper whose PDF is already there. Updates `slot`; false = cancelled. */
  const fetchSiFor = async (slot, job, index) => {
    const results = await runJob(job, index, { institutionalBlock: null, siOnly: true });
    if (signal?.aborted) return false;
    const liveState = await markLiveWebvpn(results, { probeWebVpnImpl, knownLoggedOut: webvpnLoggedOut });
    if (liveState === false) {
      webvpnLoggedOut = true;
      webvpnChecked = true;
    }
    const r = results?.[0] || {};
    slot.si = r.si || { status: r.status || "fetch_failed", count: 0, downloaded: 0, found: 0, reason: r.reason || r.err || "" };
    if ((slot.si.downloaded || slot.si.count || 0) > 0) slot.status = "downloaded_with_si";
    recordUsageEvent(runtimeDir, nowImpl(), checkKey(job, slot));
    noteWaitingPublisher(job, slot);
    return true;
  };

  /** Run the papers that were held back for a check the user has passed in the meantime. */
  const resumePassedChecks = async () => {
    for (const [key, check] of [...openChecks]) {
      if (check.result === null) continue;
      openChecks.delete(key);
      if (!check.result) continue;
      waitingPublishers.delete(key);
      if (opts.onLog) opts.onLog("验证已通过，接着下载……");
      if (!opts.runJob) {
        if (check.result !== "passed") await closeProxyTab(proxyUrl, check.result);
        const next = [...openChecks.values()].find((c) => c.tabId && c.result === null);
        if (next) await frontProxyTab(proxyUrl, next.tabId); // show the next one that needs a click
      }
      lastPublisher = ""; // no long pause now: the user is still looking
      // The window stays until one paper is through: the publisher may want a second check right away.
      let windowDone = Boolean(opts.runJob);
      const putWindowAway = async () => {
        if (windowDone) return;
        windowDone = true;
        if (!openChecks.size) await minimizeBrowserWindow(proxyUrl);
      };
      for (const job of jobs) {
        const r = slots[job.slotIndex];
        if (!needsCheck(r) || checkKey(job, r) !== key) continue;
        // The tab the user has just cleared saves its PDF by itself; asking again could bring up another check.
        const kept = !force && job.kind === "dois" && !isSuccessStatus(r.status) ? findSavedPdf(outDir, job.dois[0]) : "";
        if (kept) {
          slots[job.slotIndex] = {
            doi: r.doi || job.dois[0], status: "downloaded", route: r.route || "web_access", url: r.url || "",
            file: kept, bytes: fs.statSync(kept).size, format: "pdf", si_requested: includeSi,
          };
          if (includeSi && !currentInstitutionalBlock(job)) await fetchSiFor(slots[job.slotIndex], job, 1);
          persistProgress();
          reportProgress(job.dois[0]);
          await putWindowAway();
          continue;
        }
        const block = currentInstitutionalBlock(job);
        if (signal?.aborted || block?.held_back) break; // the publisher asked again
        await waitForTurn(job);
        if (signal?.aborted) break;
        if (isSuccessStatus(r.status)) {
          if (!block) await fetchSiFor(r, { ...job, kind: "dois", dois: [r.doi] }, 1);
        } else {
          const again = await fetchPaper(job, 1, block);
          if (again) slots[job.slotIndex] = again;
        }
        persistProgress();
        reportProgress(r.doi || r.title || "");
        await putWindowAway();
      }
      await putWindowAway();
    }
  };

  try {
    // G13 + G11: If proxy is already alive at batch start, GC stale tabs and pre-probe WebVPN once.
    if (!openAccessOnly && (await isProxyAliveImpl())) {
      await gcProxyImpl(proxyUrl);
      if (!direct && settings.access_mode === "webvpn") {
        const probed = await probeWebVpnImpl().catch(() => ({ logged_in: null }));
        webvpnChecked = true;
        if (probed?.logged_in === false) {
          webvpnLoggedOut = true;
        }
      }
    }

    // Pass 1
    for (let i = 0; i < jobs.length; i++) {
      if (signal?.aborted) break;
      const job = jobs[i];
      lock.update(i + 1, jobs.length);

      if (job.kind === "url") {
        slots[job.slotIndex] = { title: job.title, status: "metadata_ambiguous", reason: "这个链接里没有 DOI，请改用 DOI 或完整题名", si_requested: includeSi };
        completedCount++;
        persistProgress();
        reportProgress(job.title);
        continue;
      }

      // G12: Skip already-downloaded valid PDFs unless --force is set.
      if (!force && job.kind === "dois") {
        const doi = job.dois[0];
        const existingPath = findSavedPdf(outDir, doi);
        if (existingPath) {
          const stat = fs.statSync(existingPath);
          slots[job.slotIndex] = {
            doi,
            status: "already_downloaded",
            file: existingPath,
            bytes: stat.size,
            format: "pdf",
            si_requested: includeSi,
          };
          if (includeSi && !openAccessOnly && !hasSavedSi(outDir, doi)) {
            persistProgress();
            needBrowserJobs.push({ slotIndex: job.slotIndex, job, mode: "si_only" });
            continue;
          }
          completedCount++;
          persistProgress();
          reportProgress(`跳过已下载 ${doi}`);
          continue;
        }
      }

      if (restMs(job) > 0) {
        const next = jobs.findIndex((x, k) => k > i && restMs(x) <= 0);
        if (next > 0) {
          jobs.splice(i, 0, ...jobs.splice(next, 1)); // another publisher's paper goes first
          i--;
          continue;
        }
        if (background) {
          slots[job.slotIndex] = { doi: job.dois[0], status: "rate_limited_local", reason: "这家出版社刚下得比较密，过一会儿后台自动再试", si_requested: includeSi };
          completedCount++;
          persistProgress();
          continue;
        }
        await waitForTurn(job);
        if (signal?.aborted) break;
      }

      await detectSchoolNetwork();
      const instBlock = openAccessOnly ? null : currentInstitutionalBlock(job);
      // Chinese title-only jobs only use CNKI (institutional): short-circuit cleanly when blocked.
      if (instBlock && job.kind === "title" && looksChineseText(job.title)) {
        const r = {
          title: job.title,
          ...instBlock,
          route: "cnki",
          si_requested: includeSi,
          _precheck_skipped: true,
        };
        slots[job.slotIndex] = r;
        announceUserActions([r], opts.onLog, notifyOpts);
        completedCount++;
        persistProgress();
        reportProgress(job.title);
        continue;
      }

      const r = await fetchPaper(job, i, instBlock);
      if (!r) break;

      if (!openAccessOnly && isProxyUnavailableResult(r, proxyPort)) {
        needBrowserJobs.push({ slotIndex: job.slotIndex, job, mode: "full" });
      } else if (!openAccessOnly && isSiProxyUnavailableResult(r, includeSi, proxyPort) && r.doi) {
        // G4: Main PDF succeeded via OA/API; schedule SI-only browser fetch.
        slots[job.slotIndex] = r;
        persistProgress();
        needBrowserJobs.push({ slotIndex: job.slotIndex, job: { ...job, kind: "dois", dois: [r.doi] }, mode: "si_only" });
      } else {
        slots[job.slotIndex] = r;
        announce(job, r);
        completedCount++;
        persistProgress();
        reportProgress(r.doi || r.title || "");
      }
      await resumePassedChecks();
    }

    // Pass 2: institutional browser jobs (full download or SI-only)
    if (needBrowserJobs.length > 0 && !signal?.aborted) {
      let browserOk = true;
      let browserErrMsg = "";
      try {
        if (opts.onLog) opts.onLog("检测到需要机构浏览器路线，正在启动 LitFetch 专用浏览器和 CDP 代理...");
        await ensureBrowserImpl(settings);
        browserStarted = true;
        await gcProxyImpl(proxyUrl);
        // G11: Pre-probe WebVPN once before starting institutional batch.
        if (!direct && settings.access_mode === "webvpn" && !webvpnChecked) {
          const probed = await probeWebVpnImpl().catch(() => ({ logged_in: null }));
          webvpnChecked = true;
          if (probed?.logged_in === false) {
            webvpnLoggedOut = true;
          }
        }
      } catch (err) {
        // G11: Never throw on browser/proxy startup failure; preserve already completed items.
        browserOk = false;
        browserErrMsg = `启动专用浏览器或 CDP 代理失败：${err?.message || err}`;
        if (opts.onLog) opts.onLog(browserErrMsg);
      }

      if (!browserOk) {
        for (const item of needBrowserJobs) {
          if (item.mode === "si_only" && slots[item.slotIndex]) {
            slots[item.slotIndex].si = { status: "fetch_failed", count: 0, downloaded: 0, found: 0, reason: browserErrMsg };
          } else {
            const base = item.job.kind === "dois" ? { doi: item.job.dois[0] } : { title: item.job.title };
            slots[item.slotIndex] = { ...base, status: "failed_after_retry", si_requested: includeSi, err: browserErrMsg };
          }
          completedCount++;
          persistProgress();
          reportProgress(item.job.dois?.[0] || item.job.title || "");
        }
      } else {
        for (let i = 0; i < needBrowserJobs.length; i++) {
          if (signal?.aborted) break;
          const item = needBrowserJobs[i];
          lock.update(Math.min(jobs.length, completedCount + 1), jobs.length);

          await waitForTurn(item.job);
          if (signal?.aborted) break;
          // G11 + S4: Check WebVPN logout & local usage quota before each institutional job.
          const instBlock = currentInstitutionalBlock(item.job);
          if (instBlock) {
            if (item.mode === "si_only" && slots[item.slotIndex]) {
              slots[item.slotIndex].si = {
                status: instBlock.status,
                count: 0,
                downloaded: 0,
                found: 0,
                reason: instBlock.reason,
                ...(instBlock.webvpn_logged_in === false ? { webvpn_logged_in: false } : {}),
              };
              announce(item.job, slots[item.slotIndex]);
            } else {
              const base = item.job.kind === "dois" ? { doi: item.job.dois[0] } : { title: item.job.title };
              // Without school access a free accepted manuscript may still do; held-back papers come again later.
              const r = (!instBlock.held_back && !isChineseTitle(item.job) && (await fetchPaper(item.job, i + 1, instBlock)))
                || { ...base, ...instBlock, si_requested: includeSi, _precheck_skipped: true };
              slots[item.slotIndex] = r;
              announce(item.job, r);
            }
            completedCount++;
            persistProgress();
            reportProgress(item.job.dois?.[0] || item.job.title || "");
            continue;
          }

          if (item.mode === "si_only" && slots[item.slotIndex]) {
            if (!(await fetchSiFor(slots[item.slotIndex], item.job, i + 1))) break;
          } else {
            const r = await fetchPaper(item.job, i + 1, null);
            if (!r) break;
            slots[item.slotIndex] = r;
          }
          announce(item.job, slots[item.slotIndex]);

          completedCount++;
          persistProgress();
          reportProgress(item.job.dois?.[0] || item.job.title || "");
          await resumePassedChecks();
        }
      }
    }

    // Everything else is done; give the user the rest of the time for the checks still open.
    mainPassRunning = false;
    while (openChecks.size && !signal?.aborted) {
      reportProgress("等你在浏览器里完成验证");
      await Promise.race([...[...openChecks.values()].map((c) => c.wait), abortedPromise(signal)]);
      await resumePassedChecks();
    }

    const collected = slots.filter(Boolean);
    const seconds = (nowImpl() - t0) / 1000;
    const summary = summarizeResults(collected, seconds);
    const indexPath = path.join(outDir, "index.json");
    const warnings = [];
    const keep = (what, write) => {
      try {
        return write();
      } catch (err) {
        warnings.push(`${what}没写成（文件可能正被别的程序打开）：${err?.message || err}`);
        return null;
      }
    };
    const record = !background || collected.some((r) => isSuccessStatus(r.status));
    if (record) {
      keep("清单", () => writeBatchManifest(manifestPath, { request: requestMeta, results: collected, seconds, nowMs: nowImpl() }));
      keep("累计索引", () => updateDownloadIndex(outDir, collected, { manifestPath, nowMs: nowImpl() }));
    }
    const autoRetry = background ? [] : keep("待办队列", () => planAutoRetries({
      jobs, slots, outDir, runtimeDir, includeSi, direct,
      enabled: settings.auto_retry !== false && !signal?.aborted,
      nowMs: nowImpl(),
      quotaFreeAt: currentQuota().retryAtMs || 0,
      startWorker: opts.startRetryWorkerImpl || (opts.runtimeDir ? () => {} : startRetryWorkerIfNeeded),
    })) || [];

    return {
      summary,
      manifest: manifestPath,
      index: indexPath,
      browser_started: browserStarted,
      include_si: includeSi,
      cancelled: Boolean(signal?.aborted),
      user_actions: userActionsForResults(collected),
      auto_retry: autoRetry,
      ...(warnings.length ? { warnings } : {}),
      results: collected.map(formatResultItem),
    };
  } finally {
    checksAbort.abort();
    lock.release();
  }
}

function abortedPromise(signal) {
  return new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
}

function proxyAuthHeaders(extra = {}) {
  const headers = { ...extra };
  const token = readProxyToken();
  if (token) headers["X-LitFetch-Token"] = token;
  return headers;
}

/**
 * Real WebVPN login probe (S3): open a fresh background tab to the WebVPN portal root,
 * wait for redirects to complete, and check whether it landed on a login page.
 */
export async function probeWebVpnLogin(proxyUrl, base = DEFAULT_WEBVPN_BASE, loginHosts = []) {
  let tempTarget = "";
  try {
    const createdRes = await fetch(`${proxyUrl}/new`, {
      method: "POST",
      body: base,
      headers: proxyAuthHeaders(),
      signal: AbortSignal.timeout(15000),
    });
    if (!createdRes.ok) {
      throw new Error(`HTTP ${createdRes.status}`);
    }
    const created = await createdRes.json();
    tempTarget = created.targetId || "";
    if (!tempTarget) {
      return { logged_in: null, probe_url: "", note: "探测失败：未能打开临时标签页" };
    }

    const deadline = Date.now() + 15000;
    let lastInfo = null;
    while (Date.now() < deadline) {
      const infoRes = await fetch(`${proxyUrl}/info?target=${encodeURIComponent(tempTarget)}`, {
        headers: proxyAuthHeaders(),
        signal: AbortSignal.timeout(8000),
      });
      if (infoRes.ok) {
        lastInfo = await infoRes.json();
        if (lastInfo?.ready === "complete") break;
      }
      await sleep(800);
    }

    const probeUrl = lastInfo?.url || "";
    if (isSchoolLoginUrl(probeUrl, { base, loginHosts })) {
      return {
        logged_in: false,
        probe_url: probeUrl,
        note: "跳转到登录页，未登录或登录已过期",
      };
    }
    if (isWebVpnUrl(probeUrl, base)) {
      return {
        logged_in: true,
        probe_url: probeUrl,
        note: "已登录（访问首页未跳转到登录页）",
      };
    }
    return {
      logged_in: false,
      probe_url: probeUrl,
      note: probeUrl ? `跳转到了非 WebVPN 页面：${probeUrl}` : "未能读取当前页面 URL",
    };
  } catch (err) {
    return {
      logged_in: null,
      probe_url: "",
      note: `探测失败：${err?.message || err}`,
    };
  } finally {
    if (tempTarget) {
      await fetch(`${proxyUrl}/close?target=${encodeURIComponent(tempTarget)}`, {
        headers: proxyAuthHeaders(),
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    }
  }
}

export async function openLoginPage(settings = loadSettings()) {
  if (!isWebVpnConfigured(settings.webvpn?.base)) {
    throw new Error("还没有设置学校 WebVPN。请先运行：litfetch school <学校 WebVPN 网址>");
  }
  ensureSchoolConfig(settings);
  const base = settings.webvpn?.base || DEFAULT_WEBVPN_BASE;
  const loginUrl = settings.webvpn?.login_url || `${base}/login`;
  const started = await ensureBrowserAndProxy(settings, { openUrl: loginUrl });
  const proxyUrl = started.proxyUrl;

  // S3: always verify login status via real portal probe, never by inspecting stale tabs.
  const probe = await probeWebVpnLogin(proxyUrl, base, settings.webvpn?.login_hosts || []);
  if (probe.logged_in === true) {
    return {
      ok: true,
      already_logged_in: true,
      proxy_url: proxyUrl,
      login_url: loginUrl,
      current_url: probe.probe_url,
      message: "探测确认 WebVPN 已登录。",
    };
  }

  // Confirmed not logged in (or probe inconclusive): open login page and bring it to front.
  let loginTargetId = "";
  try {
    const newRes = await fetch(`${proxyUrl}/new`, {
      method: "POST",
      body: loginUrl,
      headers: proxyAuthHeaders(),
      signal: AbortSignal.timeout(15000),
    });
    if (newRes.ok) {
      const created = await newRes.json();
      loginTargetId = created?.targetId || "";
    }
    if (loginTargetId) {
      await fetch(`${proxyUrl}/front?target=${encodeURIComponent(loginTargetId)}`, {
        headers: proxyAuthHeaders(),
        signal: AbortSignal.timeout(10000),
      }).catch(() => {});
    }
  } catch {
    // Browser was already started with initialUrl.
  }

  return {
    ok: true,
    already_logged_in: false,
    proxy_url: proxyUrl,
    login_url: loginUrl,
    target_id: loginTargetId,
    message: "请在弹出的浏览器里自己登录（含动态口令）。登录完成后可运行 litfetch status 检查状态。",
  };
}

/** Open a publisher's own school sign-in page and bring it to the front. The user signs in there. */
export async function openPublisherLogin(id, settings = loadSettings()) {
  const publisher = directPublisherById(id);
  if (!publisher) throw new Error(`不认识的出版社：${id}（目前只有 rsc）`);
  const { proxyUrl } = await ensureBrowserAndProxy(settings);
  const res = await fetch(`${proxyUrl}/new`, {
    method: "POST",
    body: publisher.signInUrl,
    headers: proxyAuthHeaders(),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`打不开 ${publisher.name} 的登录页（HTTP ${res.status}）`);
  const { targetId } = await res.json();
  await fetch(`${proxyUrl}/front?target=${encodeURIComponent(targetId)}`, {
    headers: proxyAuthHeaders(),
    signal: AbortSignal.timeout(10000),
  }).catch(() => {});
  return {
    ok: true,
    publisher: publisher.id,
    login_url: publisher.signInUrl,
    target_id: targetId,
    message: `已打开 ${publisher.name} 的机构登录页：请在里面选你的学校并自己登录，页面顶部出现学校名就是登录好了，然后重新下载。`,
  };
}

async function proxyTargets(proxyUrl) {
  const res = await fetch(`${proxyUrl}/targets`, { headers: proxyAuthHeaders(), signal: AbortSignal.timeout(10000) });
  return res.ok ? res.json() : null;
}

async function frontProxyTab(proxyUrl, targetId) {
  await fetch(`${proxyUrl}/front?target=${encodeURIComponent(targetId)}`, {
    headers: proxyAuthHeaders(),
    signal: AbortSignal.timeout(10000),
  }).catch(() => {});
}

/** Look (never click) whether a tab still shows a verification page. */
async function tabShowsCheck(proxyUrl, targetId) {
  const page = (await evalJs(proxyUrl, targetId, wallSignalsExpr(), 10000)) || {};
  return VERIFICATION_STATUSES.has(classifyWall(page.url || "", page.title || "", "", page)?.status);
}

async function closeProxyTab(proxyUrl, targetId) {
  await fetch(`${proxyUrl}/close?target=${encodeURIComponent(targetId)}`, {
    headers: proxyAuthHeaders(),
    signal: AbortSignal.timeout(10000),
  }).catch(() => {});
}

export async function minimizeBrowserWindow(proxyUrl) {
  // Keep the LitFetch browser out of the way after login; it only needs to be seen
  // again for a new login or a publisher verification page.
  try {
    await fetch(`${proxyUrl}/minimize`, {
      headers: proxyAuthHeaders(),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    // Not fatal: the window just stays where it is.
  }
}

export async function waitForLogin({ timeoutMs = 5 * 60 * 1000, pollMs = 3000, onLog } = {}) {
  const settings = loadSettings();
  const opened = await openLoginPage(settings);
  const signedIn = () => {
    wakeRetries(RUNTIME_DIR, "login");
    startRetryWorkerIfNeeded();
  };
  if (opened.already_logged_in) {
    signedIn();
    await minimizeBrowserWindow(opened.proxy_url);
    return { ok: true, logged_in: true, url: opened.current_url, message: "已登录（浏览器已最小化，别关它）" };
  }
  if (onLog) onLog("请在弹出的浏览器里自己登录（含动态口令）");

  const deadline = Date.now() + timeoutMs;
  const base = settings.webvpn?.base || DEFAULT_WEBVPN_BASE;
  const loginHosts = settings.webvpn?.login_hosts || [];
  while (Date.now() < deadline) {
    await sleep(pollMs);
    // While the login tab still shows a login page, just wait: opening probe tabs during
    // the CAS/OTP steps could disturb the login. Probe only once that tab has moved on.
    if (opened.target_id) {
      const info = await fetch(`${opened.proxy_url}/info?target=${encodeURIComponent(opened.target_id)}`, {
        headers: proxyAuthHeaders(),
        signal: AbortSignal.timeout(8000),
      }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      // Many schools sign in on another host, so anything outside WebVPN counts as "still signing in".
      if (info?.url && (!isWebVpnUrl(info.url, base) || isSchoolLoginUrl(info.url, { base, loginHosts }))) continue;
    }
    const probe = await probeWebVpnLogin(opened.proxy_url, base, loginHosts);
    if (probe.logged_in === true) {
      signedIn();
      await minimizeBrowserWindow(opened.proxy_url);
      return { ok: true, logged_in: true, url: probe.probe_url, message: "已登录（浏览器已最小化，别关它）" };
    }
  }
  return {
    ok: false,
    logged_in: false,
    message: "等待登录超时（5 分钟）。请确认已在浏览器完成登录后重试。",
  };
}

export async function getAccessStatus() {
  startRetryWorkerIfNeeded();
  const settings = loadSettings();
  const chromePort = settings.chrome_port || DEFAULT_CHROME_PORT;
  const proxyPort = settings.proxy_port || DEFAULT_PROXY_PORT;
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  const pids = readPids();
  const browserRunning = await isChromePortAlive(chromePort);
  const proxyRunning = await isProxyPortAlive(proxyPort, { chromePort });

  let webvpnLoggedIn = null;
  let webvpnProbeUrl = "";
  let webvpnNote = "";

  if (!isWebVpnConfigured(settings.webvpn?.base)) {
    webvpnNote = "未设置学校 WebVPN（校外使用请运行 litfetch school <网址>）";
  } else if (browserRunning && proxyRunning) {
    const base = settings.webvpn?.base || DEFAULT_WEBVPN_BASE;
    const probe = await probeWebVpnLogin(proxyUrl, base, settings.webvpn?.login_hosts || []);
    webvpnLoggedIn = probe.logged_in;
    webvpnProbeUrl = probe.probe_url;
    webvpnNote = probe.note;
    if (webvpnLoggedIn === true) wakeRetries(RUNTIME_DIR, "login");
  } else {
    webvpnNote = "专用浏览器或 CDP 代理未运行（运行 litfetch login 启动并登录）";
  }

  const events = readUsageEvents(RUNTIME_DIR, Date.now());
  const { paceSeconds, maxBatch, institutionalPerHour, institutionalPerDay } = clampRateSettings(settings);
  const quota = checkUsageQuota(events, Date.now(), {
    perHour: institutionalPerHour,
    perDay: institutionalPerDay,
  });

  return {
    browser: {
      running: browserRunning,
      port: chromePort,
      pid: pids.browserPid || null,
    },
    proxy: {
      running: proxyRunning,
      port: proxyPort,
      pid: pids.proxyPid || null,
    },
    webvpn: {
      base: settings.webvpn?.base || DEFAULT_WEBVPN_BASE,
      logged_in: webvpnLoggedIn,
      probe_url: webvpnProbeUrl,
      note: webvpnNote,
    },
    usage: {
      institutional_last_hour: quota.allowed ? quota.hourCount : quota.count,
      institutional_per_hour: institutionalPerHour,
      institutional_last_day: events.length,
      institutional_per_day: institutionalPerDay,
      allowed: quota.allowed,
    },
    finished_in_background: readBackgroundDone(RUNTIME_DIR).map((x) => ({ item: x.item, out_dir: x.out_dir, at: formatLocalDateTime(x.at) })),
    auto_retry: readRetryQueue(RUNTIME_DIR).map((x) => ({
      item: x.item,
      waits_for: x.waits_for || "",
      state: x.state,
      attempts: x.attempts,
      next_at: x.next_at ? formatLocalDateTime(x.next_at) : "",
    })),
    config: {
      settings_file: SETTINGS_FILE,
      school_file_exists: fs.existsSync(SCHOOL_FILE),
      school: settings.school,
      access_mode: settings.access_mode,
      download_dir: settings.download_dir,
      default_si: Boolean(settings.default_si),
      prefer_published_version: settings.prefer_published_version !== false,
      desktop_notify: settings.desktop_notify !== false,
      auto_retry: settings.auto_retry !== false,
      max_batch: maxBatch,
      pace_seconds: paceSeconds,
      institutional_per_hour: institutionalPerHour,
      institutional_per_day: institutionalPerDay,
      unpaywall_email: settings.open_access?.contact_email || "",
      credentials: readMaskedCredentials(),
    },
  };
}

/**
 * G11: Read cumulative <download_dir>/index.json (falling back to legacy manifest.json).
 */
export function listDownloads({ outDir, items = [], status = "", limit = 0 } = {}) {
  const all = readAllDownloads({ outDir });
  const wanted = new Set(normalizeItems(items).map((x) => x.value.toLowerCase()));
  let results = all.results;
  if (wanted.size) results = results.filter((r) => wanted.has(r.doi.toLowerCase()) || wanted.has(r.title.toLowerCase()));
  if (status === "downloaded") results = results.filter((r) => isPdfOrNativeSuccess(r.status));
  if (status === "missing") results = results.filter((r) => !isPdfOrNativeSuccess(r.status));
  const matched = results.length;
  if (limit > 0) results = results.slice(-limit);
  return { ...all, matched, shown: results.length, results };
}

function readAllDownloads({ outDir } = {}) {
  const settings = loadSettings();
  const dir = path.resolve(outDir || settings.download_dir || DOWNLOADS_DIR);
  const indexPath = path.join(dir, "index.json");
  if (fs.existsSync(indexPath)) {
    const data = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    const results = Array.isArray(data.results) ? data.results.map(formatResultItem) : [];
    return {
      out_dir: dir,
      index: indexPath,
      manifest: indexPath,
      exists: true,
      updated_at: data.updated_at || "",
      summary: data.summary || {
        total: results.length,
        downloaded: results.filter((r) => isPdfOrNativeSuccess(r.status)).length,
        html_only: results.filter((r) => r.status === "full_text_html_available").length,
      },
      results,
    };
  }
  const legacyManifest = path.join(dir, "manifest.json");
  if (fs.existsSync(legacyManifest)) {
    const data = JSON.parse(fs.readFileSync(legacyManifest, "utf8"));
    const results = Array.isArray(data.results) ? data.results.map(formatResultItem) : [];
    return {
      out_dir: dir,
      index: indexPath,
      manifest: legacyManifest,
      exists: true,
      generated_at: data.generated_at || "",
      summary: data.summary || {
        total: results.length,
        downloaded: results.filter((r) => isPdfOrNativeSuccess(r.status)).length,
        html_only: results.filter((r) => r.status === "full_text_html_available").length,
      },
      results,
    };
  }
  return {
    out_dir: dir,
    index: indexPath,
    manifest: indexPath,
    exists: false,
    summary: { total: 0, downloaded: 0, html_only: 0 },
    results: [],
  };
}

export async function stopAll() {
  return stopManagedProcesses();
}

export function runKeysCommand(subArgs) {
  const settings = loadSettings();
  if (subArgs.some((a) => a === "--api-key" || a.startsWith("--api-key="))) {
    throw new Error("为避免密钥泄露，请不要通过命令行参数传 --api-key；直接使用隐藏提示输入或 --stdin。");
  }
  const python = findPython();
  const res = spawnSync(python, [VENDOR_CREDS_SCRIPT, ...subArgs], {
    env: buildVendorEnv(settings),
    stdio: "inherit",
    windowsHide: false,
  });
  return res.status ?? 1;
}

export function runEmailCommand(address) {
  if (!address || !address.includes("@")) {
    throw new Error("请输入合法的邮箱地址");
  }
  const settings = loadSettings();
  const python = findPython();
  const res = spawnSync(python, [VENDOR_CREDS_SCRIPT, "contact-email", address], {
    env: buildVendorEnv(settings),
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error((res.stderr || res.stdout || "设置邮箱失败").trim());
  }
  return (res.stdout || "").trim();
}

export { RUNTIME_DIR, LITFETCH_ROOT };
