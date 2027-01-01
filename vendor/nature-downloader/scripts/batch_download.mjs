#!/usr/bin/env node
// Institution-neutral literature downloader.
//
// Runs the whole chain inside Node + the web-access CDP proxy, so large data
// (search DOMs, PDF bytes) never enters the agent's context. Only compact
// per-paper status is printed. This is the token-efficient fast path.
//
// Usage (invoked by LitFetch core with LITFETCH_CORE=1):
//   Every download requires exactly one of --si / --no-si.
//   node batch_download.mjs --dois 10.x/a --out <dir> --no-si
//   node batch_download.mjs --title "<exact title>" --out <dir> --no-si
//   node batch_download.mjs --pdf-url "https://..." --title "<title>" --out <dir> --no-si
//   options: [--proxy http://127.0.0.1:3466] [--si-only] [--debug] [--legacy-status]
//
// Boundaries: uses only the user's already-authenticated browser session.
// Stops at institutional SSO / CARSI and publisher verification pages and never
// handles credentials or interacts with verification widgets.
// Main PDF only by default; --si also fetches supplements.

import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_PROXY,
  healthCheck,
  evalJs,
  newTab,
  navigate,
  closeTab,
  sleep,
  waitForComplete,
  proxyGet,
  proxyHeaders,
} from "./lib/cdp-utils.mjs";
import { classifyWall, createReloadLoopTracker, STATUS, usableDeferredOa, institutionShownExpr, isSuccess, wallSignalsExpr } from "./lib/status-codes.mjs";
import { fetchToFile, fetchAnyToFile, safeRenameSync } from "./lib/pdf-utils.mjs";
import { transformEntryUrl } from "./lib/webvpn-entry.mjs";
import { downloadFromPublisherDirect } from "./lib/publisher-direct.mjs";
import {
  SI_DEFAULT_LIMIT,
  decodeIfWebVpn,
  encodeDoiPath,
  filterSiLinks,
  supplementPageLink,
  isSubstantialFullTextHtml,
  isValidSiFileBytes,
  rankMainPdfCandidates,
  ieeeCandidates,
  scienceDirectCandidates,
  sageChinaCandidates,
  sageChinaIdsExpr,
  wileyCandidates,
  siExtension,
  purchaseOnlyText,
} from "./lib/litfetch-patches.mjs";
import {
  DEFAULT_DISCOVERY_URL,
  discoveryUrlFromConfig,
  loadSchoolConfig,
  schoolSummary,
} from "./lib/school-config.mjs";
import { findArxivByTitle } from "./lib/open-access.mjs";
import {
  articleBundleDirectory,
  downloadWosSupportingInformation,
  exactArticleTitleMatch,
  safeArticleTitle,
  shouldUseCleanWosBundle,
} from "./lib/wos-supporting-information.mjs";
import {
  DEFAULT_CNKI_URL,
  createCnkiTransport,
  downloadCnkiDirectUrl,
  downloadCnkiTitle,
} from "./lib/cnki.mjs";
import {
  classifyPublisher,
  chooseDirectUrlRoute,
  hasUsablePublisherCredentials,
  parseSiChoice,
  chooseRoute,
  isChineseLiterature,
} from "./lib/routing.mjs";
import { fetchCrossrefByDoi, findCrossrefByTitle } from "./lib/metadata.mjs";
import { downloadOpenAccessArticle, tryOaCandidates } from "./lib/open-access-provider.mjs";
import { downloadPublisherArticle } from "./lib/publisher-providers.mjs";
import { providerCredentials } from "./lib/credentials.mjs";
import { loadSettings } from "./lib/settings.mjs";
import { saveFullTextResponse } from "./lib/direct-download.mjs";
import { writeManifest } from "./lib/manifest.mjs";

export function parseArgs(argv) {
  const a = { out: ".", si: false, noSi: false, siOnly: false, proxy: DEFAULT_PROXY, debug: false, legacyStatus: false };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--topic") throw new Error("LitFetch 不支持 --topic 模式");
    else if (k === "--title") a.title = argv[++i];
    else if (k === "--pdf-url") a.pdfUrl = argv[++i];
    else if (k === "--open-access") a.openAccess = true;
    else if (k === "--cnki-url") a.cnkiUrl = argv[++i];
    else if (k === "--cnki-format") a.cnkiFormat = argv[++i];
    else if (k === "--dois") a.dois = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (k === "--count") a.count = Number(argv[++i]);
    else if (k === "--out") a.out = argv[++i];
    else if (k === "--si") a.si = true;
    else if (k === "--no-si") a.noSi = true;
    else if (k === "--si-only") { a.siOnly = true; a.si = true; }
    else if (k === "--language") a.language = argv[++i];
    else if (k === "--route") a.route = argv[++i];
    else if (k === "--unpaywall-email") a.unpaywallEmail = argv[++i];
    else if (k === "--source-url") a.sourceUrl = argv[++i];
    else if (k === "--api-fallback-web") a.apiFallbackWeb = true;
    else if (k === "--no-api-fallback-web") a.apiFallbackWeb = false;
    else if (k === "--api-fallback-web-for") a.apiFallbackWebFor = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (k === "--no-api-fallback-web-for") a.noApiFallbackWebFor = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (k === "--proxy") a.proxy = argv[++i].replace(/\/$/, "");
    else if (k === "--debug") a.debug = true;
    else if (k === "--legacy-status") a.legacyStatus = true;
    else throw new Error("unknown arg " + k);
  }
  const primaryModes = [a.pdfUrl, a.dois?.length].filter(Boolean).length;
  if (primaryModes > 1 || (a.title && a.dois?.length)) {
    throw new Error("--pdf-url and --dois are mutually exclusive; --title may accompany --pdf-url");
  }
  if (a.cnkiFormat && !["pdf", "any"].includes(a.cnkiFormat)) {
    throw new Error("--cnki-format must be pdf or any");
  }
  if (a.route && !["cnki", "open_access", "elsevier", "springer_nature", "ieee", "web_access"].includes(a.route)) {
    throw new Error("--route must be cnki, open_access, elsevier, springer_nature, ieee, or web_access");
  }
  parseSiChoice(a);
  if (!a.title && !a.pdfUrl && !a.dois?.length) throw new Error("one of --title, --pdf-url, or --dois is required");
  return a;
}

export function selectBatchDois(dois = [], count) {
  const unique = [...new Set(dois)];
  return count === undefined ? unique : unique.slice(0, count);
}

function cnkiUrlFromConfig(config, argUrl) {
  return (
    argUrl ||
    config?.discovery?.cnki_url ||
    config?.discovery?.cnki ||
    DEFAULT_CNKI_URL
  );
}

function sanitizeFilenameSegment(value = "") {
  return String(value || "").replace(/[\\/:*?"<>|]/g, "_");
}

function getInstitutionalBlock() {
  const status = String(process.env.LITFETCH_INSTITUTIONAL_BLOCKED_STATUS || "").trim();
  if (!status) return null;
  const reason = String(process.env.LITFETCH_INSTITUTIONAL_BLOCKED_REASON || "").trim();
  return {
    status,
    reason,
    ...(status === STATUS.CARSI_WAITING_USER ? { webvpn_logged_in: false } : {}),
  };
}

function isProxyErrorResult(res) {
  const text = `${res?.err || ""} ${res?.reason || ""}`;
  return /CDP proxy not reachable|ECONNREFUSED/i.test(text);
}

async function captureBrowserFullTextHtml(proxy, tab, outDir, doi, fallbackTitle = "") {
  const raw = await evalJs(
    proxy,
    tab,
    `(()=>{
      const root=document.querySelector('article,.article-body,.article__body,.c-article-body,#body,#fulltext');
      if(!root)return '';
      const text=(root.innerText||'').trim();
      const absEl=root.querySelector('.abstract,#abstract,[id*="abstract"],[class*="abstract"],section[aria-label*="Abstract"]')||document.querySelector('.abstract,#abstract');
      const abstractLength=absEl?((absEl.innerText||'').trim().length):0;
      const headings=[...root.querySelectorAll('h2,h3,[role="heading"]')]
        .map(h=>(h.innerText||'').trim())
        .filter(t=>t.length>=2 && !/^(?:abstract|references|bibliography|acknowledg(?:e)?ments?|keywords?|cited by|similar articles|recommended articles|article info|metrics)$/i.test(t));
      const title=document.querySelector('meta[name=citation_title]')?.content||document.querySelector('h1')?.innerText||${JSON.stringify(fallbackTitle)};
      return JSON.stringify({
        title,
        textLength:text.length,
        abstractLength,
        headingCount:headings.length,
        html:'<!doctype html><meta charset="utf-8"><title>'+String(title).replace(/[<&]/g,'')+'</title>'+root.outerHTML
      });
    })()`
  ).catch(() => "");
  if (!raw) return null;
  const value = JSON.parse(raw);
  // LitFetch patch (G6): require >= 3 section headings and body substantially longer than abstract.
  if (!isSubstantialFullTextHtml(value)) return null;
  const safe = doi ? sanitizeFilenameSegment(doi.toLowerCase()) : safeArticleTitle(value.title || fallbackTitle || "article");
  const file = path.join(outDir, "FullText", `${safe}.html`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value.html, "utf8");
  return { file, bytes: Buffer.byteLength(value.html), format: "html", status: STATUS.FULL_TEXT_HTML_AVAILABLE };
}

// --- Download main PDF (and optionally SI) for a DOI via the authenticated browser ---
async function downloadDoi(proxy, doi, outDir, wantSi, debug, { cleanBundle = false, bundleTitle = "" } = {}) {
  const tab = (await newTab(proxy, transformEntryUrl(`https://doi.org/${encodeDoiPath(doi)}`))).targetId;
  try {
    // LitFetch patch: Cloudflare-style "Just a moment..." interstitials usually clear by
    // themselves; wait for the page to finish (up to 30 s) before calling it a wall.
    const info = await waitOutInterstitial(proxy, tab, await waitForComplete(proxy, tab));
    const wall = info.deadEnd
      ? { status: STATUS.PUBLISHER_BLOCKED_WAITING_USER, reason: info.deadEnd }
      : classifyWall(info.url || "", info.title || "", "", info.signals || {});
    if (wall) {
      if (debug) process.stderr.write(`[debug][doi] wall detected: ${wall.status} "${wall.reason}"\n`);
      return {
        doi,
        status: wall.status,
        url: info.url,
        reason: wall.reason,
        ...handOffInfo(wall.status, tab),
      };
    }
    // poll: publisher landings often JS-redirect (e.g. linkinghub -> sciencedirect)
    // and inject citation_pdf_url late; re-read a few times before giving up.
    let meta = {};
    for (let i = 0; i < 4; i++) {
      await sleep(1200);
      let wallSignals = {};
      try {
        wallSignals = (await evalJs(proxy, tab, wallSignalsExpr())) || {};
        const rawMeta = await evalJs(
          proxy,
          tab,
          `(()=>{
        const m=document.querySelector('meta[name=citation_pdf_url]');
        const citationPdfUrl=(m&&m.content)||'';
        const links=[];
        document.querySelectorAll('a[href]').forEach(a=>{
          const h=a.href||'';
          if(/\\/pdf|pdfdirect|pdfft|\\.pdf(\\?|$)|\\/doi\\/epdf/i.test(h)){
            links.push({href:h,text:(a.innerText||a.getAttribute('aria-label')||a.title||'').trim().slice(0,160)});
          }
        });
        const articleTitle=document.querySelector('meta[name=citation_title]')?.content||document.querySelector('meta[property="og:title"]')?.content||document.querySelector('h1')?.innerText||'';
        return JSON.stringify({citationPdfUrl,links,title:document.title||'',articleTitle,url:location.href,
          isArticle:!!document.querySelector('meta[name=citation_title],meta[name=citation_doi]')});
      })()`
        );
        meta = JSON.parse(rawMeta || "{}");
      } catch (evalErr) {
        // Review #19: page mid-redirect (e.g. linkinghub -> ScienceDirect) can destroy execution context; retry.
        if (debug) process.stderr.write(`[debug][doi] meta eval retry (${i + 1}/4): ${String(evalErr?.message || evalErr).slice(0, 120)}\n`);
        await sleep(1000);
        continue;
      }
      const w = classifyWall(meta.url || "", meta.title || "", "", wallSignals);
      if (w) {
        if (debug) process.stderr.write(`[debug][doi] meta-stage wall: ${w.status} "${w.reason}"\n`);
        return {
          doi,
          status: w.status,
          url: meta.url,
          reason: w.reason,
          ...handOffInfo(w.status, tab),
        };
      }
      if (meta.citationPdfUrl || (meta.links && meta.links.length)) break;
    }
    // LitFetch patch (S5, G16): decode WebVPN URLs for IEEE/Wiley quirks and rank
    // main-text PDF candidates via pure functions (filter SI & verify identity before truncating).
    {
      const decodedLanding = decodeIfWebVpn(meta.url || "");
      const ranked = rankMainPdfCandidates({
        citationPdfUrl: meta.citationPdfUrl || "",
        links: meta.links || [],
        doi,
        landingUrl: meta.url || "",
      });
      const publisherExtras = [
        ...ieeeCandidates(decodedLanding, transformEntryUrl),
        ...wileyCandidates(doi, decodedLanding, transformEntryUrl),
        ...sageChinaCandidates(doi, JSON.parse(await evalJs(proxy, tab, sageChinaIdsExpr()).catch(() => "[]") || "[]")),
      ];
      const found = [...publisherExtras, ...ranked];
      meta.cand = [...new Set(found.length ? found : scienceDirectCandidates(decodedLanding, transformEntryUrl))].slice(0, 3);
    }
    // LitFetch patch: on publishers opened without WebVPN, no school name in the page header means the
    // user is not signed in there. Only used to explain a failure; open papers download either way.
    const signedOut = process.env.LITFETCH_PUBLISHER_SIGNIN === "1"
      && (await evalJs(proxy, tab, institutionShownExpr()).catch(() => null)) === false;
    const needsSignIn = () => ({ doi, status: STATUS.CARSI_WAITING_USER, url: meta.url, reason: "出版商页面上没有显示学校登录" });
    if (!meta.cand || !meta.cand.length) {
      const html = await captureBrowserFullTextHtml(proxy, tab, outDir, doi, bundleTitle || meta.articleTitle || "");
      if (html) return { doi, ...html, via: meta.url, provider: "web_access", accessMode: "institution_browser" };
      if (debug) {
        process.stderr.write(
          `[debug][doi] ${doi} no PDF candidates. url=${meta.url||'?'} title=${meta.title||'?'}\n`
        );
      }
      if (signedOut) return needsSignIn();
      return {
        doi,
        status: STATUS.NO_AUTHORIZED_PDF_FOUND,
        url: meta.url,
        reason: meta.isArticle
          ? "文章页上没有 PDF 链接，学校可能没有这篇的权限"
          : `打开的不是文章页（页面标题：${String(meta.title || "空").slice(0, 80)}）`,
      };
    }

    if (cleanBundle && bundleTitle && (!meta.articleTitle || !exactArticleTitleMatch(bundleTitle, meta.articleTitle))) {
      return {
        doi,
        title: meta.articleTitle || "",
        status: STATUS.DO_NOT_AUTO_RETRY,
        url: meta.url,
        reason: meta.articleTitle
          ? `WoS title mismatch: expected "${bundleTitle}"`
          : `WoS title could not be verified: expected "${bundleTitle}"`,
      };
    }

    const safe = sanitizeFilenameSegment(doi.toLowerCase());
    const articleTitle = bundleTitle || meta.articleTitle || doi;
    const bundleDir = cleanBundle ? articleBundleDirectory(outDir, articleTitle) : "";
    const pdfPath = cleanBundle
      ? path.join(bundleDir, `${safeArticleTitle(articleTitle)}.pdf`)
      : path.join(outDir, "PDFs", safe + ".pdf");

    let loginWallFailure = null;
    let lastWallFailure = null;
    let lastHttpStatus = 0;
    let lastErr = "";

    for (let ci = 0; ci < meta.cand.length; ci++) {
      if (ci > 0) await sleep(1500);
      const pdfUrl = meta.cand[ci];
      // LitFetch patch: see fetchToFile. Only on ScienceDirect itself, not through WebVPN.
      const openedFrom = /^https:\/\/www\.sciencedirect\.com\//.test(meta.url || "") ? meta.url : "";
      const got = await fetchToFile(proxy, tab, pdfUrl, pdfPath, { openedFrom });
      if (got.ok) {
        const res = {
          doi,
          ...(cleanBundle ? { title: articleTitle } : {}),
          status: STATUS.DOWNLOADED,
          file: got.file,
          bytes: got.bytes,
          via: meta.url,
          pdf_url: decodeIfWebVpn(pdfUrl),
        };
        if (wantSi) {
          // LitFetch patch (G3): SI errors must never pollute main PDF download result.
          try {
            const si = cleanBundle
              ? await downloadWosSupportingInformation({
                  proxy,
                  tab,
                  landingUrl: meta.url,
                  bundleDir,
                  reservedFilenames: [path.basename(pdfPath)],
                })
              : await downloadSi(proxy, tab, meta.url, doi, outDir);
            res.si = si;
            if ((si?.downloaded || si?.count || 0) > 0) res.status = STATUS.DOWNLOADED_WITH_SI;
          } catch (siErr) {
            res.si = {
              status: "fetch_failed",
              count: 0,
              downloaded: 0,
              found: 0,
              files: [],
              reason: String(siErr?.message || siErr).slice(0, 200),
            };
          }
        }
        return res;
      }

      if (got.err) lastErr = got.err;
      if (got.httpStatus) lastHttpStatus = got.httpStatus;

      // G5: Only verification walls immediately hand off & stop trying.
      if (got.status && VERIFICATION_STATUSES.has(got.status)) {
        return {
          doi,
          status: got.status,
          url: meta.url,
          reason: got.err,
          handed_off: true,
          ...(got.waitingTab ? { waitingTab: got.waitingTab, check_host: got.checkHost || "" } : {}),
        };
      }

      // G5 + G12: Handle login walls, 401/403, and purchase-only landing pages.
      if (got.status === STATUS.CARSI_WAITING_USER) {
        // Real WebVPN logout stops immediately.
        if (/WebVPN 未登录/i.test(got.err || "")) {
          return { doi, status: STATUS.CARSI_WAITING_USER, url: meta.url, reason: got.err };
        }
        if (!loginWallFailure) loginWallFailure = got;
        if (ci === 0 && (await pageOffersPurchaseOnly(proxy, tab))) break;
        continue;
      }

      if (got.status) lastWallFailure = got;

      if (ci === 0) {
        if (got.httpStatus === 401 || got.httpStatus === 403) break;
        if (await pageOffersPurchaseOnly(proxy, tab)) break;
      }
    }

    if (signedOut) return needsSignIn();
    // LitFetch patch (G5): evaluate purchase-only after candidates fail (with institutional-access guard).
    if (await pageOffersPurchaseOnly(proxy, tab)) {
      return {
        doi,
        status: STATUS.LIBRARY_NO_PERMISSION,
        url: meta.url,
        reason: "页面仅提供购买/租阅入口，学校可能未订阅这篇",
      };
    }
    if (loginWallFailure) {
      return { doi, status: STATUS.CARSI_WAITING_USER, url: meta.url, reason: loginWallFailure.err };
    }
    if (lastWallFailure) {
      return { doi, status: lastWallFailure.status, url: meta.url, reason: lastWallFailure.err };
    }
    return {
      doi,
      status: STATUS.PDF_FETCH_FAILED,
      url: meta.url,
      ...(lastHttpStatus ? { http_status: lastHttpStatus } : {}),
      ...(lastErr ? { err: lastErr } : {}),
    };
  } finally {
    // LitFetch patch: if the tab is sitting on a verification page, hand it to the user
    // (leave it open and bring the window forward) instead of closing it.
    if (!(await handOffIfVerification(proxy, tab))) await closeTab(proxy, tab);
  }
}

// LitFetch patch: poll until a self-clearing verification interstitial is gone.
// Never interacts with the page; only waits and re-reads URL/title/DOM signals.
async function waitOutInterstitial(proxy, tab, info, maxMs = 30000) {
  let cur = info || {};
  const tracker = createReloadLoopTracker();
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const signals = (await evalJs(proxy, tab, wallSignalsExpr()).catch(() => null)) || {};
    cur = { ...cur, url: signals.url || cur.url || "", title: signals.title || cur.title || "", signals };
    const w = classifyWall(cur.url || "", cur.title || "", "", signals);
    if (!w || !VERIFICATION_STATUSES.has(w.status)) return cur;
    tracker.note(signals);
    await new Promise((r) => setTimeout(r, 2000));
    cur = { ...cur, ...(await proxyGet(proxy, "/info", { target: tab }, 8000).catch(() => ({}))) };
  }
  const finalSignals = (await evalJs(proxy, tab, wallSignalsExpr()).catch(() => null)) || {};
  tracker.note(finalSignals);
  const lastWall = classifyWall(finalSignals.url || cur.url || "", finalSignals.title || cur.title || "", "", finalSignals);
  if (lastWall && VERIFICATION_STATUSES.has(lastWall.status) && tracker.deadEndReason()) {
    deadEndTabs.add(tab);
    return { ...cur, signals: finalSignals, deadEnd: tracker.deadEndReason() };
  }
  return { ...cur, url: finalSignals.url || cur.url || "", title: finalSignals.title || cur.title || "", signals: finalSignals };
}

const VERIFICATION_STATUSES = new Set([
  STATUS.PUBLISHER_VERIFICATION_WAITING_USER,
  STATUS.SCIENCEDIRECT_ROBOT_CHECK,
]);

/** Tell core which tab shows the check, so that it can see when the user is through. */
function handOffInfo(status, tab) {
  const handed = VERIFICATION_STATUSES.has(status);
  return { handed_off: handed, ...(handed && process.env.LITFETCH_BACKGROUND !== "1" ? { waitingTab: tab } : {}) };
}

// Tabs stuck on a challenge page (self-reloading, or "verified" but never moving on): nothing to hand over, so they get closed.
const deadEndTabs = new Set();

async function handOffIfVerification(proxy, tab) {
  // A background retry (LITFETCH_BACKGROUND) must never raise the window or leave tabs behind.
  if (deadEndTabs.has(tab) || process.env.LITFETCH_BACKGROUND === "1") return false;
  try {
    const page = (await evalJs(proxy, tab, wallSignalsExpr())) || {};
    const wall = classifyWall(page.url || "", page.title || "", "", page);
    if (!wall || !VERIFICATION_STATUSES.has(wall.status)) return false;
    await fetch(`${proxy}/front?target=${encodeURIComponent(tab)}`, {
      headers: proxyHeaders(),
      signal: AbortSignal.timeout(10000),
    }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

async function pageOffersPurchaseOnly(proxy, tab) {
  try {
    const text = String(
      (await evalJs(proxy, tab, "(document.body&&document.body.innerText||'').slice(0,20000)")) || ""
    );
    return purchaseOnlyText(text);
  } catch {
    return false;
  }
}

async function downloadDirectUrl(pdfUrl, outDir, title = "") {
  const response = await fetch(pdfUrl, { headers: { Accept: "application/pdf, text/html, application/xml" }, signal: AbortSignal.timeout(60000) });
  const saved = await saveFullTextResponse(response, { outDir, title, source: pdfUrl });
  if (!saved.ok) return { title, status: STATUS.PDF_FETCH_FAILED, url: pdfUrl, err: saved.reason || `HTTP ${saved.httpStatus}` };
  return {
    title,
    status: saved.format === "pdf"
      ? STATUS.OPEN_ACCESS_DOWNLOADED
      : saved.format === "html"
        ? STATUS.FULL_TEXT_HTML_AVAILABLE
        : STATUS.NATIVE_FULLTEXT_DOWNLOADED,
    provider: "direct_url",
    accessMode: "open_access",
    ...saved,
  };
}

async function downloadSi(proxy, tab, landingUrl, doi, outDir) {
  // LitFetch patch (G3, G12): take only real supplementary file links (max 10, 1.5s interval),
  // detect verification walls, never save an HTML/error page as SI, and fall back to browser /download.
  await navigate(proxy, tab, transformEntryUrl(landingUrl));
  const siInfo = await waitOutInterstitial(proxy, tab, await waitForComplete(proxy, tab));
  const siWall = siInfo.deadEnd
    ? { status: STATUS.PUBLISHER_BLOCKED_WAITING_USER, reason: siInfo.deadEnd }
    : classifyWall(siInfo.url || "", siInfo.title || "", "", siInfo.signals || {});
  if (siWall) {
    return {
      status: siWall.status,
      count: 0,
      downloaded: 0,
      found: 0,
      files: [],
      url: siInfo.url || "",
      reason: siWall.reason,
      ...handOffInfo(siWall.status, tab),
    };
  }
  await sleep(2500);
  let links = [];
  let openedSupplementPage = false;
  for (let scan = 0; scan < 3; scan++) {
    if (scan > 0) await sleep(4000);
    const found = await scanSiLinks(proxy, tab);
    links = found.files;
    if (links.length) break;
    if (found.supplementPage && !openedSupplementPage) {
      openedSupplementPage = true;
      await navigate(proxy, tab, transformEntryUrl(found.supplementPage));
      await waitOutInterstitial(proxy, tab, await waitForComplete(proxy, tab));
    }
  }
  const safe = sanitizeFilenameSegment(doi.toLowerCase());
  const siDir = path.join(outDir, "SupportingInformation");
  const files = [];
  const failed = [];
  let idx = 0;
  for (const u of links.slice(0, SI_DEFAULT_LIMIT)) {
    idx++;
    if (idx > 1) await sleep(1500);
    const stem = `${safe}__si${idx}`;
    let got = await fetchAnyToFile(
      proxy,
      tab,
      u,
      (meta) => path.join(siDir, stem + siExtension(meta.contentDisposition, meta.contentType, u)),
      { rejectHtml: true }
    );
    if (!got.ok) {
      const inPageErr = got.err || "fetch failed";
      got = await browserDownloadSi(proxy, u, siDir, stem);
      if (!got.ok) got.err = `${inPageErr}; browser: ${got.err || "failed"}`;
    }
    const source = decodeIfWebVpn(u).replace(/[?#].*$/, "");
    if (got.ok) files.push({ file: got.file, bytes: got.bytes, source });
    else failed.push({ source, err: String(got.err).slice(0, 200) });
  }
  return {
    status: files.length > 0 ? "downloaded" : (links.length > 0 ? "fetch_failed" : "not_found"),
    count: files.length,
    downloaded: files.length,
    found: links.length,
    files,
    ...(failed.length ? { failed, reason: failed[0].err } : {}),
  };
}

async function scanSiLinks(proxy, tab) {
  const payload = JSON.parse(
    (await evalJs(
      proxy,
      tab,
      `JSON.stringify({
        here: location.href || "",
        links: Array.from(document.querySelectorAll('a[href]')).map(a => ({
          href: a.href || "",
          rawHref: a.getAttribute('href') || "",
          text: (a.innerText || a.textContent || "").trim().slice(0, 200),
          ariaLabel: a.getAttribute('aria-label') || "",
          title: a.getAttribute('title') || "",
          download: a.getAttribute('download') || ""
        }))
      })`
    )) || "{}"
  );
  return {
    files: filterSiLinks(payload.links || [], payload.here || "", SI_DEFAULT_LIMIT),
    supplementPage: supplementPageLink(payload.links || []),
  };
}

// Let the browser download the file (like a click) into <siDir>/.dl, then move it into place.
async function browserDownloadSi(proxy, url, siDir, stem) {
  try {
    const dlDir = path.join(siDir, ".dl");
    const u = new URL("/download", proxy);
    u.searchParams.set("dir", dlDir);
    u.searchParams.set("timeout", "90000");
    const r = await fetch(u, { method: "POST", body: url, headers: proxyHeaders(), signal: AbortSignal.timeout(120000) });
    const out = await r.json();
    if (!out.ok || !out.file || !fs.existsSync(out.file)) return { ok: false, err: out.err || "browser download failed" };
    // Review #11: reject HTML (including BOM/<head>), XML/JSON error payloads, and tiny (<32B) files.
    const check = isValidSiFileBytes(fs.readFileSync(out.file));
    if (!check.ok) {
      fs.rmSync(out.file, { force: true });
      return { ok: false, err: check.reason };
    }
    const target = path.join(siDir, stem + siExtension(`filename="${out.suggestedFilename || ""}"`, "", url));
    fs.mkdirSync(siDir, { recursive: true });
    const finalPath = safeRenameSync(out.file, target);
    return { ok: true, file: finalPath, bytes: fs.statSync(finalPath).size };
  } catch (e) {
    return { ok: false, err: String(e).slice(0, 160) };
  }
}

async function downloadSiForDoi(proxy, doi, outDir) {
  const tab = (await newTab(proxy, transformEntryUrl(`https://doi.org/${encodeDoiPath(doi)}`))).targetId;
  try {
    const info = await waitOutInterstitial(proxy, tab, await waitForComplete(proxy, tab));
    const wall = info.deadEnd
      ? { status: STATUS.PUBLISHER_BLOCKED_WAITING_USER, reason: info.deadEnd }
      : classifyWall(info.url || "", info.title || "", "", info.signals || {});
    if (wall) {
      return {
        status: wall.status,
        count: 0,
        downloaded: 0,
        found: 0,
        files: [],
        url: info.url || "",
        reason: wall.reason,
        ...handOffInfo(wall.status, tab),
      };
    }
    try {
      const result = await downloadSi(proxy, tab, info.url, doi, outDir);
      return result;
    } catch (siErr) {
      return {
        status: "fetch_failed",
        count: 0,
        downloaded: 0,
        found: 0,
        files: [],
        reason: String(siErr?.message || siErr).slice(0, 200),
      };
    }
  } finally {
    if (!(await handOffIfVerification(proxy, tab))) await closeTab(proxy, tab);
  }
}

function decorateResult(result, article, route, wantSi) {
  const integrity = result.file && fs.existsSync(result.file)
    ? {
        sha256: result.sha256 || crypto.createHash("sha256").update(fs.readFileSync(result.file)).digest("hex"),
        format: result.format || path.extname(result.file).replace(/^\./, "").toLowerCase(),
      }
    : {};
  return {
    doi: article.doi || result.doi || "",
    title: article.title || result.title || "",
    language: article.language || "",
    publisher: article.publisher || "",
    route: route.provider,
    route_reason: route.reason,
    si_requested: wantSi,
    ...result,
    ...integrity,
  };
}

async function attachSupportingInformation(result, doi, args, context) {
  if (!args.si || !isSuccess(result.status)) return result;
  try {
    await context.ensureBrowser();
    result.si = await downloadSiForDoi(args.proxy, doi, args.out);
  } catch (error) {
    result.si = { status: "fetch_failed", count: 0, reason: String(error?.message || error).slice(0, 160) };
  }
  if ((result.si?.count || 0) > 0) result.status = STATUS.DOWNLOADED_WITH_SI;
  return result;
}

async function runWebAccess(doi, article, args, context) {
  await context.ensureBrowser();
  return downloadDoi(args.proxy, doi, args.out, args.si, args.debug, {
    cleanBundle: shouldUseCleanWosBundle(args),
    bundleTitle: args.title || article.title || "",
  });
}

async function downloadArxivTitle(title, args) {
  const hit = await findArxivByTitle(title).catch(() => null);
  if (!hit?.pdfUrl) return null;
  const downloaded = await downloadDirectUrl(hit.pdfUrl, args.out, hit.title).catch((error) => ({ status: STATUS.FAILED_AFTER_RETRY, err: String(error).slice(0, 120) }));
  return { ...downloaded, title: hit.title, arxiv: hit.id, route: "open_access", route_reason: "arxiv_exact_title", si_requested: args.si, ...(args.si ? { si: { status: "not_found" } } : {}) };
}

async function downloadCnkiByTitle(args, context) {
  if (!args.title) {
    return {
      title: "",
      status: STATUS.METADATA_AMBIGUOUS,
      reason: "CNKI title search requires --title when --pdf-url is not a CNKI URL",
      source: "cnki",
    };
  }
  await context.ensureBrowser();
  process.stderr.write(`[cnki] searching Chinese title: ${args.title}\n`);
  return downloadCnkiTitle(args.proxy, args.title, args.out, {
    cnkiUrl: context.cnkiUrl,
    format: args.cnkiFormat || "any",
    debug: args.debug,
    wantSi: args.si,
    transport: context.cnkiTransport,
  }).catch((error) => ({
    title: args.title,
    status: STATUS.FAILED_AFTER_RETRY,
    err: String(error).slice(0, 120),
    source: "cnki",
  }));
}

function attemptSummary(result, provider) {
  if (!result) return null;
  return {
    provider,
    status: result.status,
    ...(result.httpStatus ? { http_status: result.httpStatus } : {}),
  };
}

// Keep why each free copy failed: without it a wrong "not open access" cannot be traced later.
function oaAttemptSummary(oa) {
  return {
    status: oa.status,
    assessment: oa.oaAssessment || "unknown",
    ...(oa.oaAttempts?.length ? { tried: oa.oaAttempts.slice(0, 6) } : {}),
  };
}

async function routeDoiDownload(doi, args, context) {
  let article;
  try {
    article = await fetchCrossrefByDoi(doi, { mailto: context.contactEmail });
  } catch (error) {
    article = { doi, title: args.title || doi, language: args.language || "", metadata_error: String(error?.message || error).slice(0, 160) };
  }
  if (args.title && context.singleDoi) article.title = args.title;
  if (args.language) article.language = args.language;
  if (args.sourceUrl) article.sourceUrl = args.sourceUrl;
  if (args.route) article.routeOverride = args.route;

  const isChinese = isChineseLiterature(article);
  const block = getInstitutionalBlock();

  // Explicit --route cnki still goes directly to CNKI; otherwise Chinese DOIs try
  // the standard DOI route first and fall back to CNKI only on failure (G15).
  if (args.route === "cnki") {
    if (block) {
      return decorateResult({ doi, ...block, provider: "cnki" }, article, { provider: "cnki", reason: "explicit_override" }, args.si);
    }
    await context.ensureBrowser();
    const route = { provider: "cnki", reason: "explicit_override" };
    const result = await downloadCnkiTitle(args.proxy, article.title || doi, args.out, {
      cnkiUrl: context.cnkiUrl,
      format: args.cnkiFormat || "any",
      debug: args.debug,
      wantSi: args.si,
      transport: context.cnkiTransport,
    });
    return decorateResult(result, article, route, args.si);
  }

  const publisherProvider = classifyPublisher(article);
  const publisherCredentials = publisherProvider === "other" ? null : providerCredentials(publisherProvider);
  // Pass non-Chinese routing shape so DOIs always try standard publisher/OA/web_access first (G15).
  const doiRoutingArticle = { ...article, language: "", title: "", cnki: null };
  const initialRoute = chooseRoute({
    ...doiRoutingArticle,
    routeOverride: args.route,
    hasPublisherCredentials: hasUsablePublisherCredentials(publisherProvider, publisherCredentials),
  });
  const useApiFirst = !args.route && initialRoute.reason === "publisher_api_credentials_available";
  let apiResult = null;
  let oaResult = null;

  if (useApiFirst) {
    apiResult = await downloadPublisherArticle(article, {
      provider: publisherProvider,
      credentials: publisherCredentials,
      outDir: args.out,
    });
    if (isSuccess(apiResult.status)) {
      apiResult.oa_status = "not_checked_api_first";
      await attachSupportingInformation(apiResult, doi, args, context);
      return decorateResult(apiResult, article, {
        provider: initialRoute.provider,
        reason: initialRoute.reason,
      }, args.si);
    }
  }

  const isOaOnlyMode = Boolean(args.openAccess || args.route === "open_access");
  const preferPublished =
    !isOaOnlyMode &&
    process.env.LITFETCH_PREFER_PUBLISHED_VERSION !== "0" &&
    !block;

  if (!args.route || args.route === "open_access") {
    // G6: Before institutional route is attempted, OA only accepts PDF (not HTML landing pages).
    // G7: If prefer_published_version is true and institutional route is available, defer non-published OA versions.
    const oa = await downloadOpenAccessArticle(article, {
      email: context.contactEmail,
      outDir: args.out,
      pdfOnly: !isOaOnlyMode,
      deferNonPublished: preferPublished,
    });
    oaResult = oa;
    if (isSuccess(oa.status)) {
      if (apiResult) oa.api_attempt = attemptSummary(apiResult, publisherProvider);
      await attachSupportingInformation(oa, doi, args, context);
      return decorateResult(oa, article, {
        provider: "open_access",
        reason: apiResult ? "publisher_api_failed_oa_fallback" : "article_level_oa",
      }, args.si);
    }
    if (args.route === "open_access") return decorateResult(oa, article, { provider: "open_access", reason: "explicit_override" }, args.si);
  }

  const tryDeferredOaFallback = async (instResult) => {
    if (!oaResult?.deferredOaCandidates?.length) return null;
    if (isProxyErrorResult(instResult) || VERIFICATION_STATUSES.has(instResult?.status)) return null;
    // LitFetch patch: a stuck check may clear up and a sign-in can be renewed, but a saved file ends the retries. So take only the
    // peer-reviewed accepted manuscript here, not a preprint whose content can differ from the paper.
    const candidates = usableDeferredOa(oaResult.deferredOaCandidates, instResult);
    if (!candidates.length) return null;
    const fallback = await tryOaCandidates(article, candidates, {
      outDir: args.out,
      pdfOnly: true,
    });
    if (fallback.downloaded && isSuccess(fallback.downloaded.status)) {
      const oaDoc = fallback.downloaded;
      oaDoc.reason = `没拿到正式版（${instResult?.status || "unknown"}${instResult?.reason || instResult?.err ? `：${instResult.reason || instResult.err}` : ""}），先用了免费版本`;
      await attachSupportingInformation(oaDoc, doi, args, context);
      return decorateResult(oaDoc, article, {
        provider: "open_access",
        reason: "institutional_failed_non_published_oa_fallback",
      }, args.si);
    }
    return null;
  };

  const tryChineseCnkiFallback = async (instResult) => {
    if (!isChinese || isOaOnlyMode || args.route) return null;
    if (isProxyErrorResult(instResult)) return null;
    if ([STATUS.CARSI_WAITING_USER, STATUS.RATE_LIMITED_LOCAL, ...VERIFICATION_STATUSES].includes(instResult?.status)) {
      return null;
    }
    if (block) return null;
    await context.ensureBrowser();
    const cnkiRes = await downloadCnkiTitle(args.proxy, article.title || doi, args.out, {
      cnkiUrl: context.cnkiUrl,
      format: args.cnkiFormat || "any",
      debug: args.debug,
      wantSi: args.si,
      transport: context.cnkiTransport,
    });
    return decorateResult(cnkiRes, article, { provider: "cnki", reason: "chinese_doi_fallback_cnki" }, args.si);
  };

  // LitFetch patch: ask the publisher's site directly before going through WebVPN. This is subscription
  // use on the school's network, so it respects the local quota (and counts towards it, see core.mjs).
  if (!args.route && !isOaOnlyMode && block?.status !== STATUS.RATE_LIMITED_LOCAL) {
    const direct = await downloadFromPublisherDirect(article, {
      outDir: args.out,
      schoolNames: String(process.env.LITFETCH_SCHOOL_NAMES || "").split("|").filter(Boolean),
      onSchoolNetwork: process.env.LITFETCH_SCHOOL_NETWORK === "1",
    });
    if (direct) {
      if (isSuccess(direct.status)) await attachSupportingInformation(direct, doi, args, context);
      const fallback = isSuccess(direct.status) ? null : await tryDeferredOaFallback(direct);
      return fallback || decorateResult(direct, article, { provider: "publisher_site", reason: "asked_publisher_directly" }, args.si);
    }
  }

  const route = chooseRoute({
    ...doiRoutingArticle,
    isOa: false,
    routeOverride: args.route,
    hasPublisherCredentials: hasUsablePublisherCredentials(publisherProvider, publisherCredentials),
  });
  if (route.provider === "web_access") {
    if (block) {
      const deferred = await tryDeferredOaFallback(block);
      if (deferred) return deferred;
      return decorateResult({ doi, ...block, provider: "web_access", accessMode: "institution_browser" }, article, route, args.si);
    }
    const result = await runWebAccess(doi, article, args, context);
    if (!isSuccess(result.status)) {
      const deferred = await tryDeferredOaFallback(result);
      if (deferred) return deferred;
      const cnkiFallback = await tryChineseCnkiFallback(result);
      if (cnkiFallback) return cnkiFallback;
    }
    return decorateResult({
      ...result,
      provider: "web_access",
      accessMode: "institution_browser",
      ...(oaResult ? { oa_attempt: oaAttemptSummary(oaResult) } : {}),
    }, article, route, args.si);
  }

  const credentials = route.provider === publisherProvider ? publisherCredentials : providerCredentials(route.provider);
  if (!apiResult) {
    apiResult = await downloadPublisherArticle(article, {
      provider: route.provider,
      credentials,
      outDir: args.out,
    });
  }
  if (isSuccess(apiResult.status)) {
    await attachSupportingInformation(apiResult, doi, args, context);
    return decorateResult(apiResult, article, route, args.si);
  }
  const oaAttempt = oaResult
    ? oaAttemptSummary(oaResult)
    : null;
  // LitFetch patch: with no (or an invalid) publisher API key, treat the API attempt as
  // failed and allow the institutional Web Access fallback, instead of stopping.
  const noUsableKey = ["credentials_missing", "credentials_invalid"].includes(apiResult.status);
  if (!apiResult.fallbackConfirmationRequired && !noUsableKey) {
    const deferred = await tryDeferredOaFallback(apiResult);
    if (deferred) return deferred;
    return decorateResult({ ...apiResult, ...(oaAttempt ? { oa_attempt: oaAttempt } : {}) }, article, route, args.si);
  }
  const providerFallback = args.apiFallbackWebFor?.includes(route.provider)
    ? true
    : args.noApiFallbackWebFor?.includes(route.provider)
      ? false
      : args.apiFallbackWeb;
  if (providerFallback === undefined) {
    return decorateResult({
      ...apiResult,
      api_status: apiResult.status,
      ...(oaAttempt ? { oa_attempt: oaAttempt } : {}),
      status: STATUS.API_FALLBACK_CONFIRMATION_REQUIRED,
      next_action: `Publisher API and OA fallback failed. Ask once for ${route.provider}, then re-run with --api-fallback-web-for ${route.provider} or --no-api-fallback-web-for ${route.provider}`,
    }, article, route, args.si);
  }
  if (!providerFallback) {
    const deferred = await tryDeferredOaFallback(apiResult);
    if (deferred) return deferred;
    return decorateResult({ ...apiResult, ...(oaAttempt ? { oa_attempt: oaAttempt } : {}), web_fallback: "declined" }, article, route, args.si);
  }
  if (block) {
    const deferred = await tryDeferredOaFallback(block);
    if (deferred) return deferred;
    return decorateResult({
      doi,
      ...block,
      provider: "web_access",
      accessMode: "institution_browser",
      api_attempt: attemptSummary(apiResult, route.provider),
      ...(oaAttempt ? { oa_attempt: oaAttempt } : {}),
      web_fallback: "blocked_local",
    }, article, route, args.si);
  }
  const web = await runWebAccess(doi, article, args, context);
  if (!isSuccess(web.status)) {
    const deferred = await tryDeferredOaFallback(web);
    if (deferred) return deferred;
    const cnkiFallback = await tryChineseCnkiFallback(web);
    if (cnkiFallback) return cnkiFallback;
  }
  return decorateResult({
    ...web,
    provider: "web_access",
    accessMode: "institution_browser",
    api_attempt: attemptSummary(apiResult, route.provider),
    ...(oaAttempt ? { oa_attempt: oaAttempt } : {}),
    web_fallback: "accepted",
  }, article, route, args.si);
}

function outputAndManifest(args, results, t0) {
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const summary = { total: results.length, downloaded: results.filter((result) => isSuccess(result.status)).length, seconds: Number(secs) };
  // LitFetch patch (G11): when invoked by core (LITFETCH_CORE=1), core writes incremental
  // timestamped manifests and index.json, so skip overwriting outDir/manifest.json here.
  const manifest = process.env.LITFETCH_CORE === "1"
    ? ""
    : writeManifest(args.out, {
        request: {
          topic: "",
          title: args.title || "",
          dois: args.dois || [],
          pdf_url: args.pdfUrl || "",
          si_requested: args.si,
          language_override: args.language || "",
          route_override: args.route || "",
          source_url: args.sourceUrl || "",
          api_fallback_web: args.apiFallbackWeb ?? null,
          api_fallback_web_for: args.apiFallbackWebFor || [],
          no_api_fallback_web_for: args.noApiFallbackWebFor || [],
        },
        summary,
        results,
      });
  const output = { summary, ...(manifest ? { manifest } : {}), results };
  console.log(JSON.stringify(output, null, 2));
  return output;
}

async function main() {
  // LitFetch patch (S4): prevent bypassing core rate limits / mutex / usage quota.
  if (process.env.LITFETCH_CORE !== "1") {
    process.stderr.write(
      "拒绝直接运行 batch_download.mjs：请通过 litfetch 命令行或 LitFetch MCP 调用（以便执行限速、并发锁和用量保护）。\n"
    );
    process.exit(1);
  }
  const args = parseArgs(process.argv);
  const siChoice = parseSiChoice(args);
  if (!siChoice.confirmed) {
    console.log(JSON.stringify({
      summary: { total: 0, downloaded: 0, seconds: 0 },
      results: [{ status: STATUS.SI_CONFIRMATION_REQUIRED, next_action: "Ask whether to download Supporting Information, then re-run with --si or --no-si" }],
    }, null, 2));
    process.exitCode = 2;
    return;
  }
  fs.mkdirSync(args.out, { recursive: true });
  const schoolConfig = loadSchoolConfig();
  const settings = loadSettings();
  const discoveryUrl = discoveryUrlFromConfig(schoolConfig);
  const cnkiUrl = cnkiUrlFromConfig(schoolConfig, args.cnkiUrl);
  const contactEmail = args.unpaywallEmail || settings?.open_access?.contact_email || process.env.UNPAYWALL_EMAIL || "";
  if (args.openAccess && !args.route) args.route = "open_access";
  process.stderr.write(`[config] ${schoolSummary(schoolConfig)}; discovery=${discoveryUrl}; cnki=${cnkiUrl}\n`);
  const results = [];
  const t0 = Date.now();
  let browserReady = false;
  const ensureBrowser = async () => {
    if (!browserReady) {
      await healthCheck(args.proxy);
      browserReady = true;
    }
  };
  const context = { ensureBrowser, cnkiUrl, contactEmail, singleDoi: (args.dois || []).length === 1 };

  context.cnkiTransport = createCnkiTransport({
    mode: schoolConfig?.discovery?.cnki_transport?.mode || "browser",
    entryUrl: cnkiUrl,
    webvpnUrlTemplate: schoolConfig?.discovery?.cnki_transport?.webvpn_url_template || "",
  });

  // LitFetch patch (G4): --si-only supplements fetch for papers whose main PDF already succeeded via OA/API.
  if (args.siOnly && args.dois?.length) {
    const block = getInstitutionalBlock();
    for (const doi of selectBatchDois(args.dois, args.count)) {
      if (block) {
        results.push({ doi, si_only: true, si: { status: block.status, count: 0, downloaded: 0, found: 0, files: [], reason: block.reason } });
        continue;
      }
      try {
        await ensureBrowser();
        const si = await downloadSiForDoi(args.proxy, doi, args.out);
        results.push({ doi, status: si.status, si_only: true, si });
      } catch (e) {
        results.push({ doi, status: "fetch_failed", si_only: true, si: { status: "fetch_failed", count: 0, downloaded: 0, found: 0, files: [], reason: String(e?.message || e).slice(0, 200) } });
      }
    }
    outputAndManifest(args, results, t0);
    return;
  }

  if (args.pdfUrl) {
    const directRoute = chooseDirectUrlRoute(args);
    if (directRoute.mode === "title_search") {
      const cnki = await downloadCnkiByTitle(args, context);
      results.push({ ...cnki, route: "cnki", route_reason: directRoute.reason, si_requested: args.si });
      outputAndManifest(args, results, t0);
      return;
    }
    if (directRoute.provider === "cnki") {
      await ensureBrowser();
      const cnki = await downloadCnkiDirectUrl(args.proxy, args.pdfUrl, args.title || "cnki-paper", args.out, { debug: args.debug, wantSi: args.si });
      results.push({ ...cnki, route: "cnki", route_reason: directRoute.reason, si_requested: args.si });
      outputAndManifest(args, results, t0);
      return;
    }
    const r = await downloadDirectUrl(args.pdfUrl, args.out, args.title || "").catch((e) => ({
      title: args.title || "",
      status: STATUS.FAILED_AFTER_RETRY,
      url: args.pdfUrl,
      err: String(e).slice(0, 120),
    }));
    results.push({ ...r, si_requested: args.si, ...(args.si ? { si: { status: "not_found", reason: "A direct PDF URL does not identify a supporting-information landing page" } } : {}) });
    outputAndManifest(args, results, t0);
    return;
  }

  if (args.title && (isChineseLiterature({ title: args.title, language: args.language, sourceUrl: args.sourceUrl }) || args.route === "cnki")) {
    const block = getInstitutionalBlock();
    if (block) {
      results.push({ title: args.title, ...block, route: "cnki", route_reason: "chinese_literature", si_requested: args.si });
      outputAndManifest(args, results, t0);
      return;
    }
    const r = await downloadCnkiByTitle(args, context);
    results.push({ ...r, route: "cnki", route_reason: "chinese_literature", si_requested: args.si });
    outputAndManifest(args, results, t0);
    return;
  }

  let dois = args.dois || [];

  if (!dois.length && args.title) {
    if (args.openAccess) {
      const arxiv = await downloadArxivTitle(args.title, args);
      if (arxiv) {
        results.push(arxiv);
        outputAndManifest(args, results, t0);
        return;
      }
    }
    let candidates = [];
    const metadata = await findCrossrefByTitle(args.title, { mailto: contactEmail, onCandidates: (list) => { candidates = list; } }).catch(() => null);
    if (metadata?.doi) {
      dois = [metadata.doi];
      context.singleDoi = true;
    } else {
      process.stderr.write(`[oa] no exact Crossref record; trying arXiv exact title: ${args.title}\n`);
      const arxiv = await downloadArxivTitle(args.title, args);
      if (arxiv) {
        results.push(arxiv);
      } else {
        results.push({ title: args.title, status: args.openAccess ? STATUS.OA_NOT_FOUND : STATUS.METADATA_AMBIGUOUS, err: "no exact Crossref or arXiv title match", candidates, si_requested: args.si });
      }
      outputAndManifest(args, results, t0);
      return;
    }
  }

  dois = selectBatchDois(dois, args.count);

  for (const doi of dois) {
    const r = await routeDoiDownload(doi, args, context).catch((e) => {
      // Distinguish parameter/logic errors (do_not_auto_retry) from
      // network/CDP errors (failed_after_retry).
      const msg = String(e).slice(0, 120);
      const isLogic = /unknown arg|mutually exclusive|required|not reachable/i.test(msg);
      return {
        doi,
        status: isLogic ? STATUS.DO_NOT_AUTO_RETRY : STATUS.FAILED_AFTER_RETRY,
        err: msg,
      };
    });
    // Apply legacy status mapping for backward-compatible output if requested.
    if (args.legacyStatus) {
      r.status = reverseMapStatus(r.status);
    }
    results.push(r);
    process.stderr.write(
      `[dl] ${doi} -> ${r.status}${r.bytes ? " " + r.bytes + "B" : ""}\n`
    );
  }
  outputAndManifest(args, results, t0);
}

// Reverse mapping: canonical -> legacy (only for --legacy-status output).
// Best-effort; some canonical codes have no legacy equivalent and pass through.
function reverseMapStatus(s) {
  const m = {
    [STATUS.CARSI_WAITING_USER]: "needs_user_login",
    [STATUS.PUBLISHER_VERIFICATION_WAITING_USER]: "needs_user_verify",
    [STATUS.SCIENCEDIRECT_ROBOT_CHECK]: "needs_user_verify",
    [STATUS.PUBLISHER_BLOCKED_WAITING_USER]: "publisher_blocked",
    [STATUS.NO_FULL_TEXT_LINK]: "no_pdf_link",
    [STATUS.NO_AUTHORIZED_PDF_FOUND]: "no_pdf_link",
    [STATUS.FAILED_AFTER_RETRY]: "error",
    [STATUS.DO_NOT_AUTO_RETRY]: "error",
  };
  return m[s] || s;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e.stack || String(e));
    process.exit(1);
  });
}
