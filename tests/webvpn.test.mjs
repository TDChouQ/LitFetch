import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_WEBVPN_BASE,
  DEFAULT_WEBVPN_IV,
  encode,
  decode,
  transformEntryUrl,
  isSchoolLoginUrl,
  isWebVpnConfigured,
} from "../lib/webvpn.mjs";
import { applySchoolUrl, defaultSettings } from "../lib/core.mjs";
import { classifyWall, STATUS } from "../vendor/nature-downloader/scripts/lib/status-codes.mjs";

const EXPECTED_IV_HEX = Buffer.from(DEFAULT_WEBVPN_IV, "utf8").toString("hex");

test("WebVPN IV hex equals hex('wrdvpnisthebest!')", () => {
  assert.equal(EXPECTED_IV_HEX, "77726476706e69737468656265737421");
});

test("WebVPN encode/decode roundtrip for standard HTTPS URL", () => {
  const original = "https://doi.org/10.1038/s41467-023-40000-0";
  const encoded = encode(original);
  assert.ok(encoded.startsWith(`${DEFAULT_WEBVPN_BASE}/https/${EXPECTED_IV_HEX}`));
  assert.equal(decode(encoded), original);
});

test("WebVPN encode/decode roundtrip with custom port, query, and hash", () => {
  const original = "https://example.org:8443/article/pdf?id=123&lang=en#sec2";
  const encoded = encode(original);
  assert.ok(encoded.startsWith(`${DEFAULT_WEBVPN_BASE}/https-8443/${EXPECTED_IV_HEX}`));
  assert.equal(decode(encoded), original);

  const httpPort = "http://internal.example.org:8080/search?q=lithium";
  const encodedHttp = encode(httpPort);
  assert.ok(encodedHttp.startsWith(`${DEFAULT_WEBVPN_BASE}/http-8080/${EXPECTED_IV_HEX}`));
  assert.equal(decode(encodedHttp), httpPort);
});

test("WebVPN encode strips default ports and skips already-rewritten URLs", () => {
  const urlDefault = "https://example.org:443/paper.pdf";
  const encoded = encode(urlDefault);
  assert.ok(encoded.startsWith(`${DEFAULT_WEBVPN_BASE}/https/${EXPECTED_IV_HEX}`));
  assert.equal(encode(encoded), encoded);
});

test("transformEntryUrl respects LITFETCH_ACCESS_MODE", () => {
  const target = "https://doi.org/10.1038/s41467-023-40000-0";
  assert.equal(transformEntryUrl(target, { LITFETCH_ACCESS_MODE: "direct" }), target);
  const rewritten = transformEntryUrl(target, { LITFETCH_ACCESS_MODE: "webvpn" });
  assert.ok(rewritten.startsWith(`${DEFAULT_WEBVPN_BASE}/https/${EXPECTED_IV_HEX}`));
  assert.equal(transformEntryUrl(rewritten, { LITFETCH_ACCESS_MODE: "webvpn" }), rewritten);
});

test("classifyWall recognizes the school's WebVPN and sign-in hosts", (t) => {
  t.after(() => { delete process.env.LITFETCH_LOGIN_HOSTS; });
  process.env.LITFETCH_LOGIN_HOSTS = "login.example.edu, org.example.edu";
  const loginUrls = [
    "https://webvpn.example.edu/login",
    "https://webvpn.example.edu/login?cas_login=true",
    "https://login.example.edu/cas/login?service=https://webvpn.example.edu/login",
    "https://org.example.edu/openplatform/login.html",
  ];
  for (const u of loginUrls) {
    assert.equal(isSchoolLoginUrl(u), true, `isSchoolLoginUrl should match ${u}`);
    const wall = classifyWall(u, "Login");
    assert.equal(wall?.status, STATUS.CARSI_WAITING_USER);
    assert.match(wall?.reason || "", /WebVPN 未登录或登录已过期/);
  }
  assert.equal(isSchoolLoginUrl("https://webvpn.example.edu/"), false);
  assert.equal(isSchoolLoginUrl("https://org.example.edu/x", { loginHosts: [] }), false);
});

test("a CAS page reached through WebVPN counts as a login page without configured hosts", () => {
  const page = "https://webvpn.example.edu/https/77726476706e69737468656265737421fcf84695297e6d487f0599a09d1b263159/cas/login";
  assert.equal(decode(page), "https://login.example.edu/cas/login");
  assert.equal(encode("https://login.example.edu/cas/login"), page);
  assert.equal(isSchoolLoginUrl(page + "?service=x", { loginHosts: [] }), true);
  assert.equal(isSchoolLoginUrl(encode("https://doi.org/10.1021/cm504257m")), false);
});

test("litfetch school <url> switches to that WebVPN and keeps other settings", () => {
  const next = applySchoolUrl({ ...defaultSettings(), pace_seconds: 9 }, "webvpn.some-school.edu/login?x=1");
  assert.equal(next.access_mode, "webvpn");
  assert.equal(next.webvpn.base, "https://webvpn.some-school.edu");
  assert.equal(next.webvpn.login_url, "https://webvpn.some-school.edu/login");
  assert.equal(next.pace_seconds, 9);
  assert.equal(isWebVpnConfigured(next.webvpn.base), true);
  assert.equal(isWebVpnConfigured(defaultSettings().webvpn.base), false);
  assert.throws(() => applySchoolUrl(defaultSettings(), ""), /WebVPN/);
  assert.throws(() => applySchoolUrl(defaultSettings(), "https://webvpn.example.edu"), /真实/);
});
