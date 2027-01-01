import path from "node:path";

export function normalizeTitle(title = "") {
  return String(title).replace(/\s+/g, " ").trim().toLowerCase();
}

export function exactTitleMatch(candidate, expected) {
  return normalizeTitle(candidate) === normalizeTitle(expected);
}

export function normalizeArxivId(value = "") {
  const text = String(value).trim();
  const match = text.match(/(?:arxiv\.org\/(?:abs|pdf)\/)?([a-z-]+\/\d{7}|\d{4}\.\d{4,5})(v\d+)?(?:\.pdf)?/i);
  if (!match) return "";
  return `${match[1]}${match[2] || ""}`;
}

export function arxivPdfUrl(id) {
  const normalized = normalizeArxivId(id);
  if (!normalized) return "";
  return `https://arxiv.org/pdf/${normalized}`;
}

function decodeXml(text = "") {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function parseArxivAtom(xml, expectedTitle) {
  const entries = String(xml).match(/<entry>[\s\S]*?<\/entry>/g) || [];
  for (const entry of entries) {
    const title = decodeXml((entry.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "").replace(/\s+/g, " ").trim();
    if (!exactTitleMatch(title, expectedTitle)) continue;
    const rawId = decodeXml((entry.match(/<id>([\s\S]*?)<\/id>/) || [])[1] || "");
    const id = normalizeArxivId(rawId);
    if (!id) continue;
    return { id, title, pdfUrl: arxivPdfUrl(id) };
  }
  return null;
}

export async function findArxivByTitle(title, { fetchImpl = fetch } = {}) {
  const url = new URL("https://export.arxiv.org/api/query");
  url.searchParams.set("search_query", `ti:"${title}"`);
  url.searchParams.set("start", "0");
  url.searchParams.set("max_results", "5");
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) {
    throw new Error(`arXiv lookup failed: HTTP ${response.status}`);
  }
  return parseArxivAtom(await response.text(), title);
}

export function parseUnpaywallRecord(record = {}) {
  if (!record?.is_oa) return [];
  const locations = [record.best_oa_location, ...(record.oa_locations || [])].filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const location of locations) {
    const url = location.url_for_pdf || location.url || "";
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({
      source: location.host_type === "publisher" ? "publisher_oa" : "repository",
      resolver: "unpaywall",
      url,
      format: location.url_for_pdf ? "pdf" : "landing",
      hostType: location.host_type || "",
      version: location.version || "",
      license: location.license || record.license || "",
    });
  }
  return out;
}

export function rankOaCandidates(candidates = []) {
  const sourceRank = { pmc: 0, unpaywall: 1, publisher_oa: 2, repository: 3, arxiv: 4 };
  const versionRank = { publishedVersion: 0, acceptedVersion: 1, submittedVersion: 2 };
  return [...candidates].sort((a, b) => {
    const source = (sourceRank[a.source] ?? 99) - (sourceRank[b.source] ?? 99);
    if (source) return source;
    const version = (versionRank[a.version] ?? 3) - (versionRank[b.version] ?? 3);
    if (version) return version;
    return (a.format === "pdf" ? 0 : 1) - (b.format === "pdf" ? 0 : 1);
  });
}

const PMC_BUCKET = "https://pmc-oa-opendata.s3.amazonaws.com/";

/** Object list of one PMC article -> its main PDF, newest version first. Supplementary PDFs have other names. */
export function parsePmcBucketListing(xml = "", pmcid = "") {
  const id = String(pmcid).toUpperCase();
  const versions = [];
  for (const [, key] of String(xml).matchAll(/<Key>([^<]+)<\/Key>/g)) {
    const match = key.match(/^(PMC\d+)\.(\d+)\/\1\.\2\.pdf$/);
    if (match && match[1] === id) versions.push({ key, version: Number(match[2]) });
  }
  return versions
    .sort((a, b) => b.version - a.version)
    .map(({ key }) => ({ source: "pmc", url: PMC_BUCKET + key, format: "pdf", version: "publishedVersion", license: "pmc-oa" }));
}

// NCBI retired the old lookup (oa.fcgi) in August 2026; its replacement is this public bucket
// (https://pmc.ncbi.nlm.nih.gov/tools/pmcaws/). The trailing dot keeps PMC123 from matching PMC1234.
export async function findPmcCandidates(pmcid, { fetchImpl = fetch } = {}) {
  const id = String(pmcid || "").trim().toUpperCase();
  if (!/^PMC\d+$/.test(id)) return [];
  const response = await fetchImpl(`${PMC_BUCKET}?list-type=2&prefix=${id}.`, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) return [];
  return parsePmcBucketListing(await response.text(), id);
}

const SUPPLEMENT_PDF_RE = /(?:[-_]s\d{3}|suppl?[^/]*|supporting[^/]*|[-_]esi\d*|mmc\d+)\.pdf(?:$|[?#])/i;

/** Free copies known to OpenAlex: the publisher's own published version, and repository copies. PMC has its own route. */
export function parseOpenAlexRecord(record = {}) {
  const seen = new Set();
  const out = [];
  for (const location of record?.locations || []) {
    const url = location?.pdf_url || "";
    if (!location?.is_oa || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    const publisher = location.source?.type === "journal" && location.version === "publishedVersion";
    if ((!publisher && location.source?.type !== "repository") || SUPPLEMENT_PDF_RE.test(url)) continue;
    if (/(^|\.)ncbi\.nlm\.nih\.gov$/i.test(new URL(url).hostname)) continue;
    seen.add(url);
    out.push({
      source: publisher ? "publisher_oa" : "repository",
      resolver: "openalex",
      url,
      format: "pdf",
      hostType: publisher ? "publisher" : "repository",
      version: location.version || "",
      license: location.license || "",
    });
  }
  return out;
}

export async function findOpenAlexCandidates(doi, { fetchImpl = fetch } = {}) {
  if (!doi) return [];
  const response = await fetchImpl(`https://api.openalex.org/works/doi:${encodeURIComponent(doi)}?select=locations`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) return [];
  return parseOpenAlexRecord(await response.json());
}

export async function findUnpaywallCandidates(doi, email, { fetchImpl = fetch } = {}) {
  if (!doi || !email) return [];
  const record = await fetchUnpaywallRecord(doi, email, { fetchImpl });
  return parseUnpaywallRecord(record);
}

export async function fetchUnpaywallRecord(doi, email, { fetchImpl = fetch } = {}) {
  if (!doi || !email) return null;
  const response = await fetchImpl(`https://api.unpaywall.org/v2/${encodeURIComponent(doi)}?email=${encodeURIComponent(email)}`, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Unpaywall lookup failed: HTTP ${response.status}`);
  return response.json();
}

export function filenameForPdfUrl(url, title = "") {
  if (title) {
    const safeTitle = title
      .trim()
      .replace(/[\/:*?"<>|]+/g, "")
      .replace(/\s+/g, "_")
      .slice(0, 120);
    if (safeTitle) return `${safeTitle}.pdf`;
  }
  const base = path.basename(new URL(url).pathname) || "paper.pdf";
  return base.endsWith(".pdf") ? base : `${base}.pdf`;
}
