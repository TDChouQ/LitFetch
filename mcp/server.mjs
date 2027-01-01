#!/usr/bin/env node
// Hand-written JSON-RPC 2.0 MCP server over stdio for LitFetch.
// Zero external dependencies. stdout emits ONLY JSON-RPC messages; logs go to stderr.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  downloadLiterature,
  getAccessStatus,
  killChildProcessTree,
  listDownloads,
  openLoginPage,
  openPublisherLogin,
  resumeUnfinished,
  startRetryWorkerIfNeeded,
} from "../lib/core.mjs";
import { createJobs, DEFAULT_WAIT_SECONDS } from "../lib/jobs.mjs";

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

const SERVER_INFO = {
  name: "litfetch",
  version: JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
};

const TOOLS = [
  {
    name: "literature_download",
    description:
      "下载指定 DOI、DOI 链接、出版商文章链接或文献题名的正文 PDF（仅走合法 OA、出版商官方 API 或用户本人已登录的学校 WebVPN）。不返回 PDF 原始内容。约 50 秒内没下完会先返回 job_id，下载继续进行，用 literature_download_status 查结果。",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: { type: "string" },
          description: "DOI、doi:...、https://doi.org/... 链接、出版商文章链接或精确文献题名列表",
          minItems: 1,
        },
        include_si: {
          type: "boolean",
          description: "是否同时下载 Supporting Information（补充材料）；不传时遵循 config/settings.json 的 default_si",
        },
        force: {
          type: "boolean",
          description: "本地已存在有效 PDF 时是否强制重新下载，默认 false",
        },
        out_dir: {
          type: "string",
          description: "可选的输出目录（必须是绝对路径），默认使用 config/settings.json 中的 download_dir",
        },
      },
      required: ["items"],
      additionalProperties: false,
    },
  },
  {
    name: "literature_download_status",
    description: "查询 literature_download 返回的 job_id：最多等 50 秒，下完就返回结果，没下完返回进度。cancel 为 true 时停止该任务。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "literature_download 返回的 job_id" },
        cancel: { type: "boolean", description: "是否停止该任务，默认 false" },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "literature_resume",
    description: "把之前没下完的文献（等人机验证、等登录、到了用量上限的）接着下完，存到各自原来的文件夹。用户说验证或登录已经完成时调用它，不用重新列出 DOI。和 literature_download 一样，时间长会先返回 job_id。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "literature_access_status",
    description: "检查 LitFetch 专用浏览器、CDP 代理运行状态、WebVPN 登录状态、本地机构用量以及打码后的配置概况。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "literature_open_login",
    description: "启动 LitFetch 专用浏览器与 CDP 代理，并打开学校 WebVPN 登录页，提示用户本人完成登录（含动态口令）。publisher 填 rsc 时改为打开 RSC 的机构登录页（RSC 不走 WebVPN）。",
    inputSchema: {
      type: "object",
      properties: {
        publisher: { type: "string", enum: ["rsc"], description: "可选：要在出版商自己网站上登录学校时填，例如 rsc" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "literature_list_downloads",
    description: "读取输出目录的累计索引 index.json（按 DOI 去重），列出文献的状态与文件路径（不返回 PDF 内容）。默认只列最后 50 条和总数，可以用 items 查指定的几篇，用 status 只看下到的或没下到的。",
    inputSchema: {
      type: "object",
      properties: {
        out_dir: {
          type: "string",
          description: "可选的输出目录（必须是绝对路径），默认使用 config/settings.json 中的 download_dir",
        },
        items: { type: "array", items: { type: "string" }, description: "可选：只查这些 DOI 或题名" },
        status: { type: "string", enum: ["downloaded", "missing"], description: "可选：只看下到的，或只看没下到的" },
        limit: { type: "integer", minimum: 1, description: "最多列几条，默认 50" },
      },
      additionalProperties: false,
    },
  },
];

// Active in-flight requests (for notifications/cancelled) and vendor child processes (for G14 cleanup).
const LIST_LIMIT = 50;
const activeRequests = new Map();
const activeChildren = new Set();
const jobs = createJobs();

function describeJob(job) {
  if (job.state === "running") {
    const p = job.progress;
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          state: "running",
          job_id: job.id,
          completed: p?.completed ?? 0,
          total: p?.total ?? null,
          ...(p?.need_user?.length ? { need_user_now: p.need_user, tell_user: "现在就把 need_user_now 醒目地转告用户，不要等任务结束" } : {}),
          next: "还在下载。过一会儿用 literature_download_status 加这个 job_id 查询，不要重复提交下载。",
        }, null, 2),
      }],
      isError: false,
    };
  }
  if (job.state === "failed") {
    return { content: [{ type: "text", text: JSON.stringify({ error: job.error }, null, 2) }], isError: true };
  }
  const result = job.result;
  const content = [];
  if (result.user_actions && result.user_actions.length) {
    // Put the hand-off first so the AI client relays it to the user prominently.
    content.push({
      type: "text",
      text:
        "需要用户操作（请醒目地转告用户）：\n" +
        result.user_actions.map((a) => `- ${a.doi || a.title}：${a.message}`).join("\n"),
    });
  }
  if (result.auto_retry?.length) {
    content.push({
      type: "text",
      text:
        "以下文献还没下完，已经记下来了，不要重新提交：\n" +
        result.auto_retry.map((a) => `- ${a.item}：${a.message}`).join("\n"),
    });
  }
  content.push({ type: "text", text: JSON.stringify(result, null, 2) });
  return { content, isError: false };
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  send({ jsonrpc: "2.0", id, error: err });
}

function sendProgress(progressToken, { completed, total, message }) {
  if (progressToken === undefined || progressToken === null) return;
  send({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: {
      progressToken,
      progress: completed,
      total,
      ...(message ? { message } : {}),
    },
  });
}

function logErr(msg) {
  process.stderr.write(`[litfetch-mcp] ${msg}\n`);
}

function assertAbsoluteOutDir(outDir) {
  if (outDir === undefined || outDir === null || outDir === "") return undefined;
  const s = String(outDir);
  if (!path.isAbsolute(s)) {
    throw Object.assign(new Error(`参数 out_dir 必须是绝对路径：${s}`), { rpcCode: -32602 });
  }
  return s;
}

async function handleToolCall(name, args = {}, { signal, progressToken } = {}) {
  if (name === "literature_download" || name === "literature_resume") {
    const resume = name === "literature_resume";
    if (!resume && (!Array.isArray(args.items) || args.items.length === 0)) {
      throw Object.assign(new Error("参数 items 必须是非空字符串数组"), { rpcCode: -32602 });
    }
    const outDir = assertAbsoluteOutDir(args.out_dir);
    const job = jobs.start(async (ctx) => {
      let currentChild = null;
      try {
        const own = resume ? {} : {
          // G18: pass undefined when client did not specify include_si so settings.default_si applies.
          includeSi: typeof args.include_si === "boolean" ? args.include_si : undefined,
          force: Boolean(args.force),
          outDir,
        };
        const run = resume ? resumeUnfinished : (o) => downloadLiterature(args.items, o);
        return await run({
          ...own,
          signal: ctx.signal,
          onChild: (child) => {
            if (currentChild) activeChildren.delete(currentChild);
            currentChild = child;
            if (child) activeChildren.add(child);
          },
          onProgress: ctx.onProgress,
          onLog: logErr,
        });
      } finally {
        if (currentChild) activeChildren.delete(currentChild);
      }
    });
    if (progressToken !== undefined && progressToken !== null) job.listener = (p) => sendProgress(progressToken, p);
    await jobs.wait(job, DEFAULT_WAIT_SECONDS, signal);
    job.listener = null;
    return describeJob(job);
  }

  if (name === "literature_download_status") {
    const job = jobs.get(args.job_id);
    if (!job) {
      throw Object.assign(new Error(`没有这个任务：${args.job_id}（服务器可能重启过，可用 literature_list_downloads 查看已下载的）`), { rpcCode: -32602 });
    }
    if (args.cancel) job.cancel();
    await jobs.wait(job, DEFAULT_WAIT_SECONDS);
    return describeJob(job);
  }

  if (name === "literature_access_status") {
    const status = await getAccessStatus();
    return {
      content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
      isError: false,
    };
  }

  if (name === "literature_open_login") {
    const res = args.publisher ? await openPublisherLogin(args.publisher) : await openLoginPage();
    return {
      content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      isError: false,
    };
  }

  if (name === "literature_list_downloads") {
    const outDir = assertAbsoluteOutDir(args.out_dir);
    const full = listDownloads({ outDir, items: args.items || [], status: args.status || "", limit: Number(args.limit) > 0 ? Number(args.limit) : LIST_LIMIT });
    const res = { ...full, results: full.results.map(({ doi, title, status, status_hint, file, reason, err }) =>
      ({ doi, title, status, ...(file ? { file } : { status_hint, reason: reason || err }) })) };
    return {
      content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      isError: false,
    };
  }

  throw Object.assign(new Error(`未知工具：${name}`), { rpcCode: -32602 });
}

function cancelRequestById(requestId) {
  if (requestId === undefined || requestId === null) return;
  for (const [key, entry] of activeRequests.entries()) {
    if (key === requestId || String(key) === String(requestId)) {
      logErr(`收到取消请求：requestId=${requestId}`);
      entry.controller.abort(new Error("cancelled by client"));
    }
  }
}

function cleanupAndExit() {
  for (const entry of activeRequests.values()) {
    try { entry.controller.abort(new Error("stdin closed")); } catch {}
  }
  activeRequests.clear();
  jobs.cancelAll();
  for (const child of [...activeChildren]) {
    killChildProcessTree(child);
    activeChildren.delete(child);
  }
  process.exit(0);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    if (msg && Object.prototype.hasOwnProperty.call(msg, "id")) {
      sendError(msg.id, -32600, "Invalid Request");
    }
    return;
  }

  const { id, method, params } = msg;
  const isNotification = !Object.prototype.hasOwnProperty.call(msg, "id") || id === undefined;

  // S4: Handle MCP cancellation notifications.
  if (method === "notifications/cancelled") {
    cancelRequestById(params?.requestId);
    return;
  }

  if (method.startsWith("notifications/")) {
    return;
  }

  if (method === "initialize") {
    const requested = params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
      ? requested
      : "2025-06-18";
    sendResult(id, {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: SERVER_INFO,
    });
    return;
  }

  if (method === "ping") {
    if (!isNotification) sendResult(id, {});
    return;
  }

  if (method === "tools/list") {
    sendResult(id, { tools: TOOLS });
    return;
  }

  if (method === "tools/call") {
    const controller = new AbortController();
    const progressToken = params?._meta?.progressToken;
    if (!isNotification) {
      activeRequests.set(id, { controller });
    }
    try {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const result = await handleToolCall(toolName, toolArgs, {
        signal: controller.signal,
        progressToken,
      });
      if (!controller.signal.aborted && !isNotification) {
        sendResult(id, result);
      }
    } catch (err) {
      if (controller.signal.aborted || isNotification) return;
      if (err?.rpcCode === -32602) {
        sendError(id, -32602, err.message);
      } else {
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify({ error: String(err?.message || err) }, null, 2) }],
          isError: true,
        });
      }
    } finally {
      if (!isNotification) activeRequests.delete(id);
    }
    return;
  }

  if (!isNotification) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  handleMessage(parsed).catch((err) => {
    logErr(String(err?.stack || err));
    if (parsed && Object.prototype.hasOwnProperty.call(parsed, "id")) {
      sendError(parsed.id, -32603, String(err?.message || err));
    }
  });
});

startRetryWorkerIfNeeded();

process.stdin.on("end", cleanupAndExit);
process.on("SIGINT", cleanupAndExit);
process.on("SIGTERM", cleanupAndExit);
