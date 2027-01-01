import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const TYPE_CTX_KEY = "__perfLabTypeContext";

/**
 * Minimal ambient declarations for fast, zero-I/O single-file TypeChecker programs.
 * Gives `checker.getTypeAtLocation(node)` accurate types for built-in JS/Node/Web/Worker
 * primitives (`string`, `Array`, `RegExp`, `Buffer`, `Uint8Array`, `URLSearchParams`,
 * `Map`, `Set`, `IDBObjectStore`, `R2Bucket`, `KVNamespace`, `Date`, `Promise`, etc.)
 * without loading 10MB of `lib.dom.d.ts` or traversing `node_modules` per file.
 */
const AMBIENT_LIB_NAME = "__perf_lab_ambient__.d.ts";
const AMBIENT_LIB_TEXT = `
interface Object { toString(): string; valueOf(): Object; hasOwnProperty(v: PropertyKey): boolean; }
interface ObjectConstructor {
  keys(o: object): string[];
  entries<T>(o: { [s: string]: T } | ArrayLike<T>): [string, T][];
  entries(o: {}): [string, any][];
  values<T>(o: { [s: string]: T } | ArrayLike<T>): T[];
  values(o: {}): any[];
  assign<T extends {}, U>(target: T, source: U): T & U;
  create(o: object | null): any;
  freeze<T>(o: T): Readonly<T>;
}
declare var Object: ObjectConstructor;
interface Function { call(thisArg: any, ...argArray: any[]): any; apply(thisArg: any, argArray?: any): any; bind(thisArg: any, ...argArray: any[]): any; }
interface String {
  readonly length: number;
  charAt(pos: number): string;
  charCodeAt(index: number): number;
  includes(searchString: string, position?: number): boolean;
  indexOf(searchString: string, position?: number): number;
  lastIndexOf(searchString: string, position?: number): number;
  slice(start?: number, end?: number): string;
  substring(start: number, end?: number): string;
  split(separator: string | RegExp, limit?: number): string[];
  trim(): string;
  toLowerCase(): string;
  toUpperCase(): string;
  startsWith(searchString: string, position?: number): boolean;
  endsWith(searchString: string, endPosition?: number): boolean;
  replace(searchValue: string | RegExp, replaceValue: string | ((...args: any[]) => string)): string;
  replaceAll(searchValue: string | RegExp, replaceValue: string | ((...args: any[]) => string)): string;
  match(regexp: string | RegExp): RegExpMatchArray | null;
}
interface StringConstructor { new(value?: any): String; (value?: any): string; fromCharCode(...codes: number[]): string; fromCodePoint(...codePoints: number[]): string; }
declare var String: StringConstructor;
interface Number { toString(radix?: number): string; toFixed(fractionDigits?: number): string; }
interface Boolean { valueOf(): boolean; }
interface BigInt { toString(radix?: number): string; }
interface BigIntConstructor { (value: bigint | boolean | number | string): bigint; }
declare var BigInt: BigIntConstructor;
interface Symbol {}
interface Array<T> {
  length: number;
  push(...items: T[]): number;
  pop(): T | undefined;
  shift(): T | undefined;
  unshift(...items: T[]): number;
  slice(start?: number, end?: number): T[];
  splice(start: number, deleteCount?: number, ...items: T[]): T[];
  includes(searchElement: T, fromIndex?: number): boolean;
  indexOf(searchElement: T, fromIndex?: number): number;
  lastIndexOf(searchElement: T, fromIndex?: number): number;
  find<S extends T>(predicate: (value: T, index: number, obj: T[]) => value is S): S | undefined;
  find(predicate: (value: T, index: number, obj: T[]) => unknown): T | undefined;
  findIndex(predicate: (value: T, index: number, obj: T[]) => unknown): number;
  some(predicate: (value: T, index: number, array: T[]) => unknown): boolean;
  every(predicate: (value: T, index: number, array: T[]) => unknown): boolean;
  filter<S extends T>(predicate: (value: T, index: number, array: T[]) => value is S): S[];
  filter(predicate: (value: T, index: number, array: T[]) => unknown): T[];
  map<U>(callbackfn: (value: T, index: number, array: T[]) => U): U[];
  forEach(callbackfn: (value: T, index: number, array: T[]) => void): void;
  reduce<U>(callbackfn: (previousValue: U, currentValue: T, currentIndex: number, array: T[]) => U, initialValue: U): U;
  join(separator?: string): string;
  concat(...items: (T | ConcatArray<T>)[]): T[];
  sort(compareFn?: (a: T, b: T) => number): this;
  [n: number]: T;
}
interface ReadonlyArray<T> {
  readonly length: number;
  slice(start?: number, end?: number): T[];
  includes(searchElement: T, fromIndex?: number): boolean;
  indexOf(searchElement: T, fromIndex?: number): number;
  find(predicate: (value: T, index: number, obj: readonly T[]) => unknown): T | undefined;
  some(predicate: (value: T, index: number, array: readonly T[]) => unknown): boolean;
  map<U>(callbackfn: (value: T, index: number, array: readonly T[]) => U): U[];
  filter(predicate: (value: T, index: number, array: readonly T[]) => unknown): T[];
  [n: number]: T;
}
interface ConcatArray<T> { readonly length: number; readonly [n: number]: T; slice(start?: number, end?: number): T[]; }
interface ArrayConstructor { isArray(arg: any): arg is any[]; from<T>(iterable: Iterable<T> | ArrayLike<T>): T[]; }
declare var Array: ArrayConstructor;
interface ArrayLike<T> { readonly length: number; readonly [n: number]: T; }
interface Iterable<T> { [Symbol.iterator](): Iterator<T>; }
interface Iterator<T> { next(): { value: T; done?: boolean }; }
interface RegExpMatchArray extends Array<string> { index?: number; input?: string; groups?: Record<string, string>; }
interface RegExpExecArray extends Array<string> { index: number; input: string; groups?: Record<string, string>; }
interface RegExp {
  readonly source: string;
  readonly flags: string;
  readonly global: boolean;
  readonly ignoreCase: boolean;
  readonly multiline: boolean;
  lastIndex: number;
  exec(string: string): RegExpExecArray | null;
  test(string: string): boolean;
}
interface RegExpConstructor { new(pattern: RegExp | string, flags?: string): RegExp; (pattern: RegExp | string, flags?: string): RegExp; }
declare var RegExp: RegExpConstructor;
interface Date {
  toISOString(): string;
  toUTCString(): string;
  toDateString(): string;
  toTimeString(): string;
  getTime(): number;
}
interface DateConstructor { new(value?: number | string | Date): Date; now(): number; }
declare var Date: DateConstructor;
interface PromiseLike<T> { then<TResult1 = T, TResult2 = never>(onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null, onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null): PromiseLike<TResult1 | TResult2>; }
interface Promise<T> {
  then<TResult1 = T, TResult2 = never>(onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null, onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null): Promise<TResult1 | TResult2>;
  catch<TResult = never>(onrejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null): Promise<T | TResult>;
  finally(onfinally?: (() => void) | null): Promise<T>;
}
interface PromiseConstructor {
  new<T>(executor: (resolve: (value: T | PromiseLike<T>) => void, reject: (reason?: any) => void) => void): Promise<T>;
  all<T>(values: Iterable<T | PromiseLike<T>>): Promise<Awaited<T>[]>;
  allSettled<T>(values: Iterable<T | PromiseLike<T>>): Promise<any[]>;
  race<T>(values: Iterable<T | PromiseLike<T>>): Promise<Awaited<T>>;
  resolve<T>(value: T | PromiseLike<T>): Promise<Awaited<T>>;
  reject<T = never>(reason?: any): Promise<T>;
}
declare var Promise: PromiseConstructor;
type Awaited<T> = T extends PromiseLike<infer U> ? Awaited<U> : T;
type Record<K extends keyof any, T> = { [P in K]: T };
type Partial<T> = { [P in keyof T]?: T[P] };
type Readonly<T> = { readonly [P in keyof T]: T[P] };
type Pick<T, K extends keyof T> = { [P in K]: T[P] };
type Omit<T, K extends keyof any> = Pick<T, Exclude<keyof T, K>>;
type Exclude<T, U> = T extends U ? never : T;
type PropertyKey = string | number | symbol;
interface Map<K, V> {
  readonly size: number;
  get(key: K): V | undefined;
  set(key: K, value: V): this;
  has(key: K): boolean;
  delete(key: K): boolean;
  clear(): void;
  keys(): Iterable<K>;
  values(): Iterable<V>;
  entries(): Iterable<[K, V]>;
}
interface ReadonlyMap<K, V> {
  readonly size: number;
  get(key: K): V | undefined;
  has(key: K): boolean;
  keys(): Iterable<K>;
  values(): Iterable<V>;
  entries(): Iterable<[K, V]>;
}
interface MapConstructor { new<K = any, V = any>(entries?: readonly (readonly [K, V])[] | null): Map<K, V>; }
declare var Map: MapConstructor;
interface Set<T> {
  readonly size: number;
  add(value: T): this;
  has(value: T): boolean;
  delete(value: T): boolean;
  clear(): void;
  values(): Iterable<T>;
}
interface SetConstructor { new<T = any>(values?: readonly T[] | null): Set<T>; }
declare var Set: SetConstructor;
interface WeakMap<K extends object, V> { get(key: K): V | undefined; set(key: K, value: V): this; has(key: K): boolean; delete(key: K): boolean; }
interface WeakMapConstructor { new<K extends object = object, V = any>(): WeakMap<K, V>; }
declare var WeakMap: WeakMapConstructor;
interface ArrayBuffer { readonly byteLength: number; slice(begin: number, end?: number): ArrayBuffer; }
interface ArrayBufferView { readonly buffer: ArrayBuffer; readonly byteLength: number; readonly byteOffset: number; }
interface Uint8Array extends ArrayBufferView {
  readonly length: number;
  subarray(begin?: number, end?: number): Uint8Array;
  slice(start?: number, end?: number): Uint8Array;
  [index: number]: number;
}
interface Uint8ArrayConstructor { new(length: number): Uint8Array; new(array: ArrayLike<number> | ArrayBuffer): Uint8Array; }
declare var Uint8Array: Uint8ArrayConstructor;
interface Buffer extends Uint8Array {
  toString(encoding?: string, start?: number, end?: number): string;
  subarray(start?: number, end?: number): Buffer;
  indexOf(value: string | number | Uint8Array, byteOffset?: number): number;
}
interface BufferConstructor {
  from(value: string | ArrayBuffer | Uint8Array | readonly number[], encoding?: string): Buffer;
  concat(list: readonly Uint8Array[], totalLength?: number): Buffer;
  alloc(size: number): Buffer;
  isBuffer(obj: any): obj is Buffer;
}
declare var Buffer: BufferConstructor;
interface URLSearchParams {
  append(name: string, value: string): void;
  set(name: string, value: string): void;
  get(name: string): string | null;
  toString(): string;
}
interface URLSearchParamsConstructor { new(init?: string | Record<string, string> | string[][] | URLSearchParams): URLSearchParams; }
declare var URLSearchParams: URLSearchParamsConstructor;
interface URL { href: string; origin: string; pathname: string; search: string; searchParams: URLSearchParams; toString(): string; }
interface URLConstructor { new(url: string, base?: string | URL): URL; }
declare var URL: URLConstructor;
interface IDBRequest<T = any> { result: T; }
interface IDBObjectStore { get(query: any): IDBRequest; getAllKeys(): IDBRequest; put(value: any): IDBRequest; }
interface IDBTransaction { objectStore(name: string): IDBObjectStore; }
interface IDBDatabase { readonly objectStoreNames: string[]; transaction(storeNames: string | string[], mode?: string): IDBTransaction; }
interface R2Bucket { get(key: string): Promise<any>; head(key: string): Promise<any>; put(key: string, value: any): Promise<any>; }
interface KVNamespace { get(key: string): Promise<any>; put(key: string, value: any): Promise<void>; }
interface Disposable { [Symbol.dispose](): void; }
interface AsyncDisposable { [Symbol.asyncDispose](): Promise<void>; }
`;

let cachedAmbientSf = null;
function getAmbientLibSf() {
  if (!cachedAmbientSf) {
    cachedAmbientSf = ts.createSourceFile(
      AMBIENT_LIB_NAME,
      AMBIENT_LIB_TEXT,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
  }
  return cachedAmbientSf;
}

const COMPILER_OPTIONS = {
  target: ts.ScriptTarget.Latest,
  module: ts.ModuleKind.ESNext,
  jsx: ts.JsxEmit.Preserve,
  allowJs: true,
  checkJs: false,
  noEmit: true,
  noResolve: true,
  noLib: true,
  skipLibCheck: true,
  skipDefaultLibCheck: true,
  strictNullChecks: false,
};

/**
 * Create a fast, cached single-file TypeScript `TypeChecker` bound directly to
 * the exact `ts.SourceFile` AST instance being analyzed (zero re-parsing, zero
 * disk I/O, ~1-2ms per file on demand).
 */
export function getFileTypeChecker(sf) {
  if (!sf) return null;
  const cache = globalThis[TYPE_CTX_KEY];
  if (cache && cache.has(sf)) return cache.get(sf);

  const fileName = sf.fileName || "file.ts";
  const ambientSf = getAmbientLibSf();
  const host = {
    getSourceFile(name) {
      if (name === fileName) return sf;
      if (name === AMBIENT_LIB_NAME) return ambientSf;
      return undefined;
    },
    writeFile() {},
    getDefaultLibFileName: () => AMBIENT_LIB_NAME,
    useCaseSensitiveFileNames: () => true,
    getCanonicalFileName: (f) => f,
    getCurrentDirectory: () => "",
    getNewLine: () => "\n",
    fileExists: (name) => name === fileName || name === AMBIENT_LIB_NAME,
    readFile: () => undefined,
  };

  let checker = null;
  try {
    const program = ts.createProgram([fileName, AMBIENT_LIB_NAME], COMPILER_OPTIONS, host);
    checker = program.getTypeChecker();
  } catch {
    checker = null;
  }
  if (cache) cache.set(sf, checker);
  return checker;
}

/**
 * Run `fn` with a scan-scoped TypeChecker cache (keyed by `SourceFile` identity
 * via WeakMap so GC reclaims entries automatically when SourceFiles are released).
 */
export function withTypeContext(fn) {
  const prev = globalThis[TYPE_CTX_KEY];
  const cache = prev ?? new WeakMap();
  globalThis[TYPE_CTX_KEY] = cache;
  try {
    return fn();
  } finally {
    if (!prev) {
      delete globalThis[TYPE_CTX_KEY];
    }
  }
}

function unwrapNullableUnion(type) {
  if (!type) return [];
  if (type.isUnion()) {
    return type.types.filter(
      (t) => !(t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void)),
    );
  }
  if (type.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void)) return [];
  return [type];
}

function isUnknownOrAny(type) {
  if (!type) return true;
  return Boolean(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never));
}

function hasExplicitNonStringTypeAnnotation(node) {
  if (!ts.isIdentifier(node)) return false;
  const name = node.text;
  let cur = node.parent;
  while (cur) {
    if (ts.isFunctionLike(cur)) {
      const param = cur.parameters?.find((p) => ts.isIdentifier(p.name) && p.name.text === name);
      if (param?.type) {
        if (
          ts.isTypeReferenceNode(param.type) &&
          ts.isIdentifier(param.type.typeName) &&
          param.type.typeName.text !== "String"
        ) {
          return true;
        }
        return false;
      }
    }
    if (ts.isBlock(cur) || ts.isSourceFile(cur)) {
      for (const st of cur.statements) {
        if (ts.isVariableStatement(st)) {
          for (const d of st.declarationList.declarations) {
            if (ts.isIdentifier(d.name) && d.name.text === name && d.type) {
              if (
                ts.isTypeReferenceNode(d.type) &&
                ts.isIdentifier(d.type.typeName) &&
                d.type.typeName.text !== "String"
              ) {
                return true;
              }
              return false;
            }
          }
        }
      }
    }
    cur = cur.parent;
  }
  return false;
}

/**
 * True if TypeScript proves `node` has a string (or string-literal union) type;
 * false if proven non-string (e.g. Array<T>, or an imported external class annotation like `MagicString`);
 * null if any/unknown/unavailable.
 */
export function isStringType(sf, node) {
  const checker = getFileTypeChecker(sf);
  if (!checker || !node) return null;
  try {
    const parts = unwrapNullableUnion(checker.getTypeAtLocation(node));
    if (parts.length === 0 || parts.some(isUnknownOrAny)) {
      return hasExplicitNonStringTypeAnnotation(node) ? false : null;
    }
    const allString = parts.every((t) =>
      Boolean(
        t.flags &
        (ts.TypeFlags.String |
          ts.TypeFlags.StringLiteral |
          ts.TypeFlags.TemplateLiteral |
          ts.TypeFlags.StringMapping),
      ),
    );
    return allString;
  } catch {
    return null;
  }
}

/**
 * True if TypeScript proves `node` is a Buffer, Uint8Array, ArrayBufferView, or ArrayBuffer;
 * false if proven another concrete type (e.g. URLSearchParams, bigint, number, string);
 * null if any/unknown/unavailable.
 */
export function isBufferOrTypedArrayType(sf, node) {
  const checker = getFileTypeChecker(sf);
  if (!checker || !node) return null;
  try {
    const parts = unwrapNullableUnion(checker.getTypeAtLocation(node));
    if (parts.length === 0 || parts.some(isUnknownOrAny)) return null;
    const BUFFER_NAMES = new Set([
      "Buffer",
      "Uint8Array",
      "Int8Array",
      "Uint16Array",
      "Int16Array",
      "Uint32Array",
      "Int32Array",
      "Float32Array",
      "Float64Array",
      "BigInt64Array",
      "BigUint64Array",
      "ArrayBufferView",
      "ArrayBuffer",
      "DataView",
    ]);
    let sawBuffer = false;
    for (const t of parts) {
      const name = t.symbol?.getName?.() ?? "";
      if (BUFFER_NAMES.has(name)) {
        sawBuffer = true;
      } else {
        return false;
      }
    }
    return sawBuffer;
  } catch {
    return null;
  }
}

/**
 * True if TypeScript proves `node` is a `RegExp`;
 * false if proven a non-RegExp concrete type (e.g. `{ source: string; flags: string }`);
 * null if any/unknown/unavailable.
 */
export function isRegExpType(sf, node) {
  const checker = getFileTypeChecker(sf);
  if (!checker || !node) return null;
  try {
    const parts = unwrapNullableUnion(checker.getTypeAtLocation(node));
    if (parts.length === 0 || parts.some(isUnknownOrAny)) return null;
    return parts.every((t) => (t.symbol?.getName?.() ?? "") === "RegExp");
  } catch {
    return null;
  }
}

/**
 * True if TypeScript proves `node` is an IndexedDB object (`IDBObjectStore`, `IDBTransaction`, `IDBDatabase`).
 */
export function isIndexedDbType(sf, node) {
  const checker = getFileTypeChecker(sf);
  if (!checker || !node) return null;
  try {
    const parts = unwrapNullableUnion(checker.getTypeAtLocation(node));
    if (parts.length === 0 || parts.some(isUnknownOrAny)) return null;
    const IDB_NAMES = new Set(["IDBObjectStore", "IDBTransaction", "IDBDatabase"]);
    return parts.some((t) => IDB_NAMES.has(t.symbol?.getName?.() ?? ""));
  } catch {
    return null;
  }
}

/**
 * True if TypeScript proves `node` is an in-memory collection or URLSearchParams
 * (`Map`, `ReadonlyMap`, `WeakMap`, `URLSearchParams`) rather than a database/SQLite handle.
 */
export function isInMemoryMapOrSearchParamsType(sf, node) {
  const checker = getFileTypeChecker(sf);
  if (!checker || !node) return null;
  try {
    const parts = unwrapNullableUnion(checker.getTypeAtLocation(node));
    if (parts.length === 0 || parts.some(isUnknownOrAny)) return null;
    const IN_MEM_NAMES = new Set(["Map", "ReadonlyMap", "WeakMap", "URLSearchParams"]);
    return parts.every((t) => IN_MEM_NAMES.has(t.symbol?.getName?.() ?? ""));
  } catch {
    return null;
  }
}

/**
 * Pure AST symbol-origin resolver for an identifier: checks `ImportDeclaration`,
 * `require(...)`, and top-level/local `ClassDeclaration` / `FunctionDeclaration`
 * in `sf` (zero regexes).
 * Returns `{ moduleSpecifier: string | null, importedName: string | null, isLocalClass: boolean }`.
 */
export function resolveIdentifierOrigin(sf, identName) {
  let moduleSpecifier = null;
  let importedName = null;
  let isLocalClass = false;

  for (const stmt of sf.statements) {
    if (ts.isClassDeclaration(stmt) && stmt.name?.text === identName) {
      isLocalClass = true;
    }
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.importClause
    ) {
      const mod = stmt.moduleSpecifier.text;
      if (stmt.importClause.name?.text === identName) {
        moduleSpecifier = mod;
        importedName = "default";
      }
      const nb = stmt.importClause.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const spec of nb.elements) {
          if (spec.name.text === identName) {
            moduleSpecifier = mod;
            importedName = (spec.propertyName ?? spec.name).text;
          }
        }
      } else if (nb && ts.isNamespaceImport(nb) && nb.name.text === identName) {
        moduleSpecifier = mod;
        importedName = "*";
      }
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          decl.initializer &&
          ts.isCallExpression(decl.initializer) &&
          ts.isIdentifier(decl.initializer.expression) &&
          decl.initializer.expression.text === "require" &&
          decl.initializer.arguments.length >= 1 &&
          ts.isStringLiteral(decl.initializer.arguments[0])
        ) {
          const mod = decl.initializer.arguments[0].text;
          if (ts.isIdentifier(decl.name) && decl.name.text === identName) {
            moduleSpecifier = mod;
            importedName = "*";
          } else if (ts.isObjectBindingPattern(decl.name)) {
            for (const el of decl.name.elements) {
              if (ts.isIdentifier(el.name) && el.name.text === identName) {
                moduleSpecifier = mod;
                importedName =
                  el.propertyName && ts.isIdentifier(el.propertyName)
                    ? el.propertyName.text
                    : el.name.text;
              }
            }
          }
        }
      }
    }
  }

  return { moduleSpecifier, importedName, isLocalClass };
}

const IMPORTED_SF_CACHE = new Map();

function loadRelativeTsSourceFile(fromFilePath, relSpecifier) {
  if (!fromFilePath || !relSpecifier || !relSpecifier.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFilePath), relSpecifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.d.ts`,
    base.replace(/\.[cm]?js$/, ".ts"),
    base.replace(/\.[cm]?js$/, ".tsx"),
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
    path.join(base, "index.d.ts"),
  ];
  for (const cand of candidates) {
    if (IMPORTED_SF_CACHE.has(cand)) {
      const cached = IMPORTED_SF_CACHE.get(cand);
      if (cached) return cached;
      continue;
    }
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        const text = fs.readFileSync(cand, "utf8");
        const parsed = ts.createSourceFile(
          cand,
          text,
          ts.ScriptTarget.Latest,
          true,
          cand.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
        );
        IMPORTED_SF_CACHE.set(cand, parsed);
        return parsed;
      }
    } catch {
      // ignore
    }
    IMPORTED_SF_CACHE.set(cand, null);
  }
  return null;
}

function isTupleTypeNode(typeNode, sf, filePath, depth = 0) {
  if (!typeNode || depth > 3) return false;
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return isTupleTypeNode(typeNode.type, sf, filePath, depth);
  }
  if (ts.isTypeOperatorNode(typeNode)) {
    // `readonly [number, number]`
    return isTupleTypeNode(typeNode.type, sf, filePath, depth);
  }
  if (ts.isTupleTypeNode(typeNode)) {
    // Must have no rest element (`[number, ...number[]]`)
    return typeNode.elements.every((el) => !ts.isRestTypeNode(el));
  }
  if (ts.isUnionTypeNode(typeNode)) {
    const nonNullish = typeNode.types.filter(
      (t) =>
        t.kind !== ts.SyntaxKind.UndefinedKeyword &&
        t.kind !== ts.SyntaxKind.NullKeyword &&
        !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword),
    );
    return (
      nonNullish.length > 0 && nonNullish.every((t) => isTupleTypeNode(t, sf, filePath, depth))
    );
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const typeName = typeNode.typeName.text;
    // Check same-file `type Foo = ...`
    for (const stmt of sf.statements) {
      if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === typeName) {
        return isTupleTypeNode(stmt.type, sf, filePath, depth + 1);
      }
    }
    // Check relative-imported `type Foo = ...`
    if (filePath) {
      const origin = resolveIdentifierOrigin(sf, typeName);
      if (origin.moduleSpecifier && origin.importedName && origin.importedName !== "*") {
        const targetSf = loadRelativeTsSourceFile(filePath, origin.moduleSpecifier);
        if (targetSf) {
          for (const stmt of targetSf.statements) {
            if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === origin.importedName) {
              return isTupleTypeNode(stmt.type, targetSf, targetSf.fileName, depth + 1);
            }
          }
        }
      }
    }
  }
  return false;
}

/**
 * Pure AST check: true if `expr` (e.g. `range` in `Math.min(...range)`) is annotated with
 * a fixed-length tuple type (such as `readonly [number, number]`), either inline, via a
 * same-file type alias, or via a relative-imported type alias (`AxisRange`, `NumberDomain`).
 */
export function isFixedTupleType(sf, expr, filePath = null) {
  if (!sf || !expr || !ts.isIdentifier(expr)) return false;
  const targetName = expr.text;
  let cur = expr.parent;
  while (cur) {
    if (ts.isFunctionLike(cur)) {
      for (const p of cur.parameters ?? []) {
        if (ts.isIdentifier(p.name) && p.name.text === targetName && p.type) {
          return isTupleTypeNode(p.type, sf, filePath);
        }
      }
    }
    if (ts.isBlock(cur) || ts.isSourceFile(cur)) {
      for (const stmt of cur.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const d of stmt.declarationList.declarations) {
            if (ts.isIdentifier(d.name) && d.name.text === targetName && d.type) {
              return isTupleTypeNode(d.type, sf, filePath);
            }
          }
        }
      }
    }
    cur = cur.parent;
  }
  return false;
}
