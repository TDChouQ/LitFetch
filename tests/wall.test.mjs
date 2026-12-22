import test from "node:test";
import assert from "node:assert/strict";
import { encode } from "../lib/webvpn.mjs";
import {
  STATUS,
  classifyWall,
  wallSignalsExpr,
} from "../vendor/nature-downloader/scripts/lib/status-codes.mjs";
import { classifyCnkiWall } from "../vendor/nature-downloader/scripts/lib/cnki.mjs";

test("S1: normal article titles with challenge/403/forbidden/cloudflare return null", () => {
  const normalArticles = [
    [
      "https://pubs.acs.org/doi/10.1021/acssuschemeng.3c00001",
      "Recycling of Spent Lithium-Ion Batteries: Challenges and Opportunities | ACS Sustainable Chemistry & Engineering",
      "Overcoming the challenge of direct cathode regeneration at 403 K remains critical.",
    ],
    [
      "https://www.sciencedirect.com/science/article/pii/S037877532300001X",
      "Direct regeneration of LiFePO4: challenges - ScienceDirect",
      "Overcoming the challenge of spent battery recycling...",
    ],
    [
      "https://link.springer.com/article/10.1007/s12274-023-0001-x",
      "Thermal stability of Ni-rich layered cathodes at 403 K",
      "Abstract: At 403 K the phase transition is suppressed.",
    ],
    [
      "https://www.sciencedirect.com/journal/journal-of-power-sources/vol/403",
      "Journal of Power Sources | Volume 403 | ScienceDirect.com",
      "Volume 403, pages 1-200.",
    ],
    [
      "https://journals.aps.org/prb/abstract/10.1103/PhysRevB.100.014401",
      "Spin-forbidden transitions in transition-metal oxides",
      "Forbidden transitions are observed in optical spectra.",
    ],
    [
      "https://pubs.rsc.org/en/content/articlelanding/2023/sc/d3sc00001a",
      "Forbidden transitions in lanthanide complexes for upconversion",
      "Overcoming the challenge of parity-forbidden transitions.",
    ],
    [
      encode("https://pubs.acs.org/doi/10.1021/cm504257m"),
      "High-voltage electrolytes: Challenges and Opportunities",
      "Overcoming the challenge of cloudflare-like barrier layers at 403 K.",
    ],
  ];

  for (const [url, title, body] of normalArticles) {
    assert.equal(classifyWall(url, title, body), null, `should not flag normal article: ${title}`);
  }
});

test("S1: hasCitationMeta=true suppresses verification and block classification on article pages", () => {
  assert.equal(
    classifyWall(
      "https://www.sciencedirect.com/science/article/pii/S037877532300001X",
      "Just a moment of reflection on forbidden transitions",
      "",
      { hasCitationMeta: true, hasChallengeDom: true }
    ),
    null
  );
  assert.equal(
    classifyWall(
      "https://pubs.acs.org/doi/10.1021/cm504257m",
      "Access Denied",
      "",
      { hasCitationMeta: true, hasChallengeDom: false }
    ),
    null
  );
});

test("S1: real verification page titles and WebVPN-encoded ScienceDirect robot pages match", () => {
  const genericVerifications = [
    ["https://pubs.rsc.org/en/content/articlelanding/2023/ee/d3ee00001a", "Just a moment..."],
    ["https://pubs.acs.org/doi/10.1021/cm504257m", "Attention Required! | Cloudflare"],
    ["https://www.springer.com/article/10.1007/x", "Are you a robot?"],
    ["https://onlinelibrary.wiley.com/doi/10.1002/aenm.202300001", "Security verification"],
    ["https://kns.cnki.net/kcms2/article/abstract", "请完成安全验证"],
    ["https://kns.cnki.net/kcms2/article/abstract", "安全验证 - 中国知网"],
  ];

  for (const [url, title] of genericVerifications) {
    const res = classifyWall(url, title, "");
    assert.equal(
      res?.status,
      STATUS.PUBLISHER_VERIFICATION_WAITING_USER,
      `expected verification status for title "${title}"`
    );
  }

  // ScienceDirect robot check (WebVPN-encoded URL + title, and WebVPN-encoded robot URL)
  const sdArticleWebVpn = encode("https://www.sciencedirect.com/science/article/pii/S037877532300001X");
  assert.equal(
    classifyWall(sdArticleWebVpn, "Are you a robot?", "")?.status,
    STATUS.SCIENCEDIRECT_ROBOT_CHECK
  );

  const sdRobotUrlWebVpn = encode("https://www.sciencedirect.com/user/robot?continue=https%3A%2F%2Fwww.sciencedirect.com");
  assert.equal(
    classifyWall(sdRobotUrlWebVpn, "", "")?.status,
    STATUS.SCIENCEDIRECT_ROBOT_CHECK
  );

  // DOM challenge signal without citation meta
  assert.equal(
    classifyWall(sdArticleWebVpn, "ScienceDirect", "", { hasCitationMeta: false, hasChallengeDom: true })?.status,
    STATUS.SCIENCEDIRECT_ROBOT_CHECK
  );
  assert.equal(
    classifyWall("https://pubs.acs.org/doi/10.1021/cm504257m", "ACS", "", { hasCitationMeta: false, hasChallengeDom: true })?.status,
    STATUS.PUBLISHER_VERIFICATION_WAITING_USER
  );
});

test("S1: HTTP 403 / Access Denied titles match publisher_blocked_waiting_user", () => {
  assert.equal(
    classifyWall("https://publisher.example/x", "Access Denied", "")?.status,
    STATUS.PUBLISHER_BLOCKED_WAITING_USER
  );
  assert.equal(
    classifyWall("https://publisher.example/x", "403 Forbidden", "")?.status,
    STATUS.PUBLISHER_BLOCKED_WAITING_USER
  );
  assert.equal(
    classifyWall("https://publisher.example/x", "Forbidden", "")?.status,
    STATUS.PUBLISHER_BLOCKED_WAITING_USER
  );
});

test("S1: CNKI /verify/home is verification (not login), and top-bar '登录' is not a login wall", () => {
  const cnkiVerifyDirect = "https://kns.cnki.net/verify/home?returnUrl=https%3A%2F%2Fkns.cnki.net";
  const cnkiVerifyWebVpn = encode(cnkiVerifyDirect);

  assert.equal(
    classifyWall(cnkiVerifyDirect, "安全验证", "")?.status,
    STATUS.PUBLISHER_VERIFICATION_WAITING_USER
  );
  assert.equal(
    classifyWall(cnkiVerifyWebVpn, "", "")?.status,
    STATUS.PUBLISHER_VERIFICATION_WAITING_USER
  );
  assert.equal(
    classifyCnkiWall(cnkiVerifyWebVpn, "安全验证", "请拖动滑块完成登录前验证")?.status,
    STATUS.PUBLISHER_VERIFICATION_WAITING_USER
  );

  // Normal CNKI search/article page contains "登录" in header bar -> must NOT trigger login wall
  const cnkiNormal = encode("https://kns.cnki.net/kcms2/article/abstract?v=abc");
  assert.equal(
    classifyCnkiWall(cnkiNormal, "废旧锂离子电池正极材料再生研究 - 中国知网", "首页 登录 注册 机构登录 校外访问 摘要...", {
      hasCitationMeta: false,
      hasChallengeDom: false,
      hasPasswordInput: false,
    }),
    null
  );

  // Real CNKI login URL or password input -> carsi_waiting_user
  const cnkiLoginWebVpn = encode("https://login.cnki.net/TopLogin/api/loginapi/IpLogin");
  assert.equal(
    classifyCnkiWall(cnkiLoginWebVpn, "登录 - 中国知网", "")?.status,
    STATUS.CARSI_WAITING_USER
  );
  assert.equal(
    classifyCnkiWall(cnkiNormal, "中国知网", "", { hasPasswordInput: true })?.status,
    STATUS.CARSI_WAITING_USER
  );
});

test("S1: wallSignalsExpr returns read-only JS collecting DOM signals without interaction", () => {
  const expr = wallSignalsExpr();
  assert.equal(typeof expr, "string");
  assert.match(expr, /citation_title/);
  assert.match(expr, /#challenge-form/);
  assert.match(expr, /\.cf-turnstile/);
  assert.match(expr, /input\[type="password"\]/);
  assert.doesNotMatch(expr, /\.click\s*\(|dispatchEvent|\.submit\s*\(/);
});
