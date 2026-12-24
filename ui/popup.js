import { getAllFeeds, getSettings, newFeed, upsertFeed } from "../lib/storage.js";
import { applyI18n, t } from "../lib/i18n.js";
import { requestFeedHostPermissions } from "../lib/permissions.js";
import { normalizeHttpUrl } from "../lib/url_safety.js";

const $ = (id) => document.getElementById(id);

function el(tag, className, text, ...children) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  node.append(...children);
  return node;
}

const language = t("uiLanguage") === "de" ? "de" : "en";
function ago(time) {
  if (!time) return t("never");
  const minutes = Math.max(0, Math.round((Date.now() - time) / 60_000));
  const [value, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 1440 ? [Math.round(minutes / 60), "hour"] : [Math.round(minutes / 1440), "day"];
  return new Intl.RelativeTimeFormat(language, { numeric: "auto" }).format(-value, unit);
}

async function render() {
  const feeds = await getAllFeeds();
  const rows = feeds.map((feed) => {
    const name = el("span", "feed-name", feed.title || feed.url);
    name.title = feed.url;
    const item = el("div", "feed-item", "", el("div", "feed-row", "", name, el("span", "feed-count", ago(feed.lastFetch))));
    item.setAttribute("role", "listitem");
    if (feed.lastError) item.append(el("div", "feed-error", feed.lastError));
    return item;
  });
  $("feedList").replaceChildren(...(rows.length ? rows : [el("div", "empty", t("popupEmpty"))]));
}

/** Runs a job with the button switched off; every failure ends in a sentence. */
function onClick(id, job) {
  $(id).addEventListener("click", async () => {
    $(id).disabled = true;
    try {
      await job();
    } catch (err) {
      console.warn("[RSS-BOOKSTORE]", err.message);
      showStatus(t("errUpdate"), "error");
    }
    $(id).disabled = false;
  });
}

onClick("updateBtn", async () => {
  showStatus(t("loading"));
  const answer = await chrome.runtime.sendMessage({ action: "updateAll" });
  if (!answer?.ok) return showStatus(answer?.error || t("errUpdate"), "error");
  const broken = (await getAllFeeds()).filter((feed) => feed.enabled && feed.lastError).length;
  if (broken) showStatus(t("loadedBut", [String(broken)]), "error");
  else showStatus(t("loaded"), "success");
});

onClick("discoverBtn", async () => {
  $("discoverSection").className = "discover-section";
  showStatus(t("loading"));
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const answer = await chrome.runtime.sendMessage({ action: "discoverFeeds", tabId: tab?.id });
  if (!answer?.ok) return showStatus(answer?.error || t("errPage"), "error");

  const known = new Set((await getAllFeeds()).map((feed) => normalizeHttpUrl(feed.url)));
  const found = new Map(answer.feeds.map((feed) => [normalizeHttpUrl(feed.url), feed.title]));
  found.delete("");
  if (!found.size) return showStatus(t("nothingFound"));
  showStatus("");
  $("discoverSection").className = "discover-section visible";
  $("discoverSection").replaceChildren(
    el("div", "discover-info", t("found", [String(found.size)])),
    ...[...found].map(([url, title]) => foundRow(url, title, known.has(url))));
});

function foundRow(url, title, known) {
  const name = title || url;
  const label = el("span", "", name);
  label.title = url;
  const button = el("button", "", "+");
  const say = (text) => { button.title = text; button.setAttribute("aria-label", text); };
  const done = () => { button.textContent = "\u2713"; button.disabled = true; say(t("added", [name])); };
  say(t("addNamed", [name]));
  if (known) done();
  button.addEventListener("click", async () => {
    // Request first (the browser wants the click), then save. If its question closes this window,
    // the background still loads the feed once access is granted.
    const allowed = requestFeedHostPermissions([url]);
    done();
    const id = crypto.randomUUID();
    await upsertFeed(id, newFeed(url, title));
    if (await allowed) await chrome.runtime.sendMessage({ action: "updateFeed", feedId: id });
    const problem = (await getAllFeeds()).find((feed) => feed.id === id)?.lastError;
    if (problem) showStatus(problem, "error");
    else showStatus(t("added", [name]), "success");
  });
  return el("div", "discover-item", "", label, button);
}

// Open bookmarks
$("openFeedsBtn").addEventListener("click", async () => {
  const { rootFolderId } = await getSettings();
  const manager = navigator.userAgent.includes("Edg/") ? "edge://favorites/" : "chrome://bookmarks/";
  await chrome.tabs.create({ url: rootFolderId ? `${manager}?id=${encodeURIComponent(rootFolderId)}` : manager });
  window.close();
});

$("optionsBtn").addEventListener("click", () => chrome.runtime.openOptionsPage());

function showStatus(text, type = "") {
  $("status").textContent = text;
  $("status").className = `status ${type}`.trim();
}

chrome.storage.onChanged?.addListener((changes) => { if (changes.feeds) render(); });

applyI18n();
render();
