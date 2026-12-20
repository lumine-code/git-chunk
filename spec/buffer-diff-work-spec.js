const { Emitter } = require("lumine");
const { BufferDiffWork, acquire, getDiffInputs } = require("../lib/buffer-diff-work");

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

  beforeEach(() => {
    emitter = new Emitter();
    buffer = {
      text: "original",
      getLength: () => buffer.text.length,
      getText: jasmine.createSpy("getText").and.callFake(() => buffer.text),
      isDestroyed: () => false,
      revision: 0,
      pathRevision: 0,
      getTextRevision: () => buffer.revision,
      getPathRevision: () => buffer.pathRevision,
      onDidDestroy: (fn) => emitter.on("destroy", fn),
    };
    requests = [];
    repository = {
      getStatusEntry: jasmine.createSpy("getStatusEntry").and.returnValue(null),
      getStatusSnapshot: jasmine
        .createSpy("getStatusSnapshot")
        .and.returnValue({ head: { oid: "head" } }),
      getLineDiffsAsync: jasmine
        .createSpy("diff")
        .and.callFake(
          (path, text, options) =>
            new Promise((resolve, reject) =>
              requests.push({ path, text, ...options, resolve, reject }),
            ),
        ),
    };
    spyOn(lumine.repositories, "getBufferStatusSummary").and.returnValue({ canDiff: true });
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
    expect(second).toBe(first);
    expect(requests.length).toBe(1);
    expect(buffer.getText).toHaveBeenCalledTimes(1);
    requests[0].resolve([]);
    await first;
    await work.request(input);
    expect(requests.length).toBe(1);
    expect(buffer.getText).toHaveBeenCalledTimes(1);
  });

  it("rejects oversized source metadata before its full getter or repository transport", async () => {
    spyOn(buffer, "getLength").and.returnValue(512 * 1024 * 1024);
    expect(await work.request(input)).toEqual([]);
    expect(buffer.getText).not.toHaveBeenCalled();
    expect(repository.getLineDiffsAsync).not.toHaveBeenCalled();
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
    expect(requests.map(({ base }) => base)).toEqual(["index"]);
    for (const request of requests) request.resolve([hunk]);
    expect(await pending).toEqual([{ ...hunk, stage: "unstaged" }]);
  });

  it("runs only the newest revision after a burst, without cancelling the running diff", async () => {
    const first = work.request(input);
    const pending = [];
    for (let i = 0; i < 50; i++) {
      edit(`edit ${i}`);
      pending.push(work.request(input));
    }
    expect(requests.length).toBe(1);
    expect(buffer.getText).toHaveBeenCalledTimes(1);
    expect(requests[0].signal.aborted).toBe(false);
    requests[0].resolve([]);
    await first;
    await settle();
    expect(requests.length).toBe(2);
    expect(requests[1].text).toBe("edit 49");
    requests[1].resolve([]);
    const results = await Promise.all(pending);
    expect(results.slice(0, -1).every((result) => result === undefined)).toBe(true);
    expect(results.at(-1)).toEqual([]);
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
    expect(requests.length).toBe(1);
    clock = 250;
    edit("latest");
    const latest = work.request(input);
    expect(await second).toBeUndefined();
    tick(199);
    expect(requests.length).toBe(1);
    tick(1);
    expect(requests.length).toBe(2);
    expect(requests[1].text).toBe("latest");
    requests[1].resolve([]);
    await latest;
    tick(1000);
    edit("after idle");
    const next = work.request(input);
    expect(requests.length).toBe(3);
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
      expect(requests.length).toBe(1);
      tick(50);
    }
    expect(requests.length).toBe(2);
    expect(requests[1].text).toBe("typing 9");
    requests[1].resolve([]);
    await Promise.all(pending);
    expect(buffer.getText).toHaveBeenCalledTimes(2);
  });

  it("drops obsolete work before reading its hunks, including edits that undo themselves", async () => {
    const pending = work.request(input);
    edit("changed");
    edit("original");
    const stale = jasmine.createSpy("stale hunk").and.returnValue({ newStart: 1, newLines: 1 });
    requests[0].resolve(Object.defineProperty([], 0, { get: stale }));
    expect(await pending).toBeUndefined();
    expect(stale).not.toHaveBeenCalled();
  });

  it("retires running and queued comparisons after a path changes away and back", async () => {
    const first = work.request(input);
    edit("queued");
    const second = work.request(input);
    buffer.pathRevision += 2;
    requests[0].reject(
      Object.assign(new Error("obsolete"), { code: "ERR_GIT_LINE_DIFF_TOO_LARGE" }),
    );
    expect(await first).toBeUndefined();
    expect(await second).toBeUndefined();
    expect(buffer.getText).toHaveBeenCalledTimes(1);
    const next = work.request(input);
    requests[1].resolve([]);
    expect(await next).toEqual([]);
    buffer.pathRevision += 2;
    const afterMove = work.request(input);
    expect(requests.length).toBe(3);
    requests[2].resolve([]);
    expect(await afterMove).toEqual([]);
  });

  it("does not delay small comparisons", async () => {
    edit("one");
    const first = work.request(input);
    clock = 5;
    requests[0].resolve([]);
    await first;
    edit("two");
    const second = work.request(input);
    expect(requests.length).toBe(2);
    expect(timers.size).toBe(0);
    requests[1].resolve([]);
    await second;
  });

  it("does not cache a different index blob under a queued request's key", async () => {
    let oid = "A";
    repository.getStatusEntry.and.callFake(() => ({ indexBlobOid: oid, headBlobOid: oid }));
    edit("first");
    const first = work.request(captureInputs());
    clock = 50;
    requests[0].resolve([]);
    await first;

    edit("second");
    const delayed = work.request(captureInputs());
    expect(timers.size).toBe(1);
    oid = "B";
    tick(100);
    oid = "A";
    expect(requests.length).toBe(1);
    expect(buffer.getText).toHaveBeenCalledTimes(1);
    expect(await delayed).toBeUndefined();

    tick(200);
    const fresh = work.request(captureInputs());
    expect(requests.length).toBe(2);
    requests[1].resolve([]);
    expect(await fresh).toEqual([]);
  });

  it("checks a clean file's HEAD when a previous comparison releases the queue", async () => {
    const first = work.request(input);
    edit("second");
    const queued = work.request(input);
    repository.getStatusSnapshot.and.returnValue({ head: { oid: "new" } });
    requests[0].resolve([]);
    await first;
    expect(requests.length).toBe(1);
    expect(await queued).toBeUndefined();
  });

  it("does not reuse a result after a path or Git baseline changes", async () => {
    const first = work.request(input);
    requests[0].resolve([]);
    await first;
    const next = work.request({ ...input, inputs: "new index" });
    expect(requests.length).toBe(2);
    requests[1].resolve([]);
    await next;
    const moved = work.request({ ...input, editorPath: "/project/moved.txt" });
    expect(requests.length).toBe(3);
    requests[2].resolve([]);
    await moved;
  });

  it("only cancels shared work after the last pane releases its lease", async () => {
    const first = acquire(buffer, repository);
    const second = acquire(buffer, repository);
    const result = first.request(input);
    expect(second.request(input)).toBe(result);
    first.dispose();
    expect(requests[0].signal.aborted).toBe(false);
    second.dispose();
    expect(requests[0].signal.aborted).toBe(true);
    requests[0].resolve([]);
    expect(await result).toBeUndefined();
  });

  it("releases queued timers and requests when destroyed", async () => {
    edit("first");
    const first = work.request(input);
    clock = 100;
    requests[0].resolve([]);
    await first;
    edit("pending");
    const pending = work.request(input);
    expect(timers.size).toBe(1);
    work.destroy();
    expect(timers.size).toBe(0);
    expect(await pending).toBeUndefined();
    tick(1000);
    expect(requests.length).toBe(1);
  });

  it("recomputes an invalidated input even if the cancelled worker has not settled", async () => {
    const first = work.request(input);
    work.invalidate();
    const replacement = work.request(input);
    expect(replacement).not.toBe(first);
    expect(requests[0].signal.aborted).toBe(true);
    requests[0].resolve([]);
    expect(await first).toBeUndefined();
    await settle();
    expect(requests.length).toBe(2);
    requests[1].resolve([]);
    expect(await replacement).toEqual([]);
  });

  it("retries failed work instead of caching a failed or empty result", async () => {
    const first = work.request(input);
    const failed = expectAsync(first).toBeRejectedWithError("Git unavailable");
    requests[0].reject(new Error("Git unavailable"));
    await failed;
    const retry = work.request(input);
    expect(requests.length).toBe(2);
    requests[1].resolve([]);
    expect(await retry).toEqual([]);
  });

  it("clears the gutter after a comparison limit and retries on the next revision", async () => {
    const first = work.request(input);
    requests[0].reject(
      Object.assign(new Error("Too large"), { code: "ERR_GIT_LINE_DIFF_TOO_LARGE" }),
    );
    expect(await first).toEqual([]);
    expect(await work.request(input)).toEqual([]);
    expect(requests.length).toBe(1);

    edit("a revision that fits");
    const retry = work.request(input);
    expect(requests.length).toBe(2);
    requests[1].resolve([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }]);
    expect((await retry).length).toBe(1);
  });
});
