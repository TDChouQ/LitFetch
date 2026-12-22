import test from "node:test";
import assert from "node:assert/strict";
import { handleVerification } from "../vendor/nature-downloader/scripts/lib/anti-bot.mjs";
import { STATUS } from "../vendor/nature-downloader/scripts/lib/status-codes.mjs";
import { buildVendorArgs, parseItemEntry } from "../lib/core.mjs";

test("anti-bot patch: handleVerification always returns passed:false, attempted:false", async () => {
  const cases = [
    { status: STATUS.PUBLISHER_VERIFICATION_WAITING_USER, reason: "captcha" },
    { status: STATUS.SCIENCEDIRECT_ROBOT_CHECK, reason: "robot check" },
    { status: STATUS.PUBLISHER_BLOCKED_WAITING_USER, reason: "blocked" },
    { status: STATUS.CARSI_WAITING_USER, reason: "login" },
    {},
  ];
  for (const wallInfo of cases) {
    const res = await handleVerification("http://127.0.0.1:9", "fake-target", wallInfo, { debug: true, maxAttempts: 5 });
    assert.equal(res.passed, false);
    assert.equal(res.attempted, false);
  }
});

test("default no-SI: buildVendorArgs passes --no-si by default and --si only when requested", () => {
  const defaultArgs = buildVendorArgs({
    dois: ["10.1038/s41467-023-40000-0"],
    outDir: "downloads/_test",
  });
  assert.ok(defaultArgs.includes("--no-si"), "expected --no-si by default");
  assert.ok(!defaultArgs.includes("--si"), "must not include --si by default");

  const withSiArgs = buildVendorArgs({
    dois: ["10.1038/s41467-023-40000-0"],
    outDir: "downloads/_test",
    includeSi: true,
  });
  assert.ok(withSiArgs.includes("--si"), "expected --si when includeSi=true");
  assert.ok(!withSiArgs.includes("--no-si"), "must not include --no-si when includeSi=true");
});

test("parseItemEntry normalizes DOIs, DOI URLs, and titles", () => {
  assert.deepEqual(parseItemEntry("https://doi.org/10.1038/S41467-023-40000-0"), {
    kind: "doi",
    value: "10.1038/s41467-023-40000-0",
    raw: "https://doi.org/10.1038/S41467-023-40000-0",
  });
  assert.deepEqual(parseItemEntry("10.1038/s41467-023-40000-0."), {
    kind: "doi",
    value: "10.1038/s41467-023-40000-0",
    raw: "10.1038/s41467-023-40000-0.",
  });
  assert.deepEqual(parseItemEntry('"Some Battery Paper Title"'), {
    kind: "title",
    value: "Some Battery Paper Title",
    raw: "Some Battery Paper Title",
  });
});
