import { withErrno } from 'kerium';
import { IndexFS, Index, Inode } from '@zenfs/core';
import { S_IFDIR, S_IFREG } from '@zenfs/core/constants';
import { IdbKVStore } from 'zen-fs-cache';
import { GiteeAPI } from './gitee-api.js';
import { createLogger } from '@richard432/localstorage-logger';
const log = createLogger('GiteeFS');
/**
 * mtime 诊断日志 — 独立开关，默认关闭：
 *   localStorage.setItem('debug:mtime:GiteeFS', '1')
 * Node 环境：DEBUG_MTIME_GITEEFS=1
 * 只输出两类信息：stat() 的 mtime 来源、writeFileWithMtime() 实际写了什么（以及是否被跳过）。
 */
const MTIME_DEBUG_KEY = 'debug:mtime:GiteeFS';
function mtimeLogEnabled() {
    try {
        if (typeof localStorage !== 'undefined' && localStorage) {
            const v = localStorage.getItem(MTIME_DEBUG_KEY);
            if (v === null) {
                localStorage.setItem(MTIME_DEBUG_KEY, '0');
                return false;
            }
            return v === '1';
        }
    }
    catch {
        /* ignore */
    }
    try {
        if (typeof process !== 'undefined' && process.env)
            return process.env.DEBUG_MTIME_GITEEFS === '1';
    }
    catch {
        /* ignore */
    }
    return false;
}
/** 渲染成 `1796298565123@2026-12-03T11:49:25.123Z`。 */
function fmtMT(ms) {
    return Number.isFinite(ms) ? `${ms}@${new Date(ms).toISOString()}` : String(ms);
}
function mtimeLog(...args) {
    if (mtimeLogEnabled())
        console.log('[mtime:GiteeFS]', ...args);
}
/**
 * Verbose writeFileWithMtime diagnostic. Hidden by default — enable with:
 *   localStorage.setItem('debug:verbose:GiteeFS', '1')
 */
const GITEEFS_VERBOSE_KEY = 'debug:verbose:GiteeFS';
try {
    if (localStorage.getItem(GITEEFS_VERBOSE_KEY) === null)
        localStorage.setItem(GITEEFS_VERBOSE_KEY, '0');
}
catch {
    /* localStorage unavailable (Node.js) — stays hidden */
}
function diagLog(...args) {
    try {
        if (localStorage.getItem(GITEEFS_VERBOSE_KEY) === '1')
            console.log('[GiteeFS:diag]', ...args);
    }
    catch {
        /* ignore */
    }
}
import { mtimePathFor, sidecarToDataPath, shaHash, isMetadataSidecarToDelete, isKeepPlaceholderSidecar, baseNameOf, shouldDeleteSidecar, bytesEqual } from './utils.js';
/** TTL (ms) for the negative cache of "path has no .mtime sidecar" — avoids 404 storms. */
const NO_SIDECAR_TTL_MS = 10 * 60 * 1000;
/**
 * Default TTL (ms) of the index freshness probe.
 *
 * The in-memory `Index` is the only thing `readdir` / `stat` / `exists` look at,
 * so without a probe the instance keeps answering from the state captured at
 * `init()` — forever. A probe is one cheap `HEAD`-equivalent call
 * (`getLatestCommitSha`); the full tree is only re-fetched when the branch head
 * actually moved. Readers coalesce through `_ensureFresh()`.
 *
 * Set `indexTtlMs: 0` to probe on every read (tests), or a larger value to trade
 * freshness for fewer requests.
 */
const DEFAULT_INDEX_TTL_MS = 5_000;
/**
 * A ZenFS backend for Gitee repositories.
 *
 * Implements the `FileSystem` interface by mapping file operations
 * to the Gitee REST API v5.
 */
export class GiteeFS extends IndexFS {
    api;
    /**
     * Human-readable backend identifier used by zen-fs-sync diagnostics
     * (e.g. naming the backend that leaked a mtime sidecar in a warning).
     */
    backendName;
    /** Maps file paths to their blob SHA (needed for updates/deletes). */
    shaCache = new Map();
    /** In-memory content cache to support synchronous reads. */
    contentCache = new Map();
    /** Cached file mtime entries: path -> { sha, lastModified, fromSidecar }. */
    mtimeCache = new Map();
    /** Paths confirmed (via 404) to have NO .mtime sidecar; value = timestamp. Avoids repeated 404s. */
    noSidecarCache = new Map();
    /** Serializes async background operations. */
    pending = Promise.resolve();
    options;
    initialized = false;
    /** Timestamp (ms) of the last freshness probe. See `_ensureFresh()`. */
    lastFreshCheckAt = 0;
    /** In-flight freshness probe, so concurrent readers share one round-trip. */
    refreshPromise = null;
    /**
     * Timestamp (ms) of the last local mutation (write / remove).
     *
     * A tree fetched while a local write was in flight may predate that write, so
     * using it to prune the index would drop a path that the remote does have.
     * `_reconcileIndexFromTree()` skips pruning in that window and lets the next
     * cycle catch up.
     */
    lastLocalMutationAt = 0;
    /** Last known commit SHA of the configured branch (baseline for shouldSync). */
    lastCommitSha = null;
    // --- IndexedDB persistence for internal caches ---
    /** Persists shaCache (path → blob SHA) across page reloads. */
    shaStore;
    /** Persists contentCache (path → file content) across page reloads. */
    contentStore;
    /** Persists mtimeCache (path → { sha, lastModified }) across page reloads. */
    mtimeStore;
    /** Persists lastCommitSha across page reloads for shouldSync baseline. */
    commitShaStore;
    constructor(options) {
        super(0x6769746565, 'gitee', new Index());
        this.options = options;
        this.api = new GiteeAPI(options);
        // Set backend name so zen-fs-sync warnings can name the owner/repo that produced a path.
        this.backendName = `Gitee@${options.owner}/${options.repo}`;
        // Each repo gets its own set of IndexedDB databases, namespaced by owner/repo.
        const dbBase = `zen-fs-gitee:${options.owner}/${options.repo}`;
        this.shaStore = new IdbKVStore(`${dbBase}:sha`, 'cache');
        this.contentStore = new IdbKVStore(`${dbBase}:content`, 'cache');
        this.mtimeStore = new IdbKVStore(`${dbBase}:mtime`, 'cache');
        this.commitShaStore = new IdbKVStore(`${dbBase}:commit-sha`, 'cache');
    }
    /**
     * Queue an async operation to run after all previous ones finish.
     * Used by sync methods to trigger background writes/deletes.
     */
    _queue(p) {
        this.pending = this.pending.then(() => p).catch(() => { });
    }
    // --- IndexedDB persistence helpers ---
    /** Persist a single shaCache entry to IndexedDB (fire-and-forget). */
    _persistSha(path, sha) {
        this.shaStore.set(path, sha).catch(() => { });
    }
    /** Persist a single contentCache entry to IndexedDB (fire-and-forget). */
    _persistContent(path, data) {
        this.contentStore.set(path, data).catch(() => { });
    }
    /** Persist a single mtimeCache entry to IndexedDB (fire-and-forget). */
    _persistMtime(path, entry) {
        this.mtimeStore.set(path, entry).catch(() => { });
    }
    /** Delete a shaCache entry from IndexedDB (fire-and-forget). */
    _deleteSha(path) {
        this.shaStore.delete(path).catch(() => { });
    }
    /** Delete a contentCache entry from IndexedDB (fire-and-forget). */
    _deleteContent(path) {
        this.contentStore.delete(path).catch(() => { });
    }
    /** Delete a mtimeCache entry from IndexedDB (fire-and-forget). */
    _deleteMtime(path) {
        this.mtimeStore.delete(path).catch(() => { });
    }
    /**
     * Load all persistent caches from IndexedDB into the in-memory Maps.
     * Called at the start of `init()` to enable a warm start — file contents
     * and SHAs from the previous session are immediately available for sync
     * reads, avoiding redundant API calls for unchanged files.
     */
    async loadFromIDB() {
        const [shaEntries, contentEntries, mtimeEntries, savedCommitSha] = await Promise.all([
            this.shaStore.entries(),
            this.contentStore.entries(),
            this.mtimeStore.entries(),
            this.commitShaStore.get('lastCommitSha'),
        ]);
        for (const [path, sha] of shaEntries) {
            this.shaCache.set(path, sha);
        }
        for (const [path, data] of contentEntries) {
            this.contentCache.set(path, data);
        }
        for (const [path, entry] of mtimeEntries) {
            // Old cached entries may lack fromSidecar; default to false so a real
            // sidecar is re-detected on the next stat() instead of being trusted
            // as a stale commit-time mtime forever.
            this.mtimeCache.set(path, {
                sha: entry.sha,
                lastModified: entry.lastModified,
                fromSidecar: entry.fromSidecar ?? false,
            });
        }
        this.lastCommitSha = savedCommitSha ?? null;
        log.log(`IDB restore: ${shaEntries.length} SHAs, ${contentEntries.length} contents, ${mtimeEntries.length} mtime entries, commitSha=${this.lastCommitSha?.slice(0, 7) ?? 'none'}`);
    }
    /**
     * Initialize the file system by loading the repository tree.
     * If the configured branch does not exist, falls back to the repository's
     * default branch. An empty repository is bootstrapped with one initial commit.
     *
     * Warm start: persistent caches (shaCache, contentCache, mtimeCache) are
     * loaded from IndexedDB first, so file contents from the previous session
     * are immediately available. The tree API then provides fresh SHAs —
     * files whose SHA hasn't changed keep their cached content (zero
     * re-fetching), while changed files are invalidated for on-demand re-read.
     */
    async init() {
        if (this.initialized)
            return;
        // 1. Warm start: load persistent caches from IndexedDB
        await this.loadFromIDB();
        // 2. Fetch fresh tree from API. If the configured branch is missing,
        //    GiteeAPI falls back to the repository's default_branch (once) and
        //    keeps using it for this instance. The user's configured branch is
        //    never rewritten; our init() no longer tries to CREATE a missing
        //    branch (that surprised users and failed on empty repos).
        const tree = await this.api.getTree(true);
        if (this.api.fellBackToDefaultBranch) {
            log.log(`configured branch '${this.options.branch}' was not found; using default branch '${this.api.currentBranch}'`);
        }
        if (this.api.autoInitializedEmptyRepo) {
            log.log(`repository was empty; created an initial commit on branch '${this.api.currentBranch}'`);
        }
        // 3. Build index from fresh tree, reusing cached content where SHA is unchanged
        const freshPaths = new Set();
        const shaUpdates = [];
        for (const item of tree) {
            const path = '/' + item.path;
            const isDir = item.type === 'tree';
            freshPaths.add(path);
            // Skip mtime sidecar files — they are internal metadata, not user files.
            // But cache their SHA so we can delete them atomically later.
            // Use sidecarToDataPath (not isMtimeSidecar) so directory-prefixed
            // paths like `documents/.note.json.mtime` are detected correctly.
            if (!isDir && sidecarToDataPath(item.path)) {
                const oldSha = this.shaCache.get(path);
                this.shaCache.set(path, item.sha);
                if (oldSha !== item.sha)
                    shaUpdates.push([path, item.sha]);
                continue;
            }
            const id = this.index._alloc();
            const inode = new Inode({
                ino: id,
                data: id + 1,
                mode: isDir ? S_IFDIR | 0o755 : S_IFREG | 0o644,
                size: item.size || 0,
                uid: 0,
                gid: 0,
                nlink: 1,
                atimeMs: Date.now(),
                mtimeMs: Date.now(),
                ctimeMs: Date.now(),
                birthtimeMs: Date.now(),
            });
            this.index.set(path, inode);
            if (!isDir) {
                const oldSha = this.shaCache.get(path);
                this.shaCache.set(path, item.sha);
                shaUpdates.push([path, item.sha]);
                // If SHA changed, invalidate cached content (will be re-fetched on demand)
                if (oldSha && oldSha !== item.sha) {
                    this.contentCache.delete(path);
                    this._deleteContent(path);
                    // mtimeCache is also invalid — SHA changed
                    this.mtimeCache.delete(path);
                    this._deleteMtime(path);
                }
            }
        }
        // 4. Remove stale entries (files deleted from remote since last session)
        const stalePaths = [];
        for (const [path] of this.shaCache) {
            if (!freshPaths.has(path)) {
                stalePaths.push(path);
            }
        }
        for (const path of stalePaths) {
            this.shaCache.delete(path);
            this.contentCache.delete(path);
            this.mtimeCache.delete(path);
            this._deleteSha(path);
            this._deleteContent(path);
            this._deleteMtime(path);
        }
        // 5. Bulk-persist updated SHAs to IndexedDB
        if (shaUpdates.length > 0) {
            this.shaStore.setMany(shaUpdates).catch(() => { });
        }
        // Ensure root directory exists
        if (!this.index.has('/')) {
            const id = this.index._alloc();
            this.index.set('/', new Inode({
                ino: id,
                data: id + 1,
                mode: S_IFDIR | 0o755,
                size: 0,
                uid: 0,
                gid: 0,
                nlink: 1,
                atimeMs: Date.now(),
                mtimeMs: Date.now(),
                ctimeMs: Date.now(),
                birthtimeMs: Date.now(),
            }));
        }
        // 6. Record current commit SHA as shouldSync baseline
        //    On first init (no prior baseline), set it so shouldSync doesn't
        //    force an unnecessary full sync on the very first poll.
        if (!this.lastCommitSha) {
            try {
                this.lastCommitSha = await this.api.getLatestCommitSha();
                if (this.lastCommitSha) {
                    this.commitShaStore.set('lastCommitSha', this.lastCommitSha).catch(() => { });
                }
            }
            catch { /* non-fatal — shouldSync will return true */ }
        }
        // 7. Delete stale hidden metadata files (fire-and-forget, init latency
        //    unaffected): single-dot `.version`/`.mtime` sidecars (`.name.mtime`)
        //    AND any `..`-prefixed file. Detection is OR, never AND. Reuse the
        //    tree already fetched in step 2 — no extra getTree API call.
        void this.deleteMetadataSidecars('/', tree).catch(() => { });
        this.initialized = true;
        this.lastFreshCheckAt = Date.now();
    }
    // -------------------------------------------------------------------------
    // Index maintenance
    //
    // `Index` is the single source of truth for `readdir` / `stat` / `exists`
    // (`IndexFS.readdir` is `Object.keys(this.index.directoryEntries(path))`).
    // It is therefore *not* a read cache — a stale entry is indistinguishable
    // from a fact, and every consumer downstream treats it as one. Keeping it in
    // step with the remote is this section's entire job.
    // -------------------------------------------------------------------------
    /**
     * Register (or refresh) an index entry for `path`.
     *
     * `Index` extends `Map`, so `set()` is side-effect free; the hazard is the
     * opposite one: replacing a live `Inode` object would strand any `File`
     * handle still pointing at the old one. `Inode.update()` deliberately skips
     * `ino` / `data` (`@zenfs/core` internal/inode.js), i.e. it is the sanctioned
     * way to change metadata without changing identity. So: update in place when
     * the entry exists, allocate a fresh one only when it does not.
     */
    _ensureIndexEntry(path, opts = {}) {
        const existing = this.index.get(path);
        if (existing) {
            existing.update({ size: opts.size, mtimeMs: opts.mtimeMs });
            return existing;
        }
        const id = this.index._alloc();
        const inode = new Inode({
            ino: id,
            data: id + 1,
            mode: opts.isDir ? S_IFDIR | 0o755 : S_IFREG | 0o644,
            size: opts.size || 0,
            uid: 0,
            gid: 0,
            nlink: 1,
            atimeMs: Date.now(),
            mtimeMs: opts.mtimeMs || Date.now(),
            ctimeMs: Date.now(),
            birthtimeMs: Date.now(),
        });
        this.index.set(path, inode);
        return inode;
    }
    /**
     * Make sure every ancestor of `path` exists in the index as a directory.
     *
     * `Index.directoryEntries()` throws ENOENT when the directory's own inode is
     * missing — registering `/a/b.txt` alone would still make `readdir('/a')`
     * fail. Gitee creates directories implicitly when a file is committed, so any
     * ancestor of a real file legitimately exists.
     */
    _ensureParentDirs(path) {
        const parts = path.split('/').filter(Boolean);
        let current = '';
        for (let i = 0; i < parts.length - 1; i++) {
            current += '/' + parts[i];
            if (!this.index.has(current))
                this._ensureIndexEntry(current, { isDir: true });
        }
    }
    /**
     * Bring the index in line with a freshly fetched tree.
     *
     * `tree` is the authoritative description of the remote, so this pass is
     * where "remote changed" becomes visible to `readdir` / `stat`. It runs in two
     * directions:
     *   · add / update — every entry in the tree is registered, and a changed blob
     *     SHA invalidates the cached content and mtime (mirrors `init()`);
     *   · prune — index entries with no counterpart in the tree are dropped, which
     *     is what makes a remote deletion visible.
     *
     * Pruning is refused when it would be unsound:
     *   · `truncated` — the API returned a partial tree, so absence proves nothing;
     *   · a local mutation landed after `requestedAt` — the tree predates it.
     * Both cases self-correct on the next cycle.
     */
    _reconcileIndexFromTree(tree, requestedAt, truncated) {
        const present = new Set(['/']);
        for (const item of tree) {
            const path = '/' + item.path;
            const isDir = item.type === 'tree';
            present.add(path);
            if (!isDir && sidecarToDataPath(item.path)) {
                // Internal `.mtime` sidecar: tracked in shaCache for atomic deletes,
                // never exposed through the index (same rule as init()).
                this.shaCache.set(path, item.sha);
                continue;
            }
            this._ensureParentDirs(path);
            this._ensureIndexEntry(path, {
                isDir,
                size: isDir ? undefined : item.size || 0,
            });
            if (isDir)
                continue;
            const oldSha = this.shaCache.get(path);
            if (oldSha === item.sha)
                continue;
            this.shaCache.set(path, item.sha);
            if (oldSha) {
                // Content changed underneath us — drop every cached answer.
                this.contentCache.delete(path);
                this._deleteContent(path);
                this.mtimeCache.delete(path);
                this._deleteMtime(path);
            }
        }
        if (truncated)
            return;
        if (this.lastLocalMutationAt >= requestedAt)
            return;
        for (const path of [...this.index.keys()]) {
            if (present.has(path))
                continue;
            this.index.delete(path);
        }
        for (const path of [...this.shaCache.keys()]) {
            if (present.has(path))
                continue;
            if (sidecarToDataPath(path))
                continue; // sidecars are not in `present`
            this.shaCache.delete(path);
            this.contentCache.delete(path);
            this.mtimeCache.delete(path);
            this._deleteSha(path);
            this._deleteContent(path);
            this._deleteMtime(path);
        }
    }
    /**
     * Coalesced freshness probe. Called by the read paths before they answer from
     * the index.
     *
     * One `getLatestCommitSha()` per TTL window: if the branch head moved, the tree
     * is re-fetched and reconciled; otherwise the existing index is still valid and
     * nothing else happens. Concurrent callers share the in-flight probe, so a
     * burst of `stat()`s costs one request.
     */
    async _ensureFresh() {
        const ttl = this.options.indexTtlMs ?? DEFAULT_INDEX_TTL_MS;
        if (Date.now() - this.lastFreshCheckAt < ttl)
            return;
        if (this.refreshPromise)
            return this.refreshPromise;
        this.lastFreshCheckAt = Date.now();
        this.refreshPromise = (async () => {
            try {
                const head = await this.api.getLatestCommitSha();
                if (!head)
                    return;
                if (head === this.lastCommitSha)
                    return;
                const requestedAt = Date.now();
                const tree = await this.api.getTree(true);
                this._reconcileIndexFromTree(tree, requestedAt, this.api.lastTreeTruncated);
                this.lastCommitSha = head;
                this.commitShaStore.set('lastCommitSha', head).catch(() => { });
            }
            catch {
                // Network hiccup: keep answering from the current index and retry on
                // the next window. A failed probe must not break reads.
            }
            finally {
                this.refreshPromise = null;
            }
        })();
        return this.refreshPromise;
    }
    /**
     * Preload all file contents into memory cache.
     * This enables synchronous reads.
     *
     * Uses bounded concurrency (default 8) to parallelize API calls.
     * Skips tombstone files (.meta/.deleted/) and version sidecar files
     * (.version) since they are metadata, not user content.
     *
     * Files already in contentCache (restored from IndexedDB during init)
     * are skipped — they don't need re-fetching from the API.
     */
    async preloadContents() {
        const CONCURRENCY = 8;
        // Collect all paths that need preloading
        const pathsToPreload = [];
        // Regular files from the index
        for (const [path, node] of this.index) {
            if ((node.mode & S_IFREG) !== S_IFREG)
                continue;
            if (this.contentCache.has(path))
                continue; // already cached (from IDB or previous read)
            // Skip tombstone files and version sidecars — they are metadata,
            // not user content, and are read on demand by the sync engine.
            if (path.includes('/.meta/.deleted/'))
                continue;
            if (path.endsWith('.version'))
                continue;
            pathsToPreload.push(path);
        }
        // Mtime sidecar files (not in index but in shaCache)
        for (const [path] of this.shaCache) {
            // sidecarToDataPath reliably detects every `<name>.mtime` sidecar
            // (including those whose data path is directory-prefixed) and maps
            // them back to the data file, so non-sidecar paths are skipped.
            if (!sidecarToDataPath(path))
                continue;
            if (this.contentCache.has(path))
                continue;
            if (path.includes('/.meta/.deleted/'))
                continue;
            pathsToPreload.push(path);
        }
        // Fetch in parallel with bounded concurrency
        let index = 0;
        const fetchOne = async () => {
            while (index < pathsToPreload.length) {
                const path = pathsToPreload[index++];
                try {
                    const data = new Uint8Array(await this.api.getRaw(path));
                    this.contentCache.set(path, data);
                    // Persist newly fetched content to IndexedDB
                    this._persistContent(path, data);
                }
                catch {
                    // Ignore preload errors for individual files
                }
            }
        };
        const workers = Array.from({ length: Math.min(CONCURRENCY, pathsToPreload.length) }, () => fetchOne());
        await Promise.all(workers);
    }
    async ready() {
        if (!this.initialized) {
            await this.init();
            if (!this.options.disableAsyncCache) {
                await this.preloadContents();
            }
        }
    }
    readySync() {
        if (!this.initialized) {
            throw withErrno('EAGAIN', 'GiteeFS is not initialized');
        }
    }
    // --- Remove ---
    async remove(path) {
        this.lastLocalMutationAt = Date.now();
        const sidecarPath = mtimePathFor(path);
        const dataSha = this.shaCache.get(path);
        const sidecarSha = this.shaCache.get(sidecarPath);
        // Delete data file and sidecar separately via Contents API.
        // Gitee only supports the Contents API for file deletion
        // (DELETE /repos/{owner}/{repo}/contents/{path}).
        if (dataSha) {
            await this.api.deleteFile(path, dataSha, `Delete ${path}`);
            this.shaCache.delete(path);
            this._deleteSha(path);
        }
        if (sidecarSha) {
            await this.api.deleteFile(sidecarPath, sidecarSha, `Delete sidecar ${sidecarPath}`);
            this.shaCache.delete(sidecarPath);
            this._deleteSha(sidecarPath);
        }
        this.contentCache.delete(path);
        this.contentCache.delete(sidecarPath);
        this._deleteContent(path);
        this._deleteContent(sidecarPath);
        this.mtimeCache.delete(path);
        this._deleteMtime(path);
        // Remove from the in-memory Index so stat()/exists() correctly
        // report the file as deleted. Without this, the Index retains a
        // stale entry and stat() keeps returning the old inode, causing
        // tombstone processors and sync engines to think the file still
        // exists and repeatedly attempt deletion.
        this.index.delete(path);
        // If this was the last real file in its directory, drop the legacy
        // `.keep` placeholder as well — otherwise it keeps the (now empty)
        // directory alive in Git and the directory reappears on the next pull.
        await this.dropKeepIfDirBecameEmpty(path);
    }
    removeSync(path) {
        this.lastLocalMutationAt = Date.now();
        const sidecarPath = mtimePathFor(path);
        const dataSha = this.shaCache.get(path);
        const sidecarSha = this.shaCache.get(sidecarPath);
        // Delete data file and sidecar separately via Contents API.
        // See remove() for explanation.
        if (dataSha) {
            this._queue(this.api.deleteFile(path, dataSha, `Delete ${path}`)
                .then(() => { this.shaCache.delete(path); this._deleteSha(path); })
                .catch(() => { }));
        }
        if (sidecarSha) {
            this._queue(this.api.deleteFile(sidecarPath, sidecarSha, `Delete sidecar ${sidecarPath}`)
                .then(() => { this.shaCache.delete(sidecarPath); this._deleteSha(sidecarPath); })
                .catch(() => { }));
        }
        this.contentCache.delete(path);
        this.contentCache.delete(sidecarPath);
        this._deleteContent(path);
        this._deleteContent(sidecarPath);
        this.mtimeCache.delete(path);
        this._deleteMtime(path);
        // Remove from the in-memory Index — see remove() for explanation.
        this.index.delete(path);
    }
    /**
     * `unlink()` for hidden sidecars.
     *
     * `.mtime` sidecars live only in `shaCache` and are deliberately absent from
     * the Index, so `IndexFS.unlink()` would throw ENOENT before `remove()` could
     * delete the blob. Route them straight through the Contents API — this is
     * what lets a `<dir>/.keep.mtime` / `<file>.mtime` tombstone actually take
     * effect (zen-fs-config unlinks exactly those paths).
     */
    async unlink(path) {
        if (path.endsWith('.mtime') && !this.index.has(path)) {
            const deleted = await this.deleteSidecar(path);
            if (!deleted)
                throw withErrno('ENOENT');
            return;
        }
        await super.unlink(path);
    }
    // --- Read ---
    async read(path, buffer, start, end) {
        if (end - start <= 0)
            return;
        let data = this.contentCache.get(path);
        if (!data) {
            data = new Uint8Array(await this.api.getRaw(path));
            this.contentCache.set(path, data);
            // Persist newly fetched content to IndexedDB
            this._persistContent(path, data);
        }
        const length = Math.min(end - start, data.length - start, buffer.length);
        if (length > 0) {
            buffer.set(data.subarray(start, start + length));
        }
    }
    readSync(path, buffer, start, end) {
        if (end - start <= 0)
            return;
        const data = this.contentCache.get(path);
        if (!data) {
            this._queue(this.read(path, new Uint8Array(0), 0, 0).catch(() => { }));
            throw withErrno('EAGAIN', 'File content not cached, use async read instead');
        }
        const length = Math.min(end - start, data.length - start, buffer.length);
        if (length > 0) {
            buffer.set(data.subarray(start, start + length));
        }
    }
    // --- Write ---
    async write(path, data, offset, mtimeMs) {
        // Capture the previously cached content BEFORE we overwrite it — it is the
        // remote's current content, used to detect "content unchanged" below.
        const previous = this.contentCache.get(path);
        let existing = previous || new Uint8Array(0);
        const newSize = Math.max(existing.length, offset + data.length);
        const merged = new Uint8Array(newSize);
        merged.set(existing);
        merged.set(data, offset);
        // Gitee can't store 0-byte files — use \n as placeholder
        const writeContent = merged.length === 0
            ? new TextEncoder().encode('\n')
            : merged;
        // Preserve the source's real mtime (fall back to now). Without this the
        // target mtime would be lost and stat() would fall back to the commit
        // time, making the sync engine re-PUT content-identical files every
        // cycle (see DESIGN.md §4).
        const effectiveMtime = mtimeMs ?? Date.now();
        // A path we just wrote must exist in the index — `readdir` / `stat` /
        // `exists` answer from there, and `remove()` has always done the mirror
        // image (`index.delete`). Registering only when the entry already exists
        // is what made a just-written file invisible to its own writer.
        this.lastLocalMutationAt = Date.now();
        this._ensureParentDirs(path);
        this._ensureIndexEntry(path, { size: writeContent.length, mtimeMs: effectiveMtime });
        const baseName = path.slice(path.lastIndexOf('/') + 1);
        const isMetaPath = isMetadataSidecarToDelete(baseName);
        // 写 sidecar / 元数据前先预热 shaCache：冷缓存下对远端已存在的路径
        // 必然走 POST，会被 Gitee 以 400「文件名已存在」拒绝。预热后可稳定走 PUT。
        const sha = this.shaCache.get(path) ?? (isMetaPath ? await this.ensureSha(path) : undefined);
        if (sha) {
            // Content unchanged (only mtime differs) → skip re-writing the data
            // file so we don't create a pointless commit. The sidecar below
            // still updates the real mtime. Compare against `previous` (the
            // cached remote content), NOT the freshly-merged buffer. See DESIGN.md §4.
            if (!(previous && bytesEqual(previous, writeContent))) {
                const newSha = await this.api.updateFile(path, writeContent, sha, `Update ${path}`);
                this.shaCache.set(path, newSha);
                this._persistSha(path, newSha);
            }
        }
        else {
            const newSha = await this.api.createFile(path, writeContent, `Create ${path}`);
            this.shaCache.set(path, newSha);
            this._persistSha(path, newSha);
        }
        this.contentCache.set(path, writeContent);
        this._persistContent(path, writeContent);
        // Write the .mtime sidecar so cross-backend sync can compare the real
        // modification time instead of the Gitee commit time.
        // Skip it entirely when useCommitTimeAsMtime is on: the file's mtime IS the
        // Gitee commit time, so a separate sidecar would only create a redundant
        // extra commit — and stat()/createSnapshot already ignore it in this mode.
        if (!this.options.useCommitTimeAsMtime) {
            await this.writeMtimeSidecar(path, effectiveMtime);
        }
        // A real file now lives in this directory, so a legacy `.keep`
        // placeholder (created before the eager-placeholder removal) is stale.
        if (path !== '.keep' && !sidecarToDataPath(path)) {
            await this.dropKeepPlaceholder(path);
        }
    }
    writeSync(path, data, offset, mtimeMs) {
        // Capture the previously cached content BEFORE we overwrite it — it is the
        // remote's current content, used to detect "content unchanged" below.
        const previous = this.contentCache.get(path);
        let existing = previous || new Uint8Array(0);
        const newSize = Math.max(existing.length, offset + data.length);
        const merged = new Uint8Array(newSize);
        merged.set(existing);
        merged.set(data, offset);
        // Gitee can't store 0-byte files — use \n as placeholder
        const writeContent = merged.length === 0
            ? new TextEncoder().encode('\n')
            : merged;
        this.contentCache.set(path, writeContent);
        this._persistContent(path, writeContent);
        // Preserve the source's real mtime (fall back to now). See DESIGN.md §4.
        const effectiveMtime = mtimeMs ?? Date.now();
        this.lastLocalMutationAt = Date.now();
        this._ensureParentDirs(path);
        this._ensureIndexEntry(path, { size: writeContent.length, mtimeMs: effectiveMtime });
        const sha = this.shaCache.get(path);
        const baseName = path.slice(path.lastIndexOf('/') + 1);
        const isMetaPath = isMetadataSidecarToDelete(baseName);
        this._queue((async () => {
            // Content unchanged (only mtime differs) → skip the data-file API
            // write entirely (no pointless commit). Compare against `previous`
            // (the cached remote content), not the freshly-merged buffer. See DESIGN.md §4.
            if (sha && previous && bytesEqual(previous, writeContent))
                return;
            // 元数据路径在冷缓存下先探测远端 sha，避免 POST 撞上已存在文件。
            const effectiveSha = sha ?? (isMetaPath ? await this.ensureSha(path) : undefined);
            const newSha = effectiveSha
                ? await this.api.updateFile(path, writeContent, effectiveSha, `Update ${path}`)
                : await this.api.createFile(path, writeContent, `Create ${path}`);
            this.shaCache.set(path, newSha);
            this._persistSha(path, newSha);
        })()
            .catch(() => { }));
        // Write the .mtime sidecar (queued, fire-and-forget) — see DESIGN.md §4.
        // Skip it when useCommitTimeAsMtime is on (mirrors write() above).
        if (!this.options.useCommitTimeAsMtime) {
            this.writeMtimeSidecarSync(path, effectiveMtime);
        }
    }
    // --- Mtime sidecar helpers (mirrors RemoteStorageFileSystem.writeFile) ---
    /** Write/update the `.mtime` sidecar for a file (async). */
    async writeMtimeSidecar(path, mtimeMs) {
        // Never nest sidecars: if `path` is itself a .mtime sidecar, do nothing
        // (otherwise we'd create `.file.mtime.mtime`). This happens when a sidecar
        // file is legitimately synced as a regular file to another backend.
        if (sidecarToDataPath(path) !== null) {
            // Path is already a `.mtime` sidecar — never nest it into
            // `.mtime.mtime`. Warn so the caller (a sync engine replicating a
            // sidecar as a regular file) can be identified and fixed.
            log.warn(`refusing to write nested mtime sidecar for ${path} (already a .mtime sidecar) — would create .mtime.mtime`);
            return;
        }
        const sidecarPath = mtimePathFor(path);
        const sidecarContent = new TextEncoder().encode(String(mtimeMs));
        const cachedSidecarSha = this.shaCache.get(sidecarPath);
        const cachedSidecarContent = this.contentCache.get(sidecarPath);
        // 幂等：远端 sidecar 内容与本次相同 → 零写入。否则每轮同步都会为同一个
        // mtime 产生一次内容相同的 commit（history 里 create/delete 交替的根源之一）。
        if (!(cachedSidecarSha && cachedSidecarContent && bytesEqual(cachedSidecarContent, sidecarContent))) {
            const existingSidecarSha = cachedSidecarSha ?? await this.ensureSha(sidecarPath);
            const newSha = existingSidecarSha
                ? await this.api.updateFile(sidecarPath, sidecarContent, existingSidecarSha, `Update sidecar for ${path}`)
                : await this.api.createFile(sidecarPath, sidecarContent, `Create sidecar for ${path}`);
            this.shaCache.set(sidecarPath, newSha);
            this._persistSha(sidecarPath, newSha);
            this.contentCache.set(sidecarPath, sidecarContent);
            this._persistContent(sidecarPath, sidecarContent);
        }
        // Refresh the *data file's* mtime cache so the next stat() immediately
        // sees the real mtime instead of an ever-changing commit time (which
        // re-triggers MTIME NORMALIZE). writeMtimeSidecar() bypasses the index,
        // so the local caches must be refreshed here.
        this.noSidecarCache.delete(path);
        const dataSha = this.shaCache.get(path);
        if (dataSha) {
            const entry = { sha: dataSha, lastModified: new Date(mtimeMs).toISOString(), fromSidecar: true };
            this.mtimeCache.set(path, entry);
            this._persistMtime(path, entry);
        }
    }
    /** Write/update the `.mtime` sidecar for a file (sync, queued). */
    writeMtimeSidecarSync(path, mtimeMs) {
        // Never nest sidecars — see writeMtimeSidecar().
        if (sidecarToDataPath(path) !== null) {
            // Path is already a `.mtime` sidecar — never nest it into
            // `.mtime.mtime`. Warn so the caller (a sync engine replicating a
            // sidecar as a regular file) can be identified and fixed.
            log.warn(`refusing to write nested mtime sidecar for ${path} (already a .mtime sidecar) — would create .mtime.mtime`);
            return;
        }
        const sidecarPath = mtimePathFor(path);
        const sidecarContent = new TextEncoder().encode(String(mtimeMs));
        this._queue((async () => {
            // 幂等：远端 sidecar 内容与本次相同 → 零写入（见 writeMtimeSidecar()）。
            const cachedSidecarSha = this.shaCache.get(sidecarPath);
            const cachedSidecarContent = this.contentCache.get(sidecarPath);
            if (cachedSidecarSha && cachedSidecarContent && bytesEqual(cachedSidecarContent, sidecarContent)) {
                return cachedSidecarSha;
            }
            // 冷缓存下先探测远端 sha，避免对已存在的 sidecar 走 POST 撞 400。
            const existingSidecarSha = cachedSidecarSha ?? await this.ensureSha(sidecarPath);
            return existingSidecarSha
                ? this.api.updateFile(sidecarPath, sidecarContent, existingSidecarSha, `Update sidecar for ${path}`)
                : this.api.createFile(sidecarPath, sidecarContent, `Create sidecar for ${path}`);
        })()
            .then((newSha) => {
            this.shaCache.set(sidecarPath, newSha);
            this._persistSha(sidecarPath, newSha);
        })
            .catch(() => { }));
        this.contentCache.set(sidecarPath, sidecarContent);
        this._persistContent(sidecarPath, sidecarContent);
        // Refresh the *data file's* mtime cache so the next stat() immediately
        // sees the real mtime (see writeMtimeSidecar()). Done synchronously here
        // (not inside the queued promise) so it takes effect without waiting for
        // the sidecar write to flush.
        this.noSidecarCache.delete(path);
        const dataSha = this.shaCache.get(path);
        if (dataSha) {
            const entry = { sha: dataSha, lastModified: new Date(mtimeMs).toISOString(), fromSidecar: true };
            this.mtimeCache.set(path, entry);
            this._persistMtime(path, entry);
        }
    }
    // --- WriteFile override (forward { mtime } into the sidecar) ---
    /**
     * 预热 shaCache：写入 sidecar / 元数据前，如果本地没有该路径的 blob SHA，
     * 先向远端探测一次。冷缓存（例如刚被 sidecar 清理删掉、进程重启、或其它
     * 设备先写过该路径）下直接 POST 会被 Gitee 以 400「文件名已存在」拒绝；
     * 预热后可稳定走 PUT，不把一次无谓失败升级为后端错误状态。
     */
    async ensureSha(path) {
        const cached = this.shaCache.get(path);
        if (cached)
            return cached;
        const sha = await this.api.getFileSha(path).catch(() => null);
        if (sha) {
            this.shaCache.set(path, sha);
            this._persistSha(path, sha);
            return sha;
        }
        return undefined;
    }
    /**
     * 整份替换：一次 Contents API 调用写入**完整**内容（契约 §3.1）。
     *
     * 不能退化成 `write(path, buf, 0)`：`write` 是 offset 语义，会用
     * `Math.max(existing.length, offset + data.length)` 合并（见上方 `write()`），
     * 内容变短时旧尾巴留在远端。同实例因为 `touch({size})` 把 inode 改小、
     * `read` 又按 `stat.size` 截取，所以看不出来；冷启动 / 另一实例重新从远端
     * 拉取时才暴露成"新内容 + 旧尾巴"。
     *
     * 远端不需要预先建目录（Git 没有目录对象，`mkdir()` 也不写 `.keep`，Contents
     * API 会隐式创建前缀），但本地索引必须登记，否则 `readdir` / `stat` 看不到
     * 刚写完的文件（该事故见上方 `write()` 里的注释）。
     */
    async replaceFile(path, data, mtimeMs) {
        const source = typeof data === 'string' ? new TextEncoder().encode(data) : data;
        // 永远拷贝一份：调用方可能复用同一个 buffer，而 @zenfs/core 的写入路径
        // 会对它做 `transfer()`（detach 原 ArrayBuffer）。
        const content = new Uint8Array(source);
        const effectiveMtime = mtimeMs ?? Date.now();
        // Gitee 不能存 0 字节 → 远端用 `\n` 占位；索引按真实长度报 0（契约 §3.5）。
        const remoteContent = content.length === 0
            ? new TextEncoder().encode('\n')
            : content;
        // 必须在 `_ensureIndexEntry` 之前判断：登记之后 `index.has()` 恒为真。
        const existedInIndex = this.index.has(path);
        const previous = this.contentCache.get(path);
        this.lastLocalMutationAt = Date.now();
        this._ensureParentDirs(path);
        this._ensureIndexEntry(path, { size: content.length, mtimeMs: effectiveMtime });
        // 只有确信远端已有该路径时才探测 sha：冷缓存下对已存在路径走 POST 会被
        // Gitee 以 400「文件名已存在」拒绝（`createFile` 内部虽有回退，但要多一轮）。
        const knownSha = this.shaCache.get(path)
            ?? (existedInIndex ? await this.ensureSha(path) : undefined);
        // 内容与远端完全一致（只改了 mtime）→ 不产生空 commit。
        if (!(knownSha && previous && bytesEqual(previous, remoteContent))) {
            const newSha = knownSha
                ? await this.api.updateFile(path, remoteContent, knownSha, `Update ${path}`)
                : await this.api.createFile(path, remoteContent, `Create ${path}`);
            this.shaCache.set(path, newSha);
            this._persistSha(path, newSha);
        }
        this.contentCache.set(path, remoteContent);
        this._persistContent(path, remoteContent);
        if (!this.options.useCommitTimeAsMtime) {
            await this.writeMtimeSidecar(path, effectiveMtime);
        }
        // 目录里现在有真实文件，遗留的 `.keep`（旧版急切占位符）已过期。
        if (path !== '.keep' && !sidecarToDataPath(path)) {
            await this.dropKeepPlaceholder(path);
        }
    }
    /**
     * Override base `writeFile`: 整份替换 + 可选 `{ mtime }` 持久化到 `.mtime`
     * sidecar（跨后端同步靠它，而不是 Gitee 的提交时间）。
     */
    async writeFile(path, data, options) {
        await this.replaceFile(path, data, options?.mtime);
    }
    writeFileSync(path, data, options) {
        const source = typeof data === 'string' ? new TextEncoder().encode(data) : data;
        const content = new Uint8Array(source);
        const effectiveMtime = options?.mtime ?? Date.now();
        const remoteContent = content.length === 0
            ? new TextEncoder().encode('\n')
            : content;
        const previous = this.contentCache.get(path);
        const sha = this.shaCache.get(path);
        const baseName = path.slice(path.lastIndexOf('/') + 1);
        const isMetaPath = isMetadataSidecarToDelete(baseName);
        this.lastLocalMutationAt = Date.now();
        this._ensureParentDirs(path);
        this._ensureIndexEntry(path, { size: content.length, mtimeMs: effectiveMtime });
        this.contentCache.set(path, remoteContent);
        this._persistContent(path, remoteContent);
        this._queue((async () => {
            // 内容一致（只改 mtime）→ 跳过数据文件，别产生空 commit。
            if (sha && previous && bytesEqual(previous, remoteContent))
                return;
            // 元数据路径冷缓存下先探测 sha，避免 POST 撞已存在文件。
            const effectiveSha = sha ?? (isMetaPath ? await this.ensureSha(path) : undefined);
            const newSha = effectiveSha
                ? await this.api.updateFile(path, remoteContent, effectiveSha, `Update ${path}`)
                : await this.api.createFile(path, remoteContent, `Create ${path}`);
            this.shaCache.set(path, newSha);
            this._persistSha(path, newSha);
        })().catch(() => { }));
        if (!this.options.useCommitTimeAsMtime) {
            this.writeMtimeSidecarSync(path, effectiveMtime);
        }
    }
    // --- Sync ---
    async sync() {
        await this.pending;
    }
    syncSync() {
        // Background ops are fire-and-forget; nothing to do synchronously
    }
    // --- Stat (overridden to provide real mtime from sidecar or Commits API) ---
    /**
     * Get the stat of a file. For regular files, this enriches the Inode's
     * mtimeMs with the real modification time.
     *
     * Priority:
     * 1. Cached mtime (mtimeCache) — if SHA hasn't changed, return cached value
     * 2. mtime sidecar file (most precise — stores millisecond mtime)
     * 3. Commits API (second-level precision, fallback for files without sidecar)
     * 4. Inode's default mtimeMs (set during init or write)
     *
     * The sidecar is only checked when the blob SHA has changed (i.e., file
     * content changed) or there is no cached mtime. This avoids repeated API
     * calls for unchanged files.
     */
    async stat(path) {
        // `stat` (and therefore `exists`) answers from the index, so it must not
        // answer from an index the remote has moved past. TTL-coalesced probe.
        await this._ensureFresh();
        const inode = await super.stat(path);
        // Only enrich mtime for regular files
        if ((inode.mode & S_IFREG) !== S_IFREG)
            return inode;
        const currentSha = this.shaCache.get(path);
        // 按初始化 flag：useCommitTimeAsMtime 为真时，直接用 Gitee commit 时间作为
        // 文件 mtime，并跳过 .mtime 边车探测（否则会对不存在的边车发 404 + 误导性 ERROR 日志）。
        if (this.options.useCommitTimeAsMtime) {
            const commit = await this.api.getLastCommit(path).catch(() => null);
            if (commit) {
                mtimeLog(`stat RESULT path=${path} source=commit(useCommitTimeAsMtime) mtime=${fmtMT(new Date(commit.date).getTime())}`);
                inode.update({ mtimeMs: new Date(commit.date).getTime() });
            }
            else {
                mtimeLog(`stat RESULT path=${path} source=inode-default(commit-lookup-failed)`);
            }
            return inode;
        }
        const cached = this.mtimeCache.get(path);
        // 1. Cached mtime. Trust it ONLY when it came from the .mtime sidecar
        //    (exact, stable), or when we have *also* confirmed (via 404) that no
        //    sidecar exists for this path within the negative-cache window.
        //    A cached commit-time value without that confirmation is NOT trusted:
        //    writeFileWithMtime() writes the sidecar via the raw API and bypasses
        //    the local index, so the sidecar may exist on the server even though
        //    this stat() can't see it. Trusting a stale commit time here is what
        //    caused the endless MTIME NORMALIZE loop (target mtime changed every
        //    sync → source/target never agreed → re-PUT the same content).
        if (cached && cached.sha === currentSha) {
            const neg2 = this.noSidecarCache.get(path);
            const negFresh = neg2 !== undefined && Date.now() - neg2 <= NO_SIDECAR_TTL_MS;
            mtimeLog(`stat step1 cache path=${path} fromSidecar=${cached.fromSidecar} noSidecarFresh=${negFresh} cachedMtime=${fmtMT(new Date(cached.lastModified).getTime())}`);
            if (cached.fromSidecar) {
                mtimeLog(`stat RESULT path=${path} source=sidecar-cache mtime=${fmtMT(new Date(cached.lastModified).getTime())}`);
                inode.update({ mtimeMs: new Date(cached.lastModified).getTime() });
                return inode;
            }
            const neg = this.noSidecarCache.get(path);
            if (neg !== undefined && Date.now() - neg <= NO_SIDECAR_TTL_MS) {
                mtimeLog(`stat RESULT path=${path} source=commit-cache(no-sidecar) mtime=${fmtMT(new Date(cached.lastModified).getTime())} negAge=${Date.now() - neg}ms`);
                inode.update({ mtimeMs: new Date(cached.lastModified).getTime() });
                return inode;
            }
            // fromSidecar=false and no fresh negative entry → fall through to
            // re-check the sidecar (it may have been written in the meantime).
        }
        const sidecarPath = mtimePathFor(path);
        // 2. Try the .mtime sidecar first (authoritative, preserves the source's
        //    real modification time). Do NOT gate on shaCache.has(sidecarPath):
        //    writeFileWithMtime() bypasses the local index, so the sidecar SHA is
        //    often unknown locally even though the file exists on the server.
        //    Always attempt to read it; a confirmed-missing sidecar (404) is
        //    remembered in noSidecarCache to avoid a 404 storm, but with a short
        //    TTL so a sidecar written later is still picked up.
        const neg = this.noSidecarCache.get(path);
        if (neg === undefined || Date.now() - neg > NO_SIDECAR_TTL_MS) {
            try {
                const sidecarData = this.contentCache.get(sidecarPath)
                    || (await this.api.getRaw(sidecarPath, { quiet404: true }));
                const sidecarBytes = sidecarData instanceof Uint8Array
                    ? sidecarData
                    : new Uint8Array(sidecarData);
                if (!this.contentCache.has(sidecarPath)) {
                    this.contentCache.set(sidecarPath, sidecarBytes);
                    this._persistContent(sidecarPath, sidecarBytes);
                }
                const mtimeStr = new TextDecoder().decode(sidecarBytes).trim();
                const mtimeMs = Number(mtimeStr);
                if (!isNaN(mtimeMs) && mtimeMs > 0) {
                    mtimeLog(`stat RESULT path=${path} source=sidecar-read mtime=${fmtMT(mtimeMs)} raw=${JSON.stringify(mtimeStr)} cached=${this.contentCache.has(sidecarPath)}`);
                    inode.update({ mtimeMs });
                    if (currentSha) {
                        const mtimeEntry = { sha: currentSha, lastModified: new Date(mtimeMs).toISOString(), fromSidecar: true };
                        this.mtimeCache.set(path, mtimeEntry);
                        this._persistMtime(path, mtimeEntry);
                    }
                    return inode;
                }
                // Sidecar present but unparsable → fall through to Commits API.
            }
            catch {
                // 404 / network error — no sidecar (yet). Remember it briefly.
                mtimeLog(`stat SIDECAR-MISS path=${path} sidecar=${sidecarPath} → commit-fallback`);
                this.noSidecarCache.set(path, Date.now());
            }
        }
        // 3. Fall back to Commits API (imprecise: commit time varies per sync).
        //    Cache it with fromSidecar=false so step 1 won't trust it across
        //    cycles without a confirming negative entry, allowing re-detection
        //    of a sidecar that appears later.
        if (currentSha) {
            // A commit lookup failure must not fail stat(): the caller can still
            // use the base inode. Only the mtime enrichment is skipped.
            const commit = await this.api.getLastCommit(path).catch(() => null);
            if (commit) {
                const mtimeEntry = { sha: currentSha, lastModified: commit.date, fromSidecar: false };
                this.mtimeCache.set(path, mtimeEntry);
                this._persistMtime(path, mtimeEntry);
                mtimeLog(`stat RESULT path=${path} source=commit-fallback commitDate=${commit.date} mtime=${fmtMT(new Date(commit.date).getTime())}`);
                inode.update({ mtimeMs: new Date(commit.date).getTime() });
                return inode;
            }
        }
        mtimeLog(`stat RESULT path=${path} source=inode-default(no-cache,no-commit)`);
        return inode;
    }
    // -----------------------------------------------------------------------
    // writeFileWithMtime — write file + mtime sidecar atomically
    // -----------------------------------------------------------------------
    /**
     * Write a file and preserve the specified mtime by writing a sidecar file
     * (`.filename.mtime`) containing the mtimeMs as a string.
     *
     * Uses the Contents API (createFile/updateFile) for both the data file and
     * the sidecar, because Gitee only supports the Contents API for file writes.
     * The Git Data API write endpoints return 404 on Gitee.
     *
     * The API calls are made FIRST, and only after both succeed are the local
     * caches (contentCache, shaCache, inode) updated. This prevents a situation
     * where the cache says the file exists but the remote was never actually
     * written — which would cause the sync engine to make incorrect decisions
     * on the next cycle (e.g., treating a file as "deleted from source" when
     * it was never successfully written).
     *
     * This is called by zen-fs-sync's `copyFile()` to preserve the source
     * file's real mtime across sync, since Git commit time only has second-level
     * precision and doesn't reflect the actual file modification time.
     */
    async writeFileWithMtime(path, data, mtimeMs) {
        // Normalize data to Uint8Array
        let content = typeof data === 'string'
            ? new TextEncoder().encode(data)
            : data;
        // Gitee can't store 0-byte files — substitute a single `\n`.
        // The contentCache and inode must reflect what's actually on Gitee
        // (1 byte), otherwise snapshot comparisons will always detect a
        // mismatch and trigger endless re-syncs.
        if (content.length === 0) {
            content = new TextEncoder().encode('\n');
        }
        // Build sidecar content (mtimeMs as string)
        const sidecarPath = mtimePathFor(path);
        const sidecarContent = new TextEncoder().encode(String(mtimeMs));
        // 1. Write data file via Contents API — but ONLY when the content
        //    actually changed. If the content is byte-identical to what's
        //    already on the remote (only the mtime differs), skip the data-file
        //    write entirely so we don't create a pointless "content-identical"
        //    commit every sync cycle (see DESIGN.md §4 / docs FR-6). The real
        //    mtime is still carried by the sidecar written in step 2.
        const contentUnchanged = await this.isContentUnchanged(path, content);
        const existingDataSha = this.shaCache.get(path);
        const willWriteData = !contentUnchanged || !existingDataSha;
        mtimeLog(`write PLAN path=${path} mtime=${fmtMT(mtimeMs)} bytes=${content.length} contentUnchanged=${contentUnchanged} hasRemoteSha=${!!existingDataSha} data=${willWriteData ? 'PUT' : 'SKIP'}`);
        let newDataSha;
        // Skip the data write only when the content is unchanged AND the file
        // already exists remotely (shaCache has its blob SHA). A brand-new file
        // with a coincidentally-cached identical buffer must still be created.
        if (willWriteData) {
            newDataSha = existingDataSha
                ? await this.api.updateFile(path, content, existingDataSha, `Update ${path} (mtime=${mtimeMs})`)
                : await this.api.createFile(path, content, `Create ${path} (mtime=${mtimeMs})`);
        }
        // 3. Only after the data API call succeeds, update local caches.
        //    When content is unchanged we keep the existing blob SHA (no rewrite
        //    happened) and just refresh the cached content.
        this.contentCache.set(path, content);
        this._persistContent(path, content);
        if (newDataSha) {
            this.shaCache.set(path, newDataSha);
            this._persistSha(path, newDataSha);
        }
        // 2. Write sidecar file via Contents API — but never nest: if `path` is
        //    itself a `.mtime` sidecar, skip the sidecar write (otherwise we'd
        //    create `.file.mtime.mtime`). Mirrors the guard in writeMtimeSidecar().
        if (sidecarToDataPath(path) === null) {
            const existingSidecarSha = this.shaCache.get(sidecarPath);
            const cachedSidecarContent = this.contentCache.get(sidecarPath);
            // 幂等：远端 sidecar 已是同一内容 → 零写入（不再产生一次空 commit）。
            const sidecarUnchanged = !!(existingSidecarSha && cachedSidecarContent
                && bytesEqual(cachedSidecarContent, sidecarContent));
            const cachedSidecarStr = cachedSidecarContent ? new TextDecoder().decode(cachedSidecarContent).trim() : null;
            mtimeLog(`write SIDECAR path=${sidecarPath} new=${String(mtimeMs)} cached=${cachedSidecarStr === null ? 'none' : JSON.stringify(cachedSidecarStr)} hasSha=${!!existingSidecarSha} unchanged=${sidecarUnchanged} action=${sidecarUnchanged ? 'SKIP' : existingSidecarSha ? 'PUT(update)' : 'PUT(create)'}`);
            if (!sidecarUnchanged) {
                let newSidecarSha;
                if (existingSidecarSha) {
                    newSidecarSha = await this.api.updateFile(sidecarPath, sidecarContent, existingSidecarSha, `Update sidecar for ${path}`);
                }
                else {
                    newSidecarSha = await this.api.createFile(sidecarPath, sidecarContent, `Create sidecar for ${path}`);
                }
                this.contentCache.set(sidecarPath, sidecarContent);
                this._persistContent(sidecarPath, sidecarContent);
                this.shaCache.set(sidecarPath, newSidecarSha);
                this._persistSha(sidecarPath, newSidecarSha);
            }
        }
        else {
            log.warn(`writeFileWithMtime: refusing to write nested mtime sidecar for ${path} (already a .mtime sidecar)`);
        }
        // 4. Register / update the inode.
        //    必须走 `_ensureIndexEntry`（而不是 `index.get()` + 存在才 update）：
        //    新路径写完如果不登记，同实例的 `readdir` / `stat` 看不到它 —— 该事故
        //    在 `write()` 那里已有注释记录。父目录同理，否则 `readdir` 抛 ENOENT。
        this._ensureParentDirs(path);
        this._ensureIndexEntry(path, { size: content.length, mtimeMs });
        // 4b. Refresh the data file's mtime cache so the next stat() immediately
        // sees the real preserved mtime (fromSidecar: true) instead of falling
        // back to the ever-changing commit time (which re-triggers MTIME
        // NORMALIZE). writeFileWithMtime() writes the sidecar via the raw API and
        // bypasses the local index, so the cache must be refreshed here — same
        // as writeMtimeSidecar()/writeMtimeSidecarSync().
        this.noSidecarCache.delete(path);
        const dataSha = this.shaCache.get(path);
        if (dataSha) {
            const entry = { sha: dataSha, lastModified: new Date(mtimeMs).toISOString(), fromSidecar: true };
            this.mtimeCache.set(path, entry);
            this._persistMtime(path, entry);
        }
        mtimeLog(`write DONE path=${path} mtime=${fmtMT(mtimeMs)} dataSha=${this.shaCache.get(path) ?? 'none'} sidecarValue=${String(mtimeMs)} mtimeCache.fromSidecar=${this.mtimeCache.get(path)?.fromSidecar} noSidecarCache.has=${this.noSidecarCache.has(path)}`);
        diagLog('writeFileWithMtime DONE', path, 'mtimeMs=', mtimeMs, 'mtimeCache.fromSidecar=', this.mtimeCache.get(path)?.fromSidecar, 'noSidecarCache.has=', this.noSidecarCache.has(path));
    }
    /**
     * True when `content` is byte-identical to the file's currently cached remote
     * content.
     *
     * Used to skip re-writing the data file (and its commit) when only the mtime
     * changed — see {@link writeFileWithMtime} / {@link write}. This is a pure
     * in-memory check (zero network): in a normal sync the data content is
     * already cached by `preloadContents()` / `read()` before `writeFileWithMtime`
     * is called, so the comparison is reliable. On a cache miss we return `false`
     * (assume changed → write the data file) rather than fetching, which keeps
     * behaviour predictable and avoids an extra read on every write.
     */
    isContentUnchanged(path, content) {
        const cached = this.contentCache.get(path);
        if (!cached)
            return false;
        return bytesEqual(cached, content);
    }
    /**
     * Return a legitimate, cached mtime (ms) for a file without re-querying the
     * API, or `undefined` if one must be fetched. Mirrors `stat()`'s trust rules:
     * a sidecar-derived value (fromSidecar:true) is always trusted while the SHA
     * is unchanged; a commit-time value (fromSidecar:false) is trusted only
     * within the negative-sidecar window (we've confirmed no sidecar exists for
     * this path). Returns undefined otherwise so the caller re-fetches via the
     * Commits API (a sidecar written later would otherwise be missed).
     */
    _cachedLegitMtime(fullPath, sha) {
        const cached = this.mtimeCache.get(fullPath);
        if (!cached || cached.sha !== sha)
            return undefined;
        if (cached.fromSidecar)
            return new Date(cached.lastModified).getTime();
        const neg = this.noSidecarCache.get(fullPath);
        if (neg !== undefined && Date.now() - neg <= NO_SIDECAR_TTL_MS) {
            return new Date(cached.lastModified).getTime();
        }
        return undefined;
    }
    // -----------------------------------------------------------------------
    // createSnapshot — efficient snapshot using Git tree API
    // -----------------------------------------------------------------------
    /**
     * Build a file snapshot efficiently using the Git tree API.
     *
     * Instead of walking the filesystem and calling `stat()` for each file
     * (which would trigger N API calls), this method fetches the entire tree
     * in a single API request and builds the snapshot from tree items.
     *
     * mtimeMs is taken from the `.mtime` sidecar when available (the real
     * modification time preserved across sync — see DESIGN.md §4), so the
     * target-side mtime stays comparable with the source's real mtime. When a
     * file has no sidecar (legacy writes), it falls back to the file's last
     * commit time from the Commits API (`getLastCommit`) — a real timestamp,
     * cached in mtimeCache (fromSidecar:false) and amortized across cycles via
     * the noSidecarCache negative window. Commit time has only second-level
     * precision and is shared across files committed together, but it is a
     * legitimate mtime (unlike a content hash) and is superseded by the real
     * sidecar mtime once the file is re-written.
     *
     * Sidecar files (`.filename.mtime`) are excluded from the snapshot so they
     * don't appear as user-visible files.
     *
     * If the Gitee API is unreachable, returns `null` to signal that the
     * snapshot could not be built.
     */
    async createSnapshot(root, filter) {
        try {
            const requestedAt = Date.now();
            const tree = await this.api.getTree(true);
            const snapshot = new Map();
            // This is the one place that reliably sees the whole remote, once per
            // sync cycle, so it is also where the index is brought up to date.
            // Doing it here (rather than only on read) means a sync cycle leaves the
            // instance self-consistent: readdir and createSnapshot agree afterwards,
            // instead of describing two different worlds.
            this._reconcileIndexFromTree(tree, requestedAt, this.api.lastTreeTruncated);
            // First pass: index mtime sidecars (data path → sidecar path).
            // sidecarToDataPath() returns non-null only for `.filename.mtime`
            // files, so it doubles as a reliable sidecar detector (unlike
            // isMtimeSidecar(item.path), which fails on directory-prefixed paths).
            // Dot-prefixed metadata sidecars (`.name.mtime` / `.name.version`) use
            // a different data-path mapping and are NOT included here — they are
            // handled by the dot-meta prune pass below. Same for the internal
            // `<dir>/.keep.mtime` placeholder sidecar.
            const sidecarByData = new Map();
            for (const item of tree) {
                if (item.type === 'tree')
                    continue;
                if (isMetadataSidecarToDelete(item.path) || isKeepPlaceholderSidecar(item.path))
                    continue;
                const dataPath = sidecarToDataPath(item.path);
                if (dataPath)
                    sidecarByData.set('/' + dataPath, '/' + item.path);
            }
            const snapEntries = [];
            const needCommitMtime = [];
            for (const item of tree) {
                // Skip directories
                if (item.type === 'tree')
                    continue;
                // Skip the internal `.keep` placeholder — it only keeps otherwise-empty
                // directories alive in Git and is not a user file. Hidden from callers
                // per the backend contract (zen-fs-sync/docs/SyncableFS.md §1/§2).
                const _keepBase = item.path.slice(item.path.lastIndexOf('/') + 1);
                if (_keepBase === '.keep')
                    continue;
                // Skip mtime sidecar files (internal metadata) — also excludes
                // them from appearing as user-visible files.
                if (sidecarToDataPath(item.path)) {
                    // A nested sidecar (`*.mtime.mtime`) is a pathological artifact
                    // that must never be synced; warn so it can be cleaned up.
                    if (item.path.endsWith('.mtime.mtime')) {
                        log.warn(`createSnapshot: skipping nested mtime sidecar (won't sync): /${item.path}`);
                    }
                    continue;
                }
                const fullPath = '/' + item.path;
                // Apply root filter: only include files under the specified root
                const normalizedRoot = root === '/' ? '' : root;
                if (normalizedRoot && !fullPath.startsWith(normalizedRoot + '/')) {
                    continue;
                }
                // Compute relative path from root
                const relPath = normalizedRoot
                    ? fullPath.slice(normalizedRoot.length + 1)
                    : fullPath.slice(1);
                // Apply include/exclude prefix filters
                if (filter) {
                    if (filter.excludePrefixes?.some(p => relPath.startsWith(p)))
                        continue;
                    if (filter.includePrefixes && filter.includePrefixes.length > 0) {
                        if (!filter.includePrefixes.some(p => relPath.startsWith(p)))
                            continue;
                    }
                }
                const entry = { relPath, size: item.size || 0, fullPath, itemPath: item.path, sha: item.sha, mtimeMs: 0 };
                // 1. Prefer the real mtime preserved in the `.mtime` sidecar. This
                // keeps target-side mtime comparable with the source's real
                // modification time (see DESIGN.md §4).
                let resolved = false;
                const sidecarPath = sidecarByData.get(fullPath);
                // flag 为真时忽略 .mtime 边车，统一用 commit 时间（与 stat() 行为一致）
                if (!this.options.useCommitTimeAsMtime && sidecarPath) {
                    const cached = this.contentCache.get(sidecarPath);
                    if (cached) {
                        const parsed = Number(new TextDecoder().decode(cached).trim());
                        if (!isNaN(parsed) && parsed > 0) {
                            entry.mtimeMs = parsed;
                            resolved = true;
                        }
                    }
                    else if (this.shaCache.has(sidecarPath)) {
                        // Sidecar exists remotely but its content isn't cached yet
                        // (e.g. pulled from remote without a prior stat). Fire-and-forget
                        // a fetch so the NEXT snapshot cycle gets the real value, and
                        // fall back to the legitimate commit time (below) for THIS cycle.
                        void this.api.getRaw(sidecarPath).then((raw) => {
                            const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
                            this.contentCache.set(sidecarPath, bytes);
                            this._persistContent(sidecarPath, bytes);
                        }).catch(() => { });
                    }
                }
                // 2/3. Legitimate commit time (cached or fetched via Commits API).
                if (!resolved) {
                    const cachedMtime = this._cachedLegitMtime(fullPath, item.sha);
                    if (cachedMtime !== undefined) {
                        entry.mtimeMs = cachedMtime;
                    }
                    else {
                        needCommitMtime.push({ fullPath, itemPath: item.path, sha: item.sha, entry });
                    }
                }
                snapEntries.push(entry);
            }
            // Resolve commit times in parallel (one extra round of API calls, amortized
            // by mtimeCache + noSidecarCache across cycles — see stat() step 3).
            if (needCommitMtime.length) {
                await Promise.all(needCommitMtime.map(async (p) => {
                    const commit = await this.api.getLastCommit(p.itemPath).catch(() => null);
                    if (commit) {
                        p.entry.mtimeMs = new Date(commit.date).getTime();
                        const mtimeEntry = { sha: p.sha, lastModified: commit.date, fromSidecar: false };
                        this.mtimeCache.set(p.fullPath, mtimeEntry);
                        this._persistMtime(p.fullPath, mtimeEntry);
                        this.noSidecarCache.set(p.fullPath, Date.now());
                    }
                    else {
                        // Commits API unreachable although the tree loaded: keep the
                        // snapshot buildable with a previously persisted value, or as a
                        // last resort a content hash (anomalous path — tree success but
                        // commits endpoint failure is rare).
                        const prev = this.mtimeCache.get(p.fullPath);
                        p.entry.mtimeMs = prev ? new Date(prev.lastModified).getTime() : shaHash(p.sha);
                    }
                }));
            }
            for (const e of snapEntries) {
                snapshot.set(e.relPath, { path: e.relPath, size: e.size, mtimeMs: e.mtimeMs });
            }
            // Dynamic cleanup: delete only garbage metadata, never a live sidecar.
            //
            // A sidecar may be deleted ONLY when its data file is absent. `.mtime`
            // is what the sync engine uses for change detection (and for zen-fs-config's
            // tombstone "re-created" check), so deleting-then-recreating it on every
            // mount rewrites mtime to "now" and makes an already-deleted path look
            // re-created. `..`-prefixed files are legacy temp leftovers: always delete.
            // Best-effort; failures are logged and ignored.
            const allDataPaths = new Set();
            for (const item of tree) {
                if (item.type === 'tree')
                    continue;
                // `.version` files count as data: `x.json.version.mtime` must be judged
                // against the existing `x.json.version`, and `.version` is itself only
                // an orphan when `x.json` is gone (handled by shouldDeleteSidecar).
                if (sidecarToDataPath(item.path))
                    continue; // `*.mtime` sidecar, not a data file
                if (baseNameOf(item.path).startsWith('..'))
                    continue;
                allDataPaths.add(item.path);
            }
            for (const item of tree) {
                if (item.type === 'tree')
                    continue;
                if (!shouldDeleteSidecar(item.path, allDataPaths))
                    continue;
                const full = '/' + item.path;
                const isDoubleDot = baseNameOf(item.path).startsWith('..');
                const nested = /\.[^/]*\.(mtime|version)$/.test(item.path);
                const reason = isDoubleDot
                    ? 'Delete stale dotfile'
                    : nested
                        ? 'Prune nested sidecar'
                        : 'Prune orphaned sidecar';
                log.warn(`createSnapshot: ${reason.toLowerCase()} ${full}`);
                if (typeof this.api.deleteFile === 'function') {
                    void this.api.deleteFile(full, item.sha, `${reason} ${full}`)
                        .then(() => { this.shaCache.delete(full); this._deleteSha(full); })
                        .catch((e) => log.warn(`createSnapshot: failed to delete ${full}:`, e));
                }
            }
            return snapshot;
        }
        catch (err) {
            log.warn(`createSnapshot failed:`, err);
            return null;
        }
    }
    // ---------------------------------------------------------------------
    // Empty-directory placeholder (`.keep`) handling.
    //
    // Git cannot store empty directories, so GiteeFS keeps a directory alive
    // with an internal `.keep` placeholder — exactly like RemoteStorage. Per
    // the backend contract (zen-fs-sync/docs/SyncableFS.md §1/§2) this
    // placeholder is an internal implementation file that MUST be hidden from
    // callers, while empty directories are preserved by the sync engine
    // calling mkdir on the target (not by syncing the placeholder).
    // ---------------------------------------------------------------------
    async readdir(path) {
        // Same reasoning as stat(): the listing is derived from the index, so the
        // index has to be at least as fresh as the TTL promises.
        await this._ensureFresh();
        const names = await super.readdir(path);
        // Hide backend-internal metadata from directory listings:
        //   · `.keep` — empty-directory placeholder;
        //   · `*.mtime` — mtime sidecars (and pathological `*.mtime.mtime`).
        // zen-fs-sync explicitly requires this: a generic snapshot walker
        // would otherwise stat every sidecar, and each such stat probes
        // `<sidecar>.mtime` and produces a 404 storm.
        return names.filter((n) => n !== '.keep' && !n.endsWith('.mtime'));
    }
    async mkdir(path, options) {
        // The base IndexFS.mkdir does `options.mode |= S_IFDIR`, so it
        // requires a defined options object. Default it for callers that
        // pass none (e.g. `mkdir('/dir')`).
        //
        // No `.keep` placeholder is written here. Git cannot track empty
        // directories, and pre-creating a placeholder for every directory
        // (e.g. the sync engine's mkdir before uploading files) leaves a
        // ghost directory behind once its files are deleted — the remote
        // `.keep` survives and the directory reappears on the next pull.
        // Directories only need to exist when they contain files, so the
        // contents API creates them implicitly. Only the very first commit
        // of an empty repository still uses `.keep` (see gitee-api).
        const opts = options ?? { mode: S_IFDIR | 0o755 };
        return super.mkdir(path, opts);
    }
    async rmdir(path) {
        const dir = path.endsWith('/') ? path.slice(0, -1) : path;
        let realEntriesRemain = true;
        try {
            const names = await super.readdir(dir);
            realEntriesRemain = names.some((n) => n !== '.keep');
        }
        catch {
            // Directory not in the index — it only exists remotely via sidecars.
            realEntriesRemain = false;
        }
        // Remove `.keep` AND `<dir>/.keep.mtime` (plus any orphaned sidecars)
        // before the base class drops the directory entry. Otherwise Git keeps
        // the directory alive through the sidecar and it reappears on pull.
        await this.removeKeepArtifacts(dir);
        if (!realEntriesRemain)
            await this.pruneOrphanSidecarsInDir(dir);
        await super.rmdir(path);
    }
    /** `<dir>/.keep` path for a directory or a file inside it. */
    keepPlaceholderPath(dirOrFile) {
        const dir = dirOrFile.endsWith('/')
            ? dirOrFile.slice(0, -1)
            : dirOrFile.replace(/\/[^/]+$/, '') || '/';
        return `${dir === '/' ? '' : dir}/.keep`;
    }
    /**
     * Delete only the remote blob for an `.mtime` sidecar (without running
     * the data-file removal path, which would recurse back into keep cleanup).
     */
    async deleteSidecar(path) {
        const sha = this.shaCache.get(path);
        if (!sha)
            return false;
        await this.api.deleteFile(path, sha, `Delete mtime sidecar ${path}`);
        this.shaCache.delete(path);
        this._deleteSha(path);
        this._deleteContent(path);
        this._deleteMtime(path);
        this.mtimeCache.delete(path);
        return true;
    }
    /**
     * Remove the `.keep` placeholder and its `.keep.mtime` sidecar.
     * `.keep` is hidden from readdir(), so `exists()` may be false while the
     * sidecar blob is still present; delete it via the sha cache regardless.
     */
    async removeKeepArtifacts(dir) {
        const keepPath = `${dir === '/' ? '' : dir}/.keep`;
        try {
            if (await this.exists(keepPath)) {
                await super.unlink(keepPath);
            }
        }
        catch {
            // best-effort
        }
        try {
            await this.deleteSidecar(mtimePathFor(keepPath));
        }
        catch {
            // best-effort
        }
    }
    /**
     * Best-effort cleanup of orphaned `.mtime` sidecars left in a directory
     * whose real files are gone (e.g. `<dir>/.keep.mtime` alone keeping a
     * ghost directory alive in Git).
     */
    async pruneOrphanSidecarsInDir(dir) {
        const prefix = dir === '/' ? '/' : `${dir}/`;
        for (const full of Array.from(this.shaCache.keys())) {
            if (!full.startsWith(prefix))
                continue;
            const rel = full.slice(prefix.length);
            if (!rel || rel.includes('/'))
                continue;
            if (this.index.has(full))
                continue;
            const mapped = sidecarToDataPath(full);
            if (!mapped)
                continue;
            const dataPath = mapped.startsWith('/') ? mapped : `/${mapped}`;
            if (this.index.has(dataPath))
                continue;
            try {
                await this.deleteSidecar(full);
            }
            catch (e) {
                log.warn(`pruneOrphanSidecarsInDir(${dir}): failed to delete ${full}:`, e);
            }
        }
    }
    /**
     * Drop a lingering `.keep` placeholder once a real file is written
     * into the directory — the directory no longer needs help to exist,
     * and keeping the placeholder would leave a ghost directory behind
     * after that file is deleted.
     */
    async dropKeepPlaceholder(dirOrFile) {
        const keepPath = this.keepPlaceholderPath(dirOrFile);
        if (keepPath === dirOrFile)
            return;
        const dir = keepPath.slice(0, keepPath.lastIndexOf('/')) || '/';
        try {
            await this.removeKeepArtifacts(dir);
        }
        catch {
            // best-effort: never fail a write because of placeholder cleanup
        }
    }
    /** After a delete, drop `.keep` and its sidecar when no real entries remain. */
    async dropKeepIfDirBecameEmpty(removedPath) {
        const keepPath = this.keepPlaceholderPath(removedPath);
        if (keepPath === removedPath)
            return;
        const dir = keepPath.slice(0, keepPath.lastIndexOf('/')) || '/';
        try {
            const names = await super.readdir(dir);
            // `<dir>/.keep.mtime` is internal metadata, not a real entry: counting
            // it as content would keep `.keep` (and therefore the directory) alive.
            const hasRealEntries = names.some((n) => n !== '.keep' && !isKeepPlaceholderSidecar(n));
            if (hasRealEntries)
                return;
            await this.removeKeepArtifacts(dir);
            await this.pruneOrphanSidecarsInDir(dir);
        }
        catch {
            // best-effort
        }
    }
    /**
    * Recursively delete `.mtime` sidecar files whose data file no longer
    * exists in the Gitee repo (orphaned sidecars). Returns the number of
    * sidecars removed. Safe to call at any time; each deletion is best-effort.
    *
    * NOTE: `createSnapshot()` already prunes orphans on the fly during normal
    * sync; this method forces an explicit, on-demand full cleanup.
    */
    async pruneOrphanedMtimeSidecars(root = '/') {
        const normalizedRoot = root === '/' ? '' : root.replace(/^\/+|\/+$/g, '');
        const tree = await this.api.getTree(true);
        const allDataPaths = new Set();
        const sidecarItems = [];
        for (const item of tree) {
            if (item.type === 'tree')
                continue;
            // Single-dot `.version`/`.mtime` sidecars AND any `..`-prefixed file
            // are deleted by {@link deleteMetadataSidecars} (and on the fly in
            // init/createSnapshot), so skip them here to avoid mis-mapping
            // (`.note.json.mtime` would wrongly resolve to `.note.json`).
            // `<dir>/.keep.mtime` is equally stale internal metadata.
            if (isMetadataSidecarToDelete(item.path) || isKeepPlaceholderSidecar(item.path))
                continue;
            const dataPath = sidecarToDataPath(item.path);
            if (dataPath)
                sidecarItems.push({ path: item.path, sha: item.sha });
            else
                allDataPaths.add(item.path);
        }
        let removed = 0;
        // `<dir>/.keep.mtime` is the sidecar of the hidden `.keep` placeholder;
        // it is not visible to the orphaned-sidecar mapping below, so remove it
        // unconditionally (it must never keep a directory alive on its own).
        for (const item of tree) {
            if (item.type === 'tree' || !isKeepPlaceholderSidecar(item.path))
                continue;
            if (normalizedRoot && item.path !== normalizedRoot && !item.path.startsWith(normalizedRoot + '/'))
                continue;
            const full = '/' + item.path;
            try {
                await this.api.deleteFile(full, item.sha, `Prune keep placeholder sidecar ${full}`);
                this.shaCache.delete(full);
                this._deleteSha(full);
                removed++;
            }
            catch (e) {
                log.warn(`pruneOrphanedMtimeSidecars: failed to delete ${full}:`, e);
            }
        }
        for (const sc of sidecarItems) {
            if (normalizedRoot && sc.path !== normalizedRoot && !sc.path.startsWith(normalizedRoot + '/'))
                continue;
            const dataPath = sidecarToDataPath(sc.path);
            const orphaned = sc.path.endsWith('.mtime.mtime') || !allDataPaths.has(dataPath);
            if (!orphaned)
                continue;
            const full = '/' + sc.path;
            try {
                await this.api.deleteFile(full, sc.sha, `Prune orphaned mtime sidecar ${full}`);
                this.shaCache.delete(full);
                this._deleteSha(full);
                removed++;
            }
            catch (e) {
                log.warn(`pruneOrphanedMtimeSidecars: failed to delete ${full}:`, e);
            }
        }
        return removed;
    }
    /**
    * Delete garbage metadata files in the Gitee repo. Unlike the old
    * "delete every dot-named sidecar" behaviour, a sidecar is removed
    * ONLY when its data file is missing:
    *  - `..`-prefixed file                    → always (legacy temp leftover)
    *  - `*.mtime` / `*.version` with no data  → orphaned sidecar, delete
    *  - `*.mtime` / `*.version` with data     → KEEP (it carries the real
    *    mtime; deleting and recreating it would rewrite mtime to "now" and
    *    make tombstoned paths look re-created to zen-fs-config)
    * See {@link shouldDeleteSidecar}. Returns the number of files removed.
    * Safe to call at any time; each deletion is best-effort.
    *
    * NOTE: `createSnapshot()` prunes orphans on the fly during normal sync;
    * this method forces an explicit, on-demand cleanup (e.g. from a
    * maintenance task or a remount).
    */
    async deleteMetadataSidecars(root = '/', preloadedTree) {
        const normalizedRoot = root === '/' ? '' : root.replace(/^\/+|\/+$/g, '');
        // Reuse the tree already fetched by init()/createSnapshot() when
        // available so we don't burn an extra getTree API call on every mount.
        const tree = preloadedTree ?? (await this.api.getTree(true));
        const allDataPaths = new Set();
        for (const item of tree) {
            if (item.type === 'tree')
                continue;
            if (sidecarToDataPath(item.path))
                continue; // `*.mtime` only; `.version` is data
            if (baseNameOf(item.path).startsWith('..'))
                continue;
            allDataPaths.add(item.path);
        }
        let removed = 0;
        for (const item of tree) {
            if (item.type === 'tree')
                continue;
            if (normalizedRoot && item.path !== normalizedRoot && !item.path.startsWith(normalizedRoot + '/'))
                continue;
            if (!shouldDeleteSidecar(item.path, allDataPaths))
                continue;
            const full = '/' + item.path;
            try {
                await this.api.deleteFile(full, item.sha, `Prune stale sidecar ${full}`);
                this.shaCache.delete(full);
                this._deleteSha(full);
                removed++;
            }
            catch (e) {
                log.warn(`deleteMetadataSidecars: failed to delete ${full}:`, e);
            }
        }
        return removed;
    }
    /**
    * Get the blob SHA for a file (from shaCache). Useful for external
* revision checking (e.g. zen-fs-cache getRevision).
*/
    getFileSha(path) {
        return this.shaCache.get(path);
    }
    /**
     * Return a revision token for `path`, implementing the
     * {@link CacheableFileSystem.getRevision} hook for zen-fs-cache.
     *
     * Returns the Git blob SHA from the in-memory `shaCache` — **zero network
     * round-trips**. The SHA is populated during `init()` from a single
     * `getTree` API call and updated on every `write` / `unlink` from the
     * API response.
     *
     * - For **files**: returns the 40-char blob SHA (e.g. `"a1b2c3..."`).
     *   The SHA changes whenever the file content changes, and remains stable
     *   when it doesn't — exactly what the cache needs.
     * - For **directories**: returns `undefined` (Git has no directory-level
     *   blob SHA; tree SHAs are not cached). This causes the cache to re-read
     *   the directory listing.
     * - For **non-existent paths**: returns `undefined` (path is not in
     *   `shaCache`), causing the cache to fall through to a full read which
     *   will produce a 404/ENOENT.
     */
    async getRevision(path) {
        return this.shaCache.get(path);
    }
    /**
     * Check whether the remote branch has new commits since the last baseline.
     *
     * Implements the `SyncableFS.shouldSync()` hook for zen-fs-sync. Compares
     * the latest commit SHA of the configured branch against the cached
     * baseline (`lastCommitSha`). A single API call (`getBranchSha`) is all
     * that's needed — no tree walk.
     *
     * - **SHA unchanged** → `false` (no remote change, skip sync)
     * - **SHA changed** → `true`, and the baseline is updated so subsequent
     *   polls return `false` until the next external commit
     * - **First call (no baseline)** → `true` (triggers initial full sync),
     *   then baseline is set
     * - **API error** → `true` (fail-safe: trigger sync rather than miss updates)
     */
    async shouldSync() {
        try {
            const remoteSha = await this.api.getLatestCommitSha();
            if (!remoteSha)
                return true;
            if (remoteSha === this.lastCommitSha)
                return false;
            this.lastCommitSha = remoteSha;
            this.commitShaStore.set('lastCommitSha', remoteSha).catch(() => { });
            return true;
        }
        catch {
            return true;
        }
    }
}
//# sourceMappingURL=gitee-fs.js.map