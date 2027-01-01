import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { downloadFromPublisherDirect, fetchKeepingCookies, publisherDirectSite, readAccess } from "../../scripts/lib/publisher-direct.mjs";

const PDF = "%PDF-1.7\n" + "x".repeat(2000) + "\n%%EOF";
const html = (access, extra = "") => new Response(`<html><meta name="access" content="${access}">${extra}</html>`, { headers: { "content-type": "text/html" } });
const names = ["Example University"];

describe("asking the publisher directly", () => {
  test("only Springer Nature papers are asked this way", () => {
    assert.equal(publisherDirectSite("10.1038/s41586-024-08110-8").url, "https://www.nature.com/articles/s41586-024-08110-8.pdf");
    assert.equal(publisherDirectSite("10.1007/s10163-026-02487-6").url, "https://link.springer.com/content/pdf/10.1007/s10163-026-02487-6.pdf");
    assert.equal(publisherDirectSite("10.1016/j.x.2024.1"), null);
  });

  test("cookies follow the redirects but never leave the publisher's domain", async () => {
    const seen = [];
    const fetchImpl = async (url, { headers }) => {
      seen.push([new URL(url).hostname, headers.Cookie || ""]);
      if (seen.length === 1) return new Response(null, { status: 303, headers: [["location", "https://idp.nature.com/a"], ["set-cookie", "s=1; Domain=.nature.com; Path=/"]] });
      if (seen.length === 2) return new Response(null, { status: 302, headers: { location: "https://other.example/b" } });
      if (seen.length === 3) return new Response(null, { status: 302, headers: [["location", "https://www.nature.com/c"], ["set-cookie", "evil=1"]] });
      return new Response("ok");
    };
    const { url } = await fetchKeepingCookies("https://www.nature.com/x", "nature.com", { fetchImpl });
    assert.equal(url, "https://www.nature.com/c");
    assert.deepEqual(seen, [["www.nature.com", ""], ["idp.nature.com", "s=1"], ["other.example", ""], ["www.nature.com", "s=1"]]);
  });

  test("an endless redirect ends instead of looping", async () => {
    const fetchImpl = async (url) => new Response(null, { status: 302, headers: { location: url } });
    await assert.rejects(fetchKeepingCookies("https://www.nature.com/x", "nature.com", { fetchImpl }), /redirects/);
  });

  test("the school's name is recognised however the page escapes it", () => {
    assert.deepEqual(readAccess(`<meta name="access" content="Yes">St John&#x27;s U`, ["St John's U"]), { access: "yes", school: true });
    assert.equal(readAccess(`"St John\\u0027s U"`, ["St John's U"]).school, true);
    assert.equal(readAccess("anything", [""]).school, false);
  });

  test("saves a PDF; says 'not subscribed' only when the site knows the school; otherwise leaves it to the next route", async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "pub-direct-"));
    const ask = (response, extra = {}) => downloadFromPublisherDirect({ doi: "10.1038/s1", title: "T" }, { outDir, schoolNames: names, fetchImpl: async () => response, ...extra });
    try {
      const ok = await ask(new Response(PDF, { headers: { "content-type": "application/pdf" } }));
      assert.equal(ok.status, "downloaded");
      assert.equal(ok.accessMode, "publisher_direct");
      assert.equal(fs.existsSync(ok.file), true);
      assert.equal((await ask(html("No", "via Example University"))).status, "library_no_permission");
      assert.equal((await ask(html("No"), { onSchoolNetwork: true })).status, "library_no_permission");
      assert.equal(await ask(html("No")), null);
      assert.equal(await ask(html("Yes", "Example University")), null);
      assert.equal(await ask(new Response("busy", { status: 503 })), null);
      assert.equal(await downloadFromPublisherDirect({ doi: "10.1038/s1" }, { outDir, fetchImpl: async () => { throw new Error("offline"); } }), null);
    } finally { fs.rmSync(outDir, { recursive: true, force: true }); }
  });
});
