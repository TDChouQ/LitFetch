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

const CHECK_TITLE_RE = /请稍候|just a moment|安全验证|attention required/i;

function siteOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/**
 * Wait while the user completes a verification page that is already in front of them.
 * Watches tab titles only and never touches the page. Resolves to that tab's id once one is through
 * ("passed" when it was already through), else "".
 */
export async function waitForUserCheck({ listTargets, url, timeoutMs = 120000, pollMs = 2500, sleepImpl, nowImpl = Date.now, signal = null }) {
  const host = siteOf(url);
  const waiting = new Set();
  const end = nowImpl() + timeoutMs;
  for (let first = true; nowImpl() < end && !signal?.aborted; first = false) {
    const targets = await listTargets().catch(() => null);
    if (targets) {
      const pages = new Map(targets.map((t) => [t.targetId, t]));
      if (first) {
        for (const t of targets) if (siteOf(t.url) === host && CHECK_TITLE_RE.test(t.title || "")) waiting.add(t.targetId);
        // It may have cleared before the first look; then a normal page of that site is open.
        if (!waiting.size) return targets.some((t) => siteOf(t.url) === host && t.title && !t.title.includes(host)) ? "passed" : "";
      }
      for (const id of waiting) {
        const page = pages.get(id);
        if (!page) waiting.delete(id); // the user closed it
        else if (page.title && siteOf(page.url) === host && !CHECK_TITLE_RE.test(page.title) && !page.title.includes(host)) return id;
      }
      if (!waiting.size) return "";
    }
    await sleepImpl(pollMs);
  }
  return "";
}
