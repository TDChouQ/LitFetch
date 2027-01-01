import test from "node:test";
import assert from "node:assert/strict";
import { encode } from "../lib/webvpn.mjs";
import {
  isSiLikeUrl,
  filterSiLinks,
  rankMainPdfCandidates,
  ieeeCandidates,
  sageChinaCandidates,
  sageChinaIdsExpr,
  wileyCandidates,
  siExtension,
  purchaseOnlyText,
} from "../vendor/nature-downloader/scripts/lib/litfetch-patches.mjs";

const REVIEW_S5_SI_URLS = [
  // Wiley
  "https://onlinelibrary.wiley.com/action/downloadSupplement?doi=10.1002%2Faenm.202300001&file=aenm202300001-sup-0001-SuppMat.pdf",
  // Elsevier
  "https://ars.els-cdn.com/content/image/1-s2.0-S037877532300001X-mmc1.pdf",
  // Springer / Nature
  "https://static-content.springer.com/esm/art%3A10.1038%2Fs41467-023-40000-0/MediaObjects/41467_2023_40000_MOESM1_ESM.pdf",
  // IOP
  "https://cfn-live-content-bucket-iop-org.s3.amazonaws.com/journals/0957-4484/31/36/365401/revision1/nanoab9579supp1.pdf",
  // RSC
  "https://www.rsc.org/suppdata/c1/ee/c1ee01131f/c1ee01131f.pdf",
];

test("S5/G2: all 5 publisher SI URL patterns are recognized (both raw and WebVPN-encoded)", () => {
  for (const url of REVIEW_S5_SI_URLS) {
    assert.equal(isSiLikeUrl(url), true, `raw SI URL must be recognized: ${url}`);
    assert.equal(isSiLikeUrl(encode(url)), true, `WebVPN SI URL must be recognized: ${url}`);
  }
});

test("S5/G2: normal main PDF URLs are not misclassified as SI (including words containing 'esi')", () => {
  const normalMainUrls = [
    "https://pubs.acs.org/doi/pdf/10.1021/cm504257m",
    "https://pubs.acs.org/doi/pdf/10.1021/design.2023.0001",
    "https://www.nature.com/articles/s41467-023-40000-0.pdf",
    "https://www.sciencedirect.com/science/article/pii/S037877532300001X/pdfft",
    "https://onlinelibrary.wiley.com/doi/pdfdirect/10.1002/aenm.202300001?download=true",
    "https://iopscience.iop.org/article/10.1088/1361-6528/ab9579/pdf",
    "https://pubs.rsc.org/en/content/articlepdf/2023/ee/c1ee01131f",
  ];
  for (const url of normalMainUrls) {
    assert.equal(isSiLikeUrl(url), false, `main PDF must not match SI: ${url}`);
    assert.equal(isSiLikeUrl(encode(url)), false, `WebVPN main PDF must not match SI: ${url}`);
  }
});

test("G2: isSiLikeUrl recognizes link text when URL points to a downloadable file", () => {
  assert.equal(
    isSiLikeUrl("https://www.mdpi.com/2079-4991/13/1/100/s1", "Supplementary Materials"),
    true
  );
  assert.equal(
    isSiLikeUrl("https://cdn.example.org/files/12345.zip", "Supporting Information"),
    true
  );
  assert.equal(
    isSiLikeUrl("https://cdn.example.org/files/table1.xlsx", "Source data"),
    true
  );
  assert.equal(
    isSiLikeUrl("https://cdn.example.org/files/appendix.pdf", "Electronic supplementary material"),
    true
  );
  // In-page anchor (not a file) should NOT match
  assert.equal(
    isSiLikeUrl("https://www.nature.com/articles/s41467-023-40000-0#Sec12", "Supplementary information"),
    false
  );
});

test("S5: rankMainPdfCandidates puts citation_pdf_url first, excludes all 5 SI URLs, and filters before truncating", () => {
  const doi = "10.1002/aenm.202300001";
  const citationPdf = "https://onlinelibrary.wiley.com/doi/pdf/10.1002/aenm.202300001";
  const realMainLate1 = encode("https://onlinelibrary.wiley.com/doi/pdfdirect/10.1002/aenm.202300001?download=true");
  const realMainLate2 = "https://onlinelibrary.wiley.com/doi/epdf/10.1002%2Faenm.202300001";
  const realMainExtra = "https://onlinelibrary.wiley.com/doi/pdf/10.1002/aenm.202300001?v=2";
  const unrelatedPdf = "https://onlinelibrary.wiley.com/doi/pdf/10.1002/other.999999";

  // Place all 5 SI URLs + unrelated PDF BEFORE real main links (indices 0..5)
  const links = [
    ...REVIEW_S5_SI_URLS.map((u) => encode(u)),
    unrelatedPdf,
    { href: "https://cdn.example.org/files/aenm.202300001.pdf", text: "Supporting Information" },
    realMainLate1,
    realMainLate2,
    realMainExtra,
  ];

  const ranked = rankMainPdfCandidates({
    citationPdfUrl: citationPdf,
    links,
    doi,
  });

  assert.equal(ranked.length, 3, "must truncate to at most 3 after filtering");
  assert.equal(ranked[0], citationPdf, "citation_pdf_url must be first");
  assert.equal(ranked[1], realMainLate1, "late valid WebVPN main link must survive pre-filter");
  assert.equal(ranked[2], realMainLate2, "encoded DOI suffix link must survive pre-filter");
  for (const si of REVIEW_S5_SI_URLS) {
    assert.ok(!ranked.includes(si) && !ranked.includes(encode(si)), `SI must be excluded: ${si}`);
  }
  assert.ok(!ranked.includes(unrelatedPdf), "unrelated article PDF must be excluded");
});

test("G16: ieeeCandidates and wileyCandidates decode WebVPN-encoded landing URLs", () => {
  const ieeeWebVpn = encode("https://ieeexplore.ieee.org/document/9876543");
  const ieeeCands = ieeeCandidates(ieeeWebVpn);
  assert.deepEqual(ieeeCands, [
    "https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=9876543&ref=",
    "https://ieeexplore.ieee.org/stamp/stamp.jsp?tp=&arnumber=9876543",
  ]);

  const wileyWebVpn = encode("https://onlinelibrary.wiley.com/doi/full/10.1002/aenm.202300001");
  const wileyCands = wileyCandidates("10.1002/aenm.202300001", wileyWebVpn);
  assert.deepEqual(wileyCands, [
    "https://onlinelibrary.wiley.com/doi/pdfdirect/10.1002/aenm.202300001?download=true",
  ]);

  assert.deepEqual(wileyCandidates("10.1002/adma.1", encode("https://advanced.onlinelibrary.wiley.com/doi/10.1002/adma.1")), [
    "https://advanced.onlinelibrary.wiley.com/doi/pdfdirect/10.1002/adma.1?download=true",
  ]);

  // Non-matching publisher returns empty array
  assert.deepEqual(wileyCandidates("10.1021/cm504257m", encode("https://pubs.acs.org/doi/10.1021/cm504257m")), []);
  assert.deepEqual(ieeeCandidates(encode("https://pubs.acs.org/doi/10.1021/cm504257m")), []);
});

test("siExtension handles filename*=, bare '%', and missing extensions safely", () => {
  // RFC 5987 filename*=
  assert.equal(
    siExtension("attachment; filename*=UTF-8''Supporting%20Table%201.xlsx", "application/octet-stream", "https://example.org/dl"),
    ".xlsx"
  );
  // Bare '%' must not throw URIError
  assert.equal(
    siExtension("attachment; filename*=UTF-8''100%_yield_data.pdf", "", "https://example.org/dl"),
    ".pdf"
  );
  assert.equal(
    siExtension("", "", "https://example.org/files/95%purity_si.docx"),
    ".docx"
  );
  // Missing extension falls back to Content-Type, then /pdf/, then .bin
  assert.equal(
    siExtension("attachment; filename=supplement", "application/zip; charset=binary", "https://example.org/dl"),
    ".zip"
  );
  assert.equal(
    siExtension("", "application/pdf", "https://example.org/download?id=1"),
    ".pdf"
  );
  assert.equal(
    siExtension("", "", "https://example.org/pdf/12345"),
    ".pdf"
  );
  assert.equal(
    siExtension("", "", "https://example.org/download?id=1"),
    ".bin"
  );
});

test("filterSiLinks collects all 5 publisher SI links (including WebVPN-encoded) and ignores main PDFs", () => {
  const here = encode("https://example.org/article/10.1002/aenm.202300001");
  const links = [
    ...REVIEW_S5_SI_URLS.map((u) => ({ href: encode(u), text: "Download" })),
    { href: encode("https://www.mdpi.com/2079-4991/13/1/100/s1"), text: "Supplementary Materials" },
    { href: encode("https://pubs.rsc.org/en/content/article-pdf/2023/ee/c1ee01131f"), text: "Article PDF" },
    { href: here + "#top", text: "Supporting Information" },
  ];
  const found = filterSiLinks(links, here);
  assert.equal(found.length, 6);
});

test("purchaseOnlyText distinguishes paywall pages from entitled institutional pages", () => {
  assert.equal(purchaseOnlyText("Purchase this article for $39.95 or rent from DeepDyve."), true);
  assert.equal(
    purchaseOnlyText("Access provided by Example University. You have full access. Buy this article print copy."),
    false
  );
  assert.equal(purchaseOnlyText("Abstract: Lithium-ion battery cathode regeneration."), false);
});

test("Sage's site for China: the PDF address is built for this paper, not for a recommended one", () => {
  const entry = (id, doi) => `\\"articleId\\":\\"${id}\\",\\"doi\\":\\"${doi}\\"`;
  const html = `${entry("A".repeat(32), "10.1177/OTHER")} ${entry("B".repeat(32), "10.1177/0734242X1")}`;
  const read = (hostname) => JSON.parse(new Function("location", "document", `return ${sageChinaIdsExpr()}`)({ hostname }, { documentElement: { outerHTML: html } }));
  assert.deepEqual(read("example.org"), []);
  const ids = read("sage.cnpereading.com");
  assert.equal(ids.length, 2);
  assert.deepEqual(sageChinaCandidates("10.1177/0734242x1", ids), [`https://sage.cnpereading.com/website/journal/download?articleId=${"B".repeat(32)}`]);
  assert.deepEqual(sageChinaCandidates("10.1177/missing", ids), []);
});
