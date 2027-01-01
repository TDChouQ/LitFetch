// Pure LitFetch patch helpers extracted from batch_download.mjs (S5, G2, G16)
// so candidate ranking, SI detection, publisher quirks, filename extension
// parsing, and purchase-only detection can be unit-tested offline.

import { isWebVpnUrl, decodeWebVpnUrl } from "./webvpn-entry.mjs";
import { selectSupportingInformationLinks } from "./wos-supporting-information.mjs";
import { isHtmlResponse } from "./pdf-utils.mjs";

export const SI_DEFAULT_LIMIT = 10;

/**
 * Encode a DOI for placement in a https://doi.org/<doi> path:
 * percent-encode special characters like '#' while keeping '/' separators. (G17)
 */
export function encodeDoiPath(doi = "") {
  return String(doi || "")
    .trim()
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

/**
 * Validate bytes downloaded by browserDownloadSi (Review #11):
 * reject HTML pages (including BOM/<head>), XML/JSON error payloads, and tiny (< 32 B) files.
 */
export function isValidSiFileBytes(buf) {
  if (!buf || buf.length < 32) return { ok: false, reason: "downloaded SI file is too small (<32 bytes)" };
  const head = buf.subarray(0, 256);
  if (isHtmlResponse({ head })) return { ok: false, reason: "browser download returned an HTML page" };
  const text = Buffer.from(head).toString("utf8").replace(/^\uFEFF/, "").trimStart().toLowerCase();
  if (text.startsWith("<?xml") && /<(?:error|html|fault|exception)\b/i.test(text)) {
    return { ok: false, reason: "browser download returned an XML error page" };
  }
  if (text.startsWith("{") && /^\{\s*"(?:error|errors|message|status|code)"/i.test(text)) {
    return { ok: false, reason: "browser download returned a JSON error payload" };
  }
  return { ok: true, reason: "" };
}

/**
 * Strict full-text HTML check for browser capture (G6):
 * requires at least 3 section headings inside the article container and total text
 * substantially longer than the abstract alone.
 */
export function isSubstantialFullTextHtml({ textLength = 0, abstractLength = 0, headingCount = 0 } = {}) {
  if (headingCount < 3) return false;
  if (textLength < 2500) return false;
  if (abstractLength > 0 && (textLength < abstractLength * 3 || textLength - abstractLength < 1500)) {
    return false;
  }
  return true;
}

export function decodeIfWebVpn(url = "") {
  const raw = String(url || "").trim();
  if (!raw) return "";
  if (isWebVpnUrl(raw)) {
    try {
      return decodeWebVpnUrl(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function safeDecodeUri(value = "") {
  const str = String(value || "");
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

// Unified SI URL pattern (merges former SI_LINK_RE + scanSiLinks regex + Wiley/Elsevier/Springer/IOP/RSC).
export const SI_URL_RE =
  /downloadSupplement|\/article-supplement\/|\/doi\/suppl(?:\/|\b)|suppl_file|\/suppl\/|\/dc1\/|supplementary|(?:^|[^a-z0-9])sup-\d+|-sup-\d|\bmmc\d+\b|\/esm\/|MOESM|\/suppdata\/|supp\d*\.pdf\b|_si_\d+|[_-]si[_.-]|[_/-]esi(?:\b|\.)|[_-]sm\.pdf\b|\bsom\b/i;

// Link text indicating supplementary material (only matches when URL points to a file).
export const SI_TEXT_RE =
  /(?:supporting\s+information|supplementary(?:\s+(?:information|materials?|data|files?|pdf|tables?|figures?|videos?))?|electronic\s+supplementary\s+material|source\s+data)/i;

// URLs that point to a downloadable file (or MDPI /s1 supplement endpoint).
const SI_FILE_URL_RE =
  /\.(?:pdf|zip|xlsx?|docx?|csv|tsv|txt|cif|mp4|mov|avi|mpe?g|mp3|wav|pptx?|rar|7z|gz|tar)(?:$|[?#])|[?&](?:file|filename|download)=|\/s\d+(?:$|[?#])/i;

// Non-SI links that must never be treated as SI.
// "/journal/<name>/vol/427/suppl/C" is a ScienceDirect volume listing, not a supplement.
// Share buttons carry the page title ("Supplementary data for ...") in their query.
const SI_IGNORE_URL_RE =
  /DownloadImage\.aspx|\/journal\/[^/?#]+\/vol\/|^https?:\/\/(?:[^/]+\.)?(?:x|twitter|facebook|linkedin|bsky|reddit|weibo|mendeley)\.(?:com|app)\//i;

/** IOP lists its supplementary files on a separate "<article>/data" page; return that link or "". */
export function supplementPageLink(links = []) {
  for (const item of links) {
    const href = typeof item === "string" ? item : item?.href || "";
    if (/^https?:\/\/iopscience\.iop\.org\/article\/10\.[^?#]+\/data\/?(?:[?#]|$)/i.test(decodeIfWebVpn(href))) return href;
  }
  return "";
}

/**
 * Determine whether a link looks like Supporting Information (SI).
 * Decodes WebVPN URLs before matching. Supports optional link text when the URL
 * points to a downloadable file.
 */
export function isSiLikeUrl(url = "", text = "") {
  const decoded = decodeIfWebVpn(url);
  if (!decoded || /^(?:#|javascript:|mailto:|tel:|data:)/i.test(decoded)) {
    return false;
  }
  if (SI_IGNORE_URL_RE.test(decoded)) {
    return false;
  }
  if (SI_URL_RE.test(decoded)) {
    return true;
  }
  const label = String(text || "").trim();
  if (label && SI_TEXT_RE.test(label) && SI_FILE_URL_RE.test(decoded) && !/\/article-pdf\//i.test(decoded)) {
    return true;
  }
  return false;
}

/**
 * Filter page links for downloadable SI attachments using both isSiLikeUrl and
 * upstream selectSupportingInformationLinks (decoding WebVPN URLs for matching
 * while preserving original URLs for browser fetching).
 */
export function filterSiLinks(links = [], currentUrl = "", limit = SI_DEFAULT_LIMIT) {
  // Compare decoded URLs: "#MOESM1"-style anchors on the article page are not files.
  const pageOf = (u) => decodeIfWebVpn(u).split("#")[0].replace(/\/+$/, "");
  const here = pageOf(String(currentUrl || ""));
  const out = [];
  const seen = new Set();

  const normalized = (links || [])
    .map((item) => {
      if (typeof item === "string") return { href: item.trim(), text: "", download: "", rawHref: "" };
      if (!item || typeof item !== "object") return null;
      return {
        href: String(item.href || item.url || "").trim(),
        text: String(item.text || "").trim(),
        download: String(item.download || "").trim(),
        rawHref: String(item.rawHref || "").trim(),
        ariaLabel: String(item.ariaLabel || "").trim(),
        title: String(item.title || "").trim(),
      };
    })
    .filter((x) => x && x.href);

  // Build decoded-URL shadow entries so selectSupportingInformationLinks recognizes WebVPN links.
  const decodedToOrig = new Map();
  const decodedEntries = normalized.map((item) => {
    const dec = decodeIfWebVpn(item.href);
    if (!decodedToOrig.has(dec)) decodedToOrig.set(dec, item.href);
    return { ...item, href: dec };
  });

  const wosSelected = new Set();
  try {
    const baseDecoded = decodeIfWebVpn(currentUrl) || "https://example.invalid/";
    const { attachments } = selectSupportingInformationLinks(decodedEntries, baseDecoded, limit);
    for (const att of attachments) {
      const orig = decodedToOrig.get(att.url) || att.url;
      wosSelected.add(orig);
    }
  } catch {}

  for (const item of normalized) {
    const href = item.href;
    if (/^(?:#|javascript:|mailto:|tel:|data:)/i.test(href)) continue;
    if (here && pageOf(href) === here) continue;
    const dec = decodeIfWebVpn(href);
    if (seen.has(dec)) continue;
    if (SI_IGNORE_URL_RE.test(dec) || /\/article-pdf\//i.test(dec)) continue;

    const label = [item.text, item.ariaLabel, item.title].filter(Boolean).join(" ").trim();
    if (isSiLikeUrl(href, label) || wosSelected.has(href)) {
      seen.add(dec);
      out.push(href);
      if (out.length >= limit) break;
    }
  }
  return out;
}

function matchesArticleIdentity(rawUrl, doi = "", landingUrl = "") {
  const decoded = decodeIfWebVpn(rawUrl);
  const decodedUri = safeDecodeUri(decoded);
  const hay = `${decoded} ${decodedUri}`.toLowerCase();

  const cleanDoi = String(doi || "").trim().toLowerCase();
  if (cleanDoi) {
    const slash = cleanDoi.indexOf("/");
    const suffix = slash >= 0 ? cleanDoi.slice(slash + 1) : cleanDoi;
    if (suffix) {
      if (
        hay.includes(suffix) ||
        hay.includes(encodeURIComponent(suffix).toLowerCase()) ||
        hay.includes(cleanDoi) ||
        hay.includes(encodeURIComponent(cleanDoi).toLowerCase())
      ) {
        return true;
      }
    }
  }

  // Elsevier ScienceDirect uses article PII (e.g. /pii/S037877532300001X/pdfft) instead of DOI suffix.
  if (landingUrl) {
    const decodedLanding = decodeIfWebVpn(landingUrl);
    const piiMatch = /\/pii\/(S[0-9A-Z]+)/i.exec(decodedLanding);
    if (piiMatch && hay.includes(piiMatch[1].toLowerCase())) {
      return true;
    }
  }

  return false;
}

/**
 * Rank and filter main-article PDF candidates (S5):
 *  - citation_pdf_url is placed first (unless SI-like)
 *  - all SI links are unconditionally excluded
 *  - remaining links must contain this article's DOI suffix (or encoded form) after WebVPN decoding
 *    (or the landing page's ScienceDirect PII when landingUrl is supplied)
 *  - filter FIRST, then truncate to at most maxCandidates (default 3)
 */
export function rankMainPdfCandidates({
  citationPdfUrl = "",
  links = [],
  doi = "",
  landingUrl = "",
  maxCandidates = 3,
} = {}) {
  const ranked = [];
  const seen = new Set();

  const cleanCitation = String(citationPdfUrl || "").trim();
  if (cleanCitation && !isSiLikeUrl(cleanCitation)) {
    seen.add(cleanCitation);
    ranked.push(cleanCitation);
  }

  for (const item of links || []) {
    const url = typeof item === "string" ? item.trim() : String(item?.href || item?.url || "").trim();
    const text = typeof item === "string" ? "" : String(item?.text || "").trim();
    if (!url || seen.has(url)) continue;
    if (isSiLikeUrl(url, text)) continue;
    if (!matchesArticleIdentity(url, doi, landingUrl)) continue;
    seen.add(url);
    ranked.push(url);
  }

  return ranked.slice(0, maxCandidates);
}

/**
 * Generate IEEE Xplore PDF candidates after decoding WebVPN URLs.
 */
export function ieeeCandidates(decodedUrl = "", transform = (u) => u) {
  const realUrl = decodeIfWebVpn(decodedUrl);
  const ar = /ieeexplore\.ieee\.org\/(?:abstract\/)?document\/(\d+)/i.exec(realUrl);
  if (!ar) return [];
  return [
    transform(`https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=${ar[1]}&ref=`),
    transform(`https://ieeexplore.ieee.org/stamp/stamp.jsp?tp=&arnumber=${ar[1]}`),
  ];
}

/** ScienceDirect article pages that never show a PDF button: the address it would lead to. */
export function scienceDirectCandidates(decodedUrl = "", transform = (u) => u) {
  const pii = /sciencedirect\.com\/science\/article\/pii\/(S[0-9X]{16})/i.exec(decodeIfWebVpn(decodedUrl))?.[1];
  return pii ? [transform(`https://www.sciencedirect.com/science/article/pii/${pii.toUpperCase()}/pdfft`)] : [];
}

/** Browser expression: [articleId, doi] pairs in the page data of Sage's site for China, whose PDF button has no link. */
export const sageChinaIdsExpr = () => `(()=>{
  if(!/(^|\\.)sage\\.cnpereading\\.com$/.test(location.hostname))return '[]';
  const re=/articleId\\\\*":\\\\*"([0-9A-F]{32})\\\\*",\\\\*"doi\\\\*":\\\\*"(10\\.[^"\\\\]+)/gi;
  return JSON.stringify([...document.documentElement.outerHTML.matchAll(re)].slice(0,80).map(m=>[m[1],m[2]]));
})()`;

/** The address that site's own PDF button asks, for exactly this DOI (the page also lists recommended papers). */
export function sageChinaCandidates(doi = "", ids = []) {
  const id = ids.find((x) => String(x?.[1]).toLowerCase() === String(doi).toLowerCase())?.[0];
  return id ? [`https://sage.cnpereading.com/website/journal/download?articleId=${id}`] : [];
}

/**
 * Generate Wiley pdfdirect candidate after decoding WebVPN URLs (fixes G16).
 */
export function wileyCandidates(doi = "", decodedUrl = "", transform = (u) => u) {
  const cleanDoi = String(doi || "").trim();
  if (!cleanDoi) return [];
  const realUrl = decodeIfWebVpn(decodedUrl);
  // Society and "Advanced" journals live on their own host (advanced.onlinelibrary.wiley.com), which alone hands out their PDF.
  const host = realUrl.match(/^https?:\/\/((?:[a-z0-9-]+\.)*onlinelibrary\.wiley\.com)(?:[/?#]|$)/i)?.[1];
  if (!host && !/wiley\.com/i.test(realUrl)) return [];
  return [transform(`https://${(host || "onlinelibrary.wiley.com").toLowerCase()}/doi/pdfdirect/${cleanDoi}?download=true`)];
}

const SI_CONTENT_TYPE_EXT = Object.freeze({
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "application/x-zip-compressed": ".zip",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "text/csv": ".csv",
  "video/mp4": ".mp4",
});

/**
 * Infer SI file extension from Content-Disposition, Content-Type, or URL.
 * Handles RFC 5987 filename*=UTF-8''..., bare '%' without throwing URIError,
 * and missing extensions.
 */
export function siExtension(contentDisposition = "", contentType = "", url = "") {
  const cd = String(contentDisposition || "");
  let fromName = "";

  const starMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')?["']?([^"';]+)/i.exec(cd);
  if (starMatch && starMatch[1]) {
    fromName = safeDecodeUri(starMatch[1].trim());
  } else {
    const plainMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i.exec(cd);
    if (plainMatch) {
      fromName = safeDecodeUri((plainMatch[1] || plainMatch[2] || "").trim().replace(/^["']|["']$/g, ""));
    }
  }

  if (!fromName && url) {
    const pathPart = String(url).split(/[?#]/)[0];
    const lastSeg = pathPart.split("/").filter(Boolean).pop() || "";
    fromName = safeDecodeUri(lastSeg);
  }

  const ext = /\.([A-Za-z0-9]{1,5})$/.exec(fromName);
  if (ext) return `.${ext[1].toLowerCase()}`;

  const mime = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (SI_CONTENT_TYPE_EXT[mime]) return SI_CONTENT_TYPE_EXT[mime];

  return /\/pdf\//i.test(decodeIfWebVpn(url)) ? ".pdf" : ".bin";
}

const PURCHASE_ONLY_RE =
  /purchase this article|buy (?:this )?article|rent (?:this article|from)|purchase pdf|get access to (?:the )?full text/i;

const INSTITUTIONAL_ACCESS_RE =
  /\byou have (?:full )?access\b|\bfull access\b|\baccess provided by\b/i;

// The school's own name on the page also means the site recognised it (settings `school_names`).
function showsSchoolName(text) {
  const lower = text.toLowerCase();
  return String(process.env.LITFETCH_SCHOOL_NAMES || "")
    .split("|")
    .map((n) => n.trim().toLowerCase())
    .some((n) => n && lower.includes(n));
}

/**
 * Detect whether publisher landing page text indicates purchase/rental only
 * (returns false when institutional access cues are present).
 */
export function purchaseOnlyText(text = "") {
  const s = String(text || "");
  if (!s) return false;
  if (INSTITUTIONAL_ACCESS_RE.test(s) || showsSchoolName(s)) return false;
  return PURCHASE_ONLY_RE.test(s);
}
