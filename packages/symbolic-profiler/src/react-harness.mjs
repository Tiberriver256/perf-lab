import fs from "node:fs";
import path from "node:path";
import { loadInstrumentedModule, loadUninstrumentedModule } from "./instrument.mjs";
import { concolicSearchAsync, makeGenericMutator } from "./concolic.mjs";
import { measureParametricScalingAsync, recommendLargeN } from "./scaling.mjs";
import { captureRealV8Profile, projectV8Profile } from "./v8-projector.mjs";
import { autoSynthesizeForFunction, invokeSynthesized } from "./shape-synthesizer.mjs";
import { bundleSlice, collectImportedTypeSources, detectRepoRoot } from "./slice-bundler.mjs";

// ---------------------------------------------------------------------------
// 1. Lightweight Browser-Like Sandbox Globals for Node VM
// ---------------------------------------------------------------------------

function createMemoryStorage() {
  const store = new Map();
  return {
    get length() {
      return store.size;
    },
    getItem(key) {
      const k = String(key);
      return store.has(k) ? store.get(k) : null;
    },
    setItem(key, value) {
      store.set(String(key), String(value));
    },
    removeItem(key) {
      store.delete(String(key));
    },
    clear() {
      store.clear();
    },
    key(index) {
      return [...store.keys()][index] ?? null;
    },
  };
}

function createClassList() {
  const set = new Set();
  return {
    add(...tokens) {
      for (const t of tokens) set.add(String(t));
    },
    remove(...tokens) {
      for (const t of tokens) set.delete(String(t));
    },
    toggle(token, force) {
      const t = String(token);
      if (force === true) {
        set.add(t);
        return true;
      }
      if (force === false) {
        set.delete(t);
        return false;
      }
      if (set.has(t)) {
        set.delete(t);
        return false;
      }
      set.add(t);
      return true;
    },
    contains(token) {
      return set.has(String(token));
    },
    toString() {
      return [...set].join(" ");
    },
  };
}

/**
 * Create a lightweight browser-like globals object (`window`, `document`, `navigator`,
 * `location`, `localStorage`, `sessionStorage`, `matchMedia`, `ResizeObserver`,
 * `IntersectionObserver`, `requestAnimationFrame`, `HTMLElement`, `Node`, `CustomEvent`,
 * `URL`, `performance`, etc.) so browser-targeted React bundles execute cleanly in Node VM.
 */
export function createBrowserGlobals(overrides = {}) {
  class MockEvent {
    constructor(type, init = {}) {
      this.type = String(type);
      this.bubbles = Boolean(init?.bubbles);
      this.cancelable = Boolean(init?.cancelable);
      this.composed = Boolean(init?.composed);
      this.defaultPrevented = false;
      this.target = null;
      this.currentTarget = null;
      this.timeStamp = performance.now();
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {}
    stopImmediatePropagation() {}
  }

  class MockCustomEvent extends MockEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.detail = init?.detail ?? null;
    }
  }

  class MockMouseEvent extends MockEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.clientX = init?.clientX ?? 0;
      this.clientY = init?.clientY ?? 0;
      this.button = init?.button ?? 0;
      this.ctrlKey = Boolean(init?.ctrlKey);
      this.metaKey = Boolean(init?.metaKey);
      this.shiftKey = Boolean(init?.shiftKey);
      this.altKey = Boolean(init?.altKey);
    }
  }

  class MockKeyboardEvent extends MockEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.key = init?.key ?? "";
      this.code = init?.code ?? "";
      this.ctrlKey = Boolean(init?.ctrlKey);
      this.metaKey = Boolean(init?.metaKey);
      this.shiftKey = Boolean(init?.shiftKey);
      this.altKey = Boolean(init?.altKey);
    }
  }

  class MockNode {
    constructor(nodeType = 1, nodeName = "#node") {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.childNodes = [];
      this.parentNode = null;
      this.textContent = "";
    }
    appendChild(child) {
      if (child) {
        child.parentNode = this;
        this.childNodes.push(child);
      }
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    contains(other) {
      if (other === this) return true;
      return this.childNodes.some(
        (c) => c === other || (typeof c.contains === "function" && c.contains(other)),
      );
    }
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() {
      return true;
    }
  }

  MockNode.ELEMENT_NODE = 1;
  MockNode.TEXT_NODE = 3;
  MockNode.COMMENT_NODE = 8;
  MockNode.DOCUMENT_NODE = 9;
  MockNode.DOCUMENT_FRAGMENT_NODE = 11;

  class MockElement extends MockNode {
    constructor(tagName = "DIV") {
      super(1, String(tagName).toUpperCase());
      this.tagName = String(tagName).toUpperCase();
      this.attributes = new Map();
      this.style = {};
      this.dataset = {};
      this.classList = createClassList();
      this.className = "";
      this.id = "";
      this.innerHTML = "";
    }
    get children() {
      return this.childNodes.filter((n) => n.nodeType === 1);
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    setAttribute(name, value) {
      this.attributes.set(String(name), String(value));
    }
    removeAttribute(name) {
      this.attributes.delete(String(name));
    }
    hasAttribute(name) {
      return this.attributes.has(String(name));
    }
    getBoundingClientRect() {
      return {
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
    }
    getClientRects() {
      return [];
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
    matches() {
      return false;
    }
    scrollIntoView() {}
  }

  class MockHTMLElement extends MockElement {
    shadowRoot = null;
    attachShadow() {
      const root = new MockElement("#shadow-root");
      this.shadowRoot = root;
      return root;
    }
    focus() {}
    blur() {}
    click() {}
  }

  class MockSVGElement extends MockElement {}

  class MockResizeObserver {
    constructor(cb) {
      this._cb = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  class MockIntersectionObserver {
    constructor(cb, options) {
      this._cb = cb;
      this.root = options?.root ?? null;
      this.rootMargin = options?.rootMargin ?? "0px";
      this.thresholds = [0];
    }
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }

  class MockMutationObserver {
    constructor(cb) {
      this._cb = cb;
    }
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }

  const locationObj = {
    href: "http://localhost/",
    origin: "http://localhost",
    protocol: "http:",
    host: "localhost",
    hostname: "localhost",
    port: "",
    pathname: "/",
    search: "",
    hash: "",
    assign() {},
    replace() {},
    reload() {},
    toString() {
      return this.href;
    },
  };

  const navigatorObj = {
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    language: "en-US",
    languages: ["en-US", "en"],
    platform: "Linux x86_64",
    vendor: "Google Inc.",
    onLine: true,
    hardwareConcurrency: 4,
    maxTouchPoints: 0,
    clipboard: {
      writeText: async () => {},
      readText: async () => "",
    },
  };

  const localStorageObj = createMemoryStorage();
  const sessionStorageObj = createMemoryStorage();

  const documentElement = new MockHTMLElement("HTML");
  const headElement = new MockHTMLElement("HEAD");
  const bodyElement = new MockHTMLElement("BODY");
  documentElement.appendChild(headElement);
  documentElement.appendChild(bodyElement);

  const documentObj = {
    nodeType: 9,
    nodeName: "#document",
    readyState: "complete",
    visibilityState: "visible",
    hidden: false,
    title: "",
    cookie: "",
    referrer: "",
    URL: locationObj.href,
    location: locationObj,
    documentElement,
    head: headElement,
    body: bodyElement,
    activeElement: null,
    createElement(tag) {
      return new MockHTMLElement(tag);
    },
    createElementNS(_ns, tag) {
      return new MockSVGElement(tag);
    },
    createTextNode(text) {
      const n = new MockNode(3, "#text");
      n.textContent = String(text ?? "");
      return n;
    },
    createDocumentFragment() {
      return new MockNode(11, "#document-fragment");
    },
    getElementById() {
      return null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    getElementsByTagName() {
      return [];
    },
    getElementsByClassName() {
      return [];
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    hasFocus() {
      return false;
    },
  };

  const matchMediaFn = (query) => ({
    matches: false,
    media: String(query ?? ""),
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  });

  let nextRafId = 1;
  const requestAnimationFrameFn = () => nextRafId++;
  const cancelAnimationFrameFn = () => {};
  const getComputedStyleFn = () => ({
    getPropertyValue: () => "",
  });

  const safeSetTimeout = (...args) => {
    const handle = setTimeout(...args);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  };
  const safeSetInterval = (...args) => {
    const handle = setInterval(...args);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  };

  let SafeMessageChannel = undefined;
  if (typeof globalThis.MessageChannel === "function") {
    const NativeMC = globalThis.MessageChannel;
    const wrapPort = (port) => {
      if (!port) return port;
      if (typeof port.unref === "function") port.unref();
      return new Proxy(port, {
        get(target, prop) {
          const val = Reflect.get(target, prop, target);
          if (typeof val === "function") {
            return (...args) => {
              const ret = val.apply(target, args);
              if (typeof target.unref === "function") target.unref();
              return ret;
            };
          }
          return val;
        },
        set(target, prop, value) {
          const ok = Reflect.set(target, prop, value, target);
          if (typeof target.unref === "function") target.unref();
          return ok;
        },
      });
    };
    SafeMessageChannel = class UnrefMessageChannel {
      constructor() {
        const ch = new NativeMC();
        this.port1 = wrapPort(ch.port1);
        this.port2 = wrapPort(ch.port2);
      }
    };
  }

  const fetchStub = async () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Map(),
    json: async () => ({}),
    text: async () => "",
    arrayBuffer: async () => new ArrayBuffer(0),
    clone() {
      return this;
    },
  });

  const windowObj = {
    document: documentObj,
    navigator: navigatorObj,
    location: locationObj,
    localStorage: localStorageObj,
    sessionStorage: sessionStorageObj,
    matchMedia: matchMediaFn,
    ResizeObserver: MockResizeObserver,
    IntersectionObserver: MockIntersectionObserver,
    MutationObserver: MockMutationObserver,
    requestAnimationFrame: requestAnimationFrameFn,
    cancelAnimationFrame: cancelAnimationFrameFn,
    getComputedStyle: getComputedStyleFn,
    Node: MockNode,
    Element: MockElement,
    HTMLElement: MockHTMLElement,
    SVGElement: MockSVGElement,
    Event: MockEvent,
    EventTarget: typeof globalThis.EventTarget === "function" ? globalThis.EventTarget : MockNode,
    CustomEvent: MockCustomEvent,
    MouseEvent: MockMouseEvent,
    KeyboardEvent: MockKeyboardEvent,
    URL,
    URLSearchParams,
    performance,
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 800,
    outerWidth: 1280,
    outerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    pageXOffset: 0,
    pageYOffset: 0,
    scrollTo() {},
    scrollBy() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    setTimeout: safeSetTimeout,
    clearTimeout,
    setInterval: safeSetInterval,
    clearInterval,
    queueMicrotask,
    fetch: fetchStub,
    ...(SafeMessageChannel ? { MessageChannel: SafeMessageChannel } : {}),
  };
  windowObj.window = windowObj;
  windowObj.self = windowObj;
  documentObj.defaultView = windowObj;

  const globals = {
    window: windowObj,
    self: windowObj,
    document: documentObj,
    navigator: navigatorObj,
    location: locationObj,
    localStorage: localStorageObj,
    sessionStorage: sessionStorageObj,
    matchMedia: matchMediaFn,
    ResizeObserver: MockResizeObserver,
    IntersectionObserver: MockIntersectionObserver,
    MutationObserver: MockMutationObserver,
    requestAnimationFrame: requestAnimationFrameFn,
    cancelAnimationFrame: cancelAnimationFrameFn,
    getComputedStyle: getComputedStyleFn,
    Node: MockNode,
    Element: MockElement,
    HTMLElement: MockHTMLElement,
    SVGElement: MockSVGElement,
    Event: MockEvent,
    EventTarget: typeof globalThis.EventTarget === "function" ? globalThis.EventTarget : MockNode,
    CustomEvent: MockCustomEvent,
    MouseEvent: MockMouseEvent,
    KeyboardEvent: MockKeyboardEvent,
    URL,
    URLSearchParams,
    performance,
    setTimeout: safeSetTimeout,
    clearTimeout,
    setInterval: safeSetInterval,
    clearInterval,
    fetch: fetchStub,
    ...(SafeMessageChannel ? { MessageChannel: SafeMessageChannel } : {}),
    ...(typeof globalThis.AbortController === "function"
      ? { AbortController: globalThis.AbortController }
      : {}),
    ...(typeof globalThis.AbortSignal === "function"
      ? { AbortSignal: globalThis.AbortSignal }
      : {}),
    ...(typeof globalThis.Headers === "function" ? { Headers: globalThis.Headers } : {}),
    ...(typeof globalThis.Request === "function" ? { Request: globalThis.Request } : {}),
    ...(typeof globalThis.Response === "function" ? { Response: globalThis.Response } : {}),
    ...(globalThis.crypto ? { crypto: globalThis.crypto } : {}),
    ...overrides,
  };

  return globals;
}

/**
 * Patch React 18/19 shared internals inside Node VM SSR so browser-only components
 * calling `useSyncExternalStore(subscribe, getSnapshot)` without `getServerSnapshot`
 * fall back to `getSnapshot` instead of throwing React error #407.
 */
export function patchReactSsrUseSyncExternalStore(ReactMod) {
  if (!ReactMod || typeof ReactMod !== "object") return;

  function wrapDispatcher(dispatcher) {
    if (
      dispatcher &&
      typeof dispatcher === "object" &&
      typeof dispatcher.useSyncExternalStore === "function" &&
      !dispatcher.useSyncExternalStore.__symSsrFallback
    ) {
      const orig = dispatcher.useSyncExternalStore;
      const wrapped = function useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot) {
        return orig.call(this, subscribe, getSnapshot, getServerSnapshot ?? getSnapshot);
      };
      wrapped.__symSsrFallback = true;
      try {
        dispatcher.useSyncExternalStore = wrapped;
      } catch {
        // ignore frozen dispatcher
      }
    }
    return dispatcher;
  }

  // React 19: __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE.H
  const r19 = ReactMod.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  if (r19 && typeof r19 === "object" && !r19.__symHookedH) {
    let currentH = wrapDispatcher(r19.H);
    try {
      Object.defineProperty(r19, "H", {
        configurable: true,
        enumerable: true,
        get() {
          return currentH;
        },
        set(next) {
          currentH = wrapDispatcher(next);
        },
      });
      r19.__symHookedH = true;
    } catch {
      // ignore non-configurable internals
    }
  }

  // React 18: __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher.current
  const r18 = ReactMod.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED?.ReactCurrentDispatcher;
  if (r18 && typeof r18 === "object" && !r18.__symHookedCurrent) {
    let currentDisp = wrapDispatcher(r18.current);
    try {
      Object.defineProperty(r18, "current", {
        configurable: true,
        enumerable: true,
        get() {
          return currentDisp;
        },
        set(next) {
          currentDisp = wrapDispatcher(next);
        },
      });
      r18.__symHookedCurrent = true;
    } catch {
      // ignore non-configurable internals
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Browser-Targeted React Slice Bundler
// ---------------------------------------------------------------------------

function isValidReactComponent(comp) {
  if (typeof comp === "function") return true;
  if (comp && typeof comp === "object" && "$$typeof" in comp) return true;
  return false;
}

function buildReactVirtualEntry({ targetImportSpec, wrapperCode }) {
  const lines = [
    'import * as __SYM_REACT__ from "react";',
    'import { renderToStaticMarkup as __SYM_RENDER_TO_STATIC_MARKUP__, renderToString as __SYM_RENDER_TO_STRING__ } from "react-dom/server";',
    `import * as __SYM_TARGET__ from ${JSON.stringify(targetImportSpec)};`,
  ];
  if (wrapperCode) {
    lines.push(wrapperCode);
  }
  lines.push(
    "export { __SYM_REACT__, __SYM_RENDER_TO_STATIC_MARKUP__, __SYM_RENDER_TO_STRING__, __SYM_TARGET__ };",
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Bundle a browser-targeted React `.tsx` component slice together with the target repo's
 * own `react` and `react-dom/server` (leaving `node_modules` uninstrumented at native V8 speed).
 */
export async function bundleReactSlice({
  file,
  exportName,
  repoRoot,
  nodePaths = [],
  define = {},
  stubs = {},
  external = [],
  wrapperCode = null,
  instrumentWorkspace = true,
}) {
  if (!file) {
    throw new Error("bundleReactSlice requires `file`");
  }
  const absTarget = path.resolve(file);
  const resolvedRoot = repoRoot ? path.resolve(repoRoot) : detectRepoRoot(absTarget);
  const entryDir = path.dirname(absTarget);
  const virtualEntryPath = path.join(entryDir, "__sym_react_entry__.tsx");
  const targetImportSpec = `./${path.basename(absTarget)}`;
  const virtualEntrySource = buildReactVirtualEntry({ targetImportSpec, wrapperCode });

  const commonOpts = {
    entryFile: virtualEntryPath,
    exportName,
    sourceText: virtualEntrySource,
    repoRoot: resolvedRoot,
    platform: "browser",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', ...define },
    conditions: ["browser", "import", "module", "default"],
    nodePaths,
    stubs,
    external,
    stubAssets: true,
    instrumentEntry: false,
  };

  const rawBundle = await bundleSlice({
    ...commonOpts,
    instrumentWorkspace: false,
  });

  let instBundle = null;
  if (instrumentWorkspace) {
    let allowlist = null;
    const outKeys = Object.keys(rawBundle.metafile?.outputs ?? {});
    if (outKeys.length > 0) {
      const outInputs = rawBundle.metafile.outputs[outKeys[0]]?.inputs ?? {};
      const usedWs = new Set();
      for (const [relPath, info] of Object.entries(outInputs)) {
        const norm = relPath.replaceAll("\\", "/");
        if (
          info?.bytesInOutput > 0 &&
          !norm.includes(":") &&
          !/(?:^|\/)node_modules(?:\/|$)/.test(norm)
        ) {
          usedWs.add(norm);
        }
      }
      const relTarget = path.relative(rawBundle.repoRoot, absTarget).replaceAll("\\", "/");
      usedWs.add(relTarget);
      if (usedWs.size > 0) allowlist = usedWs;
    }

    instBundle = await bundleSlice({
      ...commonOpts,
      instrumentWorkspace: true,
      instrumentAllowlist: allowlist,
    });
  }

  return {
    rawBundle,
    instBundle,
    absTarget,
    repoRoot: rawBundle.repoRoot,
  };
}

// ---------------------------------------------------------------------------
// 3. End-to-End React Component Symbolic Profiler
// ---------------------------------------------------------------------------

/**
 * Profile any exported React `.tsx` component in a browser-targeted bundle:
 * 1. Bundles the component + workspace UI helpers + the target repo's own `react` and
 *    `react-dom/server` (`platform: "browser"`, `jsx: "automatic"`, `NODE_ENV="production"`,
 *    automatic CSS/CSS-Modules/image/font stubbing, selective workspace-only instrumentation).
 * 2. Executes in a lightweight browser-like Node VM sandbox (`createBrowserGlobals`).
 * 3. Automatically synthesizes valid React props (or uses explicit `initialProps`/`scaleProps`).
 * 4. Runs concolic search over real `renderToStaticMarkup` (or `renderToString`) execution to
 *    discover the worst-case render path.
 * 5. Fits parametric scaling exponents (`smallNs`) and captures a tiny real V8 CPU profile at
 *    `calN`, projecting every V8 frame (React reconciler + user `.tsx` + workspace helpers)
 *    to `largeN` with source-map attribution back to original `.tsx`/`.ts` lines.
 */
export async function profileReactComponent({
  file,
  exportName,
  repoRoot,
  nodePaths = [],
  define = {},
  stubs = {},
  external = [],
  extraGlobals = {},
  wrapper = null,
  wrapperCode = null,
  initialProps,
  scaleProps,
  schemaHint,
  smallNs = [16, 32, 64],
  largeN = 500,
  maxSteps = 40,
  calibrationDurationMs = 80,
  samplingIntervalUs = 50,
  instrumentWorkspace = true,
  renderMode = "staticMarkup",
}) {
  if (!file) {
    throw new Error("profileReactComponent requires `file`");
  }
  if (!exportName) {
    throw new Error("profileReactComponent requires `exportName`");
  }

  const absTarget = path.resolve(file);
  const originalSource = fs.readFileSync(absTarget, "utf8");
  const resolvedFilename = path.basename(absTarget);

  const { rawBundle, instBundle } = await bundleReactSlice({
    file: absTarget,
    exportName,
    repoRoot,
    nodePaths,
    define,
    stubs,
    external,
    wrapperCode,
    instrumentWorkspace,
  });

  const execFilename = `react-bundle:${resolvedFilename}.cjs`;
  const browserGlobals = createBrowserGlobals(extraGlobals);

  const inst = loadInstrumentedModule(
    instBundle ? instBundle.bundledCode : rawBundle.bundledCode,
    execFilename,
    {
      extraGlobals: browserGlobals,
      preInstrumented: instBundle?.instrumented ?? null,
    },
  );
  const raw = loadUninstrumentedModule(rawBundle.bundledCode, execFilename, {
    extraGlobals: createBrowserGlobals(extraGlobals),
    precompiled: true,
  });

  const instTargetMod = inst.exports.__SYM_TARGET__;
  const rawTargetMod = raw.__SYM_TARGET__;
  const instComp = instTargetMod?.[exportName];
  const rawComp = rawTargetMod?.[exportName];

  if (!isValidReactComponent(instComp) || !isValidReactComponent(rawComp)) {
    throw new Error(`Export "${exportName}" in ${resolvedFilename} is not a valid React component`);
  }

  const instReact = inst.exports.__SYM_REACT__;
  const rawReact = raw.__SYM_REACT__;
  patchReactSsrUseSyncExternalStore(instReact);
  patchReactSsrUseSyncExternalStore(rawReact);
  const instRenderFn =
    renderMode === "string"
      ? inst.exports.__SYM_RENDER_TO_STRING__
      : inst.exports.__SYM_RENDER_TO_STATIC_MARKUP__;
  const rawRenderFn =
    renderMode === "string" ? raw.__SYM_RENDER_TO_STRING__ : raw.__SYM_RENDER_TO_STATIC_MARKUP__;

  if (typeof instRenderFn !== "function" || typeof rawRenderFn !== "function") {
    throw new Error(`react-dom/server render function (${renderMode}) not available in bundle`);
  }

  const instBundledWrapper = inst.exports.Wrapper ?? null;
  const rawBundledWrapper = raw.Wrapper ?? null;

  function makeElement(ReactMod, Comp, BundledWrapper, props) {
    const safeProps = props && typeof props === "object" ? props : {};
    let el = ReactMod.createElement(Comp, safeProps);
    if (BundledWrapper && isValidReactComponent(BundledWrapper)) {
      el = ReactMod.createElement(BundledWrapper, null, el);
    }
    if (typeof wrapper === "function") {
      el = wrapper(ReactMod, el, safeProps);
    }
    return el;
  }

  const renderInst = (props) =>
    instRenderFn(makeElement(instReact, instComp, instBundledWrapper, props));
  const renderRaw = (props) =>
    rawRenderFn(makeElement(rawReact, rawComp, rawBundledWrapper, props));

  // Zero-hint React props synthesis from original `.tsx` source + imported types
  let synthesis = null;
  if (initialProps === undefined || scaleProps === undefined) {
    const extraTypeSources = collectImportedTypeSources(absTarget, {
      repoRoot: rawBundle.repoRoot,
    });
    synthesis = autoSynthesizeForFunction({
      sourceText: originalSource,
      filename: resolvedFilename,
      exportName,
      rawFn: (props) => renderRaw(props),
      inst,
      instFn: renderInst,
      extraTypeSources,
    });
  }

  const resolvedInitialProps =
    initialProps !== undefined
      ? initialProps
      : synthesis?.initialInput !== undefined
        ? synthesis.initialInput
        : {};
  const resolvedScale = scaleProps ?? synthesis.scaleInput;
  const resolvedVariants = schemaHint?.variants ?? synthesis?.seedVariants ?? [];
  const resolvedSchemaHint = {
    ...schemaHint,
    variants: resolvedVariants,
    paramNames: schemaHint?.paramNames ?? synthesis?.paramNames ?? ["props"],
    bodyHints: schemaHint?.bodyHints ?? synthesis?.bodyHints ?? null,
  };

  const invokeRender = (fn, inp) => invokeSynthesized(fn, inp);

  // 1. Concolic search over instrumented React render
  const search = await concolicSearchAsync(
    async (props) => {
      inst.resetTrace();
      const t0 = performance.now();
      let ok = true;
      let error = null;
      try {
        invokeRender(renderInst, props);
      } catch (e) {
        ok = false;
        error = String(e?.message ?? e);
      }
      return { trace: inst.trace, ok, error, durationMs: performance.now() - t0 };
    },
    {
      initialInput: resolvedInitialProps,
      seedVariants: resolvedVariants,
      mutateFromBranch: makeGenericMutator(inst.branchMeta, resolvedSchemaHint),
      branchMeta: inst.branchMeta,
      bodyRegexes: inst.bodyRegexes ?? [],
      schemaHint: resolvedSchemaHint,
      maxSteps,
    },
  );

  const bestProps = search.best ? search.best.input : resolvedInitialProps;

  // Verify real HTML rendering on the discovered worst-case props
  let sampleHtml = "";
  try {
    sampleHtml = String(invokeRender(renderRaw, bestProps) ?? "");
  } catch {
    sampleHtml = "";
  }

  // 2. Parametric scaling at smallNs on instrumented React render
  const scaling = await measureParametricScalingAsync({
    inst,
    instFn: renderInst,
    invoke: invokeRender,
    templateInput: bestProps,
    scaleSymbolicInput: resolvedScale,
    smallNs,
  });

  // 3. Real V8 CPU calibration at calN on uninstrumented React render
  const calN = smallNs[smallNs.length - 1];
  const calProps = resolvedScale(bestProps, calN);
  const calProfile = await captureRealV8Profile(() => invokeRender(renderRaw, calProps), {
    minDurationMs: calibrationDurationMs,
    samplingIntervalUs,
  });

  // 4. Adaptive largeN crossover recommendation + frame-level V8 projection
  const largeNRec = recommendLargeN({
    globalAlpha: scaling.globalAlpha,
    calN,
    defaultLargeN: typeof largeN === "number" ? largeN : 500,
    fnAlphas: scaling.fnAlphas,
    calHotspots: calProfile.hotspots,
  });
  const effectiveLargeN = largeN === "auto" ? largeNRec.recommendedLargeN : largeN;

  const projection = projectV8Profile({
    rawProfile: calProfile.profile,
    calN,
    largeN: effectiveLargeN,
    calPerCallMs: calProfile.perCallMs,
    fnAlphas: scaling.fnAlphas,
    globalAlpha: scaling.globalAlpha,
    sourceMapMapper: rawBundle.mapper ?? null,
    bundleUrl: execFilename,
  });

  const seedCost = search.discovered[0]?.cost ?? 0;
  const bestCost = search.best?.cost ?? 0;

  return {
    filename: resolvedFilename,
    exportName,
    react: {
      componentName: exportName,
      renderMode,
      isMemoOrExotic: typeof rawComp !== "function",
      sampleHtmlBytes: Buffer.byteLength(sampleHtml, "utf8"),
      sampleHtmlPreview: sampleHtml.slice(0, 240),
    },
    bundle: {
      bundled: true,
      platform: "browser",
      moduleCount: rawBundle.moduleCount,
      bundledLoc: rawBundle.bundledLoc,
      bundledBytes: rawBundle.bundledBytes,
      bundledKb: rawBundle.bundledKb,
      stubbedStylesCount: rawBundle.stubbedStylesCount,
      stubbedAssetsCount: rawBundle.stubbedAssetsCount,
      inputFiles: rawBundle.inputFiles,
      repoRoot: rawBundle.repoRoot,
      selectiveInstrumentation: Boolean(instBundle?.instrumented),
      ...(instBundle?.instrumented
        ? {
            instrumentedFileCount: instBundle.instrumented.instrumentedFileCount,
            skippedNodeModulesCount: instBundle.instrumented.skippedNodeModulesCount,
            instrumentationMs: instBundle.instrumented.instrumentationMs,
          }
        : {}),
    },
    synthesis: synthesis
      ? {
          autoSynthesized: true,
          paramCount: synthesis.paramCount,
          paramNames: synthesis.paramNames,
          seedVariantsCount: synthesis.seedVariants.length,
        }
      : { autoSynthesized: false },
    concolic: {
      pathsExplored: search.discovered.length,
      solverSolved: search.solverSolved ?? 0,
      unsatPruned: search.unsatPruned ?? 0,
      seedCost,
      bestCost,
      slowPathGain: seedCost > 0 ? +(bestCost / seedCost).toFixed(1) : 0,
      bestProps,
      scaleProps: resolvedScale,
    },
    scaling: {
      smallNs,
      globalAlpha: scaling.globalAlpha,
      globalR2: scaling.globalFit.r2,
      recommendedLargeN: largeNRec,
      symPoints: scaling.symPoints,
      fnAlphas: Object.fromEntries(
        [...scaling.fnAlphas.entries()].map(([fn, info]) => [
          fn,
          {
            alpha: info.alpha,
            callAlpha: info.callAlpha,
            r2: info.r2,
            isOpaqueWrapper: info.isOpaqueWrapper,
          },
        ]),
      ),
    },
    calibration: {
      calN,
      calPerCallMs: calProfile.perCallMs,
      iters: calProfile.iters,
      totalHits: calProfile.totalHits,
      rawHotspots: calProfile.hotspots,
    },
    projection: {
      largeN: effectiveLargeN,
      predictedLargeMs: projection.predictedLargeMs,
      effectiveScale: projection.effectiveScale,
      hotspots: projection.hotspots,
      frameScales: projection.frameScales,
    },
    cpuProfile: projection.cpuProfile,
  };
}
