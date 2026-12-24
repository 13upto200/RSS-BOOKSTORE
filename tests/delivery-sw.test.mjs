// The background as a whole, with a browser stand-in that keeps bookmarks, storage and a helper program.
import assert from "node:assert/strict";
import { test } from "node:test";

function browser({ mode = "BOOKMARKS", items, onExport }) {
  const store = { settings: { mode, exportRoot: "C:/RSS", nativeHostName: "x" }, feeds: { f: { id: "f", url: "https://e.test/feed", enabled: true, title: "Feed", seen: {} } } };
  const marks = new Map([["0", { id: "0", title: "", children: ["2"] }], ["2", { id: "2", title: "Other bookmarks", children: [] }]]);
  const on = {}, headers = [];
  const event = (name) => ({ addListener: (f) => { on[name] = f; } });
  const watchers = [];
  let next = 10;
  globalThis.chrome = {
    i18n: { getMessage: (key) => key },
    alarms: { onAlarm: event("alarm"), get: async () => null, clear: async () => {}, create: async () => {} },
    notifications: { create: async () => {} },
    permissions: { contains: async () => true, onAdded: event("access") },
    bookmarks: {
      onRemoved: event("removed"),
      get: async (id) => { if (!marks.has(id)) throw new Error("gone"); return [marks.get(id)]; },
      getTree: async () => [{ id: "0", title: "", children: [marks.get("2")] }],
      getChildren: async (id) => [...marks.values()].filter((m) => m.parentId === id),
      create: async (m) => { await new Promise((r) => setTimeout(r, 1)); const made = { ...m, id: String(next++) }; marks.set(made.id, made); return made; },
      update: async (id, change) => Object.assign(marks.get(id), change),
      remove: async (id) => { marks.delete(id); }
    },
    runtime: {
      onInstalled: event("installed"), onStartup: event("startup"), onMessage: event("message"),
      connectNative() {
        const port = {};
        return {
          onMessage: { addListener: (f) => { port.say = f; } }, onDisconnect: { addListener() {} }, disconnect() {},
          postMessage(m) {
            if (m.cmd === "watch_folder") watchers.push(port);
            const created = m.items?.map((item) => `C:/RSS/RSS/Feed/${item.title.replace(/[?:]/g, "_")}.url`);
            if (created) onExport?.(watchers, m.items, created);
            queueMicrotask(() => port.say({ ok: true, requestId: m.requestId, created, count: created?.length }));
          }
        };
      }
    },
    storage: { local: { get: async (keys) => structuredClone(Object.fromEntries(keys.map((k) => [k, store[k]]))), set: async (patch) => { Object.assign(store, structuredClone(patch)); } } }
  };
  globalThis.fetch = async (url, init) => {
    headers.push(init.headers);
    return { ok: true, status: 200, url, headers: { get: (h) => (h === "ETag" ? "v1" : "") }, text: async () => `<rss><channel><title>Feed</title>${items.map((i) => `<item><title>${i.title}</title><link>${i.link}</link></item>`).join("")}</channel></rss>` };
  };
  const send = (message) => new Promise((resolve) => on.message(message, {}, resolve));
  const titles = () => [...marks.values()].filter((m) => m.url).map((m) => m.title);
  return { store, send, titles, headers };
}
const load = () => import(`../sw.js?delivery=${Math.random()}`);

test("a feed reaches the bookmarks without DOMParser, which a service worker does not have", async () => {
  assert.equal(typeof globalThis.DOMParser, "undefined");
  const b = browser({ items: [{ title: "One", link: "https://e.test/1" }] });
  await load();
  assert.deepEqual(await b.send({ action: "updateFeed", feedId: "f" }), { ok: true });
  assert.deepEqual(b.titles(), ["One"]);
});

test("entries beyond the first 20 follow with the next update, nothing twice", async () => {
  const b = browser({ items: Array.from({ length: 25 }, (_, i) => ({ title: `T${i}`, link: `https://e.test/${i} ä` })) });
  await load();
  await b.send({ action: "updateFeed", feedId: "f" });
  assert.equal(b.titles().length, 20);
  await b.send({ action: "updateFeed", feedId: "f" });
  assert.equal(b.headers[1]["If-None-Match"], undefined, "the server must send the whole feed again");
  assert.equal(new Set(b.titles()).size, 25);
  await b.send({ action: "updateFeed", feedId: "f" });
  assert.equal(b.titles().length, 25);
});

test("the watcher's echo of an exported file neither doubles nor renames its bookmark", async () => {
  const b = browser({
    mode: "SYNC",
    items: [{ title: "What now?", link: "https://e.test/1" }],
    onExport: (watchers, items, created) => watchers[0].say({ event: "folder_changed", changes: { added: [{ path: created[0], relativePath: "RSS/Feed/What now_.url", title: "What now_", href: items[0].url }] } })
  });
  const sw = await load();
  await sw.ensureNativeFolderWatch();
  await b.send({ action: "updateFeed", feedId: "f" });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(b.titles(), ["What now?"]);
  sw.stopNativeFolderWatch();
});

test("a feed's own interval works without the global one", async () => {
  browser({ items: [] });
  const { alarmMinutes, isDue } = await load();
  assert.equal(alarmMinutes({ globalIntervalMinutes: 0 }, [{ intervalMinutes: 30 }, { intervalMinutes: 0 }]), 30);
  assert.equal(alarmMinutes({ globalIntervalMinutes: 60 }, [{ intervalMinutes: 15 }]), 15);
  assert.equal(alarmMinutes({ globalIntervalMinutes: 0 }, [{ intervalMinutes: 0 }]), 0);
  const min = 60_000;
  assert.equal(isDue({ intervalMinutes: 0, lastFetch: 1 }, "alarm", { globalIntervalMinutes: 0 }, 100 * min), false);
  assert.equal(isDue({ intervalMinutes: 0, lastFetch: 0 }, "alarm", { globalIntervalMinutes: 60 }, 30 * min), false);
  assert.equal(isDue({ intervalMinutes: 15, lastFetch: 0 }, "alarm", { globalIntervalMinutes: 60 }, 15 * min), true);
});
