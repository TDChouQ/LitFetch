import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const LITFETCH_ROOT = path.resolve(MODULE_DIR, "..");
// LITFETCH_RUNTIME_DIR lets tests use their own profile/pids so they can never touch
// the user's live, logged-in LitFetch browser.
export const RUNTIME_DIR = process.env.LITFETCH_RUNTIME_DIR
  ? path.resolve(process.env.LITFETCH_RUNTIME_DIR)
  : path.join(LITFETCH_ROOT, ".runtime");
export const DEFAULT_CHROME_PORT = 9333;
export const DEFAULT_PROXY_PORT = 3466;
export const PROFILE_DIR = path.join(RUNTIME_DIR, "chrome-profile");
export const PIDS_FILE = path.join(RUNTIME_DIR, "pids.json");
export const PROXY_TOKEN_FILE = path.join(RUNTIME_DIR, "proxy-token");
export const PROXY_LOG_FILE = path.join(RUNTIME_DIR, "cdp-proxy.log");
export const PROXY_SCRIPT = path.join(MODULE_DIR, "cdp-proxy.mjs");

export function readProxyToken() {
  const fromEnv = String(process.env.LITFETCH_PROXY_TOKEN || "").trim();
  if (fromEnv) return fromEnv;
  try {
    if (fs.existsSync(PROXY_TOKEN_FILE)) {
      return fs.readFileSync(PROXY_TOKEN_FILE, "utf8").trim();
    }
  } catch {}
  return "";
}

export function extractBrowserId(wsUrl = "") {
  const m = /\/devtools\/browser\/([^/?#]+)/i.exec(String(wsUrl || ""));
  return m ? m[1] : "";
}

export async function getChromeVersionInfo(chromePort = DEFAULT_CHROME_PORT, timeoutMs = 2000) {
  try {
    const res = await fetch(`http://127.0.0.1:${chromePort}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.Browser && !data?.webSocketDebuggerUrl) return null;
    return {
      browser: data.Browser || "",
      webSocketDebuggerUrl: data.webSocketDebuggerUrl || "",
      browserId: extractBrowserId(data.webSocketDebuggerUrl || ""),
    };
  } catch {
    return null;
  }
}

export function locateBrowser(customPath = "") {
  if (customPath && fs.existsSync(customPath)) {
    return customPath;
  }
  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    localAppData ? path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe") : "",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "";
}

export function readPids() {
  if (!fs.existsSync(PIDS_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(PIDS_FILE, "utf8")) || {};
  } catch {
    return {};
  }
}

export function writePids(data) {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const merged = { ...readPids(), ...data, updatedAt: new Date().toISOString() };
  fs.writeFileSync(PIDS_FILE, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  return merged;
}

export function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function isChromePortAlive(
  chromePort = DEFAULT_CHROME_PORT,
  timeoutMs = 2000,
  { verifyBrowserId = true } = {}
) {
  const info = await getChromeVersionInfo(chromePort, timeoutMs);
  if (!info) return false;
  if (verifyBrowserId) {
    const pids = readPids();
    if (pids.browserId && (pids.chromePort == null || Number(pids.chromePort) === Number(chromePort))) {
      return info.browserId === pids.browserId;
    }
  }
  return true;
}

export async function isProxyPortAlive(proxyPort = DEFAULT_PROXY_PORT, timeoutOrOpts = 2000) {
  const opts = typeof timeoutOrOpts === "object" && timeoutOrOpts !== null
    ? timeoutOrOpts
    : { timeoutMs: timeoutOrOpts };
  const timeoutMs = opts.timeoutMs ?? 2000;
  const expectedChromePort = opts.chromePort;
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const data = await res.json();
    if (data?.service !== "litfetch-cdp-proxy" || data?.ok !== true) return false;
    if (expectedChromePort !== undefined && Number(data.chromePort) !== Number(expectedChromePort)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(fn, timeoutMs = 20000, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

export function ensureProfileDownloadPreferences(
  profileDir = PROFILE_DIR,
  downloadDir = path.join(LITFETCH_ROOT, "downloads")
) {
  const browserDlDir = path.join(path.resolve(downloadDir || path.join(LITFETCH_ROOT, "downloads")), "_browser");
  fs.mkdirSync(browserDlDir, { recursive: true });
  const defaultDir = path.join(path.resolve(profileDir), "Default");
  fs.mkdirSync(defaultDir, { recursive: true });
  const prefsPath = path.join(defaultDir, "Preferences");

  let prefs = {};
  if (fs.existsSync(prefsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(prefsPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        prefs = parsed;
      }
    } catch {
      // Do not clobber a corrupted/unreadable Preferences file if it cannot be parsed.
      return { ok: false, path: prefsPath, browserDlDir, reason: "preferences_parse_failed" };
    }
  }

  prefs.download = {
    ...(prefs.download && typeof prefs.download === "object" ? prefs.download : {}),
    default_directory: browserDlDir,
    prompt_for_download: false,
  };
  prefs.savefile = {
    ...(prefs.savefile && typeof prefs.savefile === "object" ? prefs.savefile : {}),
    default_directory: browserDlDir,
  };

  const tmpPath = `${prefsPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(prefs, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, prefsPath);
  return { ok: true, path: prefsPath, browserDlDir };
}

export async function startBrowser({
  chromePath = "",
  chromePort = DEFAULT_CHROME_PORT,
  initialUrl = "",
  headless = false,
  downloadDir = "",
} = {}) {
  const existing = await getChromeVersionInfo(chromePort, 2000);
  if (existing) {
    const pids = readPids();
    if (pids.browserId && (pids.chromePort == null || Number(pids.chromePort) === Number(chromePort))) {
      if (existing.browserId !== pids.browserId) {
        throw new Error(
          `端口 ${chromePort} 上运行的浏览器与 LitFetch 记录的 browserId 不一致，拒绝复用`
        );
      }
    }
    return {
      alreadyRunning: true,
      chromePort,
      pid: pids.browserPid || null,
      browserId: existing.browserId || pids.browserId || "",
    };
  }

  const exe = locateBrowser(chromePath);
  if (!exe) {
    throw new Error("未找到 Chrome 或 Edge 浏览器，请在 config/settings.json 中手动指定 chrome_path");
  }

  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  ensureProfileDownloadPreferences(PROFILE_DIR, downloadDir || path.join(LITFETCH_ROOT, "downloads"));
  const args = [
    `--remote-debugging-port=${chromePort}`,
    `--user-data-dir=${PROFILE_DIR}`,
    "--no-first-run",
    "--no-default-browser-check",
  ];
  if (headless) {
    args.push("--headless=new");
  }
  if (initialUrl) {
    args.push(initialUrl);
  }

  const child = spawn(exe, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();

  let versionInfo = null;
  const ready = await waitUntil(async () => {
    versionInfo = await getChromeVersionInfo(chromePort, 2000);
    return Boolean(versionInfo);
  }, 25000, 300);
  if (!ready) {
    throw new Error(`专用浏览器启动超时（端口 ${chromePort} 未就绪）：${exe}`);
  }

  writePids({
    browserPid: child.pid,
    browserPath: exe,
    chromePort,
    browserId: versionInfo?.browserId || "",
  });

  return {
    alreadyRunning: false,
    chromePort,
    pid: child.pid,
    browserId: versionInfo?.browserId || "",
    executable: exe,
  };
}

/** The proxy outlives updates. One from another version is asked to quit; the browser and its tabs stay. */
async function stopOlderProxy(proxyPort) {
  try {
    const health = await (await fetch(`http://127.0.0.1:${proxyPort}/`, { signal: AbortSignal.timeout(2000) })).json();
    const { version } = JSON.parse(fs.readFileSync(path.join(LITFETCH_ROOT, "package.json"), "utf8"));
    if (health.version === version) return false;
    const res = await fetch(`http://127.0.0.1:${proxyPort}/shutdown`, {
      method: "POST", headers: { "X-LitFetch-Token": readProxyToken() }, signal: AbortSignal.timeout(5000),
    });
    return res.ok && (await waitUntil(async () => !(await isProxyPortAlive(proxyPort, 500)), 5000, 200));
  } catch {
    return false;
  }
}

export async function startProxyProcess({
  proxyPort = DEFAULT_PROXY_PORT,
  chromePort = DEFAULT_CHROME_PORT,
} = {}) {
  if ((await isProxyPortAlive(proxyPort, { chromePort })) && !(await stopOlderProxy(proxyPort))) {
    const pids = readPids();
    return { alreadyRunning: true, proxyPort, chromePort, pid: pids.proxyPid || null, token: readProxyToken() };
  }

  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const logFd = fs.openSync(PROXY_LOG_FILE, "a");
  const child = spawn(
    process.execPath,
    [PROXY_SCRIPT, "--port", String(proxyPort), "--chrome-port", String(chromePort)],
    {
      detached: true,
      env: { ...process.env, LITFETCH_RUNTIME_DIR: RUNTIME_DIR },
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
    }
  );
  child.unref();
  fs.closeSync(logFd);

  writePids({
    proxyPid: child.pid,
    proxyPort,
    chromePort,
  });

  const ready = await waitUntil(
    async () => (await isProxyPortAlive(proxyPort, { chromePort })) && Boolean(readProxyToken()),
    10000,
    200
  );
  if (!ready) {
    throw new Error(`CDP 代理启动超时（端口 ${proxyPort} 未就绪），日志：${PROXY_LOG_FILE}`);
  }

  return { alreadyRunning: false, proxyPort, chromePort, pid: child.pid, token: readProxyToken() };
}

function getProcessCommandLine(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "win32") {
    const res = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { $p.CommandLine }`,
      ],
      { encoding: "utf8", windowsHide: true, timeout: 10000 }
    );
    if (res.status !== 0) return null;
    return String(res.stdout || "").trim();
  }
  const res = spawnSync("ps", ["-p", String(pid), "-o", "args="], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (res.status !== 0) return null;
  return String(res.stdout || "").trim();
}

function commandLineMatchesProfile(cmdLine, profileDir = PROFILE_DIR) {
  if (!cmdLine) return false;
  const normCmd = cmdLine.toLowerCase().replace(/\//g, "\\");
  const normProfile = path.resolve(profileDir).toLowerCase().replace(/\//g, "\\");
  return normCmd.includes(normProfile);
}

function commandLineMatchesProxy(cmdLine) {
  if (!cmdLine) return false;
  return cmdLine.toLowerCase().includes("cdp-proxy.mjs");
}

function sendCdpBrowserClose(wsUrl, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve(ok);
    };
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => finish(false), timeoutMs);
    ws.addEventListener("open", () => {
      try {
        ws.send(JSON.stringify({ id: 1, method: "Browser.close", params: {} }));
      } catch {
        finish(false);
      }
    });
    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
        if (msg.id === 1) finish(!msg.error);
      } catch {}
    });
    ws.addEventListener("close", () => finish(true));
    ws.addEventListener("error", () => finish(false));
  });
}

function killPidTree(pid) {
  if (!pid || !isPidAlive(pid)) return { pid, stopped: false, reason: "not_running" };
  if (process.platform === "win32") {
    const res = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      encoding: "utf8",
      windowsHide: true,
    });
    return { pid, stopped: res.status === 0, reason: res.status === 0 ? "killed" : (res.stderr || res.stdout || "").trim() };
  }
  try {
    process.kill(pid, "SIGTERM");
    return { pid, stopped: true, reason: "killed" };
  } catch (err) {
    return { pid, stopped: false, reason: String(err?.message || err) };
  }
}

async function stopProxyGracefully(pids) {
  const hasPid = Number.isInteger(pids.proxyPid) && pids.proxyPid > 0;
  const hasPort = Number.isInteger(pids.proxyPort) && pids.proxyPort > 0;
  if (!hasPid && !hasPort) {
    return { pid: null, stopped: false, reason: "not_recorded" };
  }

  // 1. Preferred: POST /shutdown with token.
  if (hasPort) {
    const token = readProxyToken();
    if (token) {
      try {
        const res = await fetch(`http://127.0.0.1:${pids.proxyPort}/shutdown`, {
          method: "POST",
          headers: { "X-LitFetch-Token": token },
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) {
          const gone = await waitUntil(
            async () =>
              !(await isProxyPortAlive(pids.proxyPort, 500)) &&
              (!hasPid || !isPidAlive(pids.proxyPid)),
            4000,
            150
          );
          if (gone) {
            return { pid: pids.proxyPid || null, stopped: true, method: "http_shutdown", reason: "shutdown" };
          }
        }
      } catch {
        // Proxy may already be down or unreachable; fall through to verified check.
      }
    }
  }

  // 2. Check if already stopped.
  const portAlive = hasPort ? await isProxyPortAlive(pids.proxyPort, 500) : false;
  const pidAlive = hasPid ? isPidAlive(pids.proxyPid) : false;
  if (!portAlive && !pidAlive) {
    return { pid: pids.proxyPid || null, stopped: true, alreadyStopped: true, reason: "not_running" };
  }

  // 3. PID fallback: verify command line contains cdp-proxy.mjs before killing.
  if (pidAlive) {
    const cmdLine = getProcessCommandLine(pids.proxyPid);
    if (!commandLineMatchesProxy(cmdLine)) {
      return {
        pid: pids.proxyPid,
        stopped: false,
        refused: true,
        reason: "pid_commandline_mismatch",
      };
    }
    const killed = killPidTree(pids.proxyPid);
    const gone = await waitUntil(() => !isPidAlive(pids.proxyPid), 3000, 150);
    return {
      pid: pids.proxyPid,
      stopped: Boolean(killed.stopped && gone),
      method: "pid_verified_kill",
      reason: gone ? "killed" : killed.reason || "still_running",
    };
  }

  return { pid: pids.proxyPid || null, stopped: false, reason: "shutdown_failed" };
}

async function stopBrowserGracefully(pids) {
  const hasPid = Number.isInteger(pids.browserPid) && pids.browserPid > 0;
  const hasPort = Number.isInteger(pids.chromePort) && pids.chromePort > 0;
  if (!hasPid && !hasPort) {
    return { pid: null, stopped: false, reason: "not_recorded" };
  }

  let browserIdMismatch = false;

  // 1. Preferred: CDP Browser.close after verifying browserId matches pids.json.
  if (hasPort && pids.browserId) {
    const info = await getChromeVersionInfo(pids.chromePort, 2000);
    if (info) {
      if (info.browserId !== pids.browserId) {
        browserIdMismatch = true;
      } else if (info.webSocketDebuggerUrl) {
        await sendCdpBrowserClose(info.webSocketDebuggerUrl, 5000);
        const gone = await waitUntil(
          async () =>
            !(await getChromeVersionInfo(pids.chromePort, 500)) &&
            (!hasPid || !isPidAlive(pids.browserPid)),
          6000,
          200
        );
        if (gone) {
          return { pid: pids.browserPid || null, stopped: true, method: "cdp_browser_close", reason: "closed" };
        }
      }
    }
  }

  // 2. Check if already stopped.
  const portInfo = hasPort ? await getChromeVersionInfo(pids.chromePort, 500) : null;
  const matchingPortAlive = Boolean(portInfo && (!pids.browserId || portInfo.browserId === pids.browserId));
  const pidAlive = hasPid ? isPidAlive(pids.browserPid) : false;
  if (!matchingPortAlive && !pidAlive) {
    if (browserIdMismatch) {
      return { pid: pids.browserPid || null, stopped: false, refused: true, reason: "browser_id_mismatch" };
    }
    return { pid: pids.browserPid || null, stopped: true, alreadyStopped: true, reason: "not_running" };
  }

  // 3. PID fallback: verify command line includes LitFetch's profile dir before killing.
  if (pidAlive) {
    const cmdLine = getProcessCommandLine(pids.browserPid);
    if (!commandLineMatchesProfile(cmdLine, PROFILE_DIR)) {
      return {
        pid: pids.browserPid,
        stopped: false,
        refused: true,
        reason: "pid_commandline_mismatch",
      };
    }
    const killed = killPidTree(pids.browserPid);
    const gone = await waitUntil(() => !isPidAlive(pids.browserPid), 4000, 200);
    return {
      pid: pids.browserPid,
      stopped: Boolean(killed.stopped && gone),
      method: "pid_verified_kill",
      reason: gone ? "killed" : killed.reason || "still_running",
    };
  }

  return {
    pid: pids.browserPid || null,
    stopped: false,
    refused: browserIdMismatch,
    reason: browserIdMismatch ? "browser_id_mismatch" : "close_failed",
  };
}

export async function stopManagedProcesses() {
  const pids = readPids();
  const proxy = await stopProxyGracefully(pids);
  const browser = await stopBrowserGracefully(pids);

  const proxyConfirmed = !proxy.refused && (proxy.stopped || proxy.reason === "not_recorded" || proxy.reason === "not_running");
  const browserConfirmed = !browser.refused && (browser.stopped || browser.reason === "not_recorded" || browser.reason === "not_running");
  let pidsRemoved = false;

  if (proxyConfirmed && browserConfirmed) {
    if (fs.existsSync(PIDS_FILE)) {
      fs.unlinkSync(PIDS_FILE);
      pidsRemoved = true;
    }
    if (fs.existsSync(PROXY_TOKEN_FILE)) {
      try { fs.unlinkSync(PROXY_TOKEN_FILE); } catch {}
    }
  }
  return { proxy, browser, pidsRemoved };
}
