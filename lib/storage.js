export const DEFAULT_SETTINGS = {
  updateOnStartup: true,
  globalIntervalMinutes: 0,
  rootFolderName: "RSS",
  rootFolderId: "",
  deleteBookmarksOnUnsubscribe: false,
  mode: "BOOKMARKS",
  exportRoot: ""
};

export const newFeed = (url, title = "") => ({
  url,
  title,
  enabled: true,
  notify: true,
  intervalMinutes: 0,
  retentionDays: 30,
  bookmarkFolderId: "",
  lastFetch: 0,
  lastEtag: "",
  lastModified: "",
  lastError: "",
  seen: {}
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizeFeedsMap(rawFeeds) {
  if (!isPlainObject(rawFeeds)) return {};
  const clean = {};
  for (const [id, entry] of Object.entries(rawFeeds)) {
    if (isPlainObject(entry)) {
      clean[id] = entry;
    }
  }
  return clean;
}

export async function getState() {
  const data = (await chrome.storage.local.get(["settings", "feeds"])) || {};
  const rawSettings = isPlainObject(data.settings) ? data.settings : {};
  return {
    settings: { ...DEFAULT_SETTINGS, ...rawSettings },
    feeds: sanitizeFeedsMap(data.feeds)
  };
}

export async function setState(state) {
  await chrome.storage.local.set(state);
}

export async function getSettings() {
  const { settings } = await getState();
  return settings;
}

const _queues = {};

/**
 * One writer at a time per storage key. The browser's lock covers all extension pages and the service worker;
 * the queue is only for runtimes without it (tests).
 */
function withLock(name, fn) {
  const locks = globalThis.navigator?.locks;
  if (locks) return locks.request(`rss-bookstore-${name}`, () => fn());
  const run = (_queues[name] ?? Promise.resolve()).then(() => fn());
  _queues[name] = run.catch(() => {});
  return run;
}

const withSettingsLock = (fn) => withLock("settings", fn);
const withFeedLock = (fn) => withLock("feeds", fn);

export async function updateSettings(patch) {
  if (!isPlainObject(patch)) return;
  return withSettingsLock(async () => {
    const { settings } = await getState();
    await chrome.storage.local.set({ settings: { ...settings, ...patch } });
  });
}

export async function upsertFeed(feedId, patch) {
  return withFeedLock(async () => {
    const { feeds } = await getState();
    const safePatch = isPlainObject(patch) ? patch : {};
    feeds[feedId] = { ...(feeds[feedId] || {}), ...safePatch, id: feedId };
    await chrome.storage.local.set({ feeds });
  });
}

export async function patchExistingFeed(feedId, patch) {
  return withFeedLock(async () => {
    if (typeof feedId !== "string" || !feedId || !isPlainObject(patch)) return false;
    const { feeds } = await getState();
    if (!Object.hasOwn(feeds, feedId) || !isPlainObject(feeds[feedId])) return false;
    feeds[feedId] = { ...feeds[feedId], ...patch, id: feedId };
    await chrome.storage.local.set({ feeds });
    return true;
  });
}

/** Returns the feed as it was last stored, so the caller can clean up its folder. */
export async function removeFeed(feedId) {
  return withFeedLock(async () => {
    const { feeds } = await getState();
    const removed = Object.hasOwn(feeds, feedId) ? feeds[feedId] : null;
    delete feeds[feedId];
    await chrome.storage.local.set({ feeds });
    return removed;
  });
}

export async function getAllFeeds() {
  const { feeds } = await getState();
  // By name: the browser hands them over in the random order of their ids
  const name = (feed) => String(feed.title || feed.url || "");
  return Object.values(feeds).sort((a, b) => name(a).localeCompare(name(b)));
}

export async function getEnabledFeeds() {
  const feeds = await getAllFeeds();
  return feeds.filter((f) => Boolean(f?.enabled));
}
