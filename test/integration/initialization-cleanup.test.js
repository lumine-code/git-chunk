const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Git Chunk initialization cleanup", () => {
  it("unloads an initial bootstrap before diff views and marker maps have activated", async () => {
    const pack = lumine.packages.loadPackage("git-chunk");
    pack.requireMainModule();
    pack.initializeForExternalUse("initial package bootstrap");
    const context = pack.lifecycleContext;
    assert.equal(pack.mainInitialized, true);
    assert.equal(pack.mainActivated, false);

    await lumine.packages.unloadPackage("git-chunk", { serialize: false });

    assert.equal(context.subscriptions.disposed, true);
    assert.equal(lumine.packages.isPackageLoaded("git-chunk"), false);
  });
});
