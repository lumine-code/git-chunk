const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { realpathSync } = require("node:fs");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();
const captureFixture = require("../helpers/fixture");
const { spawn } = require("child_process");

describe("GitChunk package", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, editorElement, projectPath, screenUpdates, cleanup;

  beforeEach(async (testContext) => {
    cleanup = captureFixture();
    screenUpdates = 0;
    testContext.mock.method(window, "requestAnimationFrame", (fn) => {
      fn();
      screenUpdates++;
    });
    testContext.mock.method(window, "cancelAnimationFrame", (_i) => null);

    projectPath = temp.mkdirSync("git-chunk-spec-");
    const otherPath = temp.mkdirSync("some-other-path-");

    fs.copySync(path.join(__dirname, "..", "fixtures", "working-dir"), projectPath);
    fs.moveSync(path.join(projectPath, "git.git"), path.join(projectPath, ".git"));
    lumine.project.setPaths([otherPath, projectPath]);

    globalThis.attachToDOM(lumine.workspace.getElement());

    await lumine.workspace.open(path.join(projectPath, "sample.js"));
    await lumine.packages.activatePackage("git-chunk");

    editor = lumine.workspace.getActiveTextEditor();
    editorElement = lumine.views.getView(editor);
  });

  afterEach(async () => {
    await cleanup(projectPath);
    await temp.cleanup();
  });

  for (const [type, workingDirectory] of [
    ["string", (directory) => directory],
    ["Buffer", (directory) => Buffer.from(directory)],
  ]) {
    it(`waits for fixture-owned subprocesses with a ${type} cwd to close before cleanup`, async (testContext) => {
      const child = spawn(
        process.execPath,
        [
          "-e",
          'process.stdout.write("ready"); process.stdin.on("end", () => process.exit(0)); process.stdin.resume();',
        ],
        {
          cwd: workingDirectory(projectPath),
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
          windowsHide: true,
        },
      );
      const closed = new Promise((resolve) => child.once("close", resolve));
      await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.stdout.once("data", resolve);
      });

      const settleWatchers = lumine.fileWatchClient.settlePendingTeardown.bind(
        lumine.fileWatchClient,
      );
      let watcherTeardownFinished;
      const watchersClosed = new Promise((resolve) => {
        watcherTeardownFinished = resolve;
      });
      testContext.mock.method(lumine.fileWatchClient, "settlePendingTeardown", async () => {
        await settleWatchers();
        watcherTeardownFinished();
      });

      let cleaned = false;
      const teardown = cleanup(projectPath).then(() => {
        cleaned = true;
      });
      try {
        await watchersClosed;
        await flushMicrotasks();
        assert.equal(cleaned, false);
        assert.equal(child.exitCode, null);
      } finally {
        child.stdin.end();
        await closed;
        await teardown;
      }
      assert.equal(cleaned, true);
      cleanup = async () => {};
    });
  }

  describe("when the editor has no changes", () => {
    it("does not advertise hunk navigation without any hunks", async () => {
      await conditionPromise(() => screenUpdates > 0);
      assert.equal(
        lumine.commands.canDispatch(editorElement, "git-chunk:move-to-next-diff"),
        false,
      );
      assert.equal(lumine.commands.canDispatch(editorElement, "git-chunk:toggle-diff-list"), false);
    });
    it("doesn't mark the editor", async () => {
      await conditionPromise(() => screenUpdates > 0);
      assert.ok(editor.getMarkers().length === 0);
    });
  });

  async function fixtureRepository() {
    // Let the view acquire the fixture before new directory notifications
    // can supersede an in-flight lookup for the newly created path.
    const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
    let view;
    await conditionPromise(() => {
      view = mainModule.markerLayer.views.get(editor);
      return view?.repository != null && view.diffs != null;
    }, "the fixture editor's repository and initial diff");
    const repository = view.repository;
    assert.equal(view.editor, editor);
    assert.equal(repository.isDestroyed(), false);
    assert.equal(
      realpathSync.native(repository.getWorkingDirectory()),
      realpathSync.native(projectPath),
    );
    return repository;
  }

  it("recomputes gutter marks for the current buffer when the Git algorithm changes", async (testContext) => {
    const repository = await fixtureRepository();
    const view = lumine.packages
      .getActivePackage("git-chunk")
      .mainModule.markerLayer.views.get(editor);
    await conditionPromise(() => view.lastDiffInputs != null && !view.diffAbortController);
    const compare = testContext.mock.method(repository, "getLineDiffsAsync");
    const previous = lumine.config.get("git.diffAlgorithm");
    const revision = editor.getBuffer().getTextRevision();
    try {
      lumine.config.set("git.diffAlgorithm", previous === "patience" ? "histogram" : "patience");
      await conditionPromise(() => compare.mock.callCount() > 0 && !view.diffAbortController);
      assert.equal(editor.getBuffer().getTextRevision(), revision);
    } finally {
      lumine.config.set("git.diffAlgorithm", previous);
    }
  });

  describe("when a repository event changes none of the diff inputs", () => {
    it("skips recomputing the line diffs", async (testContext) => {
      let repository, afterFirstEdit;

      await conditionPromise(() => screenUpdates > 0);
      repository = await fixtureRepository();
      // The file's status is one of the inputs a recomputation is skipped on,
      // and it arrives from the git worker. Recording a diff before the snapshot
      // lands leaves the view holding the status of a file git has not described
      // yet, so the next repository event sees an input that genuinely changed
      // and recomputes — correctly, but not what this spec is about.
      await repository.ensureStatusSnapshot();
      assert.ok(repository);
      testContext.mock.method(repository, "getLineDiffsAsync");

      editor.insertText("a");

      // The buffer edit forces a compute that also applies (markers appear).
      await conditionPromise(() => editor.getMarkers().length > 0);
      afterFirstEdit = repository.getLineDiffsAsync.mock.callCount();

      // A repeated snapshot reuses this file's HEAD/index identities and
      // buffer, so no worker round trip happens.
      repository.emitter.emit("did-change-status-snapshot", repository.getStatusSnapshot());
      assert.equal(repository.getLineDiffsAsync.mock.callCount(), afterFirstEdit);

      // Another buffer change still recomputes...
      editor.insertText("b");

      await conditionPromise(() => repository.getLineDiffsAsync.mock.callCount() > afterFirstEdit);
      // ...and once it lands, an input-free repository event skips again.
      const afterSecondEdit = repository.getLineDiffsAsync.mock.callCount();
      repository.emitter.emit("did-change-status-snapshot", repository.getStatusSnapshot());
      assert.equal(repository.getLineDiffsAsync.mock.callCount(), afterSecondEdit);
    });
  });

  describe("when the editor has modified lines", () => {
    it("enables hunk navigation when actual buffer differences arrive", async () => {
      editor.insertText("changed ");

      await conditionPromise(() =>
        lumine.commands.canDispatch(editorElement, "git-chunk:move-to-next-diff"),
      );
      assert.equal(lumine.commands.canDispatch(editorElement, "git-chunk:toggle-diff-list"), true);
    });
    it("highlights the modified lines", async () => {
      assert.ok(editorElement.querySelectorAll(".git-line-modified").length === 0);
      editor.insertText("a");

      await conditionPromise(() => editor.getMarkers().length > 0);
      assert.equal(editorElement.querySelectorAll(".git-line-modified").length, 1);
      assert.equal(editorElement.querySelector(".git-line-modified").dataset.bufferRow, "0");
    });
  });

  describe("when the editor has added lines", () => {
    it("highlights the added lines", async () => {
      assert.ok(editorElement.querySelectorAll(".git-line-added").length === 0);
      editor.moveToEndOfLine();
      editor.insertNewline();
      editor.insertText("a");

      await conditionPromise(() => editor.getMarkers().length > 0);
      assert.equal(editorElement.querySelectorAll(".git-line-added").length, 1);
      assert.equal(editorElement.querySelector(".git-line-added").dataset.bufferRow, "1");
    });
  });

  describe("when the editor has removed lines", () => {
    it("highlights the line preceeding the deleted lines", async () => {
      assert.ok(editorElement.querySelectorAll(".git-line-added").length === 0);
      editor.setCursorBufferPosition([5]);
      editor.deleteLine();

      await conditionPromise(() => editor.getMarkers().length > 0);
      assert.equal(editorElement.querySelectorAll(".git-line-removed").length, 1);
      assert.equal(editorElement.querySelector(".git-line-removed").dataset.bufferRow, "4");
    });
  });

  describe("when the editor has removed the first line", () => {
    it("highlights the line preceeding the deleted lines", async () => {
      assert.ok(editorElement.querySelectorAll(".git-line-added").length === 0);
      editor.setCursorBufferPosition([0, 0]);
      editor.deleteLine();

      await conditionPromise(() => editor.getMarkers().length > 0);
      assert.equal(editorElement.querySelectorAll(".git-previous-line-removed").length, 1);
      assert.equal(
        editorElement.querySelector(".git-previous-line-removed").dataset.bufferRow,
        "0",
      );
    });
  });

  describe("when a modified line is restored to the HEAD version contents", () => {
    it("removes the diff highlight", async () => {
      assert.ok(editorElement.querySelectorAll(".git-line-modified").length === 0);
      editor.insertText("a");

      await conditionPromise(() => editorElement.querySelectorAll(".git-line-modified").length > 0);
      assert.equal(editorElement.querySelectorAll(".git-line-modified").length, 1);
      editor.backspace();

      await conditionPromise(() => editorElement.querySelectorAll(".git-line-modified").length < 1);
      assert.ok(editorElement.querySelectorAll(".git-line-modified").length === 0);
    });
  });

  describe("when a modified file is opened", () => {
    it("highlights the changed lines", async () => {
      fs.writeFileSync(path.join(projectPath, "sample.txt"), "Some different text.");

      await lumine.workspace.open(path.join(projectPath, "sample.txt"));

      editor = lumine.workspace.getActiveTextEditor();
      editorElement = editor.getElement();

      await conditionPromise(() => editor.getMarkers().length > 0);

      assert.equal(editorElement.querySelectorAll(".git-line-modified").length, 1);
      assert.equal(editorElement.querySelector(".git-line-modified").dataset.bufferRow, "0");
    });
  });

  describe("when an ignored file is opened", () => {
    // Git reports "ignored" as its own state, not as "untracked", so the
    // untracked early-out never covered it. The path here also carries a glob
    // metacharacter, which `git show <rev>:<path>` used to answer with HEAD's
    // commit message at exit 0 rather than reporting the path as absent —
    // between them, every line of an ignored file showed as changed.
    it("leaves the editor unmarked", async (testContext) => {
      const repository = await fixtureRepository();
      const ignoredPath = path.join(projectPath, "[e] dir", "out.log");

      fs.writeFileSync(path.join(projectPath, ".gitignore"), "*.log\n");
      fs.mkdirSync(path.join(projectPath, "[e] dir"));
      fs.writeFileSync(ignoredPath, "one\ntwo\nthree\n");

      await repository.refreshStatusSnapshot();
      const ignoredEditor = await lumine.workspace.open(ignoredPath);
      const view = lumine.packages
        .getActivePackage("git-chunk")
        .mainModule.markerLayer.views.get(ignoredEditor);
      await conditionPromise(() => view.repository === repository && view.diffs != null);

      assert.equal(repository.getStatusEntry(ignoredPath).ignored, true);
      // Absent at HEAD however the path is spelled.
      assert.equal(await repository.getFileAtRevision(ignoredPath, "HEAD"), null);

      testContext.mock.method(repository, "getLineDiffsAsync");
      ignoredEditor.insertText("a");

      await new Promise((resolve) => {
        const subscription = ignoredEditor.getBuffer().onDidStopChanging(() => {
          subscription.dispose();
          resolve();
        });
      });
      await flushMicrotasks();
      assert.equal(repository.getLineDiffsAsync.mock.callCount(), 0);
      assert.deepEqual(view.diffs, []);
      assert.ok(ignoredEditor.getMarkers().length === 0);
    });
  });

  describe("when the project paths change", () => {
    it("does not diff a buffer excluded by an ignored parent directory", async (testContext) => {
      const repository = await fixtureRepository();
      const ignoredPath = path.join(projectPath, "cache", "generated.txt");
      fs.writeFileSync(path.join(projectPath, ".gitignore"), "cache/\n");
      fs.mkdirSync(path.join(projectPath, "cache"));
      fs.writeFileSync(ignoredPath, "generated\n");
      await repository.refreshStatusSnapshot();
      assert.equal(repository.getStatusEntry(ignoredPath), null);
      assert.equal(repository.isPathIgnoredCached(ignoredPath), true);
      const ignoredEditor = await lumine.workspace.open(ignoredPath);
      const view = lumine.packages
        .getActivePackage("git-chunk")
        .mainModule.markerLayer.views.get(ignoredEditor);
      await conditionPromise(() => view.repository === repository && view.diffs != null);
      testContext.mock.method(repository, "getLineDiffsAsync");
      ignoredEditor.insertText("changed");
      await flushMicrotasks();
      assert.equal(repository.getLineDiffsAsync.mock.callCount(), 0);
      assert.deepEqual(view.diffs, []);
      assert.ok(ignoredEditor.getMarkers().length === 0);
    });

    it("doesn't try to use the destroyed git repository", async () => {
      editor.deleteLine();
      lumine.project.setPaths([temp.mkdirSync("no-repository")]);

      await conditionPromise(() => editor.getMarkers().length === 0);
      assert.ok(editor.getMarkers().length === 0);
    });

    it("clears old-path markers before resolving the replacement repository", async () => {
      const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
      const view = mainModule.markerLayer.views.get(editor);

      editor.insertText("a");

      await conditionPromise(() => view.diffs?.length > 0);

      const updates = [];
      const subscription = view.onDidUpdateDiffs((diffs) => updates.push(diffs));
      const replacementPath = path.join(projectPath, "replacement.js");
      editor.getBuffer().setPath(replacementPath);

      assert.deepEqual(view.diffs, []);
      assert.ok(view.markers.size === 0);
      assert.deepEqual(updates.at(-1), []);

      await conditionPromise(() => view.editorPath === replacementPath);
      await conditionPromise(() => view.diffAbortController == null);
      subscription.dispose();
    });
  });

  it("starts tracking an untitled editor saved inside an already registered repository", async () => {
    const untitled = await lumine.workspace.open();
    const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
    const view = mainModule.markerLayer.views.get(untitled);
    await conditionPromise(() => view.repository === null);
    untitled.getBuffer().setPath(path.join(projectPath, "sample.js"));
    await conditionPromise(() => view.repository != null && view.buffer === untitled.getBuffer());
    untitled.setText("changed while untitled\n");

    await conditionPromise(() => view.diffs?.length > 0);
    untitled.destroy();
  });

  describe("when an editor is destroyed during a diff update", () => {
    it("aborts the request and drops a late result without touching released state", async (testContext) => {
      const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
      const view = mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.lastDiffInputs != null && !view.diffAbortController);

      let request;
      testContext.mock.method(
        view.repository,
        "getLineDiffsAsync",
        (filePath, text, { signal }) =>
          new Promise((resolve) => {
            request = { signal, resolve };
          }),
      );
      editor.insertText("changed ");
      view.cancelScheduledUpdate();
      const update = view.updateDiffs();
      await conditionPromise(() => request != null);

      editor.destroy();
      assert.equal(request.signal.aborted, true);
      request.resolve([]);

      await assert.doesNotReject(update);
      assert.equal(view.destroyed, true);
      assert.equal(view.buffer, null);
      assert.ok(view.markers.size === 0);
    });
  });

  describe("when a newer diff supersedes an in-flight update", () => {
    it("coalesces newer revisions without cancelling or multiplying running work", async (testContext) => {
      const view = lumine.packages
        .getActivePackage("git-chunk")
        .mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.lastDiffInputs != null && !view.diffAbortController);
      const requests = [];
      testContext.mock.method(
        view.repository,
        "getLineDiffsAsync",
        (filePath, text, { signal }) =>
          new Promise((resolve) => requests.push({ text, signal, resolve })),
      );
      editor.insertText("first");
      view.cancelScheduledUpdate();
      const first = view.updateDiffs();
      editor.insertText("second");
      view.cancelScheduledUpdate();
      const second = view.updateDiffs();
      editor.insertText("latest");
      view.cancelScheduledUpdate();
      const latest = view.updateDiffs();
      await flushMicrotasks();
      assert.equal(requests.length, 1);
      assert.equal(requests[0].signal.aborted, false);
      const applied = view.diffs;
      requests[0].resolve([{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1 }]);
      await first;
      await second;
      assert.equal(view.diffs, applied);
      await conditionPromise(() => requests.length === 2);
      assert.equal(requests[1].text, editor.getText());
      requests[1].resolve([{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1 }]);
      await latest;
      assert.equal(view.markers.size, 1);
    });

    it("automatically compares the newest text after an obsolete result completes", async (testContext) => {
      const view = lumine.packages
        .getActivePackage("git-chunk")
        .mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.lastDiffInputs != null && !view.diffAbortController);
      const requests = [];
      testContext.mock.method(
        view.repository,
        "getLineDiffsAsync",
        (filePath, text, { signal }) =>
          new Promise((resolve) => requests.push({ text, signal, resolve })),
      );
      editor.insertText("first");
      await conditionPromise(() => requests.length === 1);
      editor.insertText("latest");
      await flushMicrotasks();
      assert.equal(requests.length, 1);
      assert.equal(requests[0].signal.aborted, false);
      requests[0].resolve([]);
      await conditionPromise(() => requests.length === 2);
      assert.equal(requests[1].text, editor.getText());
      requests[1].resolve([{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1 }]);
      await conditionPromise(() => view.markers.size === 1);
    });

    it("drops a result when its HEAD input changed before the next frame", async (testContext) => {
      const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
      const view = mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.diffs != null && view.diffAbortController == null);

      const appliedDiffs = view.diffs;
      let headOid = "old-head";
      let resolveDiffs;
      const snapshot = view.repository.getStatusSnapshot();
      testContext.mock.method(view.repository, "getStatusSnapshot", () => ({
        ...snapshot,
        head: { oid: headOid },
      }));
      const getLineDiffsAsyncResult = new Promise((resolve) => {
        resolveDiffs = resolve;
      });
      testContext.mock.method(view.repository, "getLineDiffsAsync", () => getLineDiffsAsyncResult);

      view.bufferChangedSinceDiff = true;
      const update = view.updateDiffs();
      await conditionPromise(() => resolveDiffs != null);
      headOid = "new-head";
      resolveDiffs([{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1 }]);
      await update;

      assert.equal(view.diffs, appliedDiffs);
      assert.ok(view.markers.size === 0);
    });

    it("skips the buffer read when only the commit changes behind fixed blob IDs", async (testContext) => {
      const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
      const view = mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.lastDiffInputs != null && !view.diffAbortController);
      const snapshot = view.repository.getStatusSnapshot();
      const entry = { indexBlobOid: "index", headBlobOid: "head", staged: true };
      const getStatusEntryResult = entry;
      testContext.mock.method(view.repository, "getStatusEntry", () => getStatusEntryResult);
      const getStatusSnapshotResult = snapshot;
      const head = testContext.mock.method(
        view.repository,
        "getStatusSnapshot",
        () => getStatusSnapshotResult,
      );
      const getLineDiffsAsyncResult2 = [];
      const compare = testContext.mock.method(
        view.repository,
        "getLineDiffsAsync",
        async () => getLineDiffsAsyncResult2,
      );
      await view.updateDiffs();
      assert.equal(compare.mock.callCount(), 2);
      const read = testContext.mock.method(view.buffer, "getText");
      const mockResult = { ...snapshot, head: { ...snapshot.head, oid: "other-commit" } };
      head.mock.mockImplementation(() => mockResult);
      await view.updateDiffs();
      assert.equal(read.mock.callCount(), 0);
      assert.equal(compare.mock.callCount(), 2);
    });

    it("drops a result when its index blob changed before the next frame", async (testContext) => {
      const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
      const view = mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.diffs != null && view.diffAbortController == null);

      const appliedDiffs = view.diffs;
      let indexBlobOid = "old-index";
      let resolveDiffs;
      testContext.mock.method(view.repository, "getStatusEntry", () => ({ indexBlobOid }));
      const getLineDiffsAsyncResult3 = new Promise((resolve) => {
        resolveDiffs = resolve;
      });
      testContext.mock.method(view.repository, "getLineDiffsAsync", () => getLineDiffsAsyncResult3);

      view.bufferChangedSinceDiff = true;
      const update = view.updateDiffs();
      await conditionPromise(() => resolveDiffs != null);
      indexBlobOid = "new-index";
      resolveDiffs([{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1 }]);
      await update;

      assert.equal(view.diffs, appliedDiffs);
      assert.ok(view.markers.size === 0);
    });

    it("clears stale markers when the buffer becomes too large to diff", async (testContext) => {
      const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
      const view = mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.buffer != null);

      editor.insertText("a");

      await conditionPromise(() => view.diffs?.length > 0);
      assert.ok(view.markers.size > 0);

      const getLengthResult = Number.MAX_SAFE_INTEGER;
      testContext.mock.method(view.buffer, "getLength", () => getLengthResult);
      await view.updateDiffs();

      assert.deepEqual(view.diffs, []);
      assert.ok(view.markers.size === 0);
    });
  });

  describe("move-to-next-diff/move-to-previous-diff events", () => {
    it("moves the cursor to first character of the next/previous diff line", async () => {
      editor.insertText("a");
      editor.setCursorBufferPosition([5]);
      editor.deleteLine();

      // The diff is computed off-thread by the git-host worker now, so wait for
      // the deletion marker before exercising the navigation commands.
      await conditionPromise(() => editorElement.querySelectorAll(".git-line-removed").length > 0);
      editor.setCursorBufferPosition([0]);
      lumine.commands.dispatch(editorElement, "git-chunk:move-to-next-diff");
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), [4, 4]);

      lumine.commands.dispatch(editorElement, "git-chunk:move-to-previous-diff");
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 0]);
    });

    it("wraps around to the first/last diff in the file", async () => {
      editor.insertText("a");
      editor.setCursorBufferPosition([5]);
      editor.deleteLine();

      await conditionPromise(() => editorElement.querySelectorAll(".git-line-removed").length > 0);
      editor.setCursorBufferPosition([0]);
      lumine.commands.dispatch(editorElement, "git-chunk:move-to-next-diff");
      assert.deepEqual(editor.getCursorBufferPosition().toArray(), [4, 4]);

      lumine.commands.dispatch(editorElement, "git-chunk:move-to-next-diff");
      assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 0]);

      lumine.commands.dispatch(editorElement, "git-chunk:move-to-previous-diff");
      assert.deepEqual(editor.getCursorBufferPosition().toArray(), [4, 4]);
    });

    // A view exists for every editor, but its diffs stay null outside a
    // repository — the guard has to read the diffs, not the view.
    it("disables navigation for an editor outside any repository", async (testContext) => {
      const outsideEditor = await lumine.workspace.open();
      const outsideElement = lumine.views.getView(outsideEditor);
      testContext.mock.method(lumine.notifications, "addWarning", () => {});

      assert.doesNotThrow(() =>
        lumine.commands.dispatch(outsideElement, "git-chunk:move-to-next-diff"),
      );
      assert.equal(
        lumine.commands.canDispatch(outsideElement, "git-chunk:move-to-next-diff"),
        false,
      );
      assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);

      outsideEditor.destroy();
    });

    describe("when the wrapAroundOnMoveToDiff config option is false", () => {
      beforeEach(() => lumine.config.set("git-chunk.wrapAroundOnMoveToDiff", false));

      it("does not wraps around to the first/last diff in the file", async () => {
        editor.insertText("a");
        editor.setCursorBufferPosition([5]);
        editor.deleteLine();

        await conditionPromise(
          () => editorElement.querySelectorAll(".git-line-removed").length > 0,
        );

        editor.setCursorBufferPosition([0]);
        lumine.commands.dispatch(editorElement, "git-chunk:move-to-next-diff");
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [4, 4]);

        lumine.commands.dispatch(editorElement, "git-chunk:move-to-next-diff");
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [4, 4]);

        lumine.commands.dispatch(editorElement, "git-chunk:move-to-previous-diff");
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 0]);

        lumine.commands.dispatch(editorElement, "git-chunk:move-to-previous-diff");
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 0]);
      });
    });
  });

  describe("when the showIconsInEditorGutter config option is true", () => {
    const lineNumberGutterSelector = '[gutter-name="line-number"]';

    beforeEach(() => {
      lumine.config.set("git-chunk.showIconsInEditorGutter", true);
    });

    it("the gutter has a git-chunk-icon class", async () => {
      await conditionPromise(() => screenUpdates > 0);
      assert.ok(
        editorElement.querySelector(lineNumberGutterSelector).classList.contains("git-chunk-icon"),
      );
    });

    it("decorates the line-number gutter when a custom gutter precedes it", async () => {
      await conditionPromise(() => screenUpdates > 0);
      editor.addGutter({ name: "custom" });
      await conditionPromise(() => editorElement.querySelector('[gutter-name="custom"]'));

      const gutters = editorElement.querySelectorAll(".gutter");
      assert.equal(gutters[0].getAttribute("gutter-name"), "custom");

      lumine.config.set("git-chunk.showIconsInEditorGutter", false);
      lumine.config.set("git-chunk.showIconsInEditorGutter", true);

      assert.ok(
        !editorElement.querySelector('[gutter-name="custom"]').classList.contains("git-chunk-icon"),
      );
      assert.ok(
        editorElement.querySelector(lineNumberGutterSelector).classList.contains("git-chunk-icon"),
      );
    });

    it("keeps the git-chunk-icon class when editor.showLineNumbers is toggled", async () => {
      await conditionPromise(() => screenUpdates > 0);

      lumine.config.set("editor.showLineNumbers", false);
      assert.ok(
        !editorElement.querySelector(lineNumberGutterSelector).classList.contains("git-chunk-icon"),
      );

      lumine.config.set("editor.showLineNumbers", true);
      assert.ok(
        editorElement.querySelector(lineNumberGutterSelector).classList.contains("git-chunk-icon"),
      );
    });

    it("removes the git-chunk-icon class when the showIconsInEditorGutter config option set to false", async () => {
      await conditionPromise(() => screenUpdates > 0);

      lumine.config.set("git-chunk.showIconsInEditorGutter", false);
      assert.ok(
        !editorElement.querySelector(lineNumberGutterSelector).classList.contains("git-chunk-icon"),
      );
    });
  });
});
