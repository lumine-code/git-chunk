const fs = require("@lumine-code/fs-plus");
const path = require("node:path");
const captureFixture = require("./fixture");

module.exports = async function changedEditorFixture() {
  globalThis.attachToDOM(lumine.workspace.getElement());
  const settle = captureFixture();
  const directory = globalThis.createTempDirectory("git-chunk-command-");
  fs.copySync(path.join(__dirname, "..", "fixtures", "working-dir"), directory);
  fs.moveSync(path.join(directory, "git.git"), path.join(directory, ".git"));
  lumine.project.setPaths([directory]);
  const editor = await lumine.workspace.open(path.join(directory, "sample.js"));
  editor.insertText("changed ");
  try {
    await conditionPromise(() =>
      lumine.commands.canDispatch(editor.getElement(), "git-chunk:toggle-diff-list"),
    );
  } catch (error) {
    await settle(directory);
    throw error;
  }
  return {
    editor,
    async cleanup() {
      await settle(directory);
    },
  };
};
