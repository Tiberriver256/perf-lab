import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { getCachedSourceFile } from "../../cli/src/source-cache.mjs";

export const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  ".venv",
  "__pycache__",
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

const CODE_EXT_RE = /\.(tsx|jsx|ts|js|mts|cts|mjs|cjs)$/;
const JSX_EXT_RE = /\.(tsx|jsx)$/;
const STYLE_EXT_RE = /\.(css|scss)$/;
const SKIP_FILE_RE = /(\.test\.|\.spec\.|\.d\.ts$)/;

const MODAL_COMPONENT_RE = /(?<!OpenIn)(Modal|Dialog|Drawer|Lightbox|Sheet|Popover|Editor)$/;
const PRIMITIVE_IMPORT_RE =
  /^(?:@radix-ui\/|@base-ui\/|lucide-react(?:\/|$)|@headlessui\/|@floating-ui\/)/;
const UI_PRIMITIVE_PATH_RE =
  /(?:^|\/)components\/ui\/(?:dialog|modal|drawer|sheet|popover|dropdown-menu|tooltip|select)(?:\/|$|\.)/i;

const OPEN_GATE_NAME_RE = /(?:open|expand|show|visible|mount|collaps|active|toggle)/i;

const HIGH_FREQ_EVENTS = new Set(["scroll", "resize", "wheel", "mousemove", "pointermove"]);
const HIGH_FREQ_JSX_PROPS = new Map([
  ["onScroll", "scroll"],
  ["onWheel", "wheel"],
  ["onMouseMove", "mousemove"],
  ["onPointerMove", "pointermove"],
]);
const HIGH_FREQ_DOM_PROPS = new Map([
  ["onscroll", "scroll"],
  ["onresize", "resize"],
  ["onwheel", "wheel"],
  ["onmousemove", "mousemove"],
  ["onpointermove", "pointermove"],
]);

const TIMER_WRAPPER_RE =
  /(?:^|\.)(?:setTimeout|debounce|throttle|useDebounce|useThrottle|debounced|throttled)/i;

const LAYOUT_PROP_RE =
  /(?<![a-z-])(width|height|top|left|right|bottom|margin(?:-(?:top|right|bottom|left))?|padding(?:-(?:top|right|bottom|left))?)(?![a-z-])/i;
const TW_LAYOUT_TRANSITION_RE = /\btransition-\[([^\]]+)\]/g;
const DYNAMIC_MOTION_HINT_RE =
  /(?:progress|drawer|sidebar|panel|accordion|collaps|slider|bar|meter|sheet|expand|resize|splitter|width|height|drawer|modal|toast|banner)/i;

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (SKIP_FILE_RE.test(entry.name)) continue;
      if (CODE_EXT_RE.test(entry.name) || STYLE_EXT_RE.test(entry.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function getEnclosingFnName(node, sf) {
  let cur = node.parent;
  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name) return cur.name.text;
    if (ts.isMethodDeclaration(cur) && cur.name) return cur.name.getText(sf);
    if (ts.isFunctionExpression(cur) && cur.name) return cur.name.text;
    if (
      (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) &&
      cur.parent &&
      ts.isVariableDeclaration(cur.parent) &&
      ts.isIdentifier(cur.parent.name)
    ) {
      return cur.parent.name.text;
    }
    if (
      (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) &&
      cur.parent &&
      ts.isPropertyAssignment(cur.parent)
    ) {
      return cur.parent.name.getText(sf);
    }
    cur = cur.parent;
  }
  return "<top-level>";
}

function getScriptKind(file) {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".ts") || file.endsWith(".mts") || file.endsWith(".cts"))
    return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function isAlwaysOpenDetails(openingEl) {
  for (const attr of openingEl.attributes.properties) {
    if (!ts.isJsxAttribute(attr)) continue;
    const name = attr.name.getText();
    if (name !== "open") continue;
    if (!attr.initializer) return true; // <details open>
    if (
      ts.isJsxExpression(attr.initializer) &&
      attr.initializer.expression &&
      attr.initializer.expression.kind === ts.SyntaxKind.TrueKeyword
    ) {
      return true; // <details open={true}>
    }
  }
  return false;
}

function isInsideSummary(node, detailsNode) {
  let cur = node.parent;
  while (cur && cur !== detailsNode) {
    if (ts.isJsxElement(cur) && cur.openingElement.tagName.getText() === "summary") {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function isGatedByOpenState(node, detailsNode, sf) {
  let cur = node;
  while (cur && cur !== detailsNode) {
    const parent = cur.parent;
    if (!parent) break;
    if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
      parent.right === cur
    ) {
      if (OPEN_GATE_NAME_RE.test(parent.left.getText(sf))) return true;
    }
    if (
      ts.isConditionalExpression(parent) &&
      (parent.whenTrue === cur || parent.whenFalse === cur)
    ) {
      if (OPEN_GATE_NAME_RE.test(parent.condition.getText(sf))) return true;
    }
    if (
      ts.isIfStatement(parent) &&
      (parent.thenStatement === cur || parent.elseStatement === cur)
    ) {
      if (OPEN_GATE_NAME_RE.test(parent.expression.getText(sf))) return true;
    }
    cur = parent;
  }
  return false;
}

const RESPONSIVE_GATE_RE =
  /\b(?:isMobile|isDesktop|isTablet|isTouch|isSmallScreen|isCompact|isSSR|Breakpoint|MediaQuery)\b/i;

function isBooleanGatedJsx(jsxNode, sf) {
  let cur = jsxNode;
  while (cur && cur.parent) {
    const parent = cur.parent;
    if (ts.isFunctionLike(parent)) break;
    if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
      parent.right === cur
    ) {
      const leftText = parent.left.getText(sf);
      if (RESPONSIVE_GATE_RE.test(leftText)) {
        cur = parent;
        continue;
      }
      // Skip DOM ref attachment guards (`pickerTriggerRef.current && <Popover />` or `cellElement && <Popover />` initialized from `*.current`)
      if (/\.current\b/.test(leftText)) {
        cur = parent;
        continue;
      }
      if (ts.isIdentifier(parent.left)) {
        const escLeft = parent.left.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (
          new RegExp(`\\b(?:const|let|var)\\s+${escLeft}\\s*=[^;\\n]*\\.current\\b`).test(sf.text)
        ) {
          cur = parent;
          continue;
        }
      }
      // Skip mutually-exclusive mode/enum discriminants (`editorMode !== EditorMode.Code && <VisualEditor />`)
      if (
        ts.isBinaryExpression(parent.left) &&
        (parent.left.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          parent.left.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          parent.left.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
          parent.left.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken) &&
        (ts.isPropertyAccessExpression(parent.left.right) ||
          ts.isStringLiteral(parent.left.right) ||
          ts.isStringLiteral(parent.left.left))
      ) {
        cur = parent;
        continue;
      }
      // Skip component/permission/feature-flag blocks that render a trigger button alongside the modal
      // (e.g. `{!readOnly && <><Button onClick={...} /><ConfirmationModal /></>}`) or static config flags (`!== false`, `readOnly`, `canUpdate`).
      if (
        cur !== jsxNode &&
        /<(?:Button|PopupList\.Button|DrawerToggler|ModalToggler)\b|\bonClick\s*=/.test(
          cur.getText(sf),
        )
      ) {
        cur = parent;
        continue;
      }
      if (
        /!\s*readOnly\b|\bcan(?:Read|Write|Update|Delete)\b|!==\s*false\b|\bhasPersisted/i.test(
          leftText,
        )
      ) {
        cur = parent;
        continue;
      }
      return true;
    }
    if (
      ts.isConditionalExpression(parent) &&
      (parent.whenTrue === cur || parent.whenFalse === cur)
    ) {
      // The falsy/else branch of a ternary (`cond ? <A /> : <B />`) renders by default on initial mount
      // when `cond` starts falsy (`null`/`false`), so `React.lazy()` cannot defer it out of initial load.
      if (parent.whenFalse === cur) {
        cur = parent;
        continue;
      }
      if (RESPONSIVE_GATE_RE.test(parent.condition.getText(sf))) {
        cur = parent;
        continue;
      }
      // Skip happy-path error fallbacks (`error ? <ErrorView /> : <MainEditor />`)
      if (
        parent.whenFalse === cur &&
        ts.isIdentifier(parent.condition) &&
        /error|err/i.test(parent.condition.text)
      ) {
        cur = parent;
        continue;
      }
      // Skip equality-discriminant ternaries comparing against a string literal
      // (e.g. `typeName === 'discriminatedUnion' ? <SpecialEditor /> : <DefaultEditor />`),
      // which select between union branches rather than gating a modal behind a boolean open flag.
      if (
        ts.isBinaryExpression(parent.condition) &&
        (parent.condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          parent.condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken) &&
        (ts.isStringLiteral(parent.condition.right) ||
          ts.isStringLiteral(parent.condition.left) ||
          parent.whenFalse === cur)
      ) {
        cur = parent;
        continue;
      }
      return true;
    }
    if (
      ts.isIfStatement(parent) &&
      (parent.thenStatement === cur || parent.elseStatement === cur)
    ) {
      if (RESPONSIVE_GATE_RE.test(parent.expression.getText(sf))) {
        cur = parent;
        continue;
      }
      // Skip equality-discriminant type switches (`if (typeName === 'array') return <ZodArrayEditor />`),
      // which select between union branches rather than gating a modal behind a boolean open flag.
      if (
        ts.isBinaryExpression(parent.expression) &&
        (parent.expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          parent.expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken) &&
        (ts.isStringLiteral(parent.expression.right) || ts.isStringLiteral(parent.expression.left))
      ) {
        cur = parent;
        continue;
      }
      // Skip component-level early-guard returns rendering a trigger button alongside the modal
      // (`if (id) { return <Fragment><Button onClick={() => openModal(slug)} /><ConfirmationModal /></Fragment> }`)
      if (
        cur !== jsxNode &&
        /<(?:Button|PopupList\.Button|DrawerToggler|ModalToggler)\b|\bonClick\s*=/.test(
          cur.getText(sf),
        )
      ) {
        cur = parent;
        continue;
      }
      return true;
    }
    // Check early-return guard inside same block ONLY when the modal is the direct returned JSX
    // (`if (!open) return null; return <FooModal />;`), NOT when nested inside a parent layout
    // whose top-level early return gates the entire parent component.
    if (
      cur === jsxNode &&
      ts.isReturnStatement(parent) &&
      parent.parent &&
      ts.isBlock(parent.parent)
    ) {
      const stmts = parent.parent.statements;
      const idx = stmts.indexOf(parent);
      for (let i = 0; i < idx; i++) {
        const s = stmts[i];
        if (ts.isIfStatement(s) && containsReturnNull(s.thenStatement)) {
          return true;
        }
      }
    }
    cur = parent;
  }
  return false;
}

function containsReturnNull(stmt) {
  if (ts.isReturnStatement(stmt)) {
    return (
      !stmt.expression ||
      stmt.expression.kind === ts.SyntaxKind.NullKeyword ||
      stmt.expression.kind === ts.SyntaxKind.FalseKeyword
    );
  }
  if (ts.isBlock(stmt)) {
    return stmt.statements.some((s) => containsReturnNull(s));
  }
  return false;
}

function getHistoryWriteName(callNode, sf) {
  const expr = callNode.expression;
  if (ts.isIdentifier(expr) && expr.text === "setSearchParams") {
    return "setSearchParams";
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text;
    if (prop === "replaceState" || prop === "pushState") {
      const recv = expr.expression.getText(sf);
      if (
        recv === "history" ||
        recv === "window.history" ||
        recv === "globalThis.history" ||
        recv.endsWith(".history")
      ) {
        return `history.${prop}`;
      }
    }
  }
  return null;
}

function isWrappedInTimerOrDebounce(callNode, stopAtNode, sf) {
  let cur = callNode.parent;
  while (cur && cur !== stopAtNode) {
    if (ts.isCallExpression(cur)) {
      const callee = cur.expression.getText(sf);
      if (TIMER_WRAPPER_RE.test(callee)) return true;
    }
    cur = cur.parent;
  }
  return false;
}

function isDebounceWrappedHandlerExpr(expr, sf) {
  if (!expr) return false;
  if (ts.isCallExpression(expr)) {
    const callee = expr.expression.getText(sf);
    if (TIMER_WRAPPER_RE.test(callee)) return true;
  }
  return false;
}

function scanHandlerForHistoryWrites(handlerNode, eventName, relFile, sf, findings, seenLines) {
  if (!handlerNode || !ts.isFunctionLike(handlerNode) || !handlerNode.body) return;
  const fnName = getEnclosingFnName(handlerNode.body, sf);

  function walkBody(n) {
    if (ts.isCallExpression(n)) {
      const writeName = getHistoryWriteName(n, sf);
      if (writeName && !isWrappedInTimerOrDebounce(n, handlerNode, sf)) {
        const line = getLine(sf, n);
        const key = `${line}:${writeName}`;
        if (!seenLines.has(key)) {
          seenLines.add(key);
          findings.push({
            rule: "scroll-bound-history-write",
            severity: "high",
            score: 92,
            file: relFile,
            line,
            fn: fnName,
            message: `Direct \`${writeName}()\` inside \`${eventName}\` handler without debounce/throttle/setTimeout wrapper; can cause jank and browser history rate-limit errors`,
          });
        }
      }
    }
    ts.forEachChild(n, walkBody);
  }

  walkBody(handlerNode.body);
}

function scanCssFile(text, relFile, findings) {
  // Strip block comments while preserving line numbers
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  const lines = stripped.split("\n");
  for (let i = 0; i < lines.length; i++) {
    // Strip single-line // comments (SCSS)
    const line = lines[i].replace(/\/\/.*$/, "");
    const propMatch = line.match(/\b(transition|transition-property)\s*:\s*([^;{}]+)/i);
    if (!propMatch) continue;
    const declName = propMatch[1].toLowerCase();
    const value = propMatch[2].trim();
    if (/^none\b/i.test(value)) continue;
    if (
      declName === "transition" &&
      /\b0m?s\b/i.test(value) &&
      !/\b[1-9]\d*(?:\.\d+)?m?s\b|\b0?\.[1-9]\d*s\b/i.test(value)
    ) {
      continue;
    }
    const layoutMatch = value.match(LAYOUT_PROP_RE);
    if (layoutMatch) {
      findings.push({
        rule: "layout-thrashing-transition",
        severity: "medium",
        score: 76,
        file: relFile,
        line: i + 1,
        fn: "<css>",
        message: `CSS \`${declName}: ${value.slice(0, 80)}\` animates layout property \`${layoutMatch[1]}\`; prefer GPU-composited \`transform: scaleX()\` / \`translate()\``,
      });
    }
  }
}

function extractStringSnippets(expr) {
  const out = [];
  function walk(n) {
    if (!n) return;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      out.push({ text: n.text, node: n });
    } else if (ts.isTemplateExpression(n)) {
      out.push({ text: n.head.text, node: n });
      for (const span of n.templateSpans) {
        out.push({ text: span.literal.text, node: span.literal });
        walk(span.expression);
      }
    } else {
      ts.forEachChild(n, walk);
    }
  }
  walk(expr);
  return out;
}

function hasDynamicLayoutHint(openingEl, classText, sf) {
  if (DYNAMIC_MOTION_HINT_RE.test(classText)) return true;
  const tagName = openingEl.tagName.getText(sf);
  if (DYNAMIC_MOTION_HINT_RE.test(tagName)) return true;
  for (const attr of openingEl.attributes.properties) {
    if (!ts.isJsxAttribute(attr)) continue;
    const attrName = attr.name.getText(sf);
    const attrText = attr.getText(sf);
    if (attrName === "role" && /progressbar|slider|dialog|complementary|region/i.test(attrText))
      return true;
    if (
      attrName === "style" &&
      /\b(width|height|top|left|right|bottom|margin|padding|maxHeight|maxWidth)\b/.test(attrText)
    )
      return true;
    if (
      (attrName === "id" || attrName.startsWith("data-")) &&
      DYNAMIC_MOTION_HINT_RE.test(attrText)
    )
      return true;
  }
  return false;
}

function scanCodeFile(file, relFile, text, findings) {
  const isJsx = JSX_EXT_RE.test(file);
  const sf = getCachedSourceFile(file, text, getScriptKind(file));

  // --- Rule 2 prep: collect top-level static modal-like imports ---
  const modalImports = new Map(); // localName -> { moduleSpec, line, gatedUsages, ungatedUsages, firstFn }
  if (isJsx) {
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      if (!stmt.importClause || stmt.importClause.isTypeOnly) continue;
      const spec = stmt.moduleSpecifier.text;
      if (PRIMITIVE_IMPORT_RE.test(spec) || UI_PRIMITIVE_PATH_RE.test(spec)) continue;
      const importLine = getLine(sf, stmt);

      if (stmt.importClause.name) {
        const localName = stmt.importClause.name.text;
        if (MODAL_COMPONENT_RE.test(localName)) {
          modalImports.set(localName, {
            localName,
            moduleSpec: spec,
            line: importLine,
            gatedUsages: [],
            ungatedUsages: [],
          });
        }
      }
      const nb = stmt.importClause.namedBindings;
      if (nb && ts.isNamedImports(nb) && spec.startsWith(".")) {
        // If this import statement also imports non-modal symbols from the same module
        // (e.g. `import { Modal, useStyles2, useTheme2 } from '@grafana/ui'`), React.lazy()
        // cannot split that module out of the initial bundle.
        const hasNonModalSibling = nb.elements.some(
          (el) => !el.isTypeOnly && !MODAL_COMPONENT_RE.test(el.name.text),
        );
        if (!hasNonModalSibling) {
          for (const el of nb.elements) {
            if (el.isTypeOnly) continue;
            const localName = el.name.text;
            if (MODAL_COMPONENT_RE.test(localName)) {
              modalImports.set(localName, {
                localName,
                moduleSpec: spec,
                line: importLine,
                gatedUsages: [],
                ungatedUsages: [],
              });
            }
          }
        }
      }
    }
  }

  // --- Rule 3 prep: index local function definitions & debounce-wrapped variables ---
  const localFns = new Map(); // name -> FunctionLikeNode
  const debouncedVars = new Set();

  function indexLocalFns(node) {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      localFns.set(node.name.text, node);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (ts.isFunctionLike(node.initializer)) {
        localFns.set(node.name.text, node.initializer);
      } else if (isDebounceWrappedHandlerExpr(node.initializer, sf)) {
        debouncedVars.add(node.name.text);
      }
    }
    ts.forEachChild(node, indexLocalFns);
  }
  indexLocalFns(sf);

  const seenHistoryWrites = new Set();

  function resolveHandler(expr) {
    if (!expr) return null;
    if (isDebounceWrappedHandlerExpr(expr, sf)) return null;
    if (ts.isFunctionLike(expr)) return expr;
    if (ts.isIdentifier(expr)) {
      if (debouncedVars.has(expr.text)) return null;
      return localFns.get(expr.text) ?? null;
    }
    return null;
  }

  function walk(node) {
    // --- Rule 1: eager-closed-details ---
    if (isJsx && ts.isJsxElement(node)) {
      const tagName = node.openingElement.tagName.getText(sf);
      if (tagName === "details" && !isAlwaysOpenDetails(node.openingElement)) {
        let ungatedMapNode = null;
        function findUngatedMap(n) {
          if (ungatedMapNode) return;
          if (
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            n.expression.name.text === "map"
          ) {
            if (!isInsideSummary(n, node) && !isGatedByOpenState(n, node, sf)) {
              ungatedMapNode = n;
              return;
            }
          }
          ts.forEachChild(n, findUngatedMap);
        }
        for (const child of node.children) {
          findUngatedMap(child);
        }
        if (ungatedMapNode) {
          findings.push({
            rule: "eager-closed-details",
            severity: "high",
            score: 85,
            file: relFile,
            line: getLine(sf, node.openingElement),
            fn: getEnclosingFnName(node, sf),
            message: `<details> eagerly mounts a \`.map()\` list (L${getLine(sf, ungatedMapNode)}) without gating on open/expanded state; gate children behind open state to avoid mounting hidden DOM`,
          });
        }
      }
    }

    // --- Rule 2: track JSX usages of static modal-like imports ---
    if (isJsx && (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))) {
      if (ts.isIdentifier(node.tagName)) {
        const entry = modalImports.get(node.tagName.text);
        if (entry) {
          const jsxNode = ts.isJsxOpeningElement(node) ? node.parent : node;
          // Skip render-prop trigger wrappers (`<SeriesColorPicker>{({ ref, showColorPicker }) => ...}</SeriesColorPicker>`),
          // `keepMounted` drawers (always mounted in DOM), and data-presence inline trigger drawers (`{hpa && <HpaDrawer hpa={hpa}>...</HpaDrawer>}`).
          const isRenderPropTrigger =
            ts.isJsxElement(jsxNode) &&
            jsxNode.children.some(
              (ch) =>
                ts.isJsxExpression(ch) &&
                Boolean(ch.expression) &&
                ts.isFunctionLike(ch.expression),
            );
          const hasKeepMountedProp = node.attributes.properties.some(
            (attr) =>
              ts.isJsxAttribute(attr) &&
              /^(?:keepMounted|slug|drawerSlug|modalSlug|buttonText|buttonIcon|buttonLabel|buttonAriaLabel)$/.test(
                attr.name.getText(sf),
              ),
          );
          const isInlineTriggerDrawer =
            ts.isJsxElement(jsxNode) &&
            entry.localName.endsWith("Drawer") &&
            jsxNode.children.some((ch) => ts.isJsxElement(ch) || ts.isJsxSelfClosingElement(ch));
          const isInlinePopoverTrigger =
            entry.localName.endsWith("Popover") &&
            !node.attributes.properties.some(
              (attr) =>
                ts.isJsxAttribute(attr) && /^(?:open|isOpen|visible)$/i.test(attr.name.getText(sf)),
            ) &&
            jsxNode.parent &&
            ts.isJsxElement(jsxNode.parent);
          if (
            !isRenderPropTrigger &&
            !hasKeepMountedProp &&
            !isInlineTriggerDrawer &&
            !isInlinePopoverTrigger &&
            isBooleanGatedJsx(jsxNode, sf)
          ) {
            entry.gatedUsages.push({ line: getLine(sf, node), fn: getEnclosingFnName(node, sf) });
          } else {
            entry.ungatedUsages.push({ line: getLine(sf, node) });
          }
        }
      }

      // --- Rule 4 (JSX): layout-thrashing-transition in className / style ---
      const fnName = getEnclosingFnName(node, sf);
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr) || !attr.initializer) continue;
        const attrName = attr.name.getText(sf);

        if (attrName === "className" || attrName === "class") {
          const snippets = extractStringSnippets(attr.initializer);
          const combinedText = snippets.map((s) => s.text).join(" ");
          let reportedOnAttr = false;

          TW_LAYOUT_TRANSITION_RE.lastIndex = 0;
          let m;
          while ((m = TW_LAYOUT_TRANSITION_RE.exec(combinedText)) !== null) {
            const propMatch = m[1].match(LAYOUT_PROP_RE);
            if (propMatch) {
              findings.push({
                rule: "layout-thrashing-transition",
                severity: "medium",
                score: 76,
                file: relFile,
                line: getLine(sf, attr),
                fn: fnName,
                message: `Tailwind \`${m[0]}\` animates layout property \`${propMatch[1]}\`; prefer GPU-composited \`transform: scaleX()\` / \`translate()\``,
              });
              reportedOnAttr = true;
              break;
            }
          }

          if (!reportedOnAttr && /\btransition-all\b/.test(combinedText)) {
            if (hasDynamicLayoutHint(node, combinedText, sf)) {
              findings.push({
                rule: "layout-thrashing-transition",
                severity: "medium",
                score: 72,
                file: relFile,
                line: getLine(sf, attr),
                fn: fnName,
                message: `Tailwind \`transition-all\` on dynamic/progress/drawer element can animate layout properties; use specific compositor-only transitions (\`transition-transform\`, \`transform: scaleX()\` / \`translate()\`)`,
              });
            }
          }
        } else if (
          attrName === "style" &&
          ts.isJsxExpression(attr.initializer) &&
          attr.initializer.expression
        ) {
          const styleExpr = attr.initializer.expression;
          if (ts.isObjectLiteralExpression(styleExpr)) {
            for (const prop of styleExpr.properties) {
              if (!ts.isPropertyAssignment(prop)) continue;
              const pName = prop.name.getText(sf).replace(/^['"]|['"]$/g, "");
              if (pName !== "transition" && pName !== "transitionProperty") continue;
              const snippets = extractStringSnippets(prop.initializer);
              const val = snippets
                .map((s) => s.text)
                .join(" ")
                .trim();
              if (!val || /^none\b/i.test(val)) continue;
              if (
                pName === "transition" &&
                /\b0m?s\b/i.test(val) &&
                !/\b[1-9]\d*(?:\.\d+)?m?s\b|\b0?\.[1-9]\d*s\b/i.test(val)
              ) {
                continue;
              }
              const layoutMatch = val.match(LAYOUT_PROP_RE);
              if (layoutMatch) {
                findings.push({
                  rule: "layout-thrashing-transition",
                  severity: "medium",
                  score: 76,
                  file: relFile,
                  line: getLine(sf, prop),
                  fn: fnName,
                  message: `Inline style \`${pName}: "${val.slice(0, 80)}"\` animates layout property \`${layoutMatch[1]}\`; prefer GPU-composited \`transform: scaleX()\` / \`translate()\``,
                });
              }
            }
          }
        }
      }
    }

    // --- Rule 3: scroll-bound-history-write ---
    // 3a. addEventListener("scroll" | "resize" | "wheel" | "mousemove" | "pointermove", handler)
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "addEventListener" &&
      node.arguments.length >= 2 &&
      ts.isStringLiteral(node.arguments[0]) &&
      HIGH_FREQ_EVENTS.has(node.arguments[0].text)
    ) {
      const eventName = node.arguments[0].text;
      const handler = resolveHandler(node.arguments[1]);
      if (handler) {
        scanHandlerForHistoryWrites(handler, eventName, relFile, sf, findings, seenHistoryWrites);
      }
    }

    // 3b. window.onscroll = handler / el.onmousemove = handler
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      HIGH_FREQ_DOM_PROPS.has(node.left.name.text)
    ) {
      const eventName = HIGH_FREQ_DOM_PROPS.get(node.left.name.text);
      const handler = resolveHandler(node.right);
      if (handler) {
        scanHandlerForHistoryWrites(handler, eventName, relFile, sf, findings, seenHistoryWrites);
      }
    }

    // 3c. JSX onScroll={...} / onWheel={...} / onMouseMove={...} / onPointerMove={...}
    if (
      isJsx &&
      ts.isJsxAttribute(node) &&
      node.initializer &&
      ts.isJsxExpression(node.initializer)
    ) {
      const propName = node.name.getText(sf);
      const eventName = HIGH_FREQ_JSX_PROPS.get(propName);
      if (eventName && node.initializer.expression) {
        const handler = resolveHandler(node.initializer.expression);
        if (handler) {
          scanHandlerForHistoryWrites(handler, eventName, relFile, sf, findings, seenHistoryWrites);
        }
      }
    }

    ts.forEachChild(node, walk);
  }

  walk(sf);

  // Finalize Rule 2 findings
  const isRoutePageFile = /(?:^|\/)pages\/[^/]+\.[jt]sx$/i.test(relFile);
  for (const entry of modalImports.values()) {
    if (isRoutePageFile && entry.localName.endsWith("Editor")) continue;
    if (entry.gatedUsages.length > 0 && entry.ungatedUsages.length === 0) {
      const first = entry.gatedUsages[0];
      findings.push({
        rule: "static-import-gated-modal",
        severity: "high",
        score: 88,
        file: relFile,
        line: entry.line,
        fn: first.fn,
        message: `Static import \`${entry.localName}\` from "${entry.moduleSpec}" is only rendered behind a boolean gate (L${first.line}); use \`React.lazy()\` to keep it out of the initial bundle`,
      });
    }
  }
}

function buildSummary(findings) {
  const byRule = {};
  const bySeverity = {};
  for (const f of findings) {
    byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
    bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  }
  return { total: findings.length, byRule, bySeverity };
}

export function analyzeUiMountAndMotion(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) {
    collectFiles(path.join(rootDir, relDir), ignoreDirs, files);
  }

  const findings = [];

  for (const file of files) {
    const relFile = path.relative(rootDir, file);
    const text = fs.readFileSync(file, "utf8");
    if (STYLE_EXT_RE.test(file)) {
      scanCssFile(text, relFile, findings);
    } else {
      scanCodeFile(file, relFile, text, findings);
    }
  }

  findings.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);

  return {
    filesScanned: files.length,
    findings,
    summary: buildSummary(findings),
  };
}
