const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable } = require("lumine");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();
const captureFixture = require("../helpers/fixture");

describe("git-chunk marker layer", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let workspaceElement, mainModule, provider, projectPath, editor, layers, cleanup;

  function createLayer(t, layerEditor) {
    const layer = {
      editor: layerEditor,
      props: provider,
      cache: new Map(),
      items: [],
      disposables: new CompositeDisposable(),
      update: t.mock.fn(),
    };
    layers.push(layer);
    return layer;
  }

  // Attached the way a renderer's layer host attaches it, then waited out
  // until the editor's GitChunkView applied its first computation. `repo:
  // false` skips that wait — a repository-less view keeps `diffs` null
  // forever, which is indistinguishable from one still resolving.
  async function createInitializedLayer(t, layerEditor, { repo = true } = {}) {
    const layer = createLayer(t, layerEditor);
    provider.initialize(layer);
    if (repo) {
      await waitForFrames(() => mainModule.markerLayer.views.get(layerEditor)?.diffs);
    } else {
      await waitForFrames(() => mainModule.markerLayer.views.get(layerEditor));
    }
    return layer;
  }

  async function refresh(...targets) {
    for (const layer of targets) {
      layer.update.mock.resetCalls();
    }
    const view = mainModule.markerLayer.views.get(targets[0].editor);
    // Request a refresh before the debounced change event can arrive.
    view.bufferChangedSinceDiff = true;
    await view.updateDiffs();
    await waitForFrames(() => targets.every((layer) => layer.update.mock.callCount() > 0));
  }

  beforeEach(async () => {
    cleanup = captureFixture();
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);
    layers = [];

    projectPath = temp.mkdirSync("git-chunk-marker-");
    fs.copySync(path.join(__dirname, "..", "fixtures", "working-dir"), projectPath);
    fs.moveSync(path.join(projectPath, "git.git"), path.join(projectPath, ".git"));

    editor = await lumine.workspace.open(path.join(projectPath, "sample.js"));
    const pack = await lumine.packages.activatePackage("git-chunk");
    mainModule = pack.mainModule;
    provider = mainModule.provideMarkerLayer();
  });

  afterEach(async () => {
    for (const layer of layers) {
      layer.disposables.dispose();
    }
    await cleanup(projectPath);
    await temp.cleanup();
  });

  describe("marker.layer service provider", () => {
    it("describes the git-chunk layer", () => {
      assert.equal(provider.name, "git-chunk");
      assert.equal(provider.position, "right");
      assert.equal(provider.merge, true);
      assert.equal(provider.enabled, "git-chunk.marker.enabled");
      assert.equal(provider.threshold, "git-chunk.marker.threshold");
      assert.equal(typeof provider.initialize, "function");
      assert.equal(typeof provider.getItems, "function");
    });

    it("shares the diff view that owns the editor's repository", async (t) => {
      const layer = await createInitializedLayer(t, editor);
      const { repository } = mainModule.markerLayer.views.get(layer.editor);
      assert.ok(repository);
      // Normalize separators, 8.3 aliases, and drive-letter case on Windows.
      const normalize = (p) =>
        require("fs").realpathSync.native(p).replace(/\\/g, "/").toLowerCase();
      assert.equal(normalize(repository.getWorkingDirectory()), normalize(projectPath));
    });

    it("reports no markers for editors outside any repository", async (t) => {
      const outsidePath = temp.mkdirSync("git-chunk-marker-out-");
      const outsideEditor = await lumine.workspace.open(path.join(outsidePath, "plain.txt"));

      const layer = await createInitializedLayer(t, outsideEditor, { repo: false });
      assert.equal(mainModule.markerLayer.views.get(outsideEditor).repository, null);
      assert.deepEqual(provider.getItems(layer), []);
    });

    it("reports no markers for an unmodified file", async (t) => {
      const layer = await createInitializedLayer(t, editor);
      await refresh(layer);
      assert.deepEqual(layer.cache.get("diffs"), []);
      assert.deepEqual(provider.getItems(layer), []);
    });

    it("marks modified lines", async (t) => {
      const layer = await createInitializedLayer(t, editor);

      editor.setTextInBufferRange(
        [
          [0, 0],
          [0, 1],
        ],
        "M",
      );
      await refresh(layer);

      assert.deepEqual(provider.getItems(layer), [{ row: 0, end: 0, cls: "modified" }]);
    });

    it("marks added lines", async (t) => {
      const layer = await createInitializedLayer(t, editor);

      editor.setCursorBufferPosition([0, Infinity]);
      editor.insertNewline();
      editor.insertText("added-one");
      editor.insertNewline();
      editor.insertText("added-two");
      await refresh(layer);

      assert.deepEqual(provider.getItems(layer), [{ row: 1, end: 2, cls: "added" }]);
    });

    it("marks the line preceding removed lines", async (t) => {
      const layer = await createInitializedLayer(t, editor);

      editor.setSelectedBufferRange([
        [1, 0],
        [2, 0],
      ]);
      editor.delete();
      await refresh(layer);

      assert.deepEqual(provider.getItems(layer), [{ row: 0, end: 0, cls: "removed" }]);
    });

    // Git reports "ignored" as its own state, not as "untracked", so the
    // untracked early-out never covered it. The path here also carries a glob
    // metacharacter, which `git show <rev>:<path>` used to answer with HEAD's
    // commit message rather than reporting the path as absent — between them,
    // every line of an ignored file was marked.
    it("reports no markers for an ignored file", async (t) => {
      const ignoredPath = path.join(projectPath, "[e] dir", "out.log");
      fs.writeFileSync(path.join(projectPath, ".gitignore"), "*.log\n");
      fs.makeTreeSync(path.join(projectPath, "[e] dir"));
      fs.writeFileSync(ignoredPath, "one\ntwo\nthree\n");

      const repository = await lumine.repositories.resolveForPath(ignoredPath);
      await repository.refreshStatusSnapshot();
      assert.equal(repository.getStatusEntry(ignoredPath).ignored, true);
      assert.equal(await repository.getFileAtRevision(ignoredPath, "HEAD"), null);

      const ignoredEditor = await lumine.workspace.open(ignoredPath);
      const layer = await createInitializedLayer(t, ignoredEditor);
      t.mock.method(repository, "getLineDiffsAsync");
      ignoredEditor.setCursorBufferPosition([0, Infinity]);
      ignoredEditor.insertText("edited");
      await refresh(layer);

      assert.equal(repository.getLineDiffsAsync.mock.callCount(), 0);
      assert.deepEqual(layer.cache.get("diffs"), []);
      assert.deepEqual(provider.getItems(layer), []);
    });

    it("returns raw hunk ranges and leaves merging to the host", (t) => {
      const layer = createLayer(t, editor);
      layer.cache.set("diffs", [
        { newStart: 4, oldLines: 0, newLines: 2 },
        { newStart: 1, oldLines: 0, newLines: 3 },
        { newStart: 10, oldLines: 1, newLines: 1 },
      ]);

      assert.deepEqual(provider.getItems(layer), [
        { row: 3, end: 4, cls: "added" },
        { row: 0, end: 2, cls: "added" },
        { row: 9, end: 9, cls: "modified" },
      ]);
    });
  });

  describe("the view handover", () => {
    it("forgets the editor once its layer detaches", async (t) => {
      const layer = await createInitializedLayer(t, editor);
      assert.equal(mainModule.markerLayer.layers.has(editor), true);

      layer.disposables.dispose();
      assert.equal(mainModule.markerLayer.layers.has(editor), false);
      // The view itself belongs to the gutter and stays.
      assert.notEqual(mainModule.markerLayer.views.get(editor), undefined);
    });
  });
});
