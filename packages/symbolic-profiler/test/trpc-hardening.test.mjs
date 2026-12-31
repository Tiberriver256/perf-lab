import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { profileTarget } from "../src/index.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("observable.subscribe stub emits via microtask so observableToPromise settles without TDZ", async () => {
  const dir = makeTempDir("perf-lab-trpc-observable-");
  try {
    const file = path.join(dir, "observable.ts");
    fs.writeFileSync(
      file,
      `export interface Unsubscribable {
  unsubscribe(): void;
}
export interface Observer<TValue, TError> {
  next: (value: TValue) => void;
  error: (err: TError) => void;
  complete: () => void;
}
export interface Observable<TValue, TError> {
  subscribe(observer: Partial<Observer<TValue, TError>>): Unsubscribable;
}
export function observableToPromise<TValue>(
  observable: Observable<TValue, unknown>,
): Promise<TValue> {
  return new Promise<TValue>((resolve, reject) => {
    let isDone = false;
    function onDone() {
      if (isDone) return;
      isDone = true;
      obs$.unsubscribe();
    }
    const obs$ = observable.subscribe({
      next(data) {
        isDone = true;
        resolve(data);
        onDone();
      },
      error(err) {
        reject(err);
      },
      complete() {
        onDone();
      },
    });
  });
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "observableToPromise",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && res.scaling, "expected observableToPromise to profile cleanly");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NodeJS | Web ReadableStream-esque union prefers pull-based getReader and settles stream consumers", async () => {
  const dir = makeTempDir("perf-lab-trpc-stream-union-");
  try {
    const file = path.join(dir, "jsonl.ts");
    fs.writeFileSync(
      file,
      `export interface NodeJSReadableStreamEsque {
  on(event: 'data', cb: (chunk: Uint8Array) => void): this;
  on(event: 'end', cb: () => void): this;
}
export interface WebReadableStreamEsque {
  getReader(): ReadableStreamDefaultReader<Uint8Array>;
}
export async function consumeJsonLine(opts: {
  from: NodeJSReadableStreamEsque | WebReadableStreamEsque;
}): Promise<unknown> {
  if ('getReader' in opts.from) {
    const reader = opts.from.getReader();
    const decoder = new TextDecoder();
    let acc = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      acc += decoder.decode(value, { stream: true });
    }
    return JSON.parse(acc.trim() || '{}');
  }
  return new Promise((resolve) => {
    const chunks: Uint8Array[] = [];
    opts.from.on('data', (c) => chunks.push(c));
    opts.from.on('end', () => resolve(chunks.length));
  });
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "consumeJsonLine",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && res.scaling, "expected consumeJsonLine to profile cleanly");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("generic Promise constraint resolves and preserves Promises across array scaling", async () => {
  const dir = makeTempDir("perf-lab-trpc-generic-promise-");
  try {
    const file = path.join(dir, "unpromise.ts");
    fs.writeFileSync(
      file,
      `export class RaceHelper {
  static async raceReferences<TPromise extends Promise<unknown>>(
    promises: readonly TPromise[],
  ): Promise<readonly [TPromise]> {
    const wrapped = promises.map((p) => p.then(() => [p] as const));
    return await Promise.race(wrapped);
  }
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "RaceHelper.raceReferences",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && res.scaling, "expected RaceHelper.raceReferences to profile cleanly");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
