import { getSettings, updateSettings } from "./storage.js";

const DEFAULT_ROOT_NAME = "RSS";

export async function ensureFeedFolder(feed, existingFolderId) {
  if (existingFolderId) {
    try {
      const nodes = await chrome.bookmarks.get(existingFolderId);
      if (nodes?.[0]?.id && !nodes[0].url) return existingFolderId;
    } catch { /* folder was deleted, recreate */ }
  }

  const rootId = await ensureRootFolder();
  const title = feed.title || feed.url;
  const folder = await chrome.bookmarks.create({ parentId: rootId, title });
  return folder.id;
}

/**
 * Root folder resolution order:
 * 1. Stored rootFolderId — works even if renamed or moved
 * 2. Search by name in Other Bookmarks — for first-time or after deletion
 * 3. Create new folder
 */
async function ensureRootFolder() {
  const settings = await getSettings();
  const folderName = settings.rootFolderName || DEFAULT_ROOT_NAME;

  // 1. Check stored ID — survives renames and moves
  if (settings.rootFolderId) {
    try {
      const nodes = await chrome.bookmarks.get(settings.rootFolderId);
      if (nodes?.[0]?.id && !nodes[0].url) return settings.rootFolderId;
    } catch { /* stored folder was deleted, continue */ }
  }

  // 2. Search by name in Other Bookmarks
  const tree = await chrome.bookmarks.getTree();
  const otherBookmarks = findOtherBookmarks(tree[0]);
  const parentId = otherBookmarks?.id || tree[0].children?.[1]?.id || tree[0].children?.[0]?.id;

  const children = await chrome.bookmarks.getChildren(parentId);
  const existing = children.find(c => !c.url && c.title === folderName);
  if (existing) {
    await updateSettings({ rootFolderId: existing.id });
    return existing.id;
  }

  // 3. Create new folder and store ID
  const root = await chrome.bookmarks.create({ parentId, title: folderName });
  await updateSettings({ rootFolderId: root.id });
  return root.id;
}

function findOtherBookmarks(node) {
  const otherTitles = ["Other bookmarks", "Other Bookmarks", "Andere Lesezeichen", "Weitere Lesezeichen"];
  if (otherTitles.includes(node.title)) return node;
  for (const child of (node.children || [])) {
    const found = findOtherBookmarks(child);
    if (found) return found;
  }
  return null;
}

/** Returns the bookmarks in the order of the items. Stops at the first one the browser refuses. */
export async function addItemsToBookmarks(folderId, items) {
  const added = [];
  for (const { title, link } of items) {
    try {
      added.push(await chrome.bookmarks.create({ parentId: folderId, title: title || link, url: link }));
    } catch (err) {
      console.warn("[RSS-BOOKSTORE] Bookmark refused:", err.message);
      break;
    }
  }
  return added;
}

export async function pruneOldBookmarks(feed) {
  const days = feed.retentionDays;
  if (!days || days <= 0) return;
  if (!feed.bookmarkFolderId) return;

  const cutoff = Date.now() - days * 24 * 60 * 60_000;

  let children;
  try {
    children = await chrome.bookmarks.getChildren(feed.bookmarkFolderId);
  } catch {
    return;
  }

  for (const node of children) {
    if (!node.url) continue;
    if (node.dateAdded && node.dateAdded < cutoff) {
      await chrome.bookmarks.remove(node.id);
    }
  }
}
