const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const os = require("os");
const captureFixture = require("../helpers/fixture");

describe("git-chunk updates during editing", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, view, projectPath, cleanup;

  beforeEach(async () => {
    cleanup = captureFixture();
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), "git-chunk-latency-"));
    fs.copySync(path.join(__dirname, "..", "fixtures", "working-dir"), projectPath);
    fs.moveSync(path.join(projectPath, "git.git"), path.join(projectPath, ".git"));
    await lumine.project.setPaths([projectPath]);
    globalThis.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open(path.join(projectPath, "sample.js"));
    const main = (await lumine.packages.activatePackage("git-chunk")).mainModule;
    view = main.markerLayer.views.get(editor);
    await conditionPromise(() => view.lastDiffInputs != null);
  });

  afterEach(async () => {
    await cleanup(projectPath);
    fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("updates an edit and undo without advancing the stopped-changing timer", async (t) => {
    const stopped = t.mock.fn();
    const subscription = editor.onDidStopChanging(stopped);
    try {
      editor.insertText("changed ");
      await conditionPromise(() => view.diffs.length > 0);
      assert.ok(editor.getMarkers().length > 0);
      assert.equal(stopped.mock.callCount(), 0);
      editor.undo();
      await conditionPromise(() => view.diffs.length === 0);
      assert.equal(editor.getMarkers().length, 0);
      assert.equal(stopped.mock.callCount(), 0);
    } finally {
      subscription.dispose();
    }
  });

  it("compares the final transaction text once rather than every intermediate edit", async (t) => {
    t.mock.method(view.repository, "getLineDiffsAsync");
    editor.transact(() => {
      editor.insertText("one");
      editor.insertText("two");
      editor.insertText("three");
    });
    assert.equal(view.repository.getLineDiffsAsync.mock.callCount(), 0);
    await conditionPromise(() => view.diffs.length > 0);
    assert.equal(view.repository.getLineDiffsAsync.mock.callCount(), 1);
    assert.equal(
      view.repository.getLineDiffsAsync.mock.calls.at(-1).arguments[1],
      editor.getText(),
    );
  });

  it("does not wait for a typing pause between successive edits", async (t) => {
    const stopped = t.mock.fn();
    const subscription = editor.onDidStopChanging(stopped);
    const updated = t.mock.fn();
    const diffsSubscription = view.onDidUpdateDiffs(updated);
    try {
      for (let index = 0; index < 4; index++) {
        const previousCount = updated.mock.callCount();
        editor.insertText("x");
        await conditionPromise(() => updated.mock.callCount() > previousCount);
        assert.equal(stopped.mock.callCount(), 0);
      }
    } finally {
      subscription.dispose();
      diffsSubscription.dispose();
    }
  });

  it("cancels a queued comparison when the view is destroyed", async (t) => {
    t.mock.method(view.repository, "getLineDiffsAsync");
    const repository = view.repository;
    editor.insertText("changed ");
    view.destroy();
    await flushMicrotasks();
    assert.equal(repository.getLineDiffsAsync.mock.callCount(), 0);
  });

  it("lets a queued edit absorb a burst of repository updates before paint", async (t) => {
    view.cancelScheduledUpdate();
    const update = t.mock.method(view, "updateDiffs", () => {});
    view.scheduleUpdate();
    view.scheduleUpdate();
    assert.equal(view.updateFrame.pending, true);
    view.scheduleBufferUpdate();
    view.scheduleUpdate();
    assert.equal(view.updateFrame.pending, false);
    await Promise.resolve();
    assert.equal(update.mock.callCount(), 1);
    view.scheduleUpdate();
    view.destroy();
    assert.equal(view.updateFrame.pending, false);
  });

  it("shares one comparison across four panes displaying the same buffer", async (t) => {
    const pane = lumine.workspace.paneForItem(editor);
    const panes = Array.from({ length: 3 }, () => pane.splitRight({ items: [editor.copy()] }));
    const main = lumine.packages.getActivePackage("git-chunk").mainModule;
    const views = () =>
      [...main.markerLayer.views.values()].filter(
        (v) => v.editor.getBuffer() === editor.getBuffer(),
      );
    await conditionPromise(
      () => views().length === 4 && views().every((v) => v.lastDiffInputs != null),
    );
    t.mock.method(view.repository, "getLineDiffsAsync");
    editor.insertText("shared edit ");
    await conditionPromise(() =>
      views().every((v) => v.diffs?.length > 0 && !v.diffAbortController),
    );
    assert.equal(view.repository.getLineDiffsAsync.mock.callCount(), 1);
    for (const other of panes) {
      other.getActiveItem().destroy();
      other.destroy();
    }
  });

  it("reuses markers when an edit does not change hunk ranges or kinds", async (t) => {
    editor.insertText("first ");
    await conditionPromise(() => view.diffs.length > 0 && !view.diffAbortController);
    const markers = [...view.markers.values()];
    const originalMap = view.markers;
    t.mock.method(view, "markRange");
    editor.insertText("second ");
    await flushMicrotasks();
    await conditionPromise(() => !view.diffAbortController);
    assert.deepEqual([...view.markers.values()], markers);
    assert.equal(view.markers, originalMap);
    assert.equal(view.markRange.mock.callCount(), 0);
    assert.equal(
      markers.every((marker) => !marker.isDestroyed()),
      true,
    );
  });

  it("reuses a hunk marker that followed an insertion above it", async () => {
    editor.setCursorBufferPosition([6, 0]);
    editor.insertText("changed ");
    await conditionPromise(() => view.diffs.length === 1 && !view.diffAbortController);
    const marker = [...view.markers.values()][0];
    editor.setCursorBufferPosition([0, 0]);
    editor.insertText("inserted line\n");
    await conditionPromise(() => view.diffs.length === 2 && !view.diffAbortController);
    assert.ok([...view.markers.values()].includes(marker));
    assert.equal(marker.getBufferRange().start.row, 7);
    assert.equal(marker.isDestroyed(), false);
  });
});
