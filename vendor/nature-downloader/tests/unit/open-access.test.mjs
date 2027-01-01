import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  arxivPdfUrl,
  exactTitleMatch,
  filenameForPdfUrl,
  normalizeArxivId,
  parseArxivAtom,
  findPmcCandidates,
  parseOpenAlexRecord,
  parsePmcBucketListing,
  parseUnpaywallRecord,
  rankOaCandidates,
} from "../../scripts/lib/open-access.mjs";

describe("open access helpers", () => {
  test("normalizes arXiv ids from ids and URLs", () => {
    assert.equal(normalizeArxivId("1706.03762"), "1706.03762");
    assert.equal(normalizeArxivId("1706.03762v7"), "1706.03762v7");
    assert.equal(normalizeArxivId("https://arxiv.org/abs/1706.03762"), "1706.03762");
    assert.equal(normalizeArxivId("https://arxiv.org/pdf/1706.03762.pdf"), "1706.03762");
  });

  test("builds canonical arXiv PDF URL", () => {
    assert.equal(arxivPdfUrl("1706.03762"), "https://arxiv.org/pdf/1706.03762");
  });

  test("matches exact titles with whitespace and case tolerance", () => {
    assert.equal(exactTitleMatch("Attention Is All You Need", "attention is all you need"), true);
    assert.equal(exactTitleMatch("Attention\nIs   All You Need", "Attention Is All You Need"), true);
    assert.equal(exactTitleMatch("Getting the attention you need", "Attention Is All You Need"), false);
  });

  test("parses exact arXiv Atom result", () => {
    const xml = `<?xml version="1.0"?>
      <feed>
        <entry>
          <id>http://arxiv.org/abs/1706.03762v7</id>
          <title>Attention Is All You Need</title>
        </entry>
        <entry>
          <id>http://arxiv.org/abs/0000.00000</id>
          <title>Getting the attention you need</title>
        </entry>
      </feed>`;
    assert.deepEqual(parseArxivAtom(xml, "Attention Is All You Need"), {
      id: "1706.03762v7",
      title: "Attention Is All You Need",
      pdfUrl: "https://arxiv.org/pdf/1706.03762v7",
    });
  });

  test("creates readable PDF filenames", () => {
    assert.equal(
      filenameForPdfUrl("https://arxiv.org/pdf/1706.03762", "Attention Is All You Need"),
      "Attention_Is_All_You_Need.pdf"
    );
    assert.equal(
      filenameForPdfUrl("https://example.org/papers/a/b/c.pdf"),
      "c.pdf"
    );
  });

  test("parses and ranks PMC before Unpaywall OA candidates", () => {
    const pmc = parsePmcBucketListing("<Contents><Key>PMC123.1/PMC123.1.pdf</Key></Contents>", "PMC123");
    const unpaywall = parseUnpaywallRecord({
      is_oa: true,
      best_oa_location: { url_for_pdf: "https://repo.example/a.pdf", host_type: "repository", version: "acceptedVersion", license: "cc-by" },
      oa_locations: [],
    });
    const ranked = rankOaCandidates([...unpaywall, ...pmc]);
    assert.equal(ranked[0].source, "pmc");
    assert.equal(ranked[1].source, "repository");
    assert.equal(ranked[1].version, "acceptedVersion");
  });

  test("takes the newest main PDF from the PMC bucket, never a supplementary file", () => {
    const listing = ["PMC123.1/PMC123.1.pdf", "PMC123.2/PMC123.2.pdf", "PMC123.10/PMC123.10.pdf", "PMC123.10/x_supplemental_file.pdf", "PMC1234.1/PMC1234.1.pdf"]
      .map((key) => `<Contents><Key>${key}</Key></Contents>`).join("");
    assert.deepEqual(parsePmcBucketListing(listing, "PMC123").map((c) => c.url.split(".com/")[1]), [
      "PMC123.10/PMC123.10.pdf", "PMC123.2/PMC123.2.pdf", "PMC123.1/PMC123.1.pdf",
    ]);
    assert.deepEqual(parsePmcBucketListing("<Key>PMC5.1/EE-017-s001.pdf</Key><Key>PMC5.1/PMC5.1.xml</Key>", "PMC5"), []);
  });

  test("asks the PMC bucket for exactly one article and ignores malformed ids", async () => {
    const urls = [];
    const fetchImpl = async (url) => { urls.push(String(url)); return new Response("<ListBucketResult/>"); };
    await findPmcCandidates("PMC123", { fetchImpl });
    await findPmcCandidates("PMC123&prefix=x", { fetchImpl });
    assert.equal(urls.length, 1);
    assert.match(urls[0], /prefix=PMC123\.$/);
  });

  test("keeps open publisher and repository PDFs from OpenAlex", () => {
    const repo = { type: "repository" };
    const found = parseOpenAlexRecord({ locations: [
      { is_oa: true, pdf_url: "https://pubs.example.org/a.pdf", source: { type: "journal" }, version: "publishedVersion" },
      { is_oa: true, pdf_url: "https://pmc.ncbi.nlm.nih.gov/articles/instance/1/bin/a.pdf", source: repo },
      { is_oa: true, pdf_url: "https://repo.example/EE-018-X-s001.pdf", source: repo },
      { is_oa: false, pdf_url: "https://repo.example/closed.pdf", source: repo },
      { is_oa: true, pdf_url: null, source: repo },
      { is_oa: true, pdf_url: "https://repo.example/1/paper.pdf", source: repo, version: "acceptedVersion" },
      { is_oa: true, pdf_url: "https://repo.example/1/paper.pdf", source: repo, version: "acceptedVersion" },
    ] });
    assert.deepEqual(found.map((c) => [c.url, c.source, c.version]), [
      ["https://pubs.example.org/a.pdf", "publisher_oa", "publishedVersion"],
      ["https://repo.example/1/paper.pdf", "repository", "acceptedVersion"],
    ]);
    assert.deepEqual(parseOpenAlexRecord(null), []);
  });
});
