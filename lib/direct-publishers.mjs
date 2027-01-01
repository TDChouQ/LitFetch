import { isWebVpnUrl } from "./webvpn.mjs";
import { isCheckTitle } from "../vendor/nature-downloader/scripts/lib/status-codes.mjs";

// Publishers whose verification page never finishes behind WebVPN. Their papers are opened directly,
// and the user signs in through the school on the publisher's own site instead.
// Turn a publisher off by removing its id from settings `direct_publishers`.

export const DIRECT_PUBLISHERS = [
  {
    id: "rsc",
    name: "RSC",
    doiPrefix: "10.1039",
    signInUrl: "https://pubs.rsc.org/institutional-login",
  },
];

export function directPublisherFor(doi = "", settings = {}) {
  const enabled = Array.isArray(settings.direct_publishers) ? settings.direct_publishers : ["rsc"];
  const prefix = String(doi || "").trim().split("/")[0];
  return DIRECT_PUBLISHERS.find((p) => p.doiPrefix === prefix && enabled.includes(p.id)) || null;
}

export function directPublisherById(id = "") {
  return DIRECT_PUBLISHERS.find((p) => p.id === String(id).trim().toLowerCase()) || null;
}

// Behind WebVPN every publisher shares one host name; the first two path parts tell them apart.
function siteOf(url) {
  try {
    const u = new URL(url);
    return isWebVpnUrl(url) ? u.hostname + u.pathname.split("/").slice(0, 3).join("/") : u.hostname;
  } catch {
    return "";
  }
}

/**
 * Wait while the user completes a verification page that is already in front of them.
 * Watches the tab's title and never clicks anything. Resolves to that tab's id once one is through
 * ("passed" when it was already through), else "". Goes on past the time limit while keepWaiting() is true.
 */
export async function waitForUserCheck({
  listTargets, url, tabId = "", timeoutMs = 300000, pollMs = 2500, sleepImpl, nowImpl = Date.now, signal = null,
  keepWaiting = () => false, stillChecking = async () => false,
}) {
  const site = siteOf(url);
  const host = site.split("/")[0];
  const waiting = new Set(tabId ? [tabId] : []);
  const end = nowImpl() + timeoutMs;
  let throughOnce = false;
  // The known tab counts whatever its host (ScienceDirect serves PDFs from another one); a page whose
  // title gives nothing away is looked at once more with stillChecking().
  const isThrough = async (page) =>
    !isCheckTitle(page.title) && (page.targetId === tabId
      ? !(await stillChecking(page.targetId).catch(() => false))
      : Boolean(page.title) && siteOf(page.url) === site && !page.title.includes(host));
  for (let first = true; (nowImpl() < end || keepWaiting()) && !signal?.aborted; first = false) {
    const targets = await listTargets().catch(() => null);
    if (targets) {
      const pages = new Map(targets.map((t) => [t.targetId, t]));
      if (first && !tabId) {
        for (const t of targets) if (siteOf(t.url) === site && isCheckTitle(t.title)) waiting.add(t.targetId);
        // It may have cleared before the first look; then a normal page of that site is open.
        if (!waiting.size) return targets.some((t) => siteOf(t.url) === site && t.title && !t.title.includes(host)) ? "passed" : "";
      }
      if (first && tabId && !pages.has(tabId)) return "passed"; // cleared by itself and was closed
      for (const id of waiting) {
        const page = pages.get(id);
        if (!page) waiting.delete(id); // the user closed it
        else if (!(await isThrough(page))) throughOnce = false;
        // A page between two steps has no title for a moment, so the known tab must look fine twice.
        else if (!tabId || throughOnce) return id;
        else throughOnce = true;
      }
      if (!waiting.size) return "";
    }
    await sleepImpl(pollMs);
  }
  return "";
}
