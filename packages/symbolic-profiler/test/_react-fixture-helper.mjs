import fs from "node:fs";
import path from "node:path";

const MINI_REACT_INDEX = `
const REACT_ELEMENT = Symbol.for("react.element");
const REACT_FRAGMENT = Symbol.for("react.fragment");
const REACT_MEMO = Symbol.for("react.memo");
const REACT_FORWARD_REF = Symbol.for("react.forward_ref");
const REACT_PROVIDER = Symbol.for("react.provider");

const contextStack = new Map();

export const Fragment = REACT_FRAGMENT;

export function createElement(type, props, ...children) {
  const flatChildren = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;
  const nextProps = props ? { ...props } : {};
  if (flatChildren !== undefined && nextProps.children === undefined) {
    nextProps.children = flatChildren;
  }
  return { $$typeof: REACT_ELEMENT, type, props: nextProps };
}

export function memo(type, compare) {
  return { $$typeof: REACT_MEMO, type, compare: compare ?? null };
}

export function forwardRef(render) {
  return { $$typeof: REACT_FORWARD_REF, render };
}

export function createContext(defaultValue) {
  const ctx = {
    _currentValue: defaultValue,
    Provider: null,
  };
  ctx.Provider = { $$typeof: REACT_PROVIDER, _context: ctx };
  return ctx;
}

export function useContext(ctx) {
  const stack = contextStack.get(ctx);
  if (stack && stack.length > 0) return stack[stack.length - 1];
  return ctx?._currentValue;
}

export function useState(init) {
  const value = typeof init === "function" ? init() : init;
  return [value, () => {}];
}

export function useMemo(factory) {
  return factory();
}

export function useCallback(fn) {
  return fn;
}

export function useRef(init) {
  return { current: init };
}

export function useEffect() {}
export function useLayoutEffect() {}

export function useSyncExternalStore(_subscribe, getSnapshot, getServerSnapshot) {
  if (typeof getServerSnapshot === "function") return getServerSnapshot();
  return getSnapshot();
}

export function __pushContext(ctx, value) {
  let stack = contextStack.get(ctx);
  if (!stack) {
    stack = [];
    contextStack.set(ctx, stack);
  }
  stack.push(value);
}

export function __popContext(ctx) {
  const stack = contextStack.get(ctx);
  if (stack && stack.length > 0) stack.pop();
}

export default {
  Fragment,
  createElement,
  memo,
  forwardRef,
  createContext,
  useContext,
  useState,
  useMemo,
  useCallback,
  useRef,
  useEffect,
  useLayoutEffect,
  useSyncExternalStore,
  __pushContext,
  __popContext,
};
`;

const MINI_REACT_JSX_RUNTIME = `
import { Fragment, createElement } from "./index.js";
export { Fragment };
export function jsx(type, props, key) {
  const nextProps = key !== undefined ? { ...props, key } : props;
  return createElement(type, nextProps);
}
export const jsxs = jsx;
export const jsxDEV = jsx;
`;

const MINI_REACT_DOM_SERVER = `
import React from "react";

const REACT_FRAGMENT = Symbol.for("react.fragment");
const REACT_MEMO = Symbol.for("react.memo");
const REACT_FORWARD_REF = Symbol.for("react.forward_ref");
const REACT_PROVIDER = Symbol.for("react.provider");

function escapeHtml(str) {
  const s = String(str);
  if (!/[&<>"]/.test(s)) return s;
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderNode(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return escapeHtml(node);
  if (Array.isArray(node)) {
    let out = "";
    for (let i = 0; i < node.length; i++) out += renderNode(node[i]);
    return out;
  }
  if (typeof node !== "object") return "";

  const { type, props } = node;
  if (type === REACT_FRAGMENT) {
    return props ? renderNode(props.children) : "";
  }
  if (typeof type === "function") {
    return renderNode(type(props ?? {}));
  }
  if (type && typeof type === "object") {
    if (type.$$typeof === REACT_MEMO) {
      return renderNode(type.type(props ?? {}));
    }
    if (type.$$typeof === REACT_FORWARD_REF) {
      return renderNode(type.render(props ?? {}, null));
    }
    if (type.$$typeof === REACT_PROVIDER) {
      React.__pushContext(type._context, props?.value);
      try {
        return renderNode(props?.children);
      } finally {
        React.__popContext(type._context);
      }
    }
  }
  if (typeof type === "string") {
    let attrs = "";
    if (props) {
      for (const k in props) {
        if (k === "children" || k === "key" || k === "ref") continue;
        const v = props[k];
        if (v == null || typeof v === "function" || typeof v === "object") continue;
        const attrName = k === "className" ? "class" : k;
        if (typeof v === "boolean") {
          if (v) attrs += " " + attrName;
        } else {
          attrs += " " + attrName + '="' + escapeHtml(v) + '"';
        }
      }
    }
    const inner = props ? renderNode(props.children) : "";
    return "<" + type + attrs + ">" + inner + "</" + type + ">";
  }
  return "";
}

export function renderToStaticMarkup(element) {
  return renderNode(element);
}

export function renderToString(element) {
  return renderNode(element);
}

export default { renderToStaticMarkup, renderToString };
`;

const MINI_REACT_DOM_CLIENT = `
import { renderToStaticMarkup } from "./server.js";

export function createRoot(container) {
  return {
    render(element) {
      if (container) {
        container.innerHTML = renderToStaticMarkup(element);
      }
    },
    unmount() {
      if (container) container.innerHTML = "";
    },
  };
}

export default { createRoot };
`;

const MINI_ROUTER = `
import React from "react";

const RouterCtx = React.createContext({ pathname: "/" });

export function MemoryRouter({ initialEntries, children }) {
  const pathname = Array.isArray(initialEntries) && initialEntries[0] ? String(initialEntries[0]) : "/";
  return React.createElement(RouterCtx.Provider, { value: { pathname } }, children);
}

export function useLocation() {
  return React.useContext(RouterCtx);
}

export function Link({ to, className, children }) {
  return React.createElement("a", { href: String(to ?? "/"), className }, children);
}
`;

/**
 * Install self-contained lightweight `react`, `react-dom`, and `react-router-dom`
 * packages inside `<dir>/node_modules` so browser/React bundling tests run with
 * zero dependency on external sibling repositories.
 */
export function installMiniReactPackages(dir) {
  const nm = path.join(dir, "node_modules");

  const reactDir = path.join(nm, "react");
  fs.mkdirSync(reactDir, { recursive: true });
  fs.writeFileSync(
    path.join(reactDir, "package.json"),
    JSON.stringify({
      name: "react",
      version: "19.0.0-fixture",
      type: "module",
      main: "./index.js",
      exports: {
        ".": "./index.js",
        "./jsx-runtime": "./jsx-runtime.js",
        "./jsx-dev-runtime": "./jsx-runtime.js",
      },
    }),
  );
  fs.writeFileSync(path.join(reactDir, "index.js"), MINI_REACT_INDEX);
  fs.writeFileSync(path.join(reactDir, "jsx-runtime.js"), MINI_REACT_JSX_RUNTIME);

  const reactDomDir = path.join(nm, "react-dom");
  fs.mkdirSync(reactDomDir, { recursive: true });
  fs.writeFileSync(
    path.join(reactDomDir, "package.json"),
    JSON.stringify({
      name: "react-dom",
      version: "19.0.0-fixture",
      type: "module",
      main: "./client.js",
      exports: {
        ".": "./client.js",
        "./server": "./server.js",
        "./client": "./client.js",
      },
    }),
  );
  fs.writeFileSync(path.join(reactDomDir, "server.js"), MINI_REACT_DOM_SERVER);
  fs.writeFileSync(path.join(reactDomDir, "client.js"), MINI_REACT_DOM_CLIENT);

  const routerDir = path.join(nm, "react-router-dom");
  fs.mkdirSync(routerDir, { recursive: true });
  fs.writeFileSync(
    path.join(routerDir, "package.json"),
    JSON.stringify({
      name: "react-router-dom",
      version: "7.0.0-fixture",
      type: "module",
      main: "./index.js",
      exports: { ".": "./index.js" },
    }),
  );
  fs.writeFileSync(path.join(routerDir, "index.js"), MINI_ROUTER);

  return nm;
}
