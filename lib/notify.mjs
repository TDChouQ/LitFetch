// Windows desktop notification (bottom-right toast) for moments that need the user:
// WebVPN login expired, or a publisher verification page waiting in the LitFetch browser.
//
// Uses only what ships with Windows (PowerShell + WinRT toast API): no extra process
// stays running and nothing is installed. Non-blocking; failures are ignored so a
// notification problem can never break a download. No-op on non-Windows systems.

import { spawn } from "node:child_process";

// PowerShell's own registered AppUserModelID, so toasts show without registering an app.
const APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

function xmlEscape(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildToastScript(title, body) {
  const xml =
    `<toast scenario="reminder"><visual><binding template="ToastGeneric">` +
    `<text>${xmlEscape(title)}</text><text>${xmlEscape(body)}</text>` +
    `<text placement="attribution">LitFetch</text>` +
    `</binding></visual><actions><action content="知道了" arguments="dismiss" activationType="system"/></actions></toast>`;
  // Single-quoted PowerShell here-string: no interpolation of $ or backticks inside.
  return [
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
    "$doc = New-Object Windows.Data.Xml.Dom.XmlDocument",
    "$doc.LoadXml(@'",
    xml,
    "'@)",
    "$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)",
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${APP_ID}').Show($toast)`,
  ].join("\n");
}

/**
 * Show a toast. Resolves to true if PowerShell exited cleanly, false otherwise.
 * Never throws.
 */
export function notifyUser(title, body, { timeoutMs = 15000 } = {}) {
  if (process.platform !== "win32") return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      // -EncodedCommand takes UTF-16LE base64: avoids all quoting problems with Chinese text.
      const encoded = Buffer.from(buildToastScript(title, body), "utf16le").toString("base64");
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
        { windowsHide: true, stdio: "ignore" }
      );
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve(false);
      }, timeoutMs);
      child.on("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    } catch {
      resolve(false);
    }
  });
}

// CLI test: node lib/notify.mjs "标题" "内容"
if (process.argv[1] && /notify\.mjs$/i.test(process.argv[1])) {
  const ok = await notifyUser(process.argv[2] || "LitFetch 测试通知", process.argv[3] || "看到这条，说明右下角通知能用。");
  console.log(ok ? "notification sent" : "notification failed");
}
