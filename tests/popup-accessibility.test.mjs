import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const messages = JSON.parse(fs.readFileSync(new URL("../_locales/de/messages.json", import.meta.url), "utf8"));

afterEach(() => {
  delete globalThis.chrome;
  delete globalThis.document;
  delete globalThis.navigator;
  delete globalThis.window;
});

class FakeElement {
  constructor(id = "", tagName = "div") {
    this.id = id;
    this.tagName = tagName.toUpperCase();
    this.listeners = {};
    this.children = [];
    this.attributes = new Map();
    this.className = "";
    this.disabled = false;
    this.title = "";
    this.type = "button";
    this.value = "";
    this.checked = false;
    this._textContent = "";
    this._innerHTML = "";
  }

  addEventListener(type, handler) {
    this.listeners[type] = handler;
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }

  async click() {
    if (this.listeners.click) {
      await this.listeners.click({ target: this });
    }
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  querySelectorAll() {
    return [];
  }

  set textContent(value) {
    this._textContent = String(value ?? "");
  }

  get textContent() {
    return this._textContent;
  }

  set innerHTML(value) {
    this._innerHTML = String(value ?? "");
    this.children = [];
  }

  get innerHTML() {
    return this._innerHTML;
  }
}

function installPopupPage() {
  const elements = new Map();
  for (const id of [
    "feedList",
    "status",
    "discoverSection",
    "updateBtn",
    "discoverBtn",
    "openFeedsBtn",
    "optionsBtn"
  ]) {
    elements.set(id, new FakeElement(id));
  }

  globalThis.document = {
    getElementById(id) {
      assert.ok(elements.has(id), `missing test element ${id}`);
      return elements.get(id);
    },
    createElement(tagName) {
      return new FakeElement("", tagName);
    },
    querySelectorAll() {
      return [];
    }
  };

  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent: "Mozilla/5.0 Chrome/126.0" },
    configurable: true
  });
  Object.defineProperty(globalThis, "window", {
    value: { close() {} },
    configurable: true
  });

  globalThis.chrome = {
    i18n: {
      getMessage(key, values = []) {
        return messages[key].message.replace(/\$(\d)/g, (_, n) => values[n - 1]);
      }
    },
    runtime: {
      async sendMessage(message) {
        if (message.action === "discoverFeeds") {
          return {
            ok: true,
            feeds: [
              { title: "Beispiel Feed", url: "https://example.com/feed.xml" }
            ]
          };
        }
        return { ok: true };
      },
      openOptionsPage() {}
    },
    tabs: {
      async query() {
        return [{ id: 7 }];
      },
      async create() {}
    },
    storage: {
      local: {
        async get(keys) {
          return Object.fromEntries(keys.map(key => [key, key === "feeds" ? {} : {}]));
        },
        async set() {}
      }
    }
  };

  return elements;
}

function installPopupPageWithFeeds(feeds) {
  const elements = installPopupPage();
  globalThis.chrome.storage.local.get = async keys => {
    return Object.fromEntries(keys.map(key => [key, key === "feeds" ? feeds : {}]));
  };
  return elements;
}

test("popup autodiscovery add button exposes an accessible name for compact symbol UI", async () => {
  const elements = installPopupPage();

  await import(`../ui/popup.js?popup-accessibility=${Date.now()}`);
  await elements.get("discoverBtn").click();

  const discoverSection = elements.get("discoverSection");
  assert.equal(discoverSection.children.length, 2);

  const actionRow = discoverSection.children[1];
  assert.equal(actionRow.children.length, 2);

  const addButton = actionRow.children[1];
  assert.equal(addButton.textContent, "+");
  assert.equal(addButton.title, "Beispiel Feed hinzufügen");
  assert.equal(addButton.getAttribute("aria-label"), "Beispiel Feed hinzufügen");
});

test("popup feed rows expose list semantics and status context", async () => {
  const elements = installPopupPageWithFeeds({
    feedA: {
      id: "feedA",
      title: "Nachrichten",
      url: "https://example.com/feed.xml",
      lastFetch: 0,
      lastError: "HTTP 500"
    }
  });

  await import(`../ui/popup.js?popup-feed-list-accessibility=${Date.now()}`);

  const feedList = elements.get("feedList");
  assert.equal(feedList.children.length, 1);

  const feedItem = feedList.children[0];
  assert.equal(feedItem.getAttribute("role"), "listitem");
  // Visible text, no second wording for screen readers
  const text = (node) => [node.textContent, ...node.children.flatMap(text)].filter(Boolean);
  assert.deepEqual(text(feedItem), ["Nachrichten", "noch nie geladen", "HTTP 500"]);
});
