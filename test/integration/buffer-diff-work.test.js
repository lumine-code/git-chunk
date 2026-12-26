const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter } = require("lumine");
const { BufferDiffWork, acquire, getDiffInputs } = require("../../lib/buffer-diff-work");

describe("shared buffer diff work", () => {
  let buffer, repository, emitter, requests, clock, timers, work, input;
  const editorPath = "/project/file.txt";
  function captureInputs() {
    const { key, statusEntry } = getDiffInputs(repository, editorPath);
    return { inputs: key, editorPath, statusEntry };
  }
  const settle = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  };

  beforeEach((t) => {
    emitter = new Emitter();
    buffer = {
      text: "original",
      getLength: () => buffer.text.length,
      getText: t.mock.fn(() => buffer.text),
      isDestroyed: () => false,
      revision: 0,
      pathRevision: 0,
      getTextRevision: () => buffer.revision,
      getPathRevision: () => buffer.pathRevision,
      onDidDestroy: (fn) => emitter.on("destroy", fn),
    };
    requests = [];
    repository = {
      getStatusEntry: t.mock.fn(() => null),
      getStatusSnapshot: t.mock.fn(
        ((value) => () => {
          return value;
        })({ head: { oid: "head" } }),
      ),
      getLineDiffsAsync: t.mock.fn(
        (path, text, options) =>
          new Promise((resolve, reject) =>
            requests.push({ path, text, ...options, resolve, reject }),
          ),
      ),
    };
    const getBufferStatusSummaryResult = { canDiff: true };
    t.mock.method(
      lumine.repositories,
      "getBufferStatusSummary",
      () => getBufferStatusSummaryResult,
    );
    input = captureInputs();
    clock = 0;
    timers = new Map();
    work = new BufferDiffWork(buffer, repository, {
      now: () => clock,
      schedule: (fn, delay) => {
        const id = {};
        timers.set(id, { fn, due: clock + delay });
        return id;
      },
      cancel: (id) => timers.delete(id),
    });
  });

  afterEach(() => {
    work.destroy();
    emitter.dispose();
  });

  function edit(text) {
    buffer.text = text;
    buffer.revision++;
  }
  function tick(ms) {
    clock += ms;
    for (const [id, timer] of [...timers])
      if (timer.due <= clock) {
        timers.delete(id);
        timer.fn();
      }
  }

  it("shares both pending and cached results without copying the buffer again", async () => {
    const first = work.request(input);
    const second = work.request(input);
    assert.equal(second, first);
    assert.equal(requests.length, 1);
    assert.equal(buffer.getText.mock.callCount(), 1);
    requests[0].resolve([]);
    await first;
    await work.request(input);
    assert.equal(requests.length, 1);
    assert.equal(buffer.getText.mock.callCount(), 1);
  });

  it("rejects oversized source metadata before its full getter or repository transport", async (t) => {
    const getLengthResult = 512 * 1024 * 1024;
    t.mock.method(buffer, "getLength", () => getLengthResult);
    assert.deepEqual(await work.request(input), []);
    assert.equal(buffer.getText.mock.callCount(), 0);
    assert.equal(repository.getLineDiffsAsync.mock.callCount(), 0);
  });

  it("transports the buffer only once when a staged rename keeps the same blob", async () => {
    const statusEntry = {
      staged: true,
      indexBlobOid: "same",
      headBlobOid: "same",
      originalPath: "previous.txt",
    };
    const pending = work.request({ ...input, statusEntry });
    const hunk = { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 };
    assert.deepEqual(
      requests.map(({ base }) => base),
      ["index"],
    );
    for (const request of requests) request.resolve([hunk]);
    assert.deepEqual(await pending, [{ ...hunk, stage: "unstaged" }]);
  });

  it("runs only the newest revision after a burst, without cancelling the running diff", async () => {
    const first = work.request(input);
    const pending = [];
    for (let i = 0; i < 50; i++) {
      edit(`edit ${i}`);
      pending.push(work.request(input));
    }
    assert.equal(requests.length, 1);
    assert.equal(buffer.getText.mock.callCount(), 1);
    assert.equal(requests[0].signal.aborted, false);
    requests[0].resolve([]);
    await first;
    await settle();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].text, "edit 49");
    requests[1].resolve([]);
    const results = await Promise.all(pending);
    assert.equal(
      results.slice(0, -1).every((result) => result === undefined),
      true,
    );
    assert.deepEqual(results.at(-1), []);
  });

  it("coalesces sustained typing after an expensive computation and resumes promptly after idle", async () => {
    edit("first");
    const first = work.request(input);
    clock = 100;
    edit("second");
    const second = work.request(input);
    clock = 180;
    requests[0].resolve([]);
    await first;
    await settle();
    assert.equal(requests.length, 1);
    clock = 250;
    edit("latest");
    const latest = work.request(input);
    assert.equal(await second, undefined);
    tick(199);
    assert.equal(requests.length, 1);
    tick(1);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].text, "latest");
    requests[1].resolve([]);
    await latest;
    tick(1000);
    edit("after idle");
    const next = work.request(input);
    assert.equal(requests.length, 3);
    requests[2].resolve([]);
    await next;
  });

  it("bounds the wait for a fresh revision during sustained typing after a slow diff", async () => {
    edit("first");
    const first = work.request(input);
    tick(150);
    requests[0].resolve([]);
    await first;
    const pending = [];
    for (let i = 0; i < 10; i++) {
      edit("typing " + i);
      pending.push(work.request(input));
      assert.equal(requests.length, 1);
      tick(50);
    }
    assert.equal(requests.length, 2);
    assert.equal(requests[1].text, "typing 9");
    requests[1].resolve([]);
    await Promise.all(pending);
    assert.equal(buffer.getText.mock.callCount(), 2);
  });

  it("drops obsolete work before reading its hunks, including edits that undo themselves", async (t) => {
    const pending = work.request(input);
    edit("changed");
    edit("original");
    const mockResult = { newStart: 1, newLines: 1 };
    const stale = t.mock.fn(() => mockResult);
    requests[0].resolve(Object.defineProperty([], 0, { get: stale }));
    assert.equal(await pending, undefined);
    assert.equal(stale.mock.callCount(), 0);
  });

  it("retires running and queued comparisons after a path changes away and back", async () => {
    const first = work.request(input);
    edit("queued");
    const second = work.request(input);
    buffer.pathRevision += 2;
    requests[0].reject(
      Object.assign(new Error("obsolete"), { code: "ERR_GIT_LINE_DIFF_TOO_LARGE" }),
    );
    assert.equal(await first, undefined);
    assert.equal(await second, undefined);
    assert.equal(buffer.getText.mock.callCount(), 1);
    const next = work.request(input);
    requests[1].resolve([]);
    assert.deepEqual(await next, []);
    buffer.pathRevision += 2;
    const afterMove = work.request(input);
    assert.equal(requests.length, 3);
    requests[2].resolve([]);
    assert.deepEqual(await afterMove, []);
  });

  it("does not delay small comparisons", async () => {
    edit("one");
    const first = work.request(input);
    clock = 5;
    requests[0].resolve([]);
    await first;
    edit("two");
    const second = work.request(input);
    assert.equal(requests.length, 2);
    assert.ok(timers.size === 0);
    requests[1].resolve([]);
    await second;
  });

  it("does not cache a different index blob under a queued request's key", async () => {
    let oid = "A";
    repository.getStatusEntry.mock.mockImplementation(() => ({
      indexBlobOid: oid,
      headBlobOid: oid,
    }));
    edit("first");
    const first = work.request(captureInputs());
    clock = 50;
    requests[0].resolve([]);
    await first;

    edit("second");
    const delayed = work.request(captureInputs());
    assert.equal(timers.size, 1);
    oid = "B";
    tick(100);
    oid = "A";
    assert.equal(requests.length, 1);
    assert.equal(buffer.getText.mock.callCount(), 1);
    assert.equal(await delayed, undefined);

    tick(200);
    const fresh = work.request(captureInputs());
    assert.equal(requests.length, 2);
    requests[1].resolve([]);
    assert.deepEqual(await fresh, []);
  });

  it("checks a clean file's HEAD when a previous comparison releases the queue", async () => {
    const first = work.request(input);
    edit("second");
    const queued = work.request(input);
    const mockResult2 = { head: { oid: "new" } };
    repository.getStatusSnapshot.mock.mockImplementation(() => mockResult2);
    requests[0].resolve([]);
    await first;
    assert.equal(requests.length, 1);
    assert.equal(await queued, undefined);
  });

  it("does not reuse a result after a path or Git baseline changes", async () => {
    const first = work.request(input);
    requests[0].resolve([]);
    await first;
    const next = work.request({ ...input, inputs: "new index" });
    assert.equal(requests.length, 2);
    requests[1].resolve([]);
    await next;
    const moved = work.request({ ...input, editorPath: "/project/moved.txt" });
    assert.equal(requests.length, 3);
    requests[2].resolve([]);
    await moved;
  });

  it("only cancels shared work after the last pane releases its lease", async () => {
    const first = acquire(buffer, repository);
    const second = acquire(buffer, repository);
    const result = first.request(input);
    assert.equal(second.request(input), result);
    first.dispose();
    assert.equal(requests[0].signal.aborted, false);
    second.dispose();
    assert.equal(requests[0].signal.aborted, true);
    requests[0].resolve([]);
    assert.equal(await result, undefined);
  });

  it("releases queued timers and requests when destroyed", async () => {
    edit("first");
    const first = work.request(input);
    clock = 100;
    requests[0].resolve([]);
    await first;
    edit("pending");
    const pending = work.request(input);
    assert.equal(timers.size, 1);
    work.destroy();
    assert.ok(timers.size === 0);
    assert.equal(await pending, undefined);
    tick(1000);
    assert.equal(requests.length, 1);
  });

  it("recomputes an invalidated input even if the cancelled worker has not settled", async () => {
    const first = work.request(input);
    work.invalidate();
    const replacement = work.request(input);
    assert.notEqual(replacement, first);
    assert.equal(requests[0].signal.aborted, true);
    requests[0].resolve([]);
    assert.equal(await first, undefined);
    await settle();
    assert.equal(requests.length, 2);
    requests[1].resolve([]);
    assert.deepEqual(await replacement, []);
  });

  it("retries failed work instead of caching a failed or empty result", async () => {
    const first = work.request(input);
    const failed = assert.rejects(first, { name: "Error", message: "Git unavailable" });
    requests[0].reject(new Error("Git unavailable"));
    await failed;
    const retry = work.request(input);
    assert.equal(requests.length, 2);
    requests[1].resolve([]);
    assert.deepEqual(await retry, []);
  });

  it("clears the gutter after a comparison limit and retries on the next revision", async () => {
    const first = work.request(input);
    requests[0].reject(
      Object.assign(new Error("Too large"), { code: "ERR_GIT_LINE_DIFF_TOO_LARGE" }),
    );
    assert.deepEqual(await first, []);
    assert.deepEqual(await work.request(input), []);
    assert.equal(requests.length, 1);

    edit("a revision that fits");
    const retry = work.request(input);
    assert.equal(requests.length, 2);
    requests[1].resolve([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }]);
    assert.equal((await retry).length, 1);
  });
});
