// LitFetch patch: Springer Nature hands out the PDF over a plain request whenever the connection is
// entitled: the article is free, or the computer is on the school's own network. Asking first needs no
// browser, no WebVPN and no login, and a "no" costs about a second.
import { saveFullTextResponse } from "./direct-download.mjs";
import { STATUS } from "./status-codes.mjs";

const SITES = [
  { prefix: "10.1038", domain: "nature.com", pdf: (doi) => `https://www.nature.com/articles/${doi.slice(doi.indexOf("/") + 1)}.pdf` },
  { prefix: "10.1007", domain: "springer.com", pdf: (doi) => `https://link.springer.com/content/pdf/${doi}.pdf` },
  { prefix: "10.1186", domain: "springer.com", pdf: (doi) => `https://link.springer.com/content/pdf/${doi}.pdf` },
];

export function publisherDirectSite(doi = "") {
  const clean = String(doi).trim().toLowerCase();
  const site = SITES.find((s) => clean.startsWith(`${s.prefix}/`));
  return site ? { domain: site.domain, url: site.pdf(clean) } : null;
}

const onDomain = (host, domain) => host === domain || host.endsWith(`.${domain}`);

/**
 * GET that keeps the publisher's own cookies between redirects, as a browser does: the site decides
 * there whether this network has a subscription. Cookies live for one call and never leave the domain.
 */
export async function fetchKeepingCookies(url, domain, { fetchImpl = fetch, maxHops = 12, timeoutMs = 60000 } = {}) {
  const jar = new Map();
  const signal = AbortSignal.timeout(timeoutMs);
  let current = url;
  for (let hop = 0; hop < maxHops; hop += 1) {
    const { protocol, hostname } = new URL(current);
    const headers = { Accept: "application/pdf, text/html, application/xml" };
    if (protocol === "https:" && onDomain(hostname, domain) && jar.size) {
      headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    }
    const response = await fetchImpl(current, { headers, redirect: "manual", signal });
    if (onDomain(hostname, domain)) {
      for (const line of response.headers.getSetCookie?.() || []) {
        const pair = line.split(";")[0];
        const eq = pair.indexOf("=");
        if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }
    const next = response.status >= 300 && response.status < 400 ? response.headers.get("location") : "";
    if (!next) return { response, url: current };
    await response.body?.cancel?.().catch(() => {});
    current = new URL(next, current).href;
  }
  throw new Error("too many redirects");
}

/** What the article page says about this connection. access: "yes" | "no" | "" */
export function readAccess(html = "", schoolNames = []) {
  const access = (/<meta\s+name="access"\s+content="(yes|no)"/i.exec(html)?.[1] || "").toLowerCase();
  const text = html
    .replace(/\\u0027|&#x27;|&#39;|&rsquo;|’/gi, "'")
    .toLowerCase();
  const school = schoolNames.some((name) => name && text.includes(String(name).trim().toLowerCase()));
  return { access, school };
}

/**
 * Returns a finished result (downloaded, or "your school has no subscription"), or null when this
 * tells us nothing and the usual route should go on.
 */
export async function downloadFromPublisherDirect(article, { outDir, schoolNames = [], onSchoolNetwork = false, fetchImpl = fetch } = {}) {
  const site = publisherDirectSite(article.doi);
  if (!site) return null;
  try {
    return await askPublisher(article, site, { outDir, schoolNames, onSchoolNetwork, fetchImpl });
  } catch {
    return null; // slow or broken connection: the usual route may still work
  }
}

async function askPublisher(article, site, { outDir, schoolNames, onSchoolNetwork, fetchImpl }) {
  const got = await fetchKeepingCookies(site.url, site.domain, { fetchImpl, timeoutMs: 120000 });
  if (!got.response.ok) return null;
  const base = { doi: article.doi, title: article.title, provider: "publisher_site", accessMode: "publisher_direct" };
  if (/text\/html/i.test(got.response.headers.get("content-type") || "")) {
    const { access, school } = readAccess(await got.response.text(), schoolNames);
    if (access === "no" && (school || onSchoolNetwork)) {
      return {
        ...base,
        status: STATUS.LIBRARY_NO_PERMISSION,
        url: got.url,
        reason: "出版商认出了学校网络，但显示学校没有这篇的权限（多半是没订这本期刊）",
      };
    }
    return null;
  }
  const saved = await saveFullTextResponse(got.response, {
    outDir, title: article.title, doi: article.doi, source: site.url, allowedFormats: ["pdf"],
  });
  return saved.ok ? { ...base, status: STATUS.DOWNLOADED, pdf_url: site.url, ...saved } : null;
}
