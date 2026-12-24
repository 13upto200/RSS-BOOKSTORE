import { getState, getAllFeeds, newFeed, patchExistingFeed, removeFeed, updateSettings, upsertFeed } from "../lib/storage.js";
import { generateOPML, parseOPML } from "../lib/opml.js";
import { exportAllFeedsToFolder } from "../lib/export.js";
import { applyI18n, t } from "../lib/i18n.js";
import { hasFeedHostPermission, requestFeedHostPermissions } from "../lib/permissions.js";
import { usesNativeFolder } from "../lib/sync.js";
import { normalizeHttpUrl } from "../lib/url_safety.js";

const $ = (id) => document.getElementById(id);
const count = (value) => Math.max(0, Math.floor(Number(value)) || 0);

/** el("button", { className: "x" }, child, "text") */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// --- Settings ---

function showFolderSettings() {
  $("folderSettings").hidden = !usesNativeFolder($("syncMode").value);
  $("syncHint").hidden = $("syncMode").value !== "SYNC";
}

async function loadSettings() {
  const { settings } = await getState();
  $("updateOnStartup").checked = settings.updateOnStartup;
  $("globalInterval").value = settings.globalIntervalMinutes || 0;
  $("rootFolderName").value = settings.rootFolderName || "RSS";
  $("deleteBookmarks").checked = settings.deleteBookmarksOnUnsubscribe;
  $("syncMode").value = settings.mode;
  $("exportRoot").value = settings.exportRoot;
  $("setupCommand").textContent =
    `powershell -NoProfile -ExecutionPolicy Bypass -File .\\native_host\\install_nm_host.ps1 -ExtensionId ${chrome.runtime.id}`;
  showFolderSettings();
}

$("syncMode").addEventListener("change", showFolderSettings);

$("saveSettings").addEventListener("click", async () => {
  const { settings: before } = await getState();
  const rootFolderName = $("rootFolderName").value.trim() || "RSS";
  if (before.rootFolderId && rootFolderName !== before.rootFolderName) {
    await chrome.bookmarks.update(before.rootFolderId, { title: rootFolderName }).catch(() => {}); // folder deleted: a new one follows
  }
  await updateSettings({
    updateOnStartup: $("updateOnStartup").checked,
    globalIntervalMinutes: count($("globalInterval").value),
    rootFolderName,
    deleteBookmarksOnUnsubscribe: $("deleteBookmarks").checked,
    mode: $("syncMode").value,
    exportRoot: $("exportRoot").value.trim()
  });
  // Reaches the helper as well: a missing one should not only show up at the next feed
  const answer = await ask({ action: "restartNativeWatch" });
  if (answer.ok) showStatus("settingsStatus", t("saved"));
  else helperProblem(t("savedBut", [answer.error]));
});

$("useDefaultExportRoot").addEventListener("click", async () => {
  const answer = await ask({ action: "resolveDefaultExportRoot" });
  if (!answer.ok) return helperProblem(answer.error);
  $("exportRoot").value = answer.exportRoot;
  showStatus("settingsStatus", t("folderSet"));
});

function helperProblem(text) {
  $("setup").open = true;
  showStatus("settingsStatus", text, true);
}

async function ask(message) {
  try {
    return (await chrome.runtime.sendMessage(message)) ?? { ok: false, error: t("errUpdate") };
  } catch (err) {
    console.warn("[RSS-BOOKSTORE]", err.message);
    return { ok: false, error: t("errUpdate") };
  }
}

// --- Add Feed ---

$("addForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const url = normalizeHttpUrl($("feedUrl").value);
  if (!url) return showStatus("feedStatus", t("errAddress"), true);

  const allowed = requestFeedHostPermissions([url]); // before any await: the browser wants the click
  if ((await getAllFeeds()).some((feed) => normalizeHttpUrl(feed.url) === url)) {
    return showStatus("feedStatus", t("duplicate"), true);
  }
  const id = crypto.randomUUID();
  await upsertFeed(id, newFeed(url));
  $("feedUrl").value = "";
  if (await allowed) {
    showStatus("feedStatus", t("loading"));
    await ask({ action: "updateFeed", feedId: id });
  }
  const problem = (await getState()).feeds[id]?.lastError;
  showStatus("feedStatus", problem || t("added", [url]), Boolean(problem));
  await renderFeeds();
});

// --- OPML ---

$("importOPMLBtn").addEventListener("click", () => $("opmlFileInput").click());

$("opmlFileInput").addEventListener("change", async (event) => {
  const [file] = event.target.files;
  if (!file) return;
  const found = parseOPML(await file.text().catch(() => ""));
  event.target.value = "";
  if (!found.length) return showStatus("feedStatus", t("errOpml"), true);

  const known = new Set((await getAllFeeds()).map((feed) => normalizeHttpUrl(feed.url)));
  let imported = 0;
  for (const { url: raw, title } of found) {
    const url = normalizeHttpUrl(raw);
    if (!url || known.has(url)) continue;
    known.add(url);
    await upsertFeed(crypto.randomUUID(), newFeed(url, title));
    imported++;
  }
  showStatus("feedStatus", t("imported", [String(imported)]));
  await renderFeeds();
});

$("exportOPMLBtn").addEventListener("click", async () => {
  const feeds = await getAllFeeds();
  if (!feeds.length) return showStatus("feedStatus", t("noFeeds"), true);

  const url = URL.createObjectURL(new Blob([generateOPML(feeds)], { type: "text/xml;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "rss-bookstore-feeds.opml";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showStatus("feedStatus", t("listExported"));
});

// --- Bookmarks as files (File System Access API) ---

$("exportAllFoldersBtn").addEventListener("click", async () => {
  const feeds = (await getAllFeeds()).filter((feed) => feed.bookmarkFolderId);
  if (!feeds.length) return showStatus("feedStatus", t("errNoFiles"), true);
  try {
    showStatus("feedStatus", t("filesExported", [String(await exportAllFeedsToFolder(feeds))]));
  } catch (err) {
    if (err.name === "AbortError") return; // folder dialog closed
    console.warn("[RSS-BOOKSTORE]", err.message);
    showStatus("feedStatus", t("errExport"), true);
  }
});

// --- Feed List ---

function field(feed, name, label, type) {
  const input = el("input", { type });
  if (type === "checkbox") input.checked = Boolean(feed[name]);
  else Object.assign(input, { value: count(feed[name]), min: "0" });
  input.addEventListener("change", () =>
    patchExistingFeed(feed.id, { [name]: type === "checkbox" ? input.checked : count(input.value) }));
  return type === "checkbox" ? el("label", {}, input, label) : el("label", {}, label, input);
}

async function unsubscribe(feed) {
  const { settings } = await getState();
  const withBookmarks = settings.deleteBookmarksOnUnsubscribe && feed.bookmarkFolderId;
  if (!confirm(t(withBookmarks ? "askUnsubscribeDelete" : "askUnsubscribe", [feed.title || feed.url]))) return;
  // First the feed, then its folder: a running update cannot add a folder nobody knows about.
  const removed = await removeFeed(feed.id);
  const folderId = removed?.bookmarkFolderId;
  if (settings.deleteBookmarksOnUnsubscribe && folderId && folderId !== settings.rootFolderId) {
    await chrome.bookmarks.removeTree(folderId).catch(() => {}); // already gone
  }
  await renderFeeds();
}

function feedCard(feed, allowed) {
  const name = feed.title || feed.url;
  const remove = el("button", { className: "danger", textContent: t("unsubscribe") });
  remove.setAttribute("aria-label", t("unsubscribeNamed", [name]));
  remove.addEventListener("click", () => unsubscribe(feed));

  const card = el("div", { className: `feed-card${feed.enabled ? "" : " disabled"}${allowed && feed.lastError ? " has-error" : ""}` },
    el("div", { className: "feed-header" }, el("span", { className: "feed-title", textContent: name }), remove),
    el("div", { className: "feed-url", textContent: feed.url }));
  if (!allowed) card.append(accessBox(t("errNoAccess"), t("allow"), [feed]));
  else if (feed.lastError) card.append(el("div", { className: "feed-error", textContent: feed.lastError }));
  card.append(el("div", { className: "feed-controls" },
    field(feed, "enabled", t("active"), "checkbox"),
    field(feed, "notify", t("notify"), "checkbox"),
    field(feed, "intervalMinutes", t("interval"), "number"),
    field(feed, "retentionDays", t("retention"), "number")));
  return card;
}

function accessBox(text, label, feeds) {
  const button = el("button", { type: "button", textContent: label });
  // The background loads the feeds as soon as access is granted
  button.addEventListener("click", async () => {
    if (await requestFeedHostPermissions(feeds.map((feed) => feed.url))) await renderFeeds();
  });
  return el("div", { className: "feed-permission" }, button, el("span", { textContent: text }));
}

let latest = 0;
async function renderFeeds() {
  const run = ++latest;
  const feeds = await getAllFeeds();
  const allowed = await Promise.all(feeds.map((feed) => hasFeedHostPermission(feed.url)));
  if (run !== latest) return; // a newer call is already drawing

  const waiting = feeds.filter((_, i) => !allowed[i]);
  const parts = feeds.map((feed, i) => feedCard(feed, allowed[i]));
  if (waiting.length > 1) parts.unshift(accessBox(t("accessHint", [String(waiting.length)]), t("allowAll"), waiting));
  if (feeds.length) parts.push(el("p", { className: "hint", textContent: t("feedHint") }));
  else parts.push(el("div", { className: "empty", textContent: t("noFeeds") }));
  $("feedList").replaceChildren(...parts);
}

// New results from the background, but never while the user is typing in a card
chrome.storage.onChanged?.addListener((changes) => {
  if (changes.feeds && !$("feedList").contains(document.activeElement)) renderFeeds();
});

const timers = {};
function showStatus(id, text, isError = false) {
  const node = $(id);
  clearTimeout(timers[id]);
  node.textContent = text;
  node.className = `status${isError ? " error" : ""}`;
  // Errors stay until the next action
  if (!isError) timers[id] = setTimeout(() => { node.textContent = ""; }, 6000);
}

// --- Init ---

applyI18n();
loadSettings();
renderFeeds();
