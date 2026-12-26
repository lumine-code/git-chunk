const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();

const commands = [
  "git-chunk:toggle-diff-list",
  "git-chunk:move-to-next-diff",
  "git-chunk:move-to-previous-diff",
];

describe("git-chunk", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, element;

  beforeEach(async () => {
    const projectPath = temp.mkdirSync("git-chunk-spec-");
    fs.copySync(path.join(__dirname, "..", "fixtures", "working-dir"), projectPath);
    fs.moveSync(path.join(projectPath, "git.git"), path.join(projectPath, ".git"));
    lumine.project.setPaths([projectPath]);

    globalThis.attachToDOM(lumine.workspace.getElement());

    await lumine.workspace.open("sample.js");

    editor = lumine.workspace.getActiveTextEditor();
    element = lumine.views.getView(editor);
  });

  describe("When the module is deactivated", () => {
    it("removes all registered command hooks after deactivation.", async () => {
      await lumine.packages.activatePackage("git-chunk");
      await lumine.packages.deactivatePackage("git-chunk");
      // NOTE: don't use enable and disable from the Public API.
      assert.equal(lumine.packages.isPackageActive("git-chunk"), false);

      lumine.commands
        .findCommands({ target: element })
        .filter(({ name }) => commands.includes(name))
        .forEach((command) => assert.ok(!commands.includes(command.name)));
    });
  });
});
