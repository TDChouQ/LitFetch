import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { encode } from "../lib/webvpn.mjs";
import { startCdpProxy } from "../lib/cdp-proxy.mjs";
import { classifyCnkiWall, pickCnkiResult, rankCnkiDownloads } from "../vendor/nature-downloader/scripts/lib/cnki.mjs";
import { wallSignalsExpr } from "../vendor/nature-downloader/scripts/lib/status-codes.mjs";

const TITLE = "废旧锂离子电池中钴的生物淋滤机制";
const ABS = "https://kns.cnki.net/kcms2/article/abstract?v=abc&uniplatform=NZKPT";
const ORDER = "https://bar.cnki.net/bar/download/order?id=";

test("CNKI: exact title is picked, plain or WebVPN-rewritten, ignoring the citation-count link", () => {
  for (const href of [ABS, encode(ABS)]) {
    const hit = pickCnkiResult([
      { href: "https://kns.cnki.net/kcms2/article/abstract?v=other", text: "生物淋滤溶出废旧锂离子电池中钴的研究" },
      { href, text: TITLE },
      { href, text: "16" },
    ], TITLE);
    assert.equal(hit?.href, ABS);
  }
});

test("CNKI: two different articles with the same title are ambiguous", () => {
  assert.equal(pickCnkiResult([{ href: ABS, text: TITLE }, { href: `${ABS}2`, text: TITLE }], TITLE), null);
});

test("CNKI: PDF before CAJ; HTML readers, author page and software links are skipped", () => {
  const got = rankCnkiDownloads([
    { href: `${ORDER}html`, text: "HTML阅读", id: "" },
    { href: `${ORDER}caj`, text: "CAJ下载", id: "cajDown" },
    { href: `${ORDER}pdf`, text: "PDF下载", id: "pdfDown" },
    { href: "https://au.cnki.net/author/workbench/myAchievement", text: "我是作者，免费下载", id: "" },
    { href: "https://www.cnki.net/software/xzydq.htm", text: "下载中心", id: "" },
  ]);
  assert.deepEqual(got.map((x) => x.url), [`${ORDER}pdf`, `${ORDER}caj`]);
});

test("CNKI: a hidden login popup is not a login wall; a visible one is", () => {
  const run = (rects) => {
    const document = {
      title: "检索-中国知网",
      querySelector: () => null,
      querySelectorAll: () => [{ getClientRects: () => rects }],
    };
    return new Function("document", "location", `return ${wallSignalsExpr()}`)(document, { href: ABS });
  };
  const hidden = run([]);
  assert.equal(classifyCnkiWall(hidden.url, hidden.title, "个人登录", hidden), null);
  const shown = run([{}]);
  assert.equal(classifyCnkiWall(shown.url, shown.title, "", shown)?.status, "carsi_waiting_user");
});

test("proxy: a second start on a busy port must not overwrite the running proxy's token", async () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const dir = path.join(root, ".runtime-test", `token-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "proxy-token"), "running-token\n");
  const busy = http.createServer();
  await new Promise((r) => busy.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(startCdpProxy({ port: busy.address().port, runtimeDir: dir }));
    assert.equal(fs.readFileSync(path.join(dir, "proxy-token"), "utf8").trim(), "running-token");
  } finally {
    await new Promise((r) => busy.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
