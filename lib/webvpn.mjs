import crypto from "node:crypto";

// Placeholder: every user sets their own school with `litfetch school <WebVPN URL>`.
export const DEFAULT_WEBVPN_BASE = "https://webvpn.example.edu";
export const DEFAULT_WEBVPN_KEY = "wrdvpnisthebest!";
export const DEFAULT_WEBVPN_IV = "wrdvpnisthebest!";

const DEFAULT_PORTS = Object.freeze({
  http: "80",
  https: "443",
});

function normalizeBase(base = DEFAULT_WEBVPN_BASE) {
  return String(base || DEFAULT_WEBVPN_BASE).trim().replace(/\/+$/, "");
}

function keyIvBuffers(key = DEFAULT_WEBVPN_KEY, iv = DEFAULT_WEBVPN_IV) {
  const keyBuf = Buffer.from(String(key ?? DEFAULT_WEBVPN_KEY), "utf8");
  const ivBuf = Buffer.from(String(iv ?? DEFAULT_WEBVPN_IV), "utf8");
  if (keyBuf.length !== 16) {
    throw new Error(`WebVPN AES-128 key must be 16 bytes, got ${keyBuf.length}`);
  }
  if (ivBuf.length !== 16) {
    throw new Error(`WebVPN AES-128 IV must be 16 bytes, got ${ivBuf.length}`);
  }
  return { keyBuf, ivBuf };
}

function envWebVpnBase(explicitBase) {
  return normalizeBase(explicitBase || process.env.LITFETCH_WEBVPN_BASE || DEFAULT_WEBVPN_BASE);
}

function envWebVpnKey(explicitKey) {
  return explicitKey ?? process.env.LITFETCH_WEBVPN_KEY ?? DEFAULT_WEBVPN_KEY;
}

function envWebVpnIv(explicitIv) {
  return explicitIv ?? process.env.LITFETCH_WEBVPN_IV ?? DEFAULT_WEBVPN_IV;
}

export function isWebVpnUrl(rawUrl, base) {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    const b = new URL(envWebVpnBase(base));
    return u.hostname.toLowerCase() === b.hostname.toLowerCase();
  } catch {
    return false;
  }
}

/** Has the user set a school WebVPN address, or is this still the placeholder? */
export function isWebVpnConfigured(base) {
  try {
    return new URL(base).hostname.toLowerCase() !== new URL(DEFAULT_WEBVPN_BASE).hostname;
  } catch {
    return false;
  }
}

/** Make this process rewrite and decode URLs with the user's own WebVPN settings. */
export function useWebVpnSettings(webvpn = {}) {
  process.env.LITFETCH_WEBVPN_BASE = webvpn.base || DEFAULT_WEBVPN_BASE;
  process.env.LITFETCH_WEBVPN_KEY = webvpn.key || DEFAULT_WEBVPN_KEY;
  process.env.LITFETCH_WEBVPN_IV = webvpn.iv || DEFAULT_WEBVPN_IV;
}

/** Hosts of the school's own sign-in pages: settings `webvpn.login_hosts`, or LITFETCH_LOGIN_HOSTS. */
function loginHostSet(explicit) {
  const list = Array.isArray(explicit) ? explicit : String(process.env.LITFETCH_LOGIN_HOSTS || "").split(",");
  return new Set(list.map((h) => String(h).trim().toLowerCase()).filter(Boolean));
}

export function isSchoolLoginUrl(rawUrl, options = {}) {
  if (!rawUrl) return false;
  const loginHosts = loginHostSet(options.loginHosts);
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    const pathname = u.pathname.toLowerCase();
    const vpnHost = new URL(envWebVpnBase(options.base)).hostname.toLowerCase();
    if (loginHosts.has(host)) return true;
    if (host === vpnHost) {
      if (pathname === "/login" || pathname.startsWith("/login/")) return true;
      // CAS pages reached *through* WebVPN have an encrypted host, e.g.
      // /https/77726476.../cas/login -> https://login.example.edu/cas/login
      try {
        const inner = new URL(decode(rawUrl, options));
        if (loginHosts.has(inner.hostname.toLowerCase())) return true;
        if (/\/cas\/login|\/authserver\/login/i.test(inner.pathname)) return true;
      } catch {
        // Not an encoded resource path (e.g. the portal root); not a login page.
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Encode an external URL into a wengine WebVPN URL using AES-128-CFB.
 * Format: <base>/<scheme>[-<port>]/<hex(iv)><hex(AES-128-CFB(host))><path?query#hash>
 * Already-rewritten WebVPN URLs are returned unchanged.
 */
export function encode(rawUrl, options = {}) {
  const base = envWebVpnBase(options.base);
  const { keyBuf, ivBuf } = keyIvBuffers(envWebVpnKey(options.key), envWebVpnIv(options.iv));
  const parsed = new URL(rawUrl);

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return rawUrl;
  }
  if (isWebVpnUrl(parsed.href, base)) {
    return rawUrl;
  }

  const scheme = parsed.protocol.slice(0, -1).toLowerCase();
  const port = parsed.port && parsed.port !== DEFAULT_PORTS[scheme] ? `-${parsed.port}` : "";
  const host = parsed.hostname;
  const cipher = crypto.createCipheriv("aes-128-cfb", keyBuf, ivBuf);
  const encrypted = Buffer.concat([cipher.update(host, "utf8"), cipher.final()]);
  const hostHex = ivBuf.toString("hex") + encrypted.toString("hex");

  return `${base}/${scheme}${port}/${hostHex}${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/**
 * Decode a wengine WebVPN URL back into its original external URL.
 */
export function decode(webvpnUrl, options = {}) {
  const base = envWebVpnBase(options.base);
  const { keyBuf } = keyIvBuffers(envWebVpnKey(options.key), envWebVpnIv(options.iv));
  const parsed = new URL(webvpnUrl);

  if (!isWebVpnUrl(parsed.href, base)) {
    throw new Error(`Not a WebVPN URL for base ${base}: ${webvpnUrl}`);
  }

  const match = parsed.pathname.match(/^\/([a-zA-Z][a-zA-Z0-9+.-]*?)(?:-(\d+))?\/([0-9a-fA-F]+)(\/.*)?$/);
  if (!match) {
    throw new Error(`Unrecognized WebVPN URL path format: ${parsed.pathname}`);
  }

  const [, scheme, port, hexBlob, rest = ""] = match;
  if (hexBlob.length < 34 || hexBlob.length % 2 !== 0) {
    throw new Error(`Invalid WebVPN encoded host length: ${hexBlob.length}`);
  }

  const ivHex = hexBlob.slice(0, 32);
  const cipherHex = hexBlob.slice(32);
  const ivBuf = Buffer.from(ivHex, "hex");
  const cipherBuf = Buffer.from(cipherHex, "hex");

  const decipher = crypto.createDecipheriv("aes-128-cfb", keyBuf, ivBuf);
  const host = Buffer.concat([decipher.update(cipherBuf), decipher.final()]).toString("utf8");
  const portPart = port ? `:${port}` : "";

  return `${scheme.toLowerCase()}://${host}${portPart}${rest}${parsed.search}${parsed.hash}`;
}

/**
 * Rewrite an external entry URL according to LitFetch access mode.
 * Reads LITFETCH_ACCESS_MODE, LITFETCH_WEBVPN_BASE, LITFETCH_WEBVPN_KEY, LITFETCH_WEBVPN_IV.
 */
export function transformEntryUrl(rawUrl, env = process.env) {
  if (!rawUrl || typeof rawUrl !== "string") return rawUrl;
  const mode = String(env.LITFETCH_ACCESS_MODE || "direct").trim().toLowerCase();
  if (mode !== "webvpn") return rawUrl;

  const base = normalizeBase(env.LITFETCH_WEBVPN_BASE || DEFAULT_WEBVPN_BASE);
  if (isWebVpnUrl(rawUrl, base)) return rawUrl;

  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return rawUrl;
  } catch {
    return rawUrl;
  }

  return encode(rawUrl, {
    base,
    key: env.LITFETCH_WEBVPN_KEY || DEFAULT_WEBVPN_KEY,
    iv: env.LITFETCH_WEBVPN_IV || DEFAULT_WEBVPN_IV,
  });
}
