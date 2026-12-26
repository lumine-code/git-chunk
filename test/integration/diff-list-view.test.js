const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();

describe("git-chunk:toggle-diff-list", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let diffListView, editor;

  beforeEach(async () => {
    const projectPath = temp.mkdirSync("git-chunk-spec-");
    fs.copySync(path.join(__dirname, "..", "fixtures", "working-dir"), projectPath);
    fs.moveSync(path.join(projectPath, "git.git"), path.join(projectPath, ".git"));
    lumine.project.setPaths([projectPath]);

    globalThis.attachToDOM(lumine.workspace.getElement());

    await lumine.workspace.open(path.join(projectPath, "sample.js"));
    await lumine.packages.activatePackage("git-chunk");

    editor = lumine.workspace.getActiveTextEditor();

    editor.setCursorBufferPosition([8, 30]);
    editor.insertText("a");
    // The list reads the diffs the editor's view computed, so wait for that
    // computation to land before toggling.

    await conditionPromise(() => editor.getMarkers().length > 0);
    lumine.commands.dispatch(editor.getElement(), "git-chunk:toggle-diff-list");

    await conditionPromise(() => {
      diffListView = document.querySelector(".diff-list-view");
      return diffListView && diffListView.querySelectorAll("li").length > 0;
    });
  });

  it("shows a list of all diff hunks", () => {
    diffListView = document.querySelector(".diff-list-view ol");
    assert.equal(diffListView.textContent, "while (items.length > 0) {aUnstaged · -9,1 +9,1");
    const list = diffListView.closest("lumine-input-dialog").getModel();
    const [diff] = list.getItems();
    assert.equal(
      list.getItemId(diff),
      JSON.stringify([diff.stage, diff.oldStart, diff.oldLines, diff.newStart, diff.newLines]),
    );
    assert.partialDeepStrictEqual(
      list.getActions().find((action) => action.command === "git-chunk:open-diff"),
      {
        command: "git-chunk:open-diff",
        context: "item",
        primary: true,
        disposition: "close",
      },
    );
  });

  it("moves the cursor to the selected hunk", async () => {
    editor.setCursorBufferPosition([0, 0]);
    const list = document.querySelector(".diff-list-view lumine-input-dialog").getModel();
    const finished = new Promise((resolve) => {
      const subscription = list.onDidFinishAction((event) => {
        subscription.dispose();
        resolve(event);
      });
    });

    lumine.commands.dispatch(list.getElement(), "core:confirm");
    assert.equal((await finished).status, "success");
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [8, 4]);
  });
});
