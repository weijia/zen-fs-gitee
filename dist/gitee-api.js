import { apiPath, encodeBase64 } from './utils.js';
import { createLogger } from '@richard432/localstorage-logger';
const log = createLogger('GiteeAPI');
/**
 * Verbose (request/response) API tracing. Hidden by default to avoid console
 * spam — enable with: localStorage.setItem('debug:verbose:GiteeAPI', '1')
 */
const VERBOSE_KEY = 'debug:verbose:GiteeAPI';
try {
    if (localStorage.getItem(VERBOSE_KEY) === null)
        localStorage.setItem(VERBOSE_KEY, '0');
}
catch {
    /* localStorage unavailable (Node.js) — stays hidden */
}
function verboseLog(...args) {
    try {
        if (localStorage.getItem(VERBOSE_KEY) === '1')
            console.log('[GiteeAPI]', ...args);
    }
    catch {
        /* ignore */
    }
}
/**
 * Back-off (ms) before retrying a POST that Gitee rejected with 400 while the
 * path was confirmed absent remotely. Gitee's create endpoint briefly rejects a
 * path right after its own delete commit (read-side cache lag); one or two
 * short retries let the commit become visible without touching other files.
 */
const CREATE_RETRY_DELAYS_MS = [200, 600];
/**
 * Gitee API v5 wrapper.
 *
 * Only the Contents API (POST/PUT/DELETE /repos/{owner}/{repo}/contents/{path})
 * is used for write operations, because Gitee does NOT support the Git Data API
 * write endpoints (POST /git/blobs, POST /git/trees, POST /git/commits,
 * PATCH /git/refs). Those endpoints return 404 on Gitee.
 *
 * Git Data API GET endpoints (getTree, getBranchSha) are supported and used
 * for read-only operations.
 */
export class GiteeAPI {
    token;
    owner;
    repo;
    /** User-configured branch. Never rewritten — fallbacks are runtime-only. */
    branch;
    baseUrl;
    /**
     * Branch actually used for API calls after a runtime fallback. `null` means
     * the configured branch. Kept separate from `branch` so the user's config
     * (and the UI) still shows what they typed.
     */
    resolvedBranch = null;
    /** Raw user-configured branch (may be undefined). Used when bootstrapping an empty repo. */
    configuredBranch;
    /** Set once auto-initialization succeeded, so it never runs twice on one instance. */
    autoInitialized = false;
    /** First auto-initialization error; repeated sync rounds rethrow it instead of writing again. */
    autoInitError = null;
    constructor(options) {
        this.token = options.token;
        this.owner = options.owner;
        this.repo = options.repo;
        this.configuredBranch = options.branch;
        this.branch = options.branch || 'master';
        this.baseUrl = options.baseUrl || 'https://gitee.com/api/v5';
    }
    /** Branch used by every API call (configured, or the resolved default after a fallback). */
    get currentBranch() {
        return this.resolvedBranch ?? this.branch;
    }
    /** True when the configured branch was missing and a default branch was used instead. */
    get fellBackToDefaultBranch() {
        return this.resolvedBranch !== null && this.resolvedBranch !== this.branch;
    }
    /** True when an empty repository was bootstrapped with an initial commit. */
    get autoInitializedEmptyRepo() {
        return this.autoInitialized;
    }
    /**
     * Whether the most recent `getTree()` returned a *partial* tree.
     *
     * Gitee sets `truncated: true` when the recursive listing exceeds its limit.
     * The flag is surfaced separately instead of dropping the entries, because a
     * partial tree still answers "what exists" for the paths it does contain —
     * what it must never be used for is concluding that a path is *gone*.
     */
    lastTreeTruncated = false;
    static httpStatus(err) {
        const msg = err instanceof Error ? err.message : String(err);
        const match = /Gitee API (\d+)/.exec(msg);
        return match ? Number(match[1]) : null;
    }
    /**
     * The tree endpoint returns 404 both for "repo missing/no permission" and
     * "branch missing", so on a 404 ask the repository metadata and branch list
     * which case we are in.
     */
    async readRepoState() {
        let meta;
        try {
            meta = await this.request(`/repos/${this.owner}/${this.repo}`);
        }
        catch (err) {
            if (GiteeAPI.httpStatus(err) === 404) {
                throw new Error(`Gitee 仓库 ${this.owner}/${this.repo} 不存在或无权访问（请检查 owner/repo 和 token 权限）`);
            }
            log.log(`读取仓库信息失败（${err instanceof Error ? err.message : String(err)}），保留原始分支错误`);
            return { branchCount: null };
        }
        let branchCount = null;
        try {
            const list = await this.request(`/repos/${this.owner}/${this.repo}/branches`);
            branchCount = Array.isArray(list) ? list.length : null;
        }
        catch {
            /* fall back to default_branch below */
        }
        return { defaultBranch: meta?.default_branch || undefined, branchCount };
    }
    /**
     * Bootstrap an empty repository through the Contents API: creating
     * `.keep` produces the first commit. `POST /branches` is unusable here
     * because it requires an existing `refs` start point.
     *
     * `.keep` is the sync layer's hidden placeholder, so an initialized
     * repository still looks empty to readers while the branch/tree exist.
     *
     * Runs at most once per instance. On failure the error is cached so later
     * sync rounds never write again.
     */
    async initializeEmptyRepository(defaultBranch) {
        if (this.autoInitialized)
            return;
        if (this.autoInitError)
            throw this.autoInitError;
        const targetBranch = this.configuredBranch || defaultBranch || 'master';
        const message = 'chore: 初始化仓库（zen-fs 自动创建）';
        const path = `/repos/${this.owner}/${this.repo}/contents/.keep?branch=${targetBranch}`;
        const writeKeep = (content) => this.request(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: encodeBase64(content), message }),
        });
        const readableError = (err) => {
            const status = GiteeAPI.httpStatus(err);
            const detail = err instanceof Error ? err.message : String(err);
            return status === 403
                ? new Error(`Gitee 仓库 ${this.owner}/${this.repo} 为空，自动初始化被拒绝：token 缺少写入权限（需要 projects 读写权限）`)
                : status === 404
                    ? new Error(`Gitee 仓库 ${this.owner}/${this.repo} 不存在或无权访问，无法自动初始化`)
                    : new Error(`Gitee 仓库 ${this.owner}/${this.repo} 为空，自动初始化失败：${detail}`);
        };
        try {
            // Prefer a truly empty placeholder file.
            await writeKeep(new Uint8Array(0));
        }
        catch (err) {
            const status = GiteeAPI.httpStatus(err);
            if (status !== 400 && status !== 422) {
                const readable = readableError(err);
                this.autoInitError = readable;
                throw readable;
            }
            // Gitee can reject an empty `content` field; retry once with a single newline.
            try {
                await writeKeep(new TextEncoder().encode('\n'));
            }
            catch (retryErr) {
                const readable = readableError(retryErr);
                this.autoInitError = readable;
                throw readable;
            }
        }
        this.autoInitialized = true;
        this.resolvedBranch = targetBranch;
        log.log(`仓库为空，已自动创建初始提交（分支 ${targetBranch}）`);
    }
    async request(path, init, opts) {
        const separator = path.includes('?') ? '&' : '?';
        const url = `${this.baseUrl}${path}${separator}access_token=${this.token}`;
        // Never let the token leak into logs (verbose tracing or error bodies).
        const mask = (value) => (!value || !this.token ? value ?? '' : value.split(this.token).join('***'));
        verboseLog(`request: ${init?.method || 'GET'} ${mask(url)}`);
        const response = await fetch(url, init);
        verboseLog(`response: status=${response.status} url=${mask(response.url)} type=${response.headers.get('content-type')}`);
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            const safeText = mask(text);
            // A 404 can be an expected probe (e.g. "does this .mtime sidecar
            // exist?"). Callers that legitimately expect it pass quiet404 so the
            // console is not flooded with false alarms.
            if (!(opts?.quiet404 && response.status === 404)) {
                log.log(`ERROR body: ${safeText.substring(0, 500)}`);
            }
            throw new Error(`Gitee API ${response.status}: ${safeText}`);
        }
        if (response.status === 204)
            return undefined;
        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
            return response.json();
        }
        return response.arrayBuffer();
    }
    // -----------------------------------------------------------------------
    // Read-only Git Data API (supported by Gitee)
    // -----------------------------------------------------------------------
    async getTree(recursive = true) {
        const treePath = (branch) => `/repos/${this.owner}/${this.repo}/git/trees/${branch}?recursive=${recursive ? 1 : 0}`;
        // Every exit path must leave `lastTreeTruncated` describing the tree it
        // actually returned — a stale flag would either block pruning forever or
        // (worse) authorise pruning against a partial tree.
        const read = async (branch) => {
            const data = await this.request(treePath(branch));
            this.lastTreeTruncated = Boolean(data?.truncated);
            return data?.tree || [];
        };
        try {
            return await read(this.currentBranch);
        }
        catch (err) {
            if (GiteeAPI.httpStatus(err) !== 404)
                throw err;
            const state = await this.readRepoState();
            if (state.branchCount === 0) {
                // Empty repository: bootstrap it once, then read the freshly created tree.
                await this.initializeEmptyRepository(state.defaultBranch);
                try {
                    return await read(this.currentBranch);
                }
                catch (retryErr) {
                    if (GiteeAPI.httpStatus(retryErr) === 404) {
                        throw new Error(`Gitee 仓库 ${this.owner}/${this.repo} 为空，自动初始化后仍无法读取文件树（分支 '${this.currentBranch}'）`);
                    }
                    throw retryErr;
                }
            }
            const defaultBranch = state.defaultBranch;
            if (defaultBranch && defaultBranch !== this.branch) {
                log.log(`指定分支 '${this.branch}' 不存在，已回落到默认分支 '${defaultBranch}'`);
                this.resolvedBranch = defaultBranch;
                return await read(defaultBranch);
            }
            log.log(`指定分支 '${this.branch}' 不存在，且没有可用的默认分支（仓库未返回 default_branch），保留原始错误`);
            throw err;
        }
    }
    /**
     * Get the latest commit SHA of a branch.
     *
     * NOTE: Gitee's Git Data API `GET /git/refs/heads/{branch}` is NOT reliably
     * supported — it returns 404 even for branches that clearly exist (e.g.
     * `git/trees/{branch}` resolves fine with HTTP 200). We therefore use the
     * Branches API `GET /repos/{owner}/{repo}/branches/{branch}`, which is fully
     * supported by Gitee and returns the branch's head commit SHA under
     * `commit.sha`.
     */
    async getBranchSha(branch = this.currentBranch) {
        const data = await this.request(`/repos/${this.owner}/${this.repo}/branches/${branch}`);
        return data?.commit?.sha ?? null;
    }
    // -----------------------------------------------------------------------
    // Branch creation (POST /branches, supported by Gitee)
    // -----------------------------------------------------------------------
    /**
     * Create a new branch from an existing branch.
     * Uses POST /repos/{owner}/{repo}/branches — the only branch-creation
     * endpoint supported by Gitee.
     */
    async createBranch(newBranch, fromRef = 'master') {
        log.log(`creating branch '${newBranch}' from '${fromRef}'`);
        await this.request(`/repos/${this.owner}/${this.repo}/branches`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                branch_name: newBranch,
                refs: fromRef,
            }),
        });
        log.log(`branch '${newBranch}' created`);
    }
    // -----------------------------------------------------------------------
    // Contents API (GET / POST / PUT / DELETE — all supported by Gitee)
    // -----------------------------------------------------------------------
    /**
     * Read a path through the Contents API.
     *
     * Gitee answers **200 with an empty array** for a path that does not exist
     * (it does not return 404 like GitHub). A path that exists as a file is a
     * single object carrying `sha`; a directory is an array of entries. Callers
     * that need "does this file exist" must therefore treat an array as
     * "not a file" — see {@link getFileSha}.
     */
    async getContents(path, branch = this.currentBranch) {
        return this.request(`/repos/${this.owner}/${this.repo}/contents/${apiPath(path)}?ref=${branch}`);
    }
    /**
     * Read a raw file. `quiet404` marks an existence probe (e.g. an `.mtime`
     * sidecar check) where a 404 is an expected answer, not an error to log.
     */
    async getRaw(path, opts) {
        return this.request(`/repos/${this.owner}/${this.repo}/raw/${apiPath(path)}?ref=${this.currentBranch}`, undefined, opts);
    }
    /**
     * Create a new file via Contents API. Returns the new blob SHA.
     * Gitee rejects empty content with "content is empty", so empty files
     * are stored as a single newline `\n` (1 byte).
     * Callers should be aware that 0-byte files become 1-byte on Gitee.
     */
    async createFile(path, content, message) {
        if (content.length === 0) {
            content = new TextEncoder().encode('\n');
        }
        const postCreate = () => this.request(`/repos/${this.owner}/${this.repo}/contents/${apiPath(path)}?branch=${this.currentBranch}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                content: encodeBase64(content),
                message,
            }),
        });
        try {
            const data = await postCreate();
            return data?.content?.sha || '';
        }
        catch (err) {
            const status = GiteeAPI.httpStatus(err);
            if (status === 403) {
                throw new Error(`Gitee 仓库 ${this.owner}/${this.repo} 无法写入：token 缺少写入权限（需要 projects 读写权限）`);
            }
            if (status === 404) {
                throw new Error(`Gitee 仓库 ${this.owner}/${this.repo} 无法写入：分支 '${this.currentBranch}' 不存在或仓库为空`
                    + '（自动初始化未完成，请查看同步日志中的初始化错误）');
            }
            // Gitee 对 POST 创建“已存在路径”返回 400（中文措辞“文件名已存在”/
            // “文件新建失败”）。本地 shaCache 是冷的（例如刚被 sidecar 清理删掉，
            // 或其它设备/实例已先写过该路径）时，写 sidecar/元数据必然走 POST。
            // 这里先取远端 sha，存在则改走 PUT 更新，避免把 400 抛给同步/激活流程。
            if (status === 400) {
                const existingSha = await this.getFileSha(path);
                if (existingSha) {
                    verboseLog(`createFile: ${path} already exists remotely, retrying as PUT update`);
                    return this.updateFile(path, content, existingSha, message);
                }
                // 路径确认不存在（Gitee 用 200 + `[]` 表示，getFileSha 已归一为 null）：
                // 400 只可能是 Gitee 刚处理完删除 / 读侧缓存滞后的误报。此时 PUT 无从
                // 下手（没有 sha），用短退避重试 POST；仍失败才把原始 400 抛出。
                let lastError = err;
                for (const delayMs of CREATE_RETRY_DELAYS_MS) {
                    await new Promise((resolve) => setTimeout(resolve, delayMs));
                    try {
                        const data = await postCreate();
                        verboseLog(`createFile: ${path} created on retry after ${delayMs}ms (400 on first attempt)`);
                        return data?.content?.sha || '';
                    }
                    catch (retryErr) {
                        lastError = retryErr;
                        if (GiteeAPI.httpStatus(retryErr) !== 400)
                            throw retryErr;
                    }
                }
                throw lastError;
            }
            throw err;
        }
    }
    /**
     * Update an existing file via Contents API. Returns the new blob SHA.
     * On "SHA does not match" error, fetches the current SHA and retries once.
     * Gitee rejects empty content — empty files are stored as `\n`.
     */
    async updateFile(path, content, sha, message) {
        if (content.length === 0) {
            content = new TextEncoder().encode('\n');
        }
        try {
            const data = await this.request(`/repos/${this.owner}/${this.repo}/contents/${apiPath(path)}?branch=${this.currentBranch}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    content: encodeBase64(content),
                    message,
                    sha,
                }),
            });
            return data?.content?.sha || '';
        }
        catch (err) {
            const msg = err.message || '';
            if (msg.includes('SHA does not match') || msg.includes('sha does not match') || msg.includes('Blob')) {
                log.warn(`SHA mismatch for ${path}, refreshing SHA and retrying...`);
                const freshSha = await this.getFileSha(path);
                if (freshSha) {
                    const data = await this.request(`/repos/${this.owner}/${this.repo}/contents/${apiPath(path)}?branch=${this.currentBranch}`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            content: encodeBase64(content),
                            message,
                            sha: freshSha,
                        }),
                    });
                    return data?.content?.sha || freshSha;
                }
            }
            throw err;
        }
    }
    /**
     * Delete a file via Contents API.
     * On "SHA does not match" error, fetches the current SHA and retries once.
     */
    async deleteFile(path, sha, message) {
        try {
            await this.request(`/repos/${this.owner}/${this.repo}/contents/${apiPath(path)}?branch=${this.currentBranch}`, {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    message,
                    sha,
                }),
            });
        }
        catch (err) {
            const msg = err.message || '';
            if (msg.includes('SHA does not match') || msg.includes('sha does not match') || msg.includes('Blob')) {
                log.warn(`SHA mismatch for delete ${path}, refreshing SHA and retrying...`);
                const freshSha = await this.getFileSha(path);
                if (freshSha) {
                    await this.request(`/repos/${this.owner}/${this.repo}/contents/${apiPath(path)}?branch=${this.currentBranch}`, {
                        method: 'DELETE',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            message,
                            sha: freshSha,
                        }),
                    });
                    return;
                }
            }
            // Gitee 对删除“已不存在的文件”返回 400（中文措辞“文件新建失败”）。
            // 目标文件既然已不在远端，删除即达成目的——视为成功，避免
            // createSnapshot 清理孤儿 sidecar / 处理 tombstone 时每次都被误报为失败。
            // 复检必须与上面的 DELETE 用同一分支（currentBranch），并且直接走
            // request（quiet404），不经任何上层内容缓存，否则并发删除/缓存滞后
            // 会把“已不存在”误判成“仍存在”再抛出原始 400。
            // 注意 Gitee 用 **200 + `[]`** 表示路径不存在（不是 404），所以复检结果
            // 必须看响应体：数组响应 = 目录或不存在，都不能算"文件仍在"。
            // 早期版本直接 `.then(() => true)`，把 `[]` 当成存在，导致每次清理孤儿
            // sidecar 都把 400 抛出来（表现就是同步面板一直挂着 400 最后错误）。
            const probe = await this.request(`/repos/${this.owner}/${this.repo}/contents/${apiPath(path)}?ref=${this.currentBranch}`, undefined, { quiet404: true }).catch(() => null);
            const stillExists = !!probe && !Array.isArray(probe);
            if (!stillExists)
                return;
            throw err;
        }
    }
    /**
     * Get the current blob SHA of a file via the Contents API (GET).
     *
     * Returns `null` when the path is missing. Gitee signals "missing" with
     * **200 + `[]`** (not 404), so an array response must be treated as
     * "no file here" — otherwise `data?.sha` is `undefined` and a caller such
     * as {@link createFile}'s 400 fallback cannot tell "exists" from "gone".
     */
    async getFileSha(path, branch = this.currentBranch) {
        try {
            const data = await this.getContents(path, branch);
            if (Array.isArray(data))
                return null; // 目录，或 Gitee 用 `[]` 表示的“不存在”
            return data?.sha || null;
        }
        catch {
            return null;
        }
    }
    // -----------------------------------------------------------------------
    // Commits API (GET only — supported by Gitee)
    // -----------------------------------------------------------------------
    /**
     * Get the last commit for a specific file path.
     * Returns the committer date as an ISO string.
     */
    async getLastCommit(path) {
        try {
            const commits = await this.request(`/repos/${this.owner}/${this.repo}/commits?path=${apiPath(path)}&ref=${this.currentBranch}&per_page=1`);
            if (Array.isArray(commits) && commits.length > 0) {
                const commit = commits[0];
                const date = commit.commit?.committer?.date;
                if (date) {
                    return { date, sha: commit.sha };
                }
            }
            return null;
        }
        catch {
            return null;
        }
    }
    /**
     * Get the latest commit SHA of the configured branch.
     * Useful for snapshot comparison without walking the tree.
     */
    async getLatestCommitSha() {
        try {
            return await this.getBranchSha(this.branch);
        }
        catch {
            return null;
        }
    }
}
//# sourceMappingURL=gitee-api.js.map