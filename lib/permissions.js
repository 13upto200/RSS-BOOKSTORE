export function getFeedHostPattern(feedUrl) {
  let parsed;
  try {
    parsed = new URL(String(feedUrl || "").trim());
  } catch {
    return "";
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "";
  }
  if (!parsed.hostname) {
    return "";
  }

  return `${parsed.protocol}//${parsed.hostname.toLowerCase()}/*`;
}

export async function hasFeedHostPermission(feedUrl) {
  const origin = getFeedHostPattern(feedUrl);
  if (!origin || !globalThis.chrome?.permissions?.contains) {
    return false;
  }

  return chrome.permissions.contains({ origins: [origin] });
}

/** One question of the browser for all feeds. Call it directly in the click, before any await. */
export async function requestFeedHostPermissions(feedUrls) {
  const origins = [...new Set(feedUrls.map(getFeedHostPattern).filter(Boolean))];
  if (!origins.length || !globalThis.chrome?.permissions?.request) return false;
  return chrome.permissions.request({ origins });
}
