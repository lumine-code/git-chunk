const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("git-chunk with no grammar", () => {
  let editor, main;
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
    editor = await lumine.workspace.open();
    editor.setGrammar(lumine.grammars.nullGrammar);
    main = (await lumine.packages.activatePackage(path.join(__dirname, "../.."))).mainModule;
  });
  afterEach(() => editor?.destroy());

  it("does not create repository observers or diff work and retires them on a switch", () => {
    assert.equal(main.markerLayer.views.has(editor), false);
    const grammar = lumine.grammars.grammarForScopeName("text.plain");
    editor.setGrammar(grammar);
    const view = main.markerLayer.views.get(editor);
    assert.notEqual(view, undefined);
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(view.destroyed, true);
    assert.equal(view.subscriptions.disposed, true);
    assert.equal(main.markerLayer.views.has(editor), false);
    editor.setGrammar(grammar);
    assert.notEqual(main.markerLayer.views.get(editor), view);
    assert.equal(main.markerLayer.views.get(editor).destroyed, false);
  });
});
