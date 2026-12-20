const path = require("path");
const { realpathSync } = require("node:fs");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();
const captureFixture = require("./fixture");
const { spawn } = require("child_process");

describe("GitChunk package", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, editorElement, projectPath, screenUpdates, cleanup;

  beforeEach(async () => {
    cleanup = captureFixture();
    screenUpdates = 0;
    spyOn(window, "requestAnimationFrame").and.callFake((fn) => {
      fn();
      screenUpdates++;
    });
    spyOn(window, "cancelAnimationFrame").and.callFake((_i) => null);

    projectPath = temp.mkdirSync("git-chunk-spec-");
    const otherPath = temp.mkdirSync("some-other-path-");

    fs.copySync(path.join(__dirname, "fixtures", "working-dir"), projectPath);
    fs.moveSync(path.join(projectPath, "git.git"), path.join(projectPath, ".git"));
    lumine.project.setPaths([otherPath, projectPath]);

    jasmine.attachToDOM(lumine.workspace.getElement());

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
    it(`waits for fixture-owned subprocesses with a ${type} cwd to close before cleanup`, async () => {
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
      spyOn(lumine.fileWatchClient, "settlePendingTeardown").and.callFake(async () => {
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
        expect(cleaned).toBe(false);
        expect(child.exitCode).toBeNull();
      } finally {
        child.stdin.end();
        await closed;
        await teardown;
      }
      expect(cleaned).toBe(true);
      cleanup = async () => {};
    });
  }

  describe("when the editor has no changes", () => {
    it("does not advertise hunk navigation without any hunks", async () => {
      await conditionPromise(() => screenUpdates > 0);
      expect(lumine.commands.canDispatch(editorElement, "git-chunk:move-to-next-diff")).toBe(false);
      expect(lumine.commands.canDispatch(editorElement, "git-chunk:toggle-diff-list")).toBe(false);
    });
    it("doesn't mark the editor", async () => {
      await conditionPromise(() => screenUpdates > 0);
      expect(editor.getMarkers().length).toBe(0);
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
    expect(view.editor).toBe(editor);
    expect(repository.isDestroyed()).toBe(false);
    expect(realpathSync.native(repository.getWorkingDirectory())).toBe(
      realpathSync.native(projectPath),
    );
    return repository;
  }

  it("recomputes gutter marks for the current buffer when the Git algorithm changes", async () => {
    const repository = await fixtureRepository();
    const view = lumine.packages
      .getActivePackage("git-chunk")
      .mainModule.markerLayer.views.get(editor);
    await conditionPromise(() => view.lastDiffInputs != null && !view.diffAbortController);
    const compare = spyOn(repository, "getLineDiffsAsync").and.callThrough();
    const previous = lumine.config.get("git.diffAlgorithm");
    const revision = editor.getBuffer().getTextRevision();
    try {
      lumine.config.set("git.diffAlgorithm", previous === "patience" ? "histogram" : "patience");
      await conditionPromise(() => compare.calls.count() > 0 && !view.diffAbortController);
      expect(editor.getBuffer().getTextRevision()).toBe(revision);
    } finally {
      lumine.config.set("git.diffAlgorithm", previous);
    }
  });

  describe("when a repository event changes none of the diff inputs", () => {
    it("skips recomputing the line diffs", async () => {
      let repository, afterFirstEdit;

      await conditionPromise(() => screenUpdates > 0);
      repository = await fixtureRepository();
      // The file's status is one of the inputs a recomputation is skipped on,
      // and it arrives from the git worker. Recording a diff before the snapshot
      // lands leaves the view holding the status of a file git has not described
      // yet, so the next repository event sees an input that genuinely changed
      // and recomputes — correctly, but not what this spec is about.
      await repository.ensureStatusSnapshot();
      expect(repository).toBeTruthy();
      spyOn(repository, "getLineDiffsAsync").and.callThrough();

      editor.insertText("a");
      advanceClock(editor.getBuffer().stoppedChangingDelay);

      // The buffer edit forces a compute that also applies (markers appear).
      await conditionPromise(() => editor.getMarkers().length > 0);
      afterFirstEdit = repository.getLineDiffsAsync.calls.count();

      // A repeated snapshot reuses this file's HEAD/index identities and
      // buffer, so no worker round trip happens.
      repository.emitter.emit("did-change-status-snapshot", repository.getStatusSnapshot());
      expect(repository.getLineDiffsAsync.calls.count()).toBe(afterFirstEdit);

      // Another buffer change still recomputes...
      editor.insertText("b");
      advanceClock(editor.getBuffer().stoppedChangingDelay);

      await conditionPromise(() => repository.getLineDiffsAsync.calls.count() > afterFirstEdit);
      // ...and once it lands, an input-free repository event skips again.
      const afterSecondEdit = repository.getLineDiffsAsync.calls.count();
      repository.emitter.emit("did-change-status-snapshot", repository.getStatusSnapshot());
      expect(repository.getLineDiffsAsync.calls.count()).toBe(afterSecondEdit);
    });
  });

  describe("when the editor has modified lines", () => {
    it("enables hunk navigation when actual buffer differences arrive", async () => {
      editor.insertText("changed ");
      advanceClock(editor.getBuffer().stoppedChangingDelay);
      await conditionPromise(() =>
        lumine.commands.canDispatch(editorElement, "git-chunk:move-to-next-diff"),
      );
      expect(lumine.commands.canDispatch(editorElement, "git-chunk:toggle-diff-list")).toBe(true);
    });
    it("highlights the modified lines", async () => {
      expect(editorElement.querySelectorAll(".git-line-modified").length).toBe(0);
      editor.insertText("a");
      advanceClock(editor.getBuffer().stoppedChangingDelay);

      await conditionPromise(() => editor.getMarkers().length > 0);
      expect(editorElement.querySelectorAll(".git-line-modified").length).toBe(1);
      expect(editorElement.querySelector(".git-line-modified")).toHaveData("buffer-row", 0);
    });
  });

  describe("when the editor has added lines", () => {
    it("highlights the added lines", async () => {
      expect(editorElement.querySelectorAll(".git-line-added").length).toBe(0);
      editor.moveToEndOfLine();
      editor.insertNewline();
      editor.insertText("a");
      advanceClock(editor.getBuffer().stoppedChangingDelay);
      await conditionPromise(() => editor.getMarkers().length > 0);
      expect(editorElement.querySelectorAll(".git-line-added").length).toBe(1);
      expect(editorElement.querySelector(".git-line-added")).toHaveData("buffer-row", 1);
    });
  });

  describe("when the editor has removed lines", () => {
    it("highlights the line preceeding the deleted lines", async () => {
      expect(editorElement.querySelectorAll(".git-line-added").length).toBe(0);
      editor.setCursorBufferPosition([5]);
      editor.deleteLine();
      advanceClock(editor.getBuffer().stoppedChangingDelay);
      await conditionPromise(() => editor.getMarkers().length > 0);
      expect(editorElement.querySelectorAll(".git-line-removed").length).toBe(1);
      expect(editorElement.querySelector(".git-line-removed")).toHaveData("buffer-row", 4);
    });
  });

  describe("when the editor has removed the first line", () => {
    it("highlights the line preceeding the deleted lines", async () => {
      expect(editorElement.querySelectorAll(".git-line-added").length).toBe(0);
      editor.setCursorBufferPosition([0, 0]);
      editor.deleteLine();
      advanceClock(editor.getBuffer().stoppedChangingDelay);
      await conditionPromise(() => editor.getMarkers().length > 0);
      expect(editorElement.querySelectorAll(".git-previous-line-removed").length).toBe(1);
      expect(editorElement.querySelector(".git-previous-line-removed")).toHaveData("buffer-row", 0);
    });
  });

  describe("when a modified line is restored to the HEAD version contents", () => {
    it("removes the diff highlight", async () => {
      expect(editorElement.querySelectorAll(".git-line-modified").length).toBe(0);
      editor.insertText("a");
      advanceClock(editor.getBuffer().stoppedChangingDelay);
      await conditionPromise(() => editorElement.querySelectorAll(".git-line-modified").length > 0);
      expect(editorElement.querySelectorAll(".git-line-modified").length).toBe(1);
      editor.backspace();
      advanceClock(editor.getBuffer().stoppedChangingDelay);

      await conditionPromise(() => editorElement.querySelectorAll(".git-line-modified").length < 1);
      expect(editorElement.querySelectorAll(".git-line-modified").length).toBe(0);
    });
  });

  describe("when a modified file is opened", () => {
    it("highlights the changed lines", async () => {
      fs.writeFileSync(path.join(projectPath, "sample.txt"), "Some different text.");

      await lumine.workspace.open(path.join(projectPath, "sample.txt"));

      editor = lumine.workspace.getActiveTextEditor();
      editorElement = editor.getElement();

      await conditionPromise(() => editor.getMarkers().length > 0);

      expect(editorElement.querySelectorAll(".git-line-modified").length).toBe(1);
      expect(editorElement.querySelector(".git-line-modified")).toHaveData("buffer-row", 0);
    });
  });

  describe("when an ignored file is opened", () => {
    // Git reports "ignored" as its own state, not as "untracked", so the
    // untracked early-out never covered it. The path here also carries a glob
    // metacharacter, which `git show <rev>:<path>` used to answer with HEAD's
    // commit message at exit 0 rather than reporting the path as absent —
    // between them, every line of an ignored file showed as changed.
    it("leaves the editor unmarked", async () => {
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

      expect(repository.getStatusEntry(ignoredPath).ignored).toBe(true);
      // Absent at HEAD however the path is spelled.
      expect(await repository.getFileAtRevision(ignoredPath, "HEAD")).toBeNull();

      spyOn(repository, "getLineDiffsAsync").and.callThrough();
      ignoredEditor.insertText("a");
      advanceClock(ignoredEditor.getBuffer().stoppedChangingDelay);
      await flushMicrotasks();
      expect(repository.getLineDiffsAsync).not.toHaveBeenCalled();
      expect(view.diffs).toEqual([]);
      expect(ignoredEditor.getMarkers().length).toBe(0);
    });
  });

  describe("when the project paths change", () => {
    it("does not diff a buffer excluded by an ignored parent directory", async () => {
      const repository = await fixtureRepository();
      const ignoredPath = path.join(projectPath, "cache", "generated.txt");
      fs.writeFileSync(path.join(projectPath, ".gitignore"), "cache/\n");
      fs.mkdirSync(path.join(projectPath, "cache"));
      fs.writeFileSync(ignoredPath, "generated\n");
      await repository.refreshStatusSnapshot();
      expect(repository.getStatusEntry(ignoredPath)).toBeNull();
      expect(repository.isPathIgnoredCached(ignoredPath)).toBe(true);
      const ignoredEditor = await lumine.workspace.open(ignoredPath);
      const view = lumine.packages
        .getActivePackage("git-chunk")
        .mainModule.markerLayer.views.get(ignoredEditor);
      await conditionPromise(() => view.repository === repository && view.diffs != null);
      spyOn(repository, "getLineDiffsAsync").and.callThrough();
      ignoredEditor.insertText("changed");
      await flushMicrotasks();
      expect(repository.getLineDiffsAsync).not.toHaveBeenCalled();
      expect(view.diffs).toEqual([]);
      expect(ignoredEditor.getMarkers().length).toBe(0);
    });

    it("doesn't try to use the destroyed git repository", async () => {
      editor.deleteLine();
      lumine.project.setPaths([temp.mkdirSync("no-repository")]);
      advanceClock(editor.getBuffer().stoppedChangingDelay);
      await conditionPromise(() => editor.getMarkers().length === 0);
      expect(editor.getMarkers().length).toBe(0);
    });

    it("clears old-path markers before resolving the replacement repository", async () => {
      const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
      const view = mainModule.markerLayer.views.get(editor);

      editor.insertText("a");
      advanceClock(editor.getBuffer().stoppedChangingDelay);
      await conditionPromise(() => view.diffs?.length > 0);

      const updates = [];
      const subscription = view.onDidUpdateDiffs((diffs) => updates.push(diffs));
      const replacementPath = path.join(projectPath, "replacement.js");
      editor.getBuffer().setPath(replacementPath);

      expect(view.diffs).toEqual([]);
      expect(view.markers.size).toBe(0);
      expect(updates.at(-1)).toEqual([]);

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
    advanceClock(untitled.getBuffer().stoppedChangingDelay);
    await conditionPromise(() => view.diffs?.length > 0);
    untitled.destroy();
  });

  describe("when an editor is destroyed during a diff update", () => {
    it("aborts the request and drops a late result without touching released state", async () => {
      const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
      const view = mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.lastDiffInputs != null && !view.diffAbortController);

      let request;
      spyOn(view.repository, "getLineDiffsAsync").and.callFake(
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
      expect(request.signal.aborted).toBe(true);
      request.resolve([]);

      await expectAsync(update).toBeResolved();
      expect(view.destroyed).toBe(true);
      expect(view.buffer).toBeNull();
      expect(view.markers.size).toBe(0);
    });
  });

  describe("when a newer diff supersedes an in-flight update", () => {
    it("coalesces newer revisions without cancelling or multiplying running work", async () => {
      const view = lumine.packages
        .getActivePackage("git-chunk")
        .mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.lastDiffInputs != null && !view.diffAbortController);
      const requests = [];
      spyOn(view.repository, "getLineDiffsAsync").and.callFake(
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
      expect(requests.length).toBe(1);
      expect(requests[0].signal.aborted).toBe(false);
      const applied = view.diffs;
      requests[0].resolve([{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1 }]);
      await first;
      await second;
      expect(view.diffs).toBe(applied);
      await conditionPromise(() => requests.length === 2);
      expect(requests[1].text).toBe(editor.getText());
      requests[1].resolve([{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1 }]);
      await latest;
      expect(view.markers.size).toBe(1);
    });

    it("automatically compares the newest text after an obsolete result completes", async () => {
      const view = lumine.packages
        .getActivePackage("git-chunk")
        .mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.lastDiffInputs != null && !view.diffAbortController);
      const requests = [];
      spyOn(view.repository, "getLineDiffsAsync").and.callFake(
        (filePath, text, { signal }) =>
          new Promise((resolve) => requests.push({ text, signal, resolve })),
      );
      editor.insertText("first");
      await conditionPromise(() => requests.length === 1);
      editor.insertText("latest");
      await flushMicrotasks();
      expect(requests.length).toBe(1);
      expect(requests[0].signal.aborted).toBe(false);
      requests[0].resolve([]);
      await conditionPromise(() => requests.length === 2);
      expect(requests[1].text).toBe(editor.getText());
      requests[1].resolve([{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1 }]);
      await conditionPromise(() => view.markers.size === 1);
    });

    it("drops a result when its HEAD input changed before the next frame", async () => {
      const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
      const view = mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.diffs != null && view.diffAbortController == null);

      const appliedDiffs = view.diffs;
      let headOid = "old-head";
      let resolveDiffs;
      const snapshot = view.repository.getStatusSnapshot();
      spyOn(view.repository, "getStatusSnapshot").and.callFake(() => ({
        ...snapshot,
        head: { oid: headOid },
      }));
      spyOn(view.repository, "getLineDiffsAsync").and.returnValue(
        new Promise((resolve) => {
          resolveDiffs = resolve;
        }),
      );

      view.bufferChangedSinceDiff = true;
      const update = view.updateDiffs();
      await conditionPromise(() => resolveDiffs != null);
      headOid = "new-head";
      resolveDiffs([{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1 }]);
      await update;

      expect(view.diffs).toBe(appliedDiffs);
      expect(view.markers.size).toBe(0);
    });

    it("skips the buffer read when only the commit changes behind fixed blob IDs", async () => {
      const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
      const view = mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.lastDiffInputs != null && !view.diffAbortController);
      const snapshot = view.repository.getStatusSnapshot();
      const entry = { indexBlobOid: "index", headBlobOid: "head", staged: true };
      spyOn(view.repository, "getStatusEntry").and.returnValue(entry);
      const head = spyOn(view.repository, "getStatusSnapshot").and.returnValue(snapshot);
      const compare = spyOn(view.repository, "getLineDiffsAsync").and.resolveTo([]);
      await view.updateDiffs();
      expect(compare).toHaveBeenCalledTimes(2);
      const read = spyOn(view.buffer, "getText").and.callThrough();
      head.and.returnValue({ ...snapshot, head: { ...snapshot.head, oid: "other-commit" } });
      await view.updateDiffs();
      expect(read).not.toHaveBeenCalled();
      expect(compare).toHaveBeenCalledTimes(2);
    });

    it("drops a result when its index blob changed before the next frame", async () => {
      const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
      const view = mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.diffs != null && view.diffAbortController == null);

      const appliedDiffs = view.diffs;
      let indexBlobOid = "old-index";
      let resolveDiffs;
      spyOn(view.repository, "getStatusEntry").and.callFake(() => ({ indexBlobOid }));
      spyOn(view.repository, "getLineDiffsAsync").and.returnValue(
        new Promise((resolve) => {
          resolveDiffs = resolve;
        }),
      );

      view.bufferChangedSinceDiff = true;
      const update = view.updateDiffs();
      await conditionPromise(() => resolveDiffs != null);
      indexBlobOid = "new-index";
      resolveDiffs([{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1 }]);
      await update;

      expect(view.diffs).toBe(appliedDiffs);
      expect(view.markers.size).toBe(0);
    });

    it("clears stale markers when the buffer becomes too large to diff", async () => {
      const mainModule = lumine.packages.getActivePackage("git-chunk").mainModule;
      const view = mainModule.markerLayer.views.get(editor);
      await conditionPromise(() => view.buffer != null);

      editor.insertText("a");
      advanceClock(editor.getBuffer().stoppedChangingDelay);
      await conditionPromise(() => view.diffs?.length > 0);
      expect(view.markers.size).toBeGreaterThan(0);

      spyOn(view.buffer, "getLength").and.returnValue(Number.MAX_SAFE_INTEGER);
      await view.updateDiffs();

      expect(view.diffs).toEqual([]);
      expect(view.markers.size).toBe(0);
    });
  });

  describe("move-to-next-diff/move-to-previous-diff events", () => {
    it("moves the cursor to first character of the next/previous diff line", async () => {
      editor.insertText("a");
      editor.setCursorBufferPosition([5]);
      editor.deleteLine();
      advanceClock(editor.getBuffer().stoppedChangingDelay);

      // The diff is computed off-thread by the git-host worker now, so wait for
      // the deletion marker before exercising the navigation commands.
      await conditionPromise(() => editorElement.querySelectorAll(".git-line-removed").length > 0);
      editor.setCursorBufferPosition([0]);
      lumine.commands.dispatch(editorElement, "git-chunk:move-to-next-diff");
      expect(editor.getCursorBufferPosition()).toEqual([4, 4]);

      lumine.commands.dispatch(editorElement, "git-chunk:move-to-previous-diff");
      expect(editor.getCursorBufferPosition()).toEqual([0, 0]);
    });

    it("wraps around to the first/last diff in the file", async () => {
      editor.insertText("a");
      editor.setCursorBufferPosition([5]);
      editor.deleteLine();
      advanceClock(editor.getBuffer().stoppedChangingDelay);

      await conditionPromise(() => editorElement.querySelectorAll(".git-line-removed").length > 0);
      editor.setCursorBufferPosition([0]);
      lumine.commands.dispatch(editorElement, "git-chunk:move-to-next-diff");
      expect(editor.getCursorBufferPosition().toArray()).toEqual([4, 4]);

      lumine.commands.dispatch(editorElement, "git-chunk:move-to-next-diff");
      expect(editor.getCursorBufferPosition().toArray()).toEqual([0, 0]);

      lumine.commands.dispatch(editorElement, "git-chunk:move-to-previous-diff");
      expect(editor.getCursorBufferPosition().toArray()).toEqual([4, 4]);
    });

    // A view exists for every editor, but its diffs stay null outside a
    // repository — the guard has to read the diffs, not the view.
    it("disables navigation for an editor outside any repository", async () => {
      const outsideEditor = await lumine.workspace.open();
      const outsideElement = lumine.views.getView(outsideEditor);
      spyOn(lumine.notifications, "addWarning");

      expect(() =>
        lumine.commands.dispatch(outsideElement, "git-chunk:move-to-next-diff"),
      ).not.toThrow();
      expect(lumine.commands.canDispatch(outsideElement, "git-chunk:move-to-next-diff")).toBe(
        false,
      );
      expect(lumine.notifications.addWarning).not.toHaveBeenCalled();

      outsideEditor.destroy();
    });

    describe("when the wrapAroundOnMoveToDiff config option is false", () => {
      beforeEach(() => lumine.config.set("git-chunk.wrapAroundOnMoveToDiff", false));

      it("does not wraps around to the first/last diff in the file", async () => {
        editor.insertText("a");
        editor.setCursorBufferPosition([5]);
        editor.deleteLine();
        advanceClock(editor.getBuffer().stoppedChangingDelay);
        await conditionPromise(
          () => editorElement.querySelectorAll(".git-line-removed").length > 0,
        );

        editor.setCursorBufferPosition([0]);
        lumine.commands.dispatch(editorElement, "git-chunk:move-to-next-diff");
        expect(editor.getCursorBufferPosition()).toEqual([4, 4]);

        lumine.commands.dispatch(editorElement, "git-chunk:move-to-next-diff");
        expect(editor.getCursorBufferPosition()).toEqual([4, 4]);

        lumine.commands.dispatch(editorElement, "git-chunk:move-to-previous-diff");
        expect(editor.getCursorBufferPosition()).toEqual([0, 0]);

        lumine.commands.dispatch(editorElement, "git-chunk:move-to-previous-diff");
        expect(editor.getCursorBufferPosition()).toEqual([0, 0]);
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
      expect(editorElement.querySelector(lineNumberGutterSelector)).toHaveClass("git-chunk-icon");
    });

    it("decorates the line-number gutter when a custom gutter precedes it", async () => {
      await conditionPromise(() => screenUpdates > 0);
      editor.addGutter({ name: "custom" });
      await conditionPromise(() => editorElement.querySelector('[gutter-name="custom"]'));

      const gutters = editorElement.querySelectorAll(".gutter");
      expect(gutters[0].getAttribute("gutter-name")).toBe("custom");

      lumine.config.set("git-chunk.showIconsInEditorGutter", false);
      lumine.config.set("git-chunk.showIconsInEditorGutter", true);

      expect(editorElement.querySelector('[gutter-name="custom"]')).not.toHaveClass(
        "git-chunk-icon",
      );
      expect(editorElement.querySelector(lineNumberGutterSelector)).toHaveClass("git-chunk-icon");
    });

    it("keeps the git-chunk-icon class when editor.showLineNumbers is toggled", async () => {
      await conditionPromise(() => screenUpdates > 0);

      lumine.config.set("editor.showLineNumbers", false);
      expect(editorElement.querySelector(lineNumberGutterSelector)).not.toHaveClass(
        "git-chunk-icon",
      );

      lumine.config.set("editor.showLineNumbers", true);
      expect(editorElement.querySelector(lineNumberGutterSelector)).toHaveClass("git-chunk-icon");
    });

    it("removes the git-chunk-icon class when the showIconsInEditorGutter config option set to false", async () => {
      await conditionPromise(() => screenUpdates > 0);

      lumine.config.set("git-chunk.showIconsInEditorGutter", false);
      expect(editorElement.querySelector(lineNumberGutterSelector)).not.toHaveClass(
        "git-chunk-icon",
      );
    });
  });
});
