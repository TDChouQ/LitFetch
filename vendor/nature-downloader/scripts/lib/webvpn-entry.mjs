// Thin bridge inside vendor/nature-downloader so all entry URL rewrites share
// LitFetch's single WebVPN implementation at <LitFetch>/lib/webvpn.mjs.
export { transformEntryUrl, isWebVpnUrl, isSchoolLoginUrl, decode as decodeWebVpnUrl } from "../../../../lib/webvpn.mjs";
