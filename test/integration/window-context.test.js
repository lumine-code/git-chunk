const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("git-chunk pickers in editor windows", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let fixture;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("git-chunk");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("git-chunk");
    await lumine.workspace.discardEditorWindows();
    await fixture?.cleanup();
    fixture = null;
  });
  it("keeps simultaneous queries in independent native hosts", async () => {
    const workspace = lumine.workspace;
    fixture = await require("../helpers/changed-editor-fixture")();
    const first = fixture.editor;
    const extra = await workspace.openEditorWindow({ show: false });
    const second = workspace.buildTextEditor({ buffer: first.getBuffer() });
    extra.getEditorContainer().getActivePane().activateItem(second, { activatePane: true });
    await conditionPromise(() =>
      lumine.commands.canDispatch(second.getElement(), "git-chunk:toggle-diff-list"),
    );
    await lumine.commands.dispatch(first.getElement(), "git-chunk:toggle-diff-list");
    await lumine.commands.dispatch(second.getElement(), "git-chunk:toggle-diff-list");
    const local = workspace
      .getMainWindow()
      .getElement()
      .querySelector(".diff-list-view lumine-input-dialog")
      .getModel();
    const remote = extra
      .getElement()
      .querySelector(".diff-list-view lumine-input-dialog")
      .getModel();
    assert.equal(remote.getElement().ownerDocument, extra.getDocument());
    await local.setQuery("local");
    await remote.setQuery("remote");
    assert.equal(local.getQuery(), "local");
    assert.equal(remote.getQuery(), "remote");
  });
});
