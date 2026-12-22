// Verification challenge handoff stub (LitFetch patched).
//
// Automatic CAPTCHA / slider / Turnstile / reCAPTCHA solving is intentionally
// removed for compliance. When a verification challenge is detected, this
// function never interacts with the page and always hands off to the user.

import { STATUS } from "./status-codes.mjs";

/**
 * Do not attempt automatic verification. Always report not passed / not attempted.
 *
 * @param {string} _proxy
 * @param {string} _target
 * @param {object} wallInfo - Result from classifyWall() { status, reason }
 * @returns {Promise<{passed: false, attempted: false, status?: string}>}
 */
export async function handleVerification(_proxy, _target, wallInfo = {}) {
  return {
    passed: false,
    attempted: false,
    ...(wallInfo?.status ? { status: wallInfo.status } : {}),
  };
}

export { STATUS };
