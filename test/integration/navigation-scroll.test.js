const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Git Chunk destination scrolling", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, lineView, listView;

  beforeEach(async () => {
    await lumine.packages.activatePackage("git-chunk");
    const GitChunkView = require("../../lib/git-chunk-view");
    const DiffListView = require("../../lib/diff-list-view");
    globalThis.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open();
    editor.setText("first\n    changed\n   \nlast");
    lineView = Object.create(GitChunkView.prototype);
    lineView.editor = editor;
    listView = new DiffListView(() => []);
    await listView.toggle();
    lumine.config.set("editor.scrollZone", [25, 75]);
  });

  afterEach(async () => {
    await listView.destroy();
    editor.destroy();
  });

  for (const route of ["line command", "hunk picker"]) {
    for (const [row, column] of [
      [1, 4],
      [2, 0],
    ]) {
      it(`reveals ${route} at the first character with one shared-zone request on row ${row}`, () => {
        const requests = [];
        const subscription = editor.onDidRequestAutoscroll((request) => requests.push(request));
        try {
          if (route === "line command") lineView.moveToLineNumber(row);
          else listView.openDiff({ newStart: row + 1 });
          assert.deepEqual(editor.getCursorBufferPosition().serialize(), [row, column]);
          assert.equal(requests.length, 1);
          assert.deepEqual(requests[0].options.mode, [25, 75]);
          assert.deepEqual(requests[0].screenRange.start.serialize(), [row, column]);
        } finally {
          subscription.dispose();
        }
      });
    }
  }
});
