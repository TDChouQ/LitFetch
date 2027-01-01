#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  downloadLiterature,
  getAccessStatus,
  isSuccessStatus,
  openPublisherLogin,
  runEmailCommand,
  resumeUnfinished,
  runBackgroundRetries,
  runKeysCommand,
  runSchoolCommand,
  stopAll,
  waitForLogin,
} from "./lib/core.mjs";

function printHelp() {
  console.log(`LitFetch - 个人文献下载工具（仅走合法 OA / 出版商 API / 本人 WebVPN 机构权限）

用法：
  litfetch school <学校 WebVPN 网址>                设置学校 WebVPN（只需一次）
  litfetch login                                   启动专用浏览器和代理，打开 WebVPN 登录页等待本人登录
  litfetch login rsc                               打开 RSC 的机构登录页（RSC 不走 WebVPN，要在它自己的网站上登录学校）
  litfetch status                                  查看浏览器、代理、WebVPN 登录状态与配置概况
  litfetch get <条目...> [选项]                     下载文献（默认按 settings.json 的 default_si 决定是否下 SI）
    选项：
      --si / --no-si                               显式开启或关闭 Supporting Information（补充材料）下载
      --force                                      本地已存在有效 PDF 时仍强制重新下载
      --out <DIR>                                  指定输出目录（默认 config/settings.json 的 download_dir）
      --file <list.txt>                            从文本文件读取条目（每行一条，支持 # 注释，自动识别 UTF-8 / UTF-16）
      --direct                                     本次强制直连模式（校园网内使用，不经 WebVPN 改写）
      --open-access                                仅尝试合法开放获取路线
      --unpaywall-email <email>                    本次临时指定 Unpaywall 联系邮箱
      --debug                                      输出调试信息
  litfetch resume                                  把没下完的（等验证、等登录、到上限的）接着下完
  litfetch keys set <elsevier|springer_nature|ieee> [选项]  使用隐藏输入配置出版商 API Key
  litfetch keys show                               查看已配置的 API Key（打码显示）
  litfetch email <address>                         设置 Unpaywall 联系邮箱
  litfetch stop                                    停止 LitFetch 自己启动的浏览器和代理
  litfetch help                                    显示本帮助`);
}

/**
 * G17: Read an item list file with automatic BOM / UTF-16LE / UTF-16BE detection
 * (PowerShell 5.1 `>` / `Out-File` produces UTF-16LE by default).
 */
export function decodeTextBuffer(buf) {
  if (!buf || buf.length === 0) return "";
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2));
    for (let i = 0; i + 1 < body.length; i += 2) {
      const tmp = body[i];
      body[i] = body[i + 1];
      body[i + 1] = tmp;
    }
    return body.toString("utf16le");
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString("utf8");
  }
  // BOM-less UTF-16 detection via NUL byte distribution.
  let evenNulls = 0;
  let oddNulls = 0;
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0x00) {
      if (i % 2 === 0) evenNulls++;
      else oddNulls++;
    }
  }
  if (oddNulls > 0 && oddNulls >= evenNulls * 2) {
    return buf.toString("utf16le");
  }
  if (evenNulls > 0 && evenNulls >= oddNulls * 2) {
    const body = Buffer.from(buf);
    for (let i = 0; i + 1 < body.length; i += 2) {
      const tmp = body[i];
      body[i] = body[i + 1];
      body[i + 1] = tmp;
    }
    return body.toString("utf16le");
  }
  return buf.toString("utf8");
}

export function readItemListFile(filePath) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) throw new Error(`列表文件不存在：${resolved}`);
  const text = decodeTextBuffer(fs.readFileSync(resolved)).replace(/^\uFEFF/, "");
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

export function parseGetArgs(argv) {
  const opts = {
    items: [],
    // G18: keep undefined when user did not pass --si / --no-si so settings.default_si takes effect.
    includeSi: undefined,
    force: false,
    outDir: "",
    file: "",
    direct: false,
    openAccessOnly: false,
    unpaywallEmail: "",
    debug: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--topic") throw new Error("LitFetch 不支持 --topic 模式");
    else if (arg === "--si") opts.includeSi = true;
    else if (arg === "--no-si") opts.includeSi = false;
    else if (arg === "--force") opts.force = true;
    else if (arg === "--direct") opts.direct = true;
    else if (arg === "--open-access") opts.openAccessOnly = true;
    else if (arg === "--debug") opts.debug = true;
    else if (arg === "--out") opts.outDir = argv[++i] || "";
    else if (arg === "--file") opts.file = argv[++i] || "";
    else if (arg === "--unpaywall-email") opts.unpaywallEmail = argv[++i] || "";
    else if (arg.startsWith("--")) throw new Error(`未知参数：${arg}`);
    else opts.items.push(arg);
  }
  if (opts.file) {
    opts.items.push(...readItemListFile(opts.file));
  }
  return opts;
}

function formatOaVersion(version) {
  if (version === "publishedVersion") return "正式出版版 (publishedVersion)";
  if (version === "acceptedVersion") return "作者接受稿 (acceptedVersion)";
  if (version === "submittedVersion") return "预印本/投稿版 (submittedVersion)";
  return version || "未知版本";
}

function formatSiLine(r) {
  const si = r.si;
  if (!si) {
    if (r.status === "already_downloaded") {
      return "SI：正文已存在跳过，未重新检查 SI（加 --force 可重下）";
    }
    return "SI：未获取";
  }
  const found = si.found ?? si.count ?? 0;
  const downloaded = si.downloaded ?? si.count ?? 0;
  if (downloaded > 0) {
    const loc = si.files?.[0]?.file ? path.dirname(si.files[0].file) : "SupportingInformation";
    return `SI：找到 ${found} 个，下到 ${downloaded} 个（${loc}）`;
  }
  if (si.status === "not_found" || (found === 0 && !si.reason && (!si.status || si.status === "not_found"))) {
    return "SI：页面上没找到";
  }
  if (found > 0) {
    return `SI：找到 ${found} 个，下到 0 个${si.reason ? `（${si.reason}）` : ""}`;
  }
  return `SI：未获取到（${si.status || "fetch_failed"}${si.reason ? `：${si.reason}` : ""}）`;
}

function printDownloadSummary(res) {
  const extraParts = [];
  if (res.summary.html_only) extraParts.push(`仅 HTML 全文 ${res.summary.html_only}`);
  if (res.summary.skipped) extraParts.push(`已存在跳过 ${res.summary.skipped}`);
  const extraStr = extraParts.length ? `，${extraParts.join("，")}` : "";
  console.log(`\n下载汇总：成功 ${res.summary.downloaded}/${res.summary.total}${extraStr}，耗时 ${res.summary.seconds}s，下载 SI：${res.include_si ? "是" : "否"}`);
  for (const r of res.results) {
    const label = r.doi || r.title || "(未识别条目)";
    const okMark = isSuccessStatus(r.status) ? "✓" : "!";
    console.log(`  [${okMark}] ${label}`);
    console.log(`      状态：${r.status}（${r.status_hint}）`);
    if (r.file) console.log(`      文件：${r.file}${r.bytes ? ` (${r.bytes} bytes)` : ""}`);
    if (r.route) console.log(`      路线：${r.route}`);
    if (r.oa_version || r.oa_source) {
      console.log(`      OA版本：${formatOaVersion(r.oa_version)}${r.oa_source ? `（来源：${r.oa_source}）` : ""}`);
    }
    if (res.include_si || r.si_requested || r.si) {
      console.log(`      ${formatSiLine(r)}`);
    }
    if ((!isSuccessStatus(r.status) || r.status === "open_access_downloaded") && (r.err || r.reason)) {
      console.log(`      详情：${r.err || r.reason}`);
    }
  }
  console.log(`清单文件：${res.manifest}`);
  if (res.index) console.log(`累计索引：${res.index}`);
  for (const w of res.warnings || []) console.log(`注意：${w}`);
  for (const a of res.auto_retry || []) console.log(`没下完的：${a.item}：${a.message}`);
  if (res.user_actions && res.user_actions.length) {
    console.log("");
    console.log("============================================================");
    console.log(`  还有 ${res.user_actions.length} 篇需要你操作：`);
    for (const a of res.user_actions) {
      console.log(`  - ${a.doi || a.title}：${a.message}`);
    }
    console.log("============================================================");
  }
}

function printStatus(st) {
  const { version } = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  console.log(`LitFetch ${version} 状态概况：`);
  console.log(`  专用浏览器：${st.browser.running ? "运行中" : "未运行"}（端口 ${st.browser.port}${st.browser.pid ? `，PID ${st.browser.pid}` : ""}）`);
  console.log(`  CDP 代理：  ${st.proxy.running ? "运行中" : "未运行"}（端口 ${st.proxy.port}${st.proxy.pid ? `，PID ${st.proxy.pid}` : ""}）`);
  const loginStr =
    st.webvpn.logged_in === true
      ? "已登录"
      : st.webvpn.logged_in === false
        ? "未登录或已过期"
        : "未检测";
  console.log(`  WebVPN：    ${loginStr}（${st.webvpn.note}）`);
  if (st.usage) {
    console.log(
      `  机构用量：  近 1 小时 ${st.usage.institutional_last_hour}/${st.usage.institutional_per_hour} 篇，` +
      `近 24 小时 ${st.usage.institutional_last_day}/${st.usage.institutional_per_day} 篇`
    );
  }
  if (st.auto_retry?.length) {
    console.log("还没下完的（等验证的，完成验证后运行 litfetch resume；其余会自动接着下）：");
    for (const a of st.auto_retry) {
      console.log(`  - ${a.item}：${a.state === "gave_up" ? `试了 ${a.attempts} 次没下到，已停止` : a.state === "needs_user" ? "等你完成验证" : `已试 ${a.attempts} 次，下次约 ${a.next_at}`}`);
    }
  }
  if (st.finished_in_background?.length) {
    console.log("这两天后台下到的：");
    for (const a of st.finished_in_background) console.log(`  - ${a.item}（${a.at}，存在 ${a.out_dir}）`);
  }
  console.log("配置概况：");
  console.log(`  学校 / 模式：${st.config.school || "未设置"} / ${st.config.access_mode}`);
  console.log(`  下载目录：  ${st.config.download_dir}`);
  console.log(`  默认下 SI： ${st.config.default_si ? "是" : "否"}`);
  console.log(`  优先正式版：${st.config.prefer_published_version ? "是" : "否"}`);
  console.log(`  桌面通知：  ${st.config.desktop_notify ? "开" : "关"}`);
  console.log(`  单批上限：  ${st.config.max_batch} 条，间隔 ${st.config.pace_seconds}s`);
  console.log(`  Unpaywall： ${st.config.unpaywall_email || "未设置（运行 litfetch email <邮箱>）"}`);
  const credEntries = Object.entries(st.config.credentials || {});
  if (credEntries.length === 0) {
    console.log("  API Key：   未配置");
  } else {
    console.log("  API Key：");
    for (const [provider, fields] of credEntries) {
      const pairs = Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(", ");
      console.log(`    - ${provider}: ${pairs}`);
    }
  }
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  if (cmd === "login" && rest[0]) {
    console.log((await openPublisherLogin(rest[0])).message);
    return;
  }

  if (cmd === "login") {
    const res = await waitForLogin({ onLog: (msg) => console.log(msg) });
    console.log(res.message);
    if (res.url) console.log(`当前页面：${res.url}`);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === "retry-worker") {
    await runBackgroundRetries();
    return;
  }

  if (cmd === "resume") {
    const res = await resumeUnfinished({ onLog: (msg) => console.error(msg) });
    if (!res.summary.total) console.log("没有等着接着下的文献。");
    else printDownloadSummary({ ...res, manifest: res.manifests.join("；") });
    return;
  }

  if (cmd === "status") {
    const st = await getAccessStatus();
    printStatus(st);
    return;
  }

  if (cmd === "get") {
    const opts = parseGetArgs(rest);
    const res = await downloadLiterature(opts.items, {
      includeSi: opts.includeSi,
      force: opts.force,
      outDir: opts.outDir || undefined,
      direct: opts.direct,
      openAccessOnly: opts.openAccessOnly,
      unpaywallEmail: opts.unpaywallEmail || undefined,
      debug: opts.debug,
      onLog: (msg) => console.error(msg),
    });
    printDownloadSummary(res);
    // Review #6: exit non-zero when every requested item failed.
    if (res.summary.total > 0 && res.summary.downloaded === 0 && (res.summary.html_only || 0) === 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "keys") {
    const sub = rest[0];
    if (sub === "set" || sub === "show" || sub === "delete" || sub === "validate") {
      const code = runKeysCommand(rest);
      process.exitCode = code;
      return;
    }
    throw new Error("用法：litfetch keys <set|show|delete|validate> ...");
  }

  if (cmd === "school") {
    console.log(runSchoolCommand(rest[0]));
    return;
  }

  if (cmd === "email") {
    const out = runEmailCommand(rest[0]);
    console.log(out);
    return;
  }

  if (cmd === "stop") {
    const report = await stopAll();
    console.log(
      `已执行停止：CDP 代理=${report.proxy.stopped ? "已终止" : report.proxy.reason}，` +
      `专用浏览器=${report.browser.stopped ? "已终止" : report.browser.reason}`
    );
    return;
  }

  throw new Error(`未知命令：${cmd}。运行 litfetch help 查看用法。`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`错误：${err?.message || err}`);
    process.exit(1);
  });
}
