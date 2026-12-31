import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createLoggerProxy, profileTarget, scanDirectory } from "../src/index.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("exponential callback combinator (cartesianProduct) hits SYM_LOOP_LIMIT without OOM", async () => {
  const dir = makeTempDir("perf-lab-calcom-cartesian-");
  try {
    const file = path.join(dir, "cartesian.ts");
    fs.writeFileSync(
      file,
      `export const cartesianProduct = <T>(sets: T[][]): T[][] =>
  sets.reduce<T[][]>(
    (accSets, set) => accSets.flatMap((accSet) => set.map((value) => [...accSet, value])),
    [[]]
  );
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "cartesianProduct",
      repoRoot: dir,
      fastSweep: true,
      smallNs: [6, 12, 24],
    });
    assert.ok(res && !res.error, `expected clean profile without OOM, got: ${res?.error}`);
    assert.ok(res.scaling, "expected scaling metadata");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("export default class constructor synthesizes typed params and defaulted strings", async () => {
  const dir = makeTempDir("perf-lab-calcom-default-class-");
  try {
    const file = path.join(dir, "default-class.ts");
    fs.writeFileSync(
      file,
      `export interface LoggerLike {
  warn(msg: string): void;
  getSubLogger(opts?: { prefix?: string[] }): LoggerLike;
}
export default class SyncService {
  private log: LoggerLike;
  private apiKey: string;
  constructor(serviceName: string, apiKey = "", log: LoggerLike) {
    if (!apiKey) throw new Error("Api Key not present");
    this.apiKey = apiKey;
    this.log = log.getSubLogger({ prefix: [serviceName] });
    this.log.warn("init");
  }
  getKeyLength() {
    return this.apiKey.length;
  }
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "default.getKeyLength",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && !res.error, `expected default class method to profile, got: ${res?.error}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DI constructor with Pick<Logger, ...> and *Repository synthesizes proxies cleanly", async () => {
  const logger = createLoggerProxy();
  const sub = logger.getSubLogger({ prefix: ["test"] });
  assert.equal(typeof sub.warn, "function");

  const dir = makeTempDir("perf-lab-calcom-di-");
  try {
    const file = path.join(dir, "handler.ts");
    fs.writeFileSync(
      file,
      `interface ExternalLogger {
  warn(msg: string): void;
  error(msg: string): void;
  getSubLogger(opts: { prefix: string[] }): ExternalLogger;
}
interface BookingRepository {
  findById(id: number): Promise<{ id: number }[]>;
}
export interface HandlerDeps {
  logger: Pick<ExternalLogger, "warn" | "error" | "getSubLogger">;
  bookingRepository: BookingRepository;
}
export class BookingHandler {
  private log: Pick<ExternalLogger, "warn" | "error">;
  private repo: BookingRepository;
  constructor(deps: HandlerDeps) {
    this.log = deps.logger.getSubLogger({ prefix: ["BookingHandler"] });
    this.repo = deps.bookingRepository;
  }
  async handle(id: number) {
    this.log.warn("handling");
    return await this.repo.findById(id);
  }
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "BookingHandler.handle",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && !res.error, `expected DI handler to profile, got: ${res?.error}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("uninstalled fluent builder stubs support .length(), .name(), new Stub(), and missing relative codegen", async () => {
  const dir = makeTempDir("perf-lab-calcom-stubs-");
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "calcom-stub-fixture", private: true }),
      "utf8",
    );
    const file = path.join(dir, "schema.ts");
    fs.writeFileSync(
      file,
      `import z from "uninstalled-zod-like-pkg";
import { PrismaClient } from "./generated/prisma/client";
import { BookingStatus } from "./enums";

const csrfSchema = z.string().length(64, "Invalid token").name("csrf");
const client = new PrismaClient({ log: ["error"] });

export function checkToken(token: string) {
  return Boolean(csrfSchema && client && BookingStatus && token.length > 0);
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "checkToken",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(
      res && !res.error,
      `expected fluent stub + codegen fallback to profile, got: ${res?.error}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("synthetic globalThis.window from TSX files does not leak into subsequent server-only TS modules", async () => {
  const dir = makeTempDir("perf-lab-calcom-window-");
  try {
    fs.writeFileSync(
      path.join(dir, "a-client.tsx"),
      `export function ClientWidget(props: { label: string }) {
  return typeof window !== "undefined" ? props.label : "";
}
`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "b-server.ts"),
      `if (typeof window !== "undefined") {
  throw new Error("server module must not be imported on the client side");
}
export function computeServerValue(n: number) {
  return n * 2;
}
`,
      "utf8",
    );
    const sweep = await scanDirectory({
      dir,
      repoRoot: dir,
      maxTargets: 10,
    });
    assert.equal(
      sweep.targetsFailed,
      0,
      `expected 0 failures, got: ${JSON.stringify(sweep.summary?.failures)}`,
    );
    assert.equal(sweep.targetsProfiled, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
