import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { comparableTitle, findCrossrefByTitle, parseCrossrefWork } from "../../scripts/lib/metadata.mjs";

describe("metadata normalization", () => {
  test("normalizes a Crossref work into one literature entity", () => {
    const article = parseCrossrefWork({
      DOI: "10.1016/J.CELL.2026.01.001",
      title: ["A useful article"],
      publisher: "Elsevier BV",
      language: "en",
      license: [{ URL: "https://creativecommons.org/licenses/by/4.0/" }],
      link: [{ URL: "https://example.org/article.pdf", "content-type": "application/pdf", "intended-application": "text-mining" }],
    });
    assert.equal(article.doi, "10.1016/j.cell.2026.01.001");
    assert.equal(article.title, "A useful article");
    assert.equal(article.publisher, "Elsevier BV");
    assert.equal(article.language, "en");
    assert.equal(article.license, "https://creativecommons.org/licenses/by/4.0/");
    assert.equal(article.publisherPdfUrl, "https://example.org/article.pdf");
  });

  test("finds a PDF link registered without a content type, and the licence of the published version", () => {
    const cc = "https://creativecommons.org/licenses/by/4.0/";
    const tdm = { URL: "https://www.example.com/tdm", "content-version": "tdm" };
    const work = (license) => parseCrossrefWork({ DOI: "10.3390/a", license, link: [
      { URL: "https://www.example.com/1/2", "content-type": "unspecified" },
      { URL: "https://www.example.com/1/2/pdf", "content-type": "unspecified" },
    ] });
    assert.equal(work([]).publisherPdfUrl, "https://www.example.com/1/2/pdf");
    assert.equal(work([tdm, { URL: cc, "content-version": "vor" }]).license, cc);
    assert.equal(work([tdm, { URL: cc, "content-version": "am" }]).license, tdm.URL);
    assert.equal(work([tdm, { URL: cc, "content-version": "vor", start: { "date-time": "2999-01-01T00:00:00Z" } }]).license, tdm.URL);
  });

  test("a title matches however it is typeset, and near misses are offered instead of guessed", async () => {
    assert.equal(comparableTitle("LiFePO<sub>4</sub> cells \u2013 a \u201cstudy\u201d."), comparableTitle("LiFePO\u2084 cells - a \"study\""));
    const fetchImpl = async () => Response.json({ message: { items: [
      { DOI: "10.1016/A", title: ["Recycling of LiFePO<sub>4</sub>"], type: "journal-article" },
      { DOI: "10.1016/B", title: ["Recycling of NMC"], type: "journal-article" },
    ] } });
    assert.equal((await findCrossrefByTitle("Recycling of LiFePO4", { fetchImpl })).doi, "10.1016/a");
    let near = [];
    assert.equal(await findCrossrefByTitle("Recycling of LMO", { fetchImpl, onCandidates: (c) => { near = c; } }), null);
    assert.deepEqual(near, [{ doi: "10.1016/a", title: "Recycling of LiFePO4" }, { doi: "10.1016/b", title: "Recycling of NMC" }]);
  });
});
