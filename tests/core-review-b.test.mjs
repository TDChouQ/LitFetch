// Regression tests for problems found while reviewing round 2 part B.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireDownloadLock, defaultSettings, downloadLiterature, expectedPdfPath, readUsageEvents, userActionFor } from "../lib/core.mjs";
import { createReloadLoopTracker, RELOAD_LOOP_REASON, VERIFIED_STUCK_REASON } from "../vendor/nature-downloader/scripts/lib/status-codes.mjs";
import { filterSiLinks, supplementPageLink } from "../vendor/nature-downloader/scripts/lib/litfetch-patches.mjs";
import { encode } from "../lib/webvpn.mjs";

const BASE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".runtime-test", `review-b-${process.pid}`);
test.after(() => fs.rmSync(BASE, { recursive: true, force: true }));

function sandbox(name) {
  const runtimeDir = path.join(BASE, name, "runtime");
  const outDir = path.join(BASE, name, "out");
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const opts = {
    settings: { ...defaultSettings(), access_mode: "webvpn", download_dir: outDir, desktop_notify: false },
    runtimeDir, outDir, skipSchoolCheck: true,
    sleepImpl: async () => {}, isProxyAliveImpl: async () => false, ensureBrowserImpl: async () => {},
    gcProxyImpl: async () => {}, probeWebVpnImpl: async () => ({ logged_in: true }),
  };
  return { runtimeDir, outDir, opts };
}

test("asking for SI later fetches only the SI; once SI is on disk the paper is skipped", async () => {
  const { runtimeDir, outDir, opts } = sandbox("si-later");
  const doi = "10.1021/cm504257m";
  const pdf = expectedPdfPath(outDir, doi);
  fs.mkdirSync(path.dirname(pdf), { recursive: true });
  fs.writeFileSync(pdf, "%PDF-1.7\nmain");
  const siFile = path.join(outDir, "SupportingInformation", "10.1021_cm504257m__si1.pdf");
  const calls = [];
  const runJob = async (job, _i, ctx) => {
    calls.push(ctx.siOnly);
    fs.mkdirSync(path.dirname(siFile), { recursive: true });
    fs.writeFileSync(siFile, "%PDF-1.7\nsi");
    return [{ doi, si: { status: "downloaded", count: 1, downloaded: 1, found: 1, files: [{ file: siFile }] } }];
  };
  const first = await downloadLiterature([doi], { ...opts, includeSi: true, runJob });
  assert.deepEqual(calls, [true]);
  assert.equal(first.results[0].status, "downloaded_with_si");
  assert.equal(first.results[0].file, pdf);
  assert.equal(readUsageEvents(runtimeDir).length, 1);
  const again = await downloadLiterature([doi], { ...opts, includeSi: true, runJob });
  assert.equal(calls.length, 1);
  assert.equal(again.results[0].status, "already_downloaded");
});

test("a bad output folder does not leave the download lock behind", async () => {
  const { runtimeDir, outDir, opts } = sandbox("bad-out");
  const blocker = path.join(outDir, "file.txt");
  fs.writeFileSync(blocker, "x");
  await assert.rejects(downloadLiterature(["10.1021/a"], { ...opts, outDir: path.join(blocker, "sub"), runJob: async () => [] }));
  assert.equal(fs.existsSync(path.join(runtimeDir, "download.lock")), false);
});

test("a long batch that is still reporting progress keeps its lock after 2 hours", () => {
  const { runtimeDir } = sandbox("long");
  let now = 1_800_000_000_000;
  const o = { runtimeDir, total: 50, nowImpl: () => now, isPidAliveImpl: () => true };
  const lock = acquireDownloadLock({ ...o, pid: 111 });
  now += 119 * 60_000;
  lock.update(40);
  now += 30 * 60_000;
  assert.throws(() => acquireDownloadLock({ ...o, pid: 222 }), /已有下载在进行/);
  now += 121 * 60_000;
  acquireDownloadLock({ ...o, pid: 222 }).release();
});

test("a paper that timed out counts towards the usage limit", async () => {
  const { runtimeDir, opts } = sandbox("timeout");
  await downloadLiterature(["10.1021/slow"], {
    ...opts,
    runJob: async () => [{ doi: "10.1021/slow", status: "failed_after_retry", timed_out: true }],
  });
  assert.equal(readUsageEvents(runtimeDir).length, 1);
});

test("a challenge page that keeps reloading with nothing to click is a loop; one with visible content is not", () => {
  const blank = createReloadLoopTracker();
  for (const loadId of [1, 1, 2]) blank.note({ loadId, hasVisibleContent: false, hasChallengeDom: false });
  assert.equal(blank.isLoop(), false);
  blank.note({ loadId: 3, hasVisibleContent: false, hasChallengeDom: false });
  assert.equal(blank.isLoop(), true);
  const real = createReloadLoopTracker();
  for (const loadId of [1, 2, 3, 4]) real.note({ loadId, hasVisibleContent: loadId === 2, hasChallengeDom: false });
  assert.equal(real.isLoop(), false);
  assert.equal(real.deadEndReason(), "");
  real.note({ loadId: 4, hasVisibleContent: true, verifiedWaiting: true });
  assert.equal(real.deadEndReason(), VERIFIED_STUCK_REASON);
  assert.match(userActionFor({ doi: "10.1126/x", status: "publisher_blocked_waiting_user", reason: VERIFIED_STUCK_REASON }).message, /不用去点/);
  const action = userActionFor({ doi: "10.1039/x", url: "https://pubs.rsc.org/x", status: "publisher_blocked_waiting_user", reason: RELOAD_LOOP_REASON });
  assert.match(action.message, /不用去点/);
});

test("same-page #MOESM anchors are not SI files, whether or not the page is seen through WebVPN", () => {
  const page = "https://www.nature.com/articles/s41565-024-01787-y";
  const file = "https://static-content.springer.com/esm/art%3A10.1038%2Fs41565-024-01787-y/MediaObjects/41565_2024_1787_MOESM1_ESM.pdf";
  const links = [`${page}#MOESM1`, `${encode(page)}#MOESM2`, file, encode(file)].map((href) => ({ href, text: "Supplementary Information" }));
  const volume = "https://www.sciencedirect.com/journal/chemical-engineering-journal/vol/427/suppl/C";
  links.push({ href: volume, text: "Volume 427" }, { href: encode(volume), text: "Volume 427" });
  for (const here of [page, encode(page)]) assert.deepEqual(filterSiLinks(links, here), [file]);
});

test("after one paper needs a check, later papers of the same publisher are held back, others go on, one toast", async () => {
  const { runtimeDir, opts } = sandbox("held-back");
  const blocks = {};
  const toasts = [];
  const res = await downloadLiterature(["10.1016/a", "10.1016/b", "10.1021/c"], {
    ...opts,
    desktopNotify: true,
    notifyImpl: async (_t, body) => { toasts.push(body); return true; },
    runJob: async (job, _i, ctx) => {
      const doi = job.dois[0];
      blocks[doi] = ctx.institutionalBlock;
      if (ctx.institutionalBlock) return [{ doi, ...ctx.institutionalBlock, url: "", held_back: undefined, route: "elsevier", accessMode: "institution_browser" }];
      if (doi.startsWith("10.1016")) return [{ doi, status: "sciencedirect_robot_check", url: "https://www.sciencedirect.com/x", accessMode: "institution_browser" }];
      return [{ doi, status: "downloaded", accessMode: "institution_browser" }];
    },
  });
  assert.equal(blocks["10.1016/a"], null);
  assert.equal(blocks["10.1016/b"].held_back, true);
  assert.equal(blocks["10.1021/c"], null);
  assert.equal(res.results[1].status, "sciencedirect_robot_check");
  assert.match(res.results[1].reason, /先跳过/);
  assert.equal(res.results[2].status, "downloaded");
  assert.equal(toasts.length, 1);
  assert.equal(readUsageEvents(runtimeDir).length, 2);
});

test("a paper saved under its Chinese title is recognised by DOI through index.json", async () => {
  const { outDir, opts } = sandbox("cnki-skip");
  const doi = "10.1360/csb2008-53-23-2881";
  const file = path.join(outDir, "PDFs", "钴的生物淋滤机制.pdf");
  let runs = 0;
  const runJob = async () => {
    runs++;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "%PDF-1.7\nx");
    return [{ doi, status: "downloaded", file, route: "cnki" }];
  };
  await downloadLiterature([doi], { ...opts, runJob });
  const again = await downloadLiterature([doi], { ...opts, runJob });
  assert.equal(runs, 1);
  assert.equal(again.results[0].status, "already_downloaded");
  assert.equal(again.results[0].file, file);
});

test("IOP: the /data page is followed, its file is kept and share buttons are not", () => {
  const data = "https://iopscience.iop.org/article/10.1088/1361-6528/ab9579/data";
  const links = [
    { href: "https://iopscience.iop.org/journal/0957-4484/page/article-data", text: "What is article data?" },
    { href: encode(data), text: "Supplementary data" },
  ];
  assert.equal(supplementPageLink(links), encode(data));
  assert.equal(supplementPageLink(links.slice(0, 1)), "");
  const file = "https://cfn-live-content-bucket-iop-org.s3.eu-west-1.amazonaws.com/journals/0957-4484/31/45/455704/revision3/NANO_31_45_455704_suppdata.pdf?X-Amz-Expires=604800";
  const onDataPage = [
    { href: "https://x.com/share?url=https%3A%2F%2Fiop&text=Supplementary+data+for", text: "" },
    { href: "https://bsky.app/intent/compose?text=Supplementary+data+for", text: "" },
    { href: file, text: "Supplementary data (0.3 MB, PDF)" },
  ];
  assert.deepEqual(filterSiLinks(onDataPage, data), [file]);
});

test("stuck behind WebVPN: an open-access paper is retried directly, a subscription paper is not", async () => {
  const { opts } = sandbox("oa-direct");
  const calls = [];
  const res = await downloadLiterature(["10.1063/oa", "10.1039/sub"], {
    ...opts,
    runJob: async (job, _i, ctx) => {
      const doi = job.dois[0];
      calls.push(`${doi} ${ctx.direct ? "direct" : "webvpn"}`);
      if (ctx.direct) return [{ doi, status: "downloaded" }];
      return [{
        doi, status: "publisher_blocked_waiting_user", reason: RELOAD_LOOP_REASON,
        oa_attempt: { assessment: doi === "10.1063/oa" ? "confirmed_oa" : "unknown" },
      }];
    },
  });
  assert.deepEqual(calls, ["10.1063/oa webvpn", "10.1063/oa direct", "10.1039/sub webvpn"]);
  assert.deepEqual(res.results.map((r) => r.status), ["downloaded", "publisher_blocked_waiting_user"]);
});

test("messages name the real site, not the school's WebVPN address", async (t) => {
  t.after(() => { for (const k of ["BASE", "KEY", "IV"]) delete process.env[`LITFETCH_WEBVPN_${k}`]; });
  const { opts } = sandbox("site-name");
  opts.settings.webvpn = { ...opts.settings.webvpn, base: "https://webvpn.some-school.edu" };
  const url = encode("https://kns.cnki.net/verify/home?x=1", { base: "https://webvpn.some-school.edu" });
  const runJob = async (job) => [{ title: job.title, status: "publisher_verification_waiting_user", url }];
  const res = await downloadLiterature(["某篇学位论文"], { ...opts, runJob });
  assert.match(res.user_actions[0].message, /中国知网/);
  assert.doesNotMatch(res.user_actions[0].message, /some-school/);
});
