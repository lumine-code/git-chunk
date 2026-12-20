const timers = require("timers");
const { combineLineDiffs } = require("./line-diffs");

const workByBuffer = new WeakMap();
const SLOW_COMPARISON_MS = 16;
const MAX_QUIET_MS = 200;
const MAX_PENDING_MS = 500;
const MAX_BUFFER_LENGTH_TO_DIFF = 2 * 1024 * 1024;

function getDiffInputs(repository, editorPath) {
  const statusEntry = repository.getStatusEntry(editorPath);
  // With an explicit index blob, both comparisons select immutable objects.
  // Clean paths have no entry and use the revision as their baseline instead.
  const head = statusEntry?.indexBlobOid ? null : repository.getStatusSnapshot().head;
  const bufferStatus = lumine.repositories.getBufferStatusSummary(editorPath, { repository });
  const key = JSON.stringify([
    lumine.config.get("git.diffAlgorithm"),
    head?.oid,
    head?.unborn,
    statusEntry?.headBlobOid ?? null,
    statusEntry?.indexBlobOid ?? null,
    statusEntry?.originalPath ?? null,
    Boolean(statusEntry?.staged),
    Boolean(statusEntry?.untracked),
    Boolean(statusEntry?.conflicted),
    Boolean(statusEntry?.ignored),
    Boolean(bufferStatus?.canDiff),
  ]);
  return { key, statusEntry, bufferStatus };
}

// One computation per buffer/repository, independent of how many panes display
// it. Keep one running job and only the newest pending revision. Cancelling a
// view's obsolete result must not restart a synchronous diff in the worker.
class BufferDiffWork {
  constructor(
    buffer,
    repository,
    {
      now = () => performance.now(),
      schedule = timers.setTimeout,
      cancel = timers.clearTimeout,
    } = {},
  ) {
    this.buffer = buffer;
    this.repository = repository;
    this.now = now;
    this.schedule = schedule;
    this.cancel = cancel;
    this.initialRevision = buffer.getTextRevision();
    this.owners = 0;
    this.lastDuration = 0;
    this.lastRequestAt = -Infinity;
    this.destroySubscription = buffer.onDidDestroy(() => this.destroy());
  }

  quietDelay() {
    return this.lastDuration > SLOW_COMPARISON_MS
      ? Math.min(MAX_QUIET_MS, this.lastDuration * 2)
      : 0;
  }

  request({ inputs, editorPath, statusEntry }) {
    if (this.destroyed || this.buffer.isDestroyed()) return Promise.resolve(undefined);
    const revision = this.buffer.getTextRevision();
    const pathRevision = this.buffer.getPathRevision();
    const key = JSON.stringify([revision, pathRevision, editorPath, inputs]);
    if (this.pending?.key === key) return this.pending.promise;
    if (this.active?.key === key && !this.active.controller.signal.aborted)
      return this.active.promise;
    if (this.cached?.key === key) return this.cached.promise;

    const requestedAt = this.now();
    const delay = this.quietDelay();
    const busy = this.active || this.pending || requestedAt - this.lastRequestAt < delay;
    // Keep the first deadline in a burst. Slow comparisons must not postpone
    // the next read indefinitely while the user continues typing.
    const deadline = this.pending?.deadline ?? requestedAt + MAX_PENDING_MS;
    this.pending?.resolve(undefined);
    const { promise, resolve, reject } = Promise.withResolvers();
    this.pending = {
      key,
      promise,
      resolve,
      reject,
      editorPath,
      statusEntry,
      queuedInputs: busy ? inputs : null,
      revision,
      pathRevision,
      requestedAt,
      deadline,
      due: Math.min(deadline, requestedAt + (busy ? delay : 0)),
    };
    this.lastRequestAt = requestedAt;
    this.pump();
    return promise;
  }

  isCurrent(task) {
    return (
      !this.destroyed &&
      !this.buffer.isDestroyed() &&
      this.buffer.getTextRevision() === task.revision &&
      this.buffer.getPathRevision() === task.pathRevision &&
      !task.controller?.signal.aborted
    );
  }

  pump() {
    if (this.destroyed || this.active || !this.pending) return;
    if (this.timer != null) this.cancel(this.timer);
    this.timer = null;
    const delay = this.pending.due - this.now();
    if (delay > 0) {
      this.timer = this.schedule(() => {
        this.timer = null;
        this.pump();
      }, delay);
      return;
    }
    const task = this.pending;
    this.pending = null;
    if (!this.isCurrent(task)) {
      task.resolve(undefined);
      return;
    }
    this.active = task;
    task.controller = new AbortController();
    void this.compute(task);
  }

  async compute(task) {
    const started = this.now();
    try {
      // The repository selects its blobs when the comparison starts. A queued
      // request must still match them before we cache anything under its key.
      if (
        task.queuedInputs != null &&
        getDiffInputs(this.repository, task.editorPath).key !== task.queuedInputs
      ) {
        task.resolve(undefined);
        return;
      }
      if (this.buffer.getLength() >= MAX_BUFFER_LENGTH_TO_DIFF) {
        task.resolve([]);
        return;
      }
      // Read and transport text only when work actually starts, never for each
      // replaced pending request or for another pane sharing this buffer.
      const text = this.buffer.getText();
      const options = { signal: task.controller.signal, skipMissingBaseline: true };
      // Staged mode changes and pure renames can point at the same blob.
      // The identical HEAD hunks would all be hidden by the index comparison.
      const { staged: isStaged, headBlobOid, indexBlobOid } = task.statusEntry ?? {};
      const [unstaged, staged] = await Promise.all([
        this.repository.getLineDiffsAsync(task.editorPath, text, { ...options, base: "index" }),
        isStaged && headBlobOid != null && headBlobOid !== indexBlobOid
          ? this.repository.getLineDiffsAsync(task.editorPath, text, { ...options, base: "head" })
          : [],
      ]);
      if (!this.isCurrent(task)) task.resolve(undefined);
      else {
        const diffs = combineLineDiffs(unstaged ?? [], staged ?? []);
        this.cached = { key: task.key, promise: Promise.resolve(diffs) };
        task.resolve(diffs);
      }
    } catch (error) {
      const current = this.isCurrent(task);
      task.controller.abort();
      if (!current) task.resolve(undefined);
      else if (error?.code === "ERR_GIT_LINE_DIFF_TOO_LARGE") {
        // Clear obsolete markers and reuse this result until the inputs change.
        const diffs = [];
        this.cached = { key: task.key, promise: Promise.resolve(diffs) };
        task.resolve(diffs);
      } else {
        task.reject(error);
      }
    } finally {
      // Do not throttle the first edit because of a cold initial blob lookup.
      if (task.revision !== this.initialRevision) this.lastDuration = this.now() - started;
      if (this.active === task) this.active = null;
      if (this.pending) {
        this.pending.due = Math.min(
          this.pending.deadline,
          Math.max(this.pending.due, this.pending.requestedAt + this.quietDelay()),
        );
      }
      this.pump();
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.destroySubscription.dispose();
    this.invalidate();
  }

  invalidate() {
    if (this.timer != null) this.cancel(this.timer);
    this.timer = null;
    this.pending?.resolve(undefined);
    this.pending = null;
    this.active?.controller.abort();
    this.cached = null;
  }
}

function acquire(buffer, repository) {
  let repositories = workByBuffer.get(buffer);
  if (!repositories) workByBuffer.set(buffer, (repositories = new Map()));
  let work = repositories.get(repository);
  if (!work || work.destroyed)
    repositories.set(repository, (work = new BufferDiffWork(buffer, repository)));
  work.owners++;
  let disposed = false;
  return {
    request: (options) => (disposed ? Promise.resolve(undefined) : work.request(options)),
    invalidate: () => {
      if (!disposed) work.invalidate();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (--work.owners === 0) {
        work.destroy();
        if (repositories.get(repository) === work) repositories.delete(repository);
        if (!repositories.size) workByBuffer.delete(buffer);
      }
    },
  };
}

module.exports = { acquire, BufferDiffWork, getDiffInputs, MAX_BUFFER_LENGTH_TO_DIFF };
