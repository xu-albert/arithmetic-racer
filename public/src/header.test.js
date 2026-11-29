import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mountHeader } from "./header.js";

function makeFakeElement() {
  const listeners = new Map();
  const children = new Map();
  return {
    innerHTML: "",
    textContent: "",
    hidden: false,
    children,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchClick(evProps = {}) {
      let prevented = false;
      const ev = {
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        preventDefault() {
          prevented = true;
        },
        stopPropagation() {},
        ...evProps,
      };
      for (const fn of listeners.get("click") ?? []) fn(ev);
      return { prevented };
    },
    querySelector(sel) {
      if (!children.has(sel)) children.set(sel, makeFakeElement());
      return children.get(sel);
    },
  };
}

function makeFakeDocument() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
      return !ev.defaultPrevented;
    },
  };
}

const origDocument = globalThis.document;
const origFetch = globalThis.fetch;
const origLocalStorage = globalThis.localStorage;

describe("mountHeader — brand link navigation", () => {
  let doc;
  let host;

  beforeEach(() => {
    doc = makeFakeDocument();
    globalThis.document = doc;
    const store = new Map();
    globalThis.localStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
    };
    globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => null });
    host = makeFakeElement();
    mountHeader(host);
  });

  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 0));
    globalThis.document = origDocument;
    globalThis.fetch = origFetch;
    globalThis.localStorage = origLocalStorage;
  });

  test("renders the top-left brand as an accessible link to /", () => {
    assert.match(host.innerHTML, /<a\s+class="hdr__brand"\s+id="hdr-brand"\s+href="\/">Arithmetic Racer<\/a>/);
  });

  test("primary click dispatches cancelable navigate-home and prevents default when handled", () => {
    let seen = null;
    doc.addEventListener("navigate-home", (ev) => {
      seen = ev;
      ev.preventDefault();
    });

    const brand = host.querySelector("#hdr-brand");
    const { prevented } = brand.dispatchClick();
    assert.ok(seen, "navigate-home was not dispatched");
    assert.equal(seen.cancelable, true);
    assert.equal(prevented, true);
  });

  test("primary click allows native link navigation when no listener cancels navigate-home", () => {
    let seenCount = 0;
    doc.addEventListener("navigate-home", () => {
      seenCount++;
    });

    const brand = host.querySelector("#hdr-brand");
    const { prevented } = brand.dispatchClick();
    assert.equal(seenCount, 1);
    assert.equal(prevented, false);
  });

  test("modified or non-primary clicks bypass navigate-home so browser tab shortcuts work", () => {
    let seenCount = 0;
    doc.addEventListener("navigate-home", (ev) => {
      seenCount++;
      ev.preventDefault();
    });

    const brand = host.querySelector("#hdr-brand");
    for (const mod of [
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
      { button: 1 },
    ]) {
      const { prevented } = brand.dispatchClick(mod);
      assert.equal(prevented, false, `modifier ${JSON.stringify(mod)} should not preventDefault`);
    }
    assert.equal(seenCount, 0);
  });
});
