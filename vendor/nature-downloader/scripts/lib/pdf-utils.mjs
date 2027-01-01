// PDF fetch + disk-streaming helpers for nature-downloader.
//
// All functions take proxy + target explicitly so they work regardless of
// which script calls them. Bytes are fetched inside the page's authenticated
// context via fetch(), then transferred to Node in base64 chunks and written
// to disk. This is the same approach as the original code but:
//  - deduplicated (fetchToFile / fetchAnyToFile share fetchToBuffer + streamToDisk)
//  - window variable is randomized + deleted after use (avoids multi-tab collisions)
//  - maxBytes guard prevents OOM on huge files
//  - requirePdf flag controls %PDF head validation

import fs from "node:fs";
import path from "node:path";
import { evalJs, newTab, proxyGet, proxyPostUrl, waitForComplete, closeTab, sleep, proxyHeaders } from "./cdp-utils.mjs";
import { STATUS, classifyWall, wallSignalsExpr, createReloadLoopTracker } from "./status-codes.mjs";
import { classifyFullTextContent } from "./provider-utils.mjs";

const DEFAULT_MAX_BYTES = 200 * 1024 * 1024; // 200 MB guard
const DEFAULT_CHUNK = 1048576; // 1 MB per base64 round-trip

/**
 * Check if a byte array starts with the %PDF- signature
 * (allowing optional leading UTF-8 BOM or ASCII whitespace, Review #10).
 */
export function isPdfHead(bytes) {
  if (!bytes || bytes.length < 5) return false;
  const buf = Buffer.from(bytes.slice(0, 32));
  let offset = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    offset = 3;
  }
  while (offset < buf.length && (buf[offset] === 0x20 || buf[offset] === 0x09 || buf[offset] === 0x0a || buf[offset] === 0x0d)) {
    offset++;
  }
  if (offset + 5 > buf.length) return false;
  return buf.subarray(offset, offset + 5).toString("ascii") === "%PDF-";
}

export function isHtmlResponse({ contentType = "", head = [] } = {}) {
  if (/\b(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)) return true;
  const prefix = Buffer.from(head || []).toString("utf8").replace(/^\uFEFF/, "").trimStart().toLowerCase();
  return prefix.startsWith("<!doctype html") || prefix.startsWith("<html") || prefix.startsWith("<head");
}

/**
 * Rename tempPath -> outPath; if Windows reports EPERM/EBUSY/EACCES (e.g. target PDF
 * is open in Acrobat), fall back to a numbered sibling filename (-2, -3, ...). (G12)
 */
export function safeRenameSync(tempPath, outPath) {
  try {
    fs.renameSync(tempPath, outPath);
    return outPath;
  } catch (err) {
    if (!err || !["EPERM", "EBUSY", "EACCES"].includes(err.code)) {
      throw err;
    }
    const dir = path.dirname(outPath);
    const ext = path.extname(outPath);
    const base = path.basename(outPath, ext);
    for (let i = 2; i <= 99; i++) {
      const candidate = path.join(dir, `${base}-${i}${ext}`);
      try {
        fs.renameSync(tempPath, candidate);
        return candidate;
      } catch (innerErr) {
        if (!innerErr || !["EPERM", "EBUSY", "EACCES", "EEXIST"].includes(innerErr.code)) {
          throw innerErr;
        }
      }
    }
    throw err;
  }
}

export function shouldRejectHtmlResponse(meta, rejectHtml = false) {
  return Boolean(rejectHtml && isHtmlResponse(meta));
}

/**
 * Fetch a URL inside the target tab's authenticated context.
 * Returns { ok, status, size, head, contentType, url } or { ok:false, err }.
 *
 * The bytes are stored in a randomized window variable to avoid collisions
 * when multiple tabs download concurrently.
 */
export async function fetchToBuffer(
  proxy,
  target,
  url,
  { requirePdf = true, maxBytes = DEFAULT_MAX_BYTES } = {}
) {
  // Random window var name so concurrent tabs don't clobber each other.
  const varName = `__litDlBytes_${Math.random().toString(36).slice(2, 10)}`;
  const js = `(async()=>{try{
    const r=await fetch(${JSON.stringify(url)},{credentials:'include'});
    if(!r.ok){return JSON.stringify({ok:false,status:r.status,size:0,err:'HTTP '+r.status,contentType:r.headers.get('content-type')||'',url:r.url||location.href});}
    const ab=await r.arrayBuffer();
    const b=new Uint8Array(ab);
    if(b.length>${maxBytes}){return JSON.stringify({ok:false,status:r.status,err:'pdf_too_large',size:b.length});}
    if(b.length===0){return JSON.stringify({ok:false,status:r.status,size:0,err:'empty response'});}
    window['${varName}']=b;
    return JSON.stringify({ok:true,status:r.status,size:b.length,head:Array.from(b.slice(0,64)),contentType:r.headers.get('content-type')||'',contentDisposition:r.headers.get('content-disposition')||'',url:r.url||location.href});
  }catch(e){return JSON.stringify({ok:false,err:String(e).slice(0,200)})}})()`;
  const raw = await evalJs(proxy, target, js, 120000);
  const meta = JSON.parse(raw || "{}");

  if (!meta.ok || !meta.size) {
    const errMsg = meta.err || (meta.status ? `HTTP ${meta.status}` : "empty response");
    return { ok: false, err: errMsg, httpStatus: meta.status || 0, varName };
  }
  if (meta.err === "pdf_too_large") {
    return { ok: false, err: STATUS.PDF_TOO_LARGE, size: meta.size, httpStatus: meta.status || 0, varName };
  }
  if (requirePdf) {
    const headBytes = meta.head || [];
    if (!isPdfHead(headBytes)) {
      // Clean up the window var before returning.
      await evalJs(proxy, target, `delete window['${varName}']`).catch(() => {});
      return { ok: false, err: "not a PDF (head mismatch)", gotType: meta.contentType || "", head: meta.head, varName };
    }
  }
  return {
    ok: true,
    status: meta.status,
    size: meta.size,
    head: meta.head,
    contentType: meta.contentType,
    contentDisposition: meta.contentDisposition,
    url: meta.url,
    varName,
  };
}

/**
 * Stream bytes from a window variable to disk in base64 chunks.
 * Deletes the window variable when done (or on error).
 */
export async function streamToDisk(
  proxy,
  target,
  varName,
  size,
  outPath,
  chunkSize = DEFAULT_CHUNK,
  onProgress,
  evalImpl = evalJs
) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tempPath = `${outPath}.part-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  let handle;
  try {
    handle = await fs.promises.open(tempPath, "w");
    for (let s = 0; s < size; s += chunkSize) {
      const e = Math.min(s + chunkSize, size);
      const b64 = await evalImpl(
        proxy,
        target,
        `(()=>{const b=window['${varName}'].slice(${s},${e});let x='';for(let i=0;i<b.length;i+=0x8000){x+=String.fromCharCode.apply(null,b.subarray(i,i+0x8000));}return btoa(x);})()`,
        60000
      );
      const chunk = Buffer.from(b64, "base64");
      if (chunk.length !== e - s) {
        throw new Error(`browser download chunk size mismatch: expected ${e - s}, received ${chunk.length}`);
      }
      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(
          chunk,
          offset,
          chunk.length - offset,
        );
        offset += bytesWritten;
      }
      if (onProgress) onProgress(e, size);
    }
    await handle.close();
    handle = undefined;
    const finalPath = safeRenameSync(tempPath, outPath);
    return { file: finalPath, bytes: size };
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    // Always clean up the window var, even on error.
    await evalImpl(proxy, target, `delete window['${varName}']`).catch(() => {});
  }
}

/**
 * Fetch a URL (requiring %PDF) and stream to disk.
 * Returns { ok:true, file, bytes } or { ok:false, err }.
 */
// LitFetch patch: through WebVPN (wengine), fetch() of a publisher PDF link from the
// article page can come back as /wengine-vpn/failed, while opening the same link as a
// top-level page works. On failure, open the link in a background tab and re-fetch the
// tab's own URL (same origin) there.
const VERIFICATION_WAIT_STATUSES = new Set([
  STATUS.PUBLISHER_VERIFICATION_WAITING_USER,
  STATUS.SCIENCEDIRECT_ROBOT_CHECK,
]);

// LitFetch patch: the proxy saves the PDF while the tab loads it (the viewer page lets no script read it).
async function keptPdf(proxy, tab) {
  for (let i = 0; i < 90; i++) {
    const kept = await proxyGet(proxy, "/keep-pdf", { target: tab }, 10000).catch(() => null);
    if (!kept?.saving) return kept?.saved ? { ok: true, file: kept.file, bytes: kept.bytes, viaTopLevel: true } : null;
    await sleep(1000);
  }
  return null;
}

async function withTopLevelRetry(proxy, url, first, attempt, keepAs = "", openedFrom = "") {
  if (first.ok) return first;
  let tab = "";
  let keepTab = false;
  try {
    if (keepAs) {
      tab = (await newTab(proxy, "about:blank")).targetId;
      await proxyPostUrl(proxy, "/keep-pdf", keepAs, { target: tab }, 15000).catch(() => {});
      const failed = await proxyPostUrl(proxy, "/navigate", url, { target: tab, ...(openedFrom ? { referrer: openedFrom } : {}) })
        .then(() => null, (e) => e);
      const kept = await keptPdf(proxy, tab);
      if (kept) return kept;
      if (failed) throw failed;
    } else {
      tab = (await newTab(proxy, url)).targetId;
    }
    await waitForComplete(proxy, tab).catch(() => {});
    await sleep(2500);
    // Give a self-clearing interstitial ("Just a moment...") up to 30 s; never interact.
    let page = { url, title: "", hasCitationMeta: false, hasChallengeDom: false };
    let wall = null;
    const tracker = createReloadLoopTracker();
    // ScienceDirect's second check comes right after the first one: show it while the user is still there.
    for (let i = 0; i < (openedFrom ? 5 : 15); i++) {
      const snap = await evalJs(proxy, tab, wallSignalsExpr()).catch(() => null);
      if (snap && typeof snap === "object") page = snap;
      wall = classifyWall(page.url || "", page.title || "", "", page);
      if (!wall || !VERIFICATION_WAIT_STATUSES.has(wall.status)) break;
      tracker.note(snap);
      await sleep(2000);
    }
    if (wall && VERIFICATION_WAIT_STATUSES.has(wall.status) && tracker.deadEndReason()) {
      wall = { status: STATUS.PUBLISHER_BLOCKED_WAITING_USER, reason: tracker.deadEndReason() };
    }
    const here = page.url || url;
    if (wall) {
      // G5: Keep tab open and bring window to front ONLY for VERIFICATION_WAIT_STATUSES.
      // Login walls and 403/blocked pages are closed cleanly so caller can evaluate purchase/other candidates.
      const isVerification = VERIFICATION_WAIT_STATUSES.has(wall.status) && process.env.LITFETCH_BACKGROUND !== "1";
      if (isVerification) {
        keepTab = true;
        await fetch(`${proxy}/front?target=${encodeURIComponent(tab)}`, {
          headers: proxyHeaders(),
          signal: AbortSignal.timeout(10000),
        }).catch(() => {});
      }
      return {
        ok: false,
        status: wall.status,
        err: wall.reason,
        httpStatus: first.httpStatus || 0,
        ...(isVerification ? { waitingTab: tab, handed_off: true, checkHost: hostnameOf(here) } : { handed_off: false }),
      };
    }
    const late = keepAs && (await keptPdf(proxy, tab)); // it came after a check that cleared by itself
    if (late) return late;
    const second = await attempt(tab, here);
    if (second.ok) return { ...second, viaTopLevel: true };
    return {
      ok: false,
      httpStatus: second.httpStatus || first.httpStatus || 0,
      err: `${first.err || "fetch failed"}; top-level retry: ${second.err || "failed"}${page.title ? ` (页面标题：${String(page.title).slice(0, 60)})` : ""}`,
    };
  } catch (e) {
    return {
      ok: false,
      httpStatus: first.httpStatus || 0,
      err: `${first.err || "fetch failed"}; top-level retry: ${String(e).slice(0, 120)}`,
    };
  } finally {
    if (tab && !keepTab) await closeTab(proxy, tab).catch(() => {});
  }
}

const hostnameOf = (u) => { try { return new URL(u).hostname; } catch { return ""; } };

/**
 * opts.openedFrom: address of the article page. Then the link is opened straight away, as a click on it would,
 * instead of being fetched by the page first: ScienceDirect keeps its PDFs on a second site with its own check,
 * which refuses the page's fetch, so the paper would be asked for twice.
 */
export async function fetchToFile(proxy, target, url, outPath, opts = {}) {
  if (opts.openedFrom) {
    const opened = await withTopLevelRetry(proxy, url, { ok: false, err: "" }, (tab, here) => fetchToFileOnce(proxy, tab, here, outPath, opts), path.resolve(outPath), opts.openedFrom);
    return opened.ok || opened.status ? opened : { ...opened, err: String(opened.err || "").replace(/^fetch failed; top-level retry: /, "") };
  }
  const first = await fetchToFileOnce(proxy, target, url, outPath, opts);
  return withTopLevelRetry(proxy, url, first, (tab, here) => fetchToFileOnce(proxy, tab, here, outPath, opts), path.resolve(outPath));
}

async function fetchToFileOnce(proxy, target, url, outPath, { onProgress, maxBytes } = {}) {
  const meta = await fetchToBuffer(proxy, target, url, { requirePdf: true, maxBytes });
  if (!meta.ok) return { ok: false, err: meta.err, httpStatus: meta.httpStatus || 0 };
  const res = await streamToDisk(
    proxy,
    target,
    meta.varName,
    meta.size,
    outPath,
    DEFAULT_CHUNK,
    onProgress
  );
  return { ok: true, ...res };
}

/**
 * Like fetchToFile but accepts any binary (SI can be jpg/xlsx/docx — not PDF).
 * Returns { ok:true, bytes } or { ok:false, err }.
 */
export async function fetchAnyToFile(proxy, target, url, outPath, opts = {}) {
  const first = await fetchAnyToFileOnce(proxy, target, url, outPath, opts);
  return withTopLevelRetry(proxy, url, first, (tab, here) => fetchAnyToFileOnce(proxy, tab, here, outPath, opts));
}

async function fetchAnyToFileOnce(proxy, target, url, outPath, { onProgress, maxBytes, rejectHtml = false } = {}) {
  const meta = await fetchToBuffer(proxy, target, url, { requirePdf: false, maxBytes });
  if (!meta.ok) return { ok: false, err: meta.err };
  if (shouldRejectHtmlResponse(meta, rejectHtml)) {
    await evalJs(proxy, target, `delete window['${meta.varName}']`).catch(() => {});
    return { ok: false, err: "HTML response rejected" };
  }
  const resolvedOutPath = typeof outPath === "function" ? outPath(meta) : outPath;
  const res = await streamToDisk(
    proxy,
    target,
    meta.varName,
    meta.size,
    resolvedOutPath,
    DEFAULT_CHUNK,
    onProgress
  );
  return {
    ok: true,
    file: res.file,
    bytes: res.bytes,
    contentType: meta.contentType,
    contentDisposition: meta.contentDisposition,
    finalUrl: meta.url,
  };
}

export async function fetchNativeToFile(proxy, target, url, outPath, { allowedFormats = ["caj", "html", "jats_xml"], onProgress, maxBytes } = {}) {
  const meta = await fetchToBuffer(proxy, target, url, { requirePdf: false, maxBytes });
  if (!meta.ok) return { ok: false, err: meta.err };
  const classification = classifyFullTextContent({ contentType: meta.contentType, head: meta.head });
  if (!classification.valid || !allowedFormats.includes(classification.format)) {
    await evalJs(proxy, target, `delete window['${meta.varName}']`).catch(() => {});
    return { ok: false, err: classification.reason || `unexpected format ${classification.format}` };
  }
  const result = await streamToDisk(proxy, target, meta.varName, meta.size, outPath, DEFAULT_CHUNK, onProgress);
  return { ok: true, ...result, format: classification.format, contentType: meta.contentType, finalUrl: meta.url };
}
