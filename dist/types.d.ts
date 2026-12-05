/**
 * Configuration options for the Gitee backend.
 */
export interface GiteeOptions {
    /** Gitee personal access token. Create one at https://gitee.com/profile/personal_access_tokens */
    token: string;
    /** Repository owner (username or organization). */
    owner: string;
    /** Repository name. */
    repo: string;
    /** Branch name. Defaults to `master`. */
    branch?: string;
    /** Base URL for the Gitee API. Defaults to `https://gitee.com/api/v5`. */
    baseUrl?: string;
    /**
     * If true, the Gitee **commit time** is used as the file's modification time:
     * `stat()` and the snapshot builder skip probing the `.mtime` sidecar file,
     * and `write()`/`writeSync()` skip writing the sidecar too (no redundant
     * extra commit). This avoids one raw-API request (and a harmless-but-noisy
     * 404) per file when sidecars are not used. Defaults to `false` (preserve
     * the sidecar-based real mtime when available, falling back to commit time).
     */
    useCommitTimeAsMtime?: boolean;
    /**
     * How long (ms) the in-memory index may be served before a freshness probe.
     *
     * `readdir` / `stat` / `exists` answer from the index, which is built once at
     * `init()`. On each read, if this TTL has elapsed, the backend asks the remote
     * for the branch head SHA (one cheap request) and re-reads the tree only if it
     * moved. Defaults to `5000`. Set to `0` to probe on every read.
     */
    indexTtlMs?: number;
    /**
     * If true, disables preloading file contents into memory cache.
     * Sync reads will throw `EAGAIN` until the file is explicitly read asynchronously.
     */
    disableAsyncCache?: boolean;
}
//# sourceMappingURL=types.d.ts.map