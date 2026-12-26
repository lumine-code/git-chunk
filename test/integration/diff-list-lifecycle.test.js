const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
describe("Git Chunk picker pending ownership", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let view, editor, diff, fixture;

  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  };

  beforeEach(async () => {
    await lumine.packages.activatePackage("git-chunk");
    const DiffListView = require("../../lib/diff-list-view");
    editor = await lumine.workspace.open();
    editor.setText("first\nchanged\nlast\n");
    editor.setCursorBufferPosition([0, 0]);
    diff = { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, stage: "unstaged" };
    view = new DiffListView(() => [diff]);
  });

  afterEach(async () => {
    await view.destroy();
    await fixture?.cleanup();
    fixture = null;
  });

  it("settles an item update after destruction without showing its dead host", async (t) => {
    const update = deferred();
    const setItemsResult = update.promise;
    t.mock.method(view.selectList, "setItems", () => setItemsResult);
    const show = t.mock.method(view.selectListHost, "show");
    const result = view.toggle().then(
      () => null,
      (error) => error,
    );
    await view.destroy();
    update.resolve();

    assert.equal(await result, null);
    assert.equal(show.mock.callCount(), 0);
  });

  it("preserves the latest editor when two pending opens finish in reverse order", async (t) => {
    const update = deferred();
    t.mock.method(
      view.selectList,
      "setItems",
      (
        (values) => () =>
          values.shift()
      )([update.promise, Promise.resolve()]),
    );
    const show = t.mock.method(view.selectListHost, "show");
    const older = view.toggle();
    const current = await lumine.workspace.open();
    current.setText("new\ncurrent change\n");
    await view.toggle();
    update.resolve();
    await older;

    assert.equal(show.mock.callCount(), 1);
    view.openDiff(diff);
    assert.deepEqual(current.getCursorBufferPosition().serialize(), [1, 0]);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 0]);
  });

  it("does not undo a newer hide when the first update finishes", async (t) => {
    const update = deferred();
    const setItemsResult2 = update.promise;
    t.mock.method(view.selectList, "setItems", () => setItemsResult2);
    const pending = view.toggle();
    view.selectListHost.show();
    await view.toggle();
    assert.equal(view.selectListHost.isVisible(), false);
    update.resolve();
    await pending;

    assert.equal(view.selectListHost.isVisible(), false);
  });

  it("does not reopen a pending picker after cancellation", async (t) => {
    const update = deferred();
    const setItemsResult3 = update.promise;
    t.mock.method(view.selectList, "setItems", () => setItemsResult3);
    const show = t.mock.method(view.selectListHost, "show");
    const pending = view.toggle();
    view.selectListHost.cancel();
    update.resolve();
    await pending;

    assert.equal(show.mock.callCount(), 0);
  });

  it("does not show an update for a destroyed captured editor", async (t) => {
    const update = deferred();
    const setItemsResult4 = update.promise;
    t.mock.method(view.selectList, "setItems", () => setItemsResult4);
    const show = t.mock.method(view.selectListHost, "show");
    const pending = view.toggle();
    editor.destroy();
    update.resolve();
    await pending;

    assert.equal(show.mock.callCount(), 0);
  });

  it("retires a pending open across None and permits a fresh open before the old one settles", async (t) => {
    const grammar = editor.getGrammar();
    const update = deferred();
    const original = view.selectList.setItems.bind(view.selectList);
    let first = true;
    t.mock.method(view.selectList, "setItems", (items) => {
      if (!first) return original(items);
      first = false;
      return update.promise;
    });
    const pending = view.toggle(editor);
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(view.editor, null);
    assert.equal(view.selectListHost.isVisible(), false);
    const read = t.mock.method(editor, "lineTextForBufferRow");
    await view.toggle(editor);
    assert.equal(read.mock.callCount(), 0);
    editor.setGrammar(grammar);
    await view.toggle(editor);
    assert.equal(view.selectListHost.isVisible(), true);
    assert.equal(view.editor, editor);
    update.resolve();
    await pending;
    assert.equal(view.selectListHost.isVisible(), true);
    assert.equal(view.editor, editor);
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(view.selectListHost.isVisible(), false);
    view.openDiff(diff);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 0]);
  });

  it("preserves the captured editor and copied hunks through an active-tab change", async (t) => {
    const original = view.selectList.setItems.bind(view.selectList);
    const update = deferred();
    t.mock.method(view.selectList, "setItems", async (items) => {
      await original(items);
      await update.promise;
    });
    const pending = view.toggle();
    const other = await lumine.workspace.open();
    update.resolve();
    await pending;
    await view.selectList.selectIndex(0);
    await view.selectList.confirmSelection();

    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 0]);
    assert.deepEqual(other.getCursorBufferPosition().serialize(), [0, 0]);
    assert.equal(diff.lineText, undefined);
  });

  it("keeps repeated hunk navigation attached to the initiating editor", async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const second = { ...diff, oldStart: 3, newStart: 3 };
    view.getDiffs = () => [diff, second];
    const other = await lumine.workspace.open();
    await view.toggle(editor);
    await view.selectList.runAction("select-list:toggle-keep-open");

    for (let index = 0; index < 2; index++) {
      await view.selectList.selectIndex(index);
      await view.selectList.confirmSelection();
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), [index + 1, 0]);
      assert.deepEqual(other.getCursorBufferPosition().serialize(), [0, 0]);
      assert.equal(view.selectListHost.isVisible(), true);
    }
  });

  it("refreshes owned hunks through flow suspension and releases the source on dismissal", async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    let updated;
    const disposed = t.mock.fn();
    view.observeDiffs = (owner, callback) => {
      assert.equal(owner, editor);
      updated = callback;
      return { dispose: disposed };
    };
    await view.toggle(editor);
    const list = view.selectList;
    await list.runAction("select-list:toggle-keep-open");
    await list.setQuery("changed");
    const selectedId = list.getSelectedItemId();
    await view.selectListHost.showActions();
    assert.equal(disposed.mock.callCount(), 0);
    editor.setText("first\nchanged again\nlast\n");
    updated();
    await conditionPromise(
      () => !list.isFiltering() && list.getItems()[0].lineText === "changed again",
    );
    lumine.workspace.popModal();
    assert.equal(view.selectListHost.isVisible(), true);
    assert.equal(list.getQuery(), "changed");
    assert.equal(list.getSelectedItemId(), selectedId);
    await list.confirmSelection();
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 0]);
    assert.equal(view.selectListHost.isVisible(), true);

    view.selectListHost.cancel();
    assert.equal(disposed.mock.callCount(), 1);
    assert.equal(view.editor, null);
    const publish = t.mock.method(list, "setItems");
    updated();
    await Promise.resolve();
    assert.equal(publish.mock.callCount(), 0);
  });

  it("cancels a visible retained picker when its owning editor is destroyed", async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await view.toggle(editor);
    await view.selectList.runAction("select-list:toggle-keep-open");
    editor.destroy();
    assert.equal(view.selectListHost.isVisible(), false);
    assert.equal(view.editor, null);
  });

  it("ignores a failed item update belonging to a destroyed picker", async (t) => {
    const update = deferred();
    const setItemsResult5 = update.promise;
    t.mock.method(view.selectList, "setItems", () => setItemsResult5);
    const result = view.toggle().then(
      () => null,
      (error) => error,
    );
    await view.destroy();
    update.reject(new Error("retired update"));

    assert.equal(await result, null);
  });

  it("preserves a failed item update belonging to the current picker", async (t) => {
    const error = new Error("current update failed");
    const setItemsFailure = error;
    t.mock.method(view.selectList, "setItems", () => Promise.reject(setItemsFailure));

    await assert.rejects(
      view.toggle(),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(error),
    );
  });

  it("destroys the actual command's pending picker when the package deactivates", async (t) => {
    fixture = await require("../helpers/changed-editor-fixture")();
    const update = deferred();
    const addList = lumine.workspace.addSelectList.bind(lumine.workspace);
    let host, commandResult;
    t.mock.method(lumine.workspace, "addSelectList", (...args) => {
      host = addList(...args);
      t.mock.method(
        host.getModel(),
        "setItems",
        ((value) => () => {
          return value;
        })(update.promise),
      );
      return host;
    });
    const DiffListView = require("../../lib/diff-list-view");
    const toggle = DiffListView.prototype.toggle;
    t.mock.method(DiffListView.prototype, "toggle", function () {
      commandResult = toggle.call(this).then(
        () => null,
        (error) => error,
      );
      return commandResult;
    });
    const dispatched = lumine.commands.dispatch(
      lumine.views.getView(lumine.workspace),
      "git-chunk:toggle-diff-list",
    );
    await lumine.packages.deactivatePackage("git-chunk");
    update.resolve();
    await dispatched;
    assert.equal(await commandResult, null);
    assert.equal(host.isDestroyed(), true);
    assert.equal(host.isVisible(), false);
    await host.destroy();
  });

  it("closes the actual command's picker and disables reopening after its editor disappears", async (t) => {
    fixture = await require("../helpers/changed-editor-fixture")();
    const addList = lumine.workspace.addSelectList.bind(lumine.workspace);
    let host;
    t.mock.method(lumine.workspace, "addSelectList", (...args) => {
      host = addList(...args);
      return host;
    });
    await lumine.commands.dispatch(fixture.editor.getElement(), "git-chunk:toggle-diff-list");
    assert.equal(host.isVisible(), true);
    fixture.editor.destroy();
    editor.destroy();
    const target = lumine.workspace.getElement();
    assert.equal(host.isVisible(), false);
    assert.equal(lumine.commands.canDispatch(target, "git-chunk:toggle-diff-list"), false);
    assert.equal(lumine.commands.dispatch(target, "git-chunk:toggle-diff-list"), null);
  });

  it("allows closing a live owner's visible picker without active editor resolution", async (t) => {
    fixture = await require("../helpers/changed-editor-fixture")();
    const addList = lumine.workspace.addSelectList.bind(lumine.workspace);
    let host;
    t.mock.method(lumine.workspace, "addSelectList", (...args) => {
      host = addList(...args);
      return host;
    });
    await lumine.commands.dispatch(fixture.editor.getElement(), "git-chunk:toggle-diff-list");
    const container = lumine.workspace.getMainWindow().getEditorContainer();
    const activeItem = t.mock.method(container.getActivePane(), "getActiveItem", () => null);
    const embedded = t.mock.method(container, "getActiveEmbeddedTextEditor", () => null);
    try {
      const target = lumine.workspace.getElement();
      assert.ok(!lumine.workspace.resolveCommandContext(target).editor);
      assert.equal(lumine.commands.canDispatch(target, "git-chunk:move-to-next-diff"), false);
      assert.equal(fixture.editor.isDestroyed(), false);
      assert.equal(host.isVisible(), true);
      assert.equal(lumine.commands.canDispatch(target, "git-chunk:toggle-diff-list"), true);

      await lumine.commands.dispatch(target, "git-chunk:toggle-diff-list");

      assert.equal(host.isVisible(), false);
    } finally {
      activeItem.mock.restore();
      embedded.mock.restore();
    }
  });
});
