import { DEFAULT_SETTINGS, getState, patchExistingFeed, getEnabledFeeds, updateSettings } from "./lib/storage.js";
import { fetchFeedAndParse } from "./lib/rss.js";
import { ensureFeedFolder, addItemsToBookmarks, pruneOldBookmarks } from "./lib/bookmarks.js";
import { createNativeClient } from "./lib/native.js";
import { getFeedHostPattern, hasFeedHostPermission } from "./lib/permissions.js";
import { normalizeHttpUrl } from "./lib/url_safety.js";
import { collectFeedLinksFromDocument, probeCommonFeedPaths } from "./lib/discovery.js";
import { t } from "./lib/i18n.js";
import {
  buildSeenPatch,
  DEFAULT_EXPORT_FOLDER_NAME,
  findNativePathForBookmark,
  getExportRoot,
  mergeNativePathByBookmarkId,
  normalizeSyncMode,
  removeNativePathForBookmark,
  selectFreshFeedItems,
  toNativeExportItems,
  usesBookmarks,
  usesNativeFolder
} from "./lib/sync.js";

const ALARM_NAME = "rss-book-tick";
const DEFAULT_NATIVE_WATCH_INTERVAL_MS = 1000;

let nativeFolderWatcher = null;

// Deliveries, clean-up and folder events touch the same bookmarks: one job at a time. Otherwise the folder
// watcher reports a file the extension has just written before its bookmark is known, and creates a second one.
let queue = Promise.resolve();
function inOrder(job) {
  const run = queue.then(job);
  queue = run.catch(() => {});
  return run;
}

const report = (what) => (err) => console.warn(`[RSS-BOOKSTORE] ${what}:`, err?.message || err);

// --- Lifecycle ---

chrome.runtime.onInstalled.addListener(async () => {
  const { settings } = await chrome.storage.local.get(["settings"]);
  if (!settings) await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS } });
  await ensureAlarm();
  await ensureNativeFolderWatch().catch(report("Folder watch"));
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureAlarm();
  const { settings } = await getState();
  if (settings.updateOnStartup) await runUpdateCycle("startup");
  else await ensureNativeFolderWatch().catch(report("Folder watch"));
});

// --- Alarms ---

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NAME) await runUpdateCycle("alarm");
});

// A feed's own interval changes the alarm as well
chrome.storage.onChanged?.addListener((changes, area) => {
  const plan = (feeds) => Object.values(feeds || {}).map((f) => `${f?.enabled} ${f?.intervalMinutes}`).sort().join();
  if (area !== "local" || !changes.feeds) return;
  if (plan(changes.feeds.oldValue) !== plan(changes.feeds.newValue)) ensureAlarm().catch(report("Alarm"));
});

// Access granted, wherever the user clicked: fetch the feeds that were waiting for it
chrome.permissions?.onAdded?.addListener(() => runUpdateCycle("access"));

chrome.bookmarks.onRemoved.addListener((bookmarkId, removeInfo) => {
  inOrder(() => handleBookmarkRemoved(bookmarkId, removeInfo)).catch(report("Bookmark removal"));
});

const minutes = (value) => (Number(value) > 0 ? Math.max(1, Number(value)) : 0);

/** Minutes between two alarms: the shortest interval in use, 0 = no alarm. */
export function alarmMinutes(settings, feeds) {
  const all = [settings.globalIntervalMinutes, ...feeds.map((f) => f.intervalMinutes)].map(minutes).filter(Boolean);
  return all.length ? Math.min(...all) : 0;
}

async function ensureAlarm() {
  const { settings } = await getState();
  const interval = alarmMinutes(settings, await getEnabledFeeds());
  const existing = await chrome.alarms.get(ALARM_NAME);
  if ((Number(existing?.periodInMinutes) || 0) === interval) return;
  if (existing) await chrome.alarms.clear(ALARM_NAME);
  if (interval) await chrome.alarms.create(ALARM_NAME, { periodInMinutes: interval });
}

// --- Update Cycle ---

/** Is it this feed's turn? `reason`: manual, startup, alarm, access. */
export function isDue(feed, reason, settings, now = Date.now()) {
  if (reason === "access") return !feed.lastFetch || Boolean(feed.lastError);
  if (reason !== "alarm") return true;
  const interval = minutes(feed.intervalMinutes) || minutes(settings.globalIntervalMinutes);
  // The alarm may ring a few seconds early
  return interval > 0 && now - (feed.lastFetch || 0) >= interval * 60_000 - 10_000;
}

async function runUpdateCycle(reason) {
  await ensureNativeFolderWatch().catch(report("Folder watch"));
  const { settings } = await getState();
  for (const feed of await getEnabledFeeds()) {
    if (!isDue(feed, reason, settings)) continue;
    try {
      await updateOneFeed(feed.id);
    } catch (err) {
      report(`Feed ${feed.url}`)(err);
      await patchExistingFeed(feed.id, { lastFetch: Date.now(), lastError: t("errUpdate") });
    }
  }
  if (!usesBookmarks(settings.mode)) return;
  for (const feed of await getEnabledFeeds()) {
    await inOrder(() => pruneOldBookmarks(feed)).catch(report("Clean-up"));
  }
}

async function updateOneFeed(feedId) {
  const { feeds } = await getState();
  const feed = feeds[feedId];
  if (!feed?.enabled) return;

  const fail = (lastError) => patchExistingFeed(feedId, { lastFetch: Date.now(), lastError });
  if (!getFeedHostPattern(feed.url)) return fail(t("errAddress"));
  if (!(await hasFeedHostPermission(feed.url))) return fail(t("errNoAccess"));

  const parsed = await fetchFeedAndParse(feed.url, { etag: feed.lastEtag, lastModified: feed.lastModified });
  if (!parsed) return fail(t("errUnreachable"));
  await inOrder(() => deliver(feedId, parsed));
}

async function deliver(feedId, parsed) {
  // Read again: the user may have unsubscribed or changed the settings during the download
  const { settings, feeds } = await getState();
  const feed = feeds[feedId];
  if (!feed?.enabled) return;

  const mode = normalizeSyncMode(settings.mode);
  const freshItems = selectFreshFeedItems(feed, parsed.items);
  const more = selectFreshFeedItems(feed, parsed.items, Infinity).length > freshItems.length;
  const patch = {
    lastFetch: Date.now(),
    lastError: "",
    // Entries left over for next time: without these two the server sends the whole feed again
    lastEtag: more ? "" : parsed.etag || feed.lastEtag,
    lastModified: more ? "" : parsed.lastModified || feed.lastModified,
    title: feed.title || parsed.title
  };
  if (freshItems.length === 0) return patchExistingFeed(feedId, patch);

  const feedForOutput = { ...feed, title: patch.title || feed.url };
  if (usesBookmarks(mode)) {
    patch.bookmarkFolderId = await ensureFeedFolder(feedForOutput, feed.bookmarkFolderId);
    // Store the folder right away: whoever unsubscribes from now on knows it. If the feed is already gone, nobody does.
    if (!(await patchExistingFeed(feedId, { bookmarkFolderId: patch.bookmarkFolderId }))) {
      await chrome.bookmarks.remove(patch.bookmarkFolderId).catch(() => {}); // refuses folders with content
      return;
    }
  }

  let paths = [];
  if (usesNativeFolder(mode)) {
    try {
      paths = await exportToFolder(settings, toNativeExportItems(feedForOutput, freshItems, settings));
    } catch (err) {
      patch.lastError = nativeErrorText(err);
      if (!usesBookmarks(mode)) return patchExistingFeed(feedId, { lastFetch: Date.now(), lastError: patch.lastError });
    }
  }

  let delivered = freshItems;
  if (usesBookmarks(mode)) {
    const bookmarks = await addItemsToBookmarks(patch.bookmarkFolderId, freshItems);
    if (!paths.length) delivered = freshItems.slice(0, bookmarks.length);
    if (bookmarks.length < freshItems.length) patch.lastError = t("errBookmarks");
    if (paths.length) {
      patch.nativePathByBookmarkId = mergeNativePathByBookmarkId(feed.nativePathByBookmarkId, bookmarks, paths);
    }
  }
  await patchExistingFeed(feedId, { ...patch, seen: buildSeenPatch(feed, delivered, Date.now(), parsed.items) });
  if (delivered.length && feed.notify) {
    await notify(feedForOutput.title, delivered).catch(report("Notification"));
  }
}

async function withHost(settings, job) {
  const client = createNativeClient(settings.nativeHostName);
  try {
    return await job(client);
  } finally {
    client.disconnect();
  }
}

async function exportToFolder(settings, items) {
  const exportRoot = await resolveNativeExportRoot(settings);
  const { created } = await withHost(settings, (host) =>
    host.exportItems(exportRoot, items, { timeoutMs: settings.nativeTimeoutMs }));
  return Array.isArray(created) ? created : [];
}

function nativeErrorText(err) {
  report("Native host")(err);
  const message = String(err?.message);
  if (/host not found/i.test(message)) return t("errHostMissing");
  if (/forbidden/i.test(message)) return t("errHostForbidden");
  return t("errHostFailed");
}

export async function handleBookmarkRemoved(bookmarkId, _removeInfo = {}) {
  const { settings, feeds } = await getState();
  const mode = normalizeSyncMode(settings?.mode);
  if (!(usesBookmarks(mode) && usesNativeFolder(mode))) {
    return { ok: true, skipped: "mode" };
  }

  const match = findNativePathForBookmark(feeds, bookmarkId);
  if (!match) {
    return { ok: true, skipped: "mapping" };
  }

  let exportRoot = "";
  try {
    exportRoot = await resolveNativeExportRoot(settings);
  } catch {
    return { ok: true, skipped: "exportRoot" };
  }

  const client = createNativeClient(settings.nativeHostName);
  try {
    const response = await client.deletePaths([match.path], {
      baseDir: exportRoot,
      timeoutMs: settings.nativeTimeoutMs
    });
    const feed = feeds?.[match.feedId] || {};
    await patchExistingFeed(match.feedId, {
      nativePathByBookmarkId: removeNativePathForBookmark(feed.nativePathByBookmarkId, bookmarkId)
    });
    return response;
  } finally {
    client.disconnect();
  }
}

export async function ensureNativeFolderWatch() {
  const { settings } = await getState();
  const mode = normalizeSyncMode(settings?.mode);
  let exportRoot = getExportRoot(settings);
  const hostName = settings?.nativeHostName;

  if (!(usesBookmarks(mode) && usesNativeFolder(mode))) {
    stopNativeFolderWatch();
    return { ok: true, watching: false, skipped: "mode" };
  }
  if (!exportRoot) {
    try {
      exportRoot = await resolveNativeExportRoot(settings);
    } catch (err) {
      stopNativeFolderWatch();
      throw err;
    }
  }
  if (
    nativeFolderWatcher?.exportRoot === exportRoot &&
    nativeFolderWatcher?.hostName === hostName
  ) {
    return { ok: true, watching: true, reused: true };
  }

  stopNativeFolderWatch();

  const client = createNativeClient(hostName, {
    // Helper gone: forget the watcher, so that the next update starts a new one
    onDisconnect() {
      if (nativeFolderWatcher?.client === client) nativeFolderWatcher = null;
    }
  });
  nativeFolderWatcher = { client, exportRoot, hostName };
  client.onEvent((event) => {
    inOrder(() => handleNativeFolderEvent(event)).catch(report("Folder event"));
  });

  try {
    const response = await client.watchFolder(exportRoot, {
      intervalMs: getNativeWatchInterval(settings),
      timeoutMs: settings?.nativeTimeoutMs
    });
    return { ...response, watching: true };
  } catch (err) {
    if (nativeFolderWatcher?.client === client) {
      stopNativeFolderWatch();
    }
    throw err;
  }
}

export function stopNativeFolderWatch() {
  if (!nativeFolderWatcher) return;
  const watcher = nativeFolderWatcher;
  nativeFolderWatcher = null;
  try {
    watcher.client.disconnect();
  } catch {
    // Port may already be closed.
  }
}

export async function handleNativeFolderEvent(event) {
  if (event?.event !== "folder_changed") {
    return { ok: true, skipped: "event" };
  }

  const changes = event.changes || {};
  const results = {
    added: [],
    modified: [],
    removed: []
  };

  for (const entry of asArray(changes.added)) {
    results.added.push(await mirrorNativeEntryToBookmark(entry));
  }
  for (const entry of asArray(changes.modified)) {
    results.modified.push(await mirrorNativeEntryToBookmark(entry));
  }
  for (const entry of asArray(changes.removed)) {
    results.removed.push(await removeBookmarkForNativeEntry(entry));
  }

  return { ok: true, results };
}

async function notify(feedTitle, items) {
  await chrome.notifications.create({
    type: "basic",
    iconUrl: "icons/128.png",
    title: t("notifyTitle", [feedTitle, String(items.length)]),
    message: items.slice(0, 3).map((item) => `\u2022 ${item.title || item.link}`).join("\n")
  });
}

// --- Message handling (from popup/options) ---

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === "updateAll") {
    runUpdateCycle("manual")
      .then(() => sendResponse({ ok: true }))
      .catch((err) => {
        report("Update")(err);
        sendResponse({ ok: false, error: t("errUpdate") });
      });
    return true;
  }
  if (msg.action === "updateFeed") {
    updateOneFeed(msg.feedId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => {
        report("Update")(err);
        sendResponse({ ok: false, error: t("errUpdate") });
      });
    return true;
  }
  if (msg.action === "restartNativeWatch") {
    ensureAlarm()
      .then(() => ensureNativeFolderWatch())
      .then(async (response) => {
        const { settings } = await getState();
        if (!response.watching && usesNativeFolder(settings.mode)) await withHost(settings, (host) => host.ping());
        return response;
      })
      .then((response) => sendResponse({ ok: true, watch: response }))
      .catch((err) => sendResponse({ ok: false, error: nativeErrorText(err) }));
    return true;
  }
  if (msg.action === "resolveDefaultExportRoot") {
    getState()
      .then(({ settings }) => resolveNativeExportRoot({ ...settings, exportRoot: "" }, { persist: false }))
      .then((exportRoot) => sendResponse({ ok: true, exportRoot }))
      .catch((err) => sendResponse({ ok: false, error: nativeErrorText(err) }));
    return true;
  }
  if (msg.action === "discoverFeeds") {
    discoverFeedsOnTab(msg.tabId)
      .then((feeds) => sendResponse({ ok: true, feeds }))
      .catch((err) => {
        report("Feed search")(err);
        sendResponse({ ok: false, error: t("errPage"), feeds: [] });
      });
    return true;
  }
});

async function discoverFeedsOnTab(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: collectFeedLinksFromDocument
  });

  const scriptResult = results?.[0]?.result || { feeds: [], pageUrl: "" };
  const feeds = Array.isArray(scriptResult.feeds) ? [...scriptResult.feeds] : [];

  for (const feed of await probeCommonFeedPaths(scriptResult.pageUrl, feeds)) {
    feeds.push(feed);
  }

  return feeds;
}

async function resolveNativeExportRoot(settings = {}, options = {}) {
  const configured = getExportRoot(settings);
  if (configured) return configured;

  const client = createNativeClient(settings.nativeHostName);
  try {
    const response = await client.getDefaultExportRoot({
      folderName: settings.defaultExportFolderName || DEFAULT_EXPORT_FOLDER_NAME,
      create: true,
      timeoutMs: settings.nativeTimeoutMs
    });
    const exportRoot = getExportRoot({ exportRoot: response.exportRoot });
    if (!exportRoot) {
      throw new Error("Native host returned no default export path.");
    }
    if (options.persist !== false) {
      await updateSettings({ exportRoot });
    }
    return exportRoot;
  } finally {
    client.disconnect();
  }
}

async function mirrorNativeEntryToBookmark(entry) {
  const href = getNativeEntryHref(entry);
  const path = getNativeEntryPath(entry);
  if (!href || !path) {
    return { ok: true, skipped: "entry" };
  }

  const { settings, feeds } = await getState();
  const mode = normalizeSyncMode(settings?.mode);
  if (!(usesBookmarks(mode) && usesNativeFolder(mode))) {
    return { ok: true, skipped: "mode" };
  }

  const existing = findBookmarkMappingForNativeEntry(feeds, entry);
  const feedId = existing?.feedId || findFeedIdForNativeEntry(feeds, entry, settings);
  if (!feedId) {
    return { ok: true, skipped: "feed" };
  }

  const feed = feeds?.[feedId] || {};
  const title = getNativeEntryTitle(entry);
  let bookmarkId = existing?.bookmarkId || "";
  let folderId = feed.bookmarkFolderId || "";

  if (bookmarkId) {
    try {
      const [bookmark] = await chrome.bookmarks.get(bookmarkId);
      // Usually the echo of a file written here: nothing to do. Never take over the title,
      // a file name cannot hold every character of it.
      if (bookmark.url === href) return { ok: true, skipped: "unchanged" };
      await chrome.bookmarks.update(bookmarkId, { url: href });
    } catch {
      bookmarkId = "";
    }
  }

  if (!bookmarkId) {
    folderId = await ensureFeedFolder(feed, folderId);
    const bookmark = await chrome.bookmarks.create({
      parentId: folderId,
      title,
      url: href
    });
    bookmarkId = bookmark.id;
  }

  await persistNativeBookmarkSync(feedId, feed, bookmarkId, path, {
    title,
    link: href
  }, folderId);

  return { ok: true, feedId, bookmarkId, path };
}

async function removeBookmarkForNativeEntry(entry) {
  const path = getNativeEntryPath(entry);
  if (!path) {
    return { ok: true, skipped: "entry" };
  }

  const { settings, feeds } = await getState();
  const mode = normalizeSyncMode(settings?.mode);
  if (!(usesBookmarks(mode) && usesNativeFolder(mode))) {
    return { ok: true, skipped: "mode" };
  }

  const existing = findBookmarkMappingForNativeEntry(feeds, entry);
  if (!existing) {
    return { ok: true, skipped: "mapping" };
  }

  const feed = feeds?.[existing.feedId] || {};
  await patchExistingFeed(existing.feedId, {
    nativePathByBookmarkId: removeNativePathForBookmark(feed.nativePathByBookmarkId, existing.bookmarkId)
  });

  try {
    await chrome.bookmarks.remove(existing.bookmarkId);
  } catch {
    return { ok: true, skipped: "bookmark" };
  }

  return { ok: true, feedId: existing.feedId, bookmarkId: existing.bookmarkId, path };
}

async function persistNativeBookmarkSync(feedId, feed, bookmarkId, path, item, folderId) {
  const normalizedPath = normalizeNativePath(path);
  const nativePathByBookmarkId = {};

  for (const [existingBookmarkId, existingPath] of Object.entries(
    isPlainObject(feed.nativePathByBookmarkId) ? feed.nativePathByBookmarkId : {}
  )) {
    if (existingBookmarkId === bookmarkId) {
      continue;
    }
    if (normalizeNativePath(existingPath) === normalizedPath) {
      continue;
    }
    nativePathByBookmarkId[existingBookmarkId] = existingPath;
  }

  nativePathByBookmarkId[bookmarkId] = path;

  const patch = {
    nativePathByBookmarkId,
    seen: buildSeenPatch(feed, [item])
  };
  if (folderId) {
    patch.bookmarkFolderId = folderId;
  }

  await patchExistingFeed(feedId, patch);
}

function findBookmarkMappingForNativeEntry(feeds, entry) {
  const targetPath = normalizeNativePath(getNativeEntryPath(entry));
  if (!targetPath || !isPlainObject(feeds)) return null;

  for (const [feedKey, feed] of Object.entries(feeds)) {
    const mapping = feed?.nativePathByBookmarkId;
    if (!isPlainObject(mapping)) continue;

    for (const [bookmarkId, path] of Object.entries(mapping)) {
      if (normalizeNativePath(path) === targetPath) {
        return { feedId: feed?.id || feedKey, bookmarkId };
      }
    }
  }

  return null;
}

function findFeedIdForNativeEntry(feeds, entry, settings = {}) {
  if (!isPlainObject(feeds)) return "";

  const parts = splitNativeRelativePath(entry?.relativePath || entry?.path);
  const rootFolder = sanitizeNativePathSegment(settings.rootFolderName || "RSS");
  let feedFolder = "";

  if (parts.length >= 2 && equalsPathSegment(parts[0], rootFolder)) {
    feedFolder = parts[1];
  } else if (parts.length >= 2) {
    feedFolder = parts[parts.length - 2];
  }

  if (!feedFolder) return "";

  for (const [feedKey, feed] of Object.entries(feeds)) {
    const candidates = [feed?.title, feed?.url]
      .map(sanitizeNativePathSegment)
      .filter(Boolean);
    if (candidates.some(candidate => equalsPathSegment(candidate, feedFolder))) {
      return feed?.id || feedKey;
    }
  }

  return "";
}

function getNativeEntryHref(entry) {
  return normalizeHttpUrl(entry?.href);
}

function getNativeEntryPath(entry) {
  const path = typeof entry?.path === "string" ? entry.path.trim() : "";
  if (path) return path;
  return typeof entry?.relativePath === "string" ? entry.relativePath.trim() : "";
}

function getNativeEntryTitle(entry) {
  const title = typeof entry?.title === "string" ? entry.title.trim() : "";
  if (title) return title;

  const path = String(entry?.relativePath || entry?.path || "");
  const lastPart = splitNativeRelativePath(path).at(-1) || "Unbenannt";
  return lastPart.replace(/\.url$/i, "") || "Unbenannt";
}

function getNativeWatchInterval(settings = {}) {
  const intervalMs = Number(settings.nativeWatchIntervalMs);
  return Number.isFinite(intervalMs) && intervalMs > 0
    ? intervalMs
    : DEFAULT_NATIVE_WATCH_INTERVAL_MS;
}

function splitNativeRelativePath(path) {
  return String(path || "")
    .replace(/\\/g, "/")
    .split("/")
    .map(part => part.trim())
    .filter(Boolean);
}

function normalizeNativePath(path) {
  return String(path || "").replace(/\\/g, "/").trim().toLocaleLowerCase();
}

function sanitizeNativePathSegment(value) {
  let text = String(value || "").trim().replace(/[. ]+$/g, "");
  text = text.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  text = text.replace(/\s+/g, " ").trim();
  if (!text) text = "Unbenannt";

  const reserved = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
  if (reserved.test(text)) {
    const dotIndex = text.lastIndexOf(".");
    if (dotIndex > 0) {
      text = `${text.slice(0, dotIndex)}_${text.slice(dotIndex)}`;
    } else {
      text = `${text}_`;
    }
  }

  return text.slice(0, 120).replace(/[. ]+$/g, "") || "Unbenannt";
}

function equalsPathSegment(left, right) {
  return String(left || "").toLocaleLowerCase() === String(right || "").toLocaleLowerCase();
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
