import { isSchoolLoginUrl, isWebVpnUrl, decodeWebVpnUrl } from "./webvpn-entry.mjs";
// Status codes for nature-downloader.
//
// This is the single source of truth for status naming. Both the batch script
// and the manifest/retry TSVs MUST use these codes. The SKILL.md "Status
// Categories" section (L83-98) is the human-readable spec; this file is the
// machine-readable enforcement.
//
// Legacy codes (needs_user_login, needs_user_verify, publisher_blocked,
// no_pdf_link, error) are accepted on input via mapLegacyStatus() for
// backward compatibility with old manifests, but never emitted on output.

export const STATUS = Object.freeze({
  // success
  DOWNLOADED: "downloaded",
  DOWNLOADED_WITH_SI: "downloaded_with_si",
  OPEN_ACCESS_DOWNLOADED: "open_access_downloaded",
  FULL_TEXT_HTML_AVAILABLE: "full_text_html_available",
  AVAILABLE_NOT_DOWNLOADED: "available_not_downloaded",
  NATIVE_FULLTEXT_DOWNLOADED: "native_fulltext_downloaded",
  ALREADY_DOWNLOADED: "already_downloaded",

  // user-handoff (not final failure)
  CARSI_WAITING_USER: "carsi_waiting_user",
  CARSI_RESOLVED_RETRY_NEEDED: "carsi_resolved_retry_needed",
  PUBLISHER_VERIFICATION_WAITING_USER: "publisher_verification_waiting_user",
  SCIENCEDIRECT_ROBOT_CHECK: "sciencedirect_robot_check",
  RETRY_AFTER_USER_VERIFICATION: "retry_after_user_verification",
  API_FALLBACK_CONFIRMATION_REQUIRED: "api_fallback_confirmation_required",

  // auto-verification (new — attempted automatic CAPTCHA/slider/robot check solving)
  VERIFICATION_AUTO_PASSED: "verification_auto_passed",
  VERIFICATION_AUTO_FAILED: "verification_auto_failed",

  // do-not-retry
  DO_NOT_AUTO_RETRY: "do_not_auto_retry",
  URL_NEEDS_REPAIR: "url_needs_repair",
  SI_CONFIRMATION_REQUIRED: "si_confirmation_required",
  CREDENTIALS_MISSING: "credentials_missing",
  CREDENTIALS_INVALID: "credentials_invalid",
  API_NOT_ENTITLED: "api_not_entitled",
  API_FULLTEXT_UNAVAILABLE: "api_fulltext_unavailable",
  OA_NOT_FOUND: "oa_not_found",
  OA_RESOLUTION_INCONCLUSIVE: "oa_resolution_inconclusive",
  METADATA_AMBIGUOUS: "metadata_ambiguous",
  RATE_LIMITED: "rate_limited",
  RATE_LIMITED_LOCAL: "rate_limited_local",

  // no access
  LIBRARY_NO_PERMISSION: "library_no_permission",
  NO_FULL_TEXT_LINK: "no_full_text_link",
  PUBLISHER_BLOCKED_WAITING_USER: "publisher_blocked_waiting_user",
  NO_AUTHORIZED_PDF_FOUND: "no_authorized_pdf_found",

  // download failure
  PDF_FETCH_FAILED: "pdf_fetch_failed",
  PDF_CORRUPT: "pdf_corrupt",
  PDF_TOO_SHORT: "pdf_too_short",
  PDF_TOO_LARGE: "pdf_too_large",
  SI_FETCH_FAILED: "si_fetch_failed",
  FAILED_AFTER_RETRY: "failed_after_retry",
});

// Hosts that mean "institutional login wall — stop and hand to user".
const INSTITUTIONAL_HOST_RE =
  /carsi\.edu|\/authserver\/|\/idp\/|\/shibboleth|\/samlsso|\/wayf|\/sso\b/i;

// LitFetch patch (S1): strict verification / block recognition — title-anchored patterns,
// known verification URLs, and read-only DOM signals (never bare article words like
// "challenge", "cloudflare", "403", "forbidden" or body snippets).
const SCIENCEDIRECT_HOST_RE = /sciencedirect\.elsevier|sciencedirect\.com/i;
const SCIENCEDIRECT_ROBOT_URL_RE =
  /sciencedirect\.(?:com|elsevier)[^]*?(?:\/robot(?:[_-]?check)?(?:[/?#]|$)|\/user\/robot|\/bot[_-]?check|\/captcha(?:[/?#]|$)|__cf_chl)/i;
const CNKI_VERIFY_URL_RE =
  /(?:cnki\.net|cnki\.com\.cn)[^]*?\/verify\/home(?:[/?#]|$)|\/verify\/home(?:[/?#]|$)/i;
const VERIFY_URL_RE =
  /\/cdn-cgi\/challenge-platform|\/robot[_-]?check(?:[/?#]|$)|\/captcha(?:[/?#]|$)/i;

// Verification page titles (anchored whole/prefix match or strict multi-word phrase with \b, title only).
const VERIFICATION_TITLE_RE =
  /^(?:just a moment|attention required|are you a robot|robot or human|security verification|human verification|bot verification|(?:please\s+)?verify (?:that )?you are (?:a )?human|verify your identity|checking your browser|one more step|pardon our interruption|ddos-guard|captcha(?:\s+verification)?|请完成安全验证|安全验证|人机验证|行为验证|安全检查|访问验证|请稍候)(?:[\s!！?？:：….\-|—]|$)|\b(?:are you a robot|robot check|verify you are human|security verification|bot verification|human verification)\b/i;

// Slider/drag CAPTCHA titles (title only; never auto-solved in LitFetch).
const SLIDER_TITLE_RE =
  /^(?:滑块验证|滑动验证|拖动滑块|拼图验证|请按住滑块|slide to verify|slider verification|drag the slider)(?:[\s!！?？:：….\-|—]|$)/i;

// Publisher access-denied titles (title only; avoids bare "403" / "forbidden" in article titles).
const ACCESS_DENIED_TITLE_RE =
  /^(?:(?:error\s+|http\s+)?403\s+forbidden|403\s+error|error\s+403|forbidden(?:\s*[-|—:].*)?|access\s+denied(?:\s*[-|—:].*)?|access\s+to\s+this\s+page\s+has\s+been\s+denied|request\s+blocked|access\s+blocked|permission\s+denied|you\s+don't\s+have\s+permission|无权访问|权限不足|访问被拒绝)\s*[!！?？.]*$|\b(?:access\s+denied|403\s+forbidden)\b/i;

// Read-only DOM selectors used strictly to recognize verification/challenge widgets.
export const CHALLENGE_DOM_SELECTORS = Object.freeze([
  "#challenge-form",
  "#cf-challenge-running",
  ".cf-turnstile",
  'input[name="cf-turnstile-response"]',
  'iframe[src*="challenges.cloudflare.com"]',
  'iframe[src*="captcha"]',
  'iframe[src*="recaptcha"]',
  'iframe[src*="hcaptcha"]',
  ".g-recaptcha",
  ".h-captcha",
  "#captcha",
  "#captcha-box",
  ".tcaptcha-transform",
  ".nc-container",
  ".geetest_holder",
  ".verify-wrap",
  ".verify-slider-area",
  ".slider-verify",
  ".slide-verify",
  "#verify-bar",
]);

/** Does this tab title belong to a verification page? */
export function isCheckTitle(title = "") {
  const t = String(title).trim();
  return VERIFICATION_TITLE_RE.test(t) || SLIDER_TITLE_RE.test(t);
}

/**
 * Return a read-only JS expression for CDP /eval that collects page URL, title,
 * and wall-classification DOM signals without interacting with the page.
 */
export function wallSignalsExpr() {
  const sel = JSON.stringify(CHALLENGE_DOM_SELECTORS.join(", "));
  return `(()=>{
    const hasCitationMeta = Boolean(document.querySelector('meta[name="citation_title"]'));
    const hasChallengeDom = Boolean(document.querySelector(${sel}));
    const hasPasswordInput = [...document.querySelectorAll('input[type="password"]')].some((e)=>e.getClientRects().length>0);
    return {
      url: location.href || "",
      title: document.title || "",
      hasCitationMeta,
      hasChallengeDom,
      hasPasswordInput,
      loadId: Math.round(performance.timeOrigin || 0),
      hasVisibleContent: Boolean((document.body && document.body.innerText || "").trim()) ||
        [...document.querySelectorAll("iframe")].some((e)=>e.getClientRects().length>0),
      verifiedWaiting: !hasCitationMeta && /验证成功|Verification successful/i.test((document.body && document.body.innerText || "").slice(0, 2000)),
    };
  })()`;
}

export const RELOAD_LOOP_REASON =
  "验证页在反复自动刷新，页面上没有可以手动操作的内容（WebVPN 下偶发）；请过一段时间再试这篇";

export const VERIFIED_STUCK_REASON =
  "验证已经通过，但页面没有继续跳转，也没有可以手动操作的内容；请过一段时间再试这篇";

/**
 * LitFetch patch: through WebVPN a "Just a moment..." page can reload itself forever while
 * showing nothing a person could act on. Feed every wallSignalsExpr() snapshot to note();
 * isLoop() is true after 3+ separate page loads that never showed any visible content.
 * Read-only: this only decides whether handing the page to the user makes sense.
 */
export function createReloadLoopTracker(minLoads = 3) {
  const loads = new Set();
  let sawContent = false;
  let last = null;
  const isLoop = () => !sawContent && loads.size >= minLoads;
  return {
    note(snap) {
      if (!snap || typeof snap !== "object") return;
      last = snap;
      if (snap.loadId) loads.add(snap.loadId);
      if (snap.hasVisibleContent || snap.hasChallengeDom) sawContent = true;
    },
    isLoop,
    // Call after the full wait: why there is nothing a person could do ("" = hand it over).
    deadEndReason: () => (isLoop() ? RELOAD_LOOP_REASON : last?.verifiedWaiting ? VERIFIED_STUCK_REASON : ""),
  };
}

/**
 * Classify a wall (login / verification / block) from URL + title + optional DOM signals.
 *
 * Returns { status, reason } where status is a canonical STATUS code, or
 * null when no wall is detected.
 *
 * Split logic:
 *  - School WebVPN / institutional login URL -> carsi_waiting_user
 *  - hasCitationMeta === true (article page) -> null
 *  - ScienceDirect robot check URL / title / challenge DOM -> sciencedirect_robot_check
 *  - CNKI /verify/home or verification title / URL / challenge DOM -> publisher_verification_waiting_user
 *  - access denied / 403 Forbidden title -> publisher_blocked_waiting_user
 */
export function classifyWall(url, title, _bodyHint = "", signals = {}) {
  // LitFetch patch: judge WebVPN pages by the real (decoded) publisher URL.
  let realUrl = url || "";
  if (isWebVpnUrl(realUrl)) {
    try { realUrl = decodeWebVpnUrl(realUrl); } catch { /* portal page, keep as is */ }
  }
  const u = realUrl.toLowerCase();
  const t = String(title || "").trim();
  const sig = signals && typeof signals === "object" ? signals : {};

  // 1a. School WebVPN / CAS login wall (LitFetch patched).
  if (isSchoolLoginUrl(u) || isSchoolLoginUrl(url || "")) {
    return {
      status: STATUS.CARSI_WAITING_USER,
      reason: "WebVPN 未登录或登录已过期，请运行 litfetch login",
    };
  }

  // 1b. Institutional login wall (CAS / CARSI / Shibboleth / SSO).
  //     Only the URL host decides this — publisher pages legitimately contain
  //     "Log in" links and must not be misclassified as needing the user.
  if (INSTITUTIONAL_HOST_RE.test(u)) {
    return { status: STATUS.CARSI_WAITING_USER, reason: "institutional login wall" };
  }

  // 1c. Article pages carry citation_title metadata; never classify them as verification/block walls.
  if (sig.hasCitationMeta) {
    return null;
  }

  const isVerificationTitle = VERIFICATION_TITLE_RE.test(t) || SLIDER_TITLE_RE.test(t);
  const hasChallengeDom = Boolean(sig.hasChallengeDom);

  // 2. ScienceDirect robot check (specific, worth its own status).
  if (
    SCIENCEDIRECT_ROBOT_URL_RE.test(u) ||
    (SCIENCEDIRECT_HOST_RE.test(u) && (isVerificationTitle || hasChallengeDom))
  ) {
    return { status: STATUS.SCIENCEDIRECT_ROBOT_CHECK, reason: "ScienceDirect robot check" };
  }

  // 3. CNKI security verification page (/verify/home) -> verification, NOT login wall.
  if (CNKI_VERIFY_URL_RE.test(u)) {
    return { status: STATUS.PUBLISHER_VERIFICATION_WAITING_USER, reason: "CNKI security verification" };
  }

  // 4. Known verification URL or challenge DOM widget or verification/slider title.
  if (VERIFY_URL_RE.test(u)) {
    return { status: STATUS.PUBLISHER_VERIFICATION_WAITING_USER, reason: "publisher verification page" };
  }
  if (hasChallengeDom) {
    return { status: STATUS.PUBLISHER_VERIFICATION_WAITING_USER, reason: "publisher verification challenge" };
  }
  if (SLIDER_TITLE_RE.test(t)) {
    return { status: STATUS.PUBLISHER_VERIFICATION_WAITING_USER, reason: "publisher slider verification" };
  }
  if (VERIFICATION_TITLE_RE.test(t)) {
    return { status: STATUS.PUBLISHER_VERIFICATION_WAITING_USER, reason: "publisher verification challenge" };
  }

  // 5. Publisher access denied / HTTP 403 title.
  if (ACCESS_DENIED_TITLE_RE.test(t)) {
    return { status: STATUS.PUBLISHER_BLOCKED_WAITING_USER, reason: "publisher access denied" };
  }

  return null;
}

// Legacy -> canonical status mapping for backward compatibility with old
// manifests. Used by mapLegacyStatus() when reading old TSV files.
const LEGACY_MAP = Object.freeze({
  needs_user_login: STATUS.CARSI_WAITING_USER,
  needs_user_verify: STATUS.PUBLISHER_VERIFICATION_WAITING_USER, // best-effort; old code didn't distinguish
  publisher_blocked: STATUS.PUBLISHER_BLOCKED_WAITING_USER,
  no_pdf_link: STATUS.NO_FULL_TEXT_LINK, // ambiguous; default to WoS-stage
  error: STATUS.FAILED_AFTER_RETRY,
});

/**
 * Map a legacy status string to its canonical form.
 * Returns the input unchanged if it is already canonical or unknown.
 */
export function mapLegacyStatus(status) {
  if (!status) return status;
  return LEGACY_MAP[status] || status;
}

/**
 * Is this status a "user handoff" (not a final failure)?
 * Used to decide whether to write carsi_retry.tsv / publisher_verification.tsv.
 */
export function isUserHandoff(status) {
  return (
    status === STATUS.CARSI_WAITING_USER ||
    status === STATUS.CARSI_RESOLVED_RETRY_NEEDED ||
    status === STATUS.PUBLISHER_VERIFICATION_WAITING_USER ||
    status === STATUS.SCIENCEDIRECT_ROBOT_CHECK ||
    status === STATUS.PUBLISHER_BLOCKED_WAITING_USER ||
    status === STATUS.RETRY_AFTER_USER_VERIFICATION ||
    status === STATUS.VERIFICATION_AUTO_FAILED
    || status === STATUS.API_FALLBACK_CONFIRMATION_REQUIRED
  );
}

/**
 * Is this status a success?
 */
export function isSuccess(status) {
  return (
    status === STATUS.DOWNLOADED ||
    status === STATUS.DOWNLOADED_WITH_SI ||
    status === STATUS.OPEN_ACCESS_DOWNLOADED ||
    status === STATUS.FULL_TEXT_HTML_AVAILABLE
    || status === STATUS.NATIVE_FULLTEXT_DOWNLOADED
    || status === STATUS.ALREADY_DOWNLOADED
  );
}

/** The publisher's check is stuck with nothing on the page for the user to do. */
export function isStuckWall(result) {
  return result?.status === STATUS.PUBLISHER_BLOCKED_WAITING_USER
    && /没有可以手动操作的内容/.test(`${result.reason || ""} ${result.err || ""}`);
}

/** Which non-published open copies may stand in for the paper after the institutional route gave `result`. */
export function usableDeferredOa(candidates = [], result = {}) {
  const mayWorkLater = isStuckWall(result)
    || [STATUS.CARSI_WAITING_USER, STATUS.RATE_LIMITED, STATUS.RATE_LIMITED_LOCAL, STATUS.PDF_FETCH_FAILED].includes(result?.status);
  return mayWorkLater ? candidates.filter((c) => c.version === "acceptedVersion") : candidates;
}

/** Browser expression: true/false when the page header does/does not name a signed-in institution (Silverchair sites such as RSC). */
export function institutionShownExpr() {
  return `(()=>[...document.querySelectorAll('.at-institution,.institution__name')].some((e)=>e.getClientRects().length>0&&(e.textContent||'').trim().length>1))()`;
}
