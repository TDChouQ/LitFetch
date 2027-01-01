import { isOpenLicense } from "./open-access-provider.mjs";
import { normalizeDoi } from "./doi.mjs";

export { normalizeDoi };

// LitFetch patch: hybrid papers list several licences (text mining, accepted manuscript, final version);
// the open one counts only when it is for the published version and already in force.
function licenseUrl(work) {
  const all = (Array.isArray(work.license) ? work.license : []).filter((l) => l?.URL);
  const open = all.find((l) => isOpenLicense(l.URL)
    && !["am", "tdm"].includes(l["content-version"])
    && !(Date.parse(l.start?.["date-time"] || "") > Date.now()));
  return (open || all.find((l) => !isOpenLicense(l.URL)))?.URL || "";
}

export function parseCrossrefWork(work = {}) {
  const links = Array.isArray(work.link) ? work.link : [];
  // LitFetch patch: MDPI and others register their PDF with content type "unspecified".
  const pdfLink = links.find((link) => /application\/pdf/i.test(link?.["content-type"] || ""))
    || links.find((link) => /(?:\/pdf|\.pdf)(?:$|[?#])/i.test(link?.URL || ""));
  return {
    doi: normalizeDoi(work.DOI || work.doi || ""),
    title: Array.isArray(work.title) ? work.title[0] || "" : work.title || "",
    publisher: work.publisher || "",
    language: work.language || "",
    license: licenseUrl(work),
    publisherPdfUrl: pdfLink?.URL || "",
    sourceUrl: work.URL || "",
    type: work.type || "",
  };
}

export async function fetchCrossrefByDoi(doi, { fetchImpl = fetch, mailto = "" } = {}) {
  const headers = { Accept: "application/json" };
  if (mailto) headers["User-Agent"] = `nature-downloader/1.0 (mailto:${mailto})`;
  const response = await fetchImpl(`https://api.crossref.org/works/${encodeURIComponent(normalizeDoi(doi))}`, {
    headers,
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Crossref DOI lookup failed: HTTP ${response.status}`);
  const body = await response.json();
  return parseCrossrefWork(body?.message || {});
}

const plainTitle = (value) => String(value || "").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

/** LitFetch patch: the same title however it is typeset: LiFePO<sub>4</sub> = LiFePO4 = LiFePO₄, any dash or quote. */
export function comparableTitle(value) {
  return plainTitle(value).normalize("NFKC").toLowerCase()
    .replace(/[\u2010-\u2015\u2212]/g, "-").replace(/[\u2018\u2019\u02bc]/g, "'").replace(/[\u201c\u201d]/g, '"')
    .replace(/\s*-\s*/g, "-").replace(/\s+/g, " ").replace(/[.\s]+$/, "").trim();
}

export async function findCrossrefByTitle(title, { fetchImpl = fetch, mailto = "", onCandidates = null } = {}) {
  const url = new URL("https://api.crossref.org/works");
  url.searchParams.set("query.title", title);
  url.searchParams.set("rows", "5");
  if (mailto) url.searchParams.set("mailto", mailto);
  const response = await fetchImpl(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Crossref title lookup failed: HTTP ${response.status}`);
  const items = (await response.json())?.message?.items || [];
  const normalize = comparableTitle;
  const exactMatches = items.filter((item) => normalize(Array.isArray(item.title) ? item.title[0] : item.title) === normalize(title));
  if (!exactMatches.length) {
    // LitFetch patch: nothing matches exactly, so show what is close and let the caller choose.
    onCandidates?.(items.slice(0, 3).map((item) => ({ doi: normalizeDoi(item.DOI), title: plainTitle(item.title?.[0]) })));
    return null;
  }
  // LitFetch patch (G7): prefer published journal-article over preprints / posted-content.
  const exact = exactMatches.find((item) => item?.type === "journal-article") || exactMatches[0];
  return parseCrossrefWork(exact);
}
