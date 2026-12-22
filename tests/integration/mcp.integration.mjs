import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, "..", "..");
const MCP_SERVER = path.join(ROOT, "mcp", "server.mjs");
const OUT_DIR = path.join(ROOT, "downloads", "_test_mcp");
const OA_DOI = "10.1038/s41467-026-73909-0";

function createMcpClient() {
  const child = spawn(process.execPath, [MCP_SERVER], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      UNPAYWALL_EMAIL: "litfetch-test@example.org",
    },
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 1;

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (pending.has(msg.id)) {
      const { resolve, timer } = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(timer);
      resolve(msg);
    }
  });

  function request(method, params = {}, timeoutMs = 120000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout for ${method}. stderr=${stderr}`));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async function close() {
    rl.close();
    child.stdin.end();
    await new Promise((r) => child.once("close", r));
  }

  return { request, notify, close, getStderr: () => stderr };
}

test("MCP server: initialize, tools/list, ping, and tools/call literature_download", async () => {
  const client = createMcpClient();
  try {
    const init = await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "litfetch-test", version: "1.0.0" },
    });
    assert.equal(init.result?.protocolVersion, "2025-06-18");
    assert.equal(init.result?.serverInfo?.name, "litfetch");

    client.notify("notifications/initialized");

    const ping = await client.request("ping");
    assert.deepEqual(ping.result, {});

    const list = await client.request("tools/list");
    const names = (list.result?.tools || []).map((t) => t.name);
    for (const expected of [
      "literature_download",
      "literature_access_status",
      "literature_open_login",
      "literature_list_downloads",
    ]) {
      assert.ok(names.includes(expected), `missing tool ${expected}`);
    }

    const call = await client.request("tools/call", {
      name: "literature_download",
      arguments: {
        items: [OA_DOI],
        include_si: false,
        out_dir: OUT_DIR,
      },
    });
    assert.equal(call.result?.isError, false);
    const payload = JSON.parse(call.result.content[0].text);
    assert.equal(payload.include_si, false);
    assert.ok(payload.manifest && fs.existsSync(payload.manifest));
    const item = payload.results[0];
    assert.ok(item?.file && fs.existsSync(item.file), `expected downloaded file, got ${JSON.stringify(item)}`);
    const head = fs.readFileSync(item.file).subarray(0, 4).toString("ascii");
    assert.equal(head, "%PDF");

    // Ensure raw PDF bytes are NOT embedded in MCP response
    assert.ok(!call.result.content[0].text.includes("%PDF-"));

    const listed = await client.request("tools/call", {
      name: "literature_list_downloads",
      arguments: { out_dir: OUT_DIR },
    });
    assert.equal(listed.result?.isError, false);
    const listPayload = JSON.parse(listed.result.content[0].text);
    assert.equal(listPayload.exists, true);
    assert.ok(listPayload.results.length >= 1);
  } finally {
    await client.close();
  }
});

test("MCP server echoes protocolVersion 2024-11-05", async () => {
  const client = createMcpClient();
  try {
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "litfetch-test", version: "1.0.0" },
    });
    assert.equal(init.result?.protocolVersion, "2024-11-05");
  } finally {
    await client.close();
  }
});
