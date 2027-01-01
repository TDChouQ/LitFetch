// Is this computer on the school's own network? Publishers recognise a subscribing school by its network,
// so there papers open without WebVPN and without any login. Springer's home page names the school it sees.
import { fetchKeepingCookies, readAccess } from "../vendor/nature-downloader/scripts/lib/publisher-direct.mjs";

export async function onSchoolNetwork(settings = {}, { fetchImpl = fetch } = {}) {
  const names = (settings.school_names || []).filter((n) => String(n || "").trim());
  if (!names.length || settings.use_school_network === false) return false;
  try {
    const { response } = await fetchKeepingCookies("https://link.springer.com/", "springer.com", { fetchImpl, timeoutMs: 12000 });
    return response.ok && readAccess(await response.text(), names).school;
  } catch {
    return false;
  }
}
