/**
 * 契约验收（后端侧）：`writeFile` / `writeFileSync` 必须是**整份替换**。
 *
 * 依据 `zen-fs-config/CONTRACT.zh-CN.md`：
 *   §3.1 写完 `stat.size === bytes.length`，旧内容不得残留；
 *   §3.5 0 字节用占位符时，`stat.size` 必须报 0。
 *
 * 关键点：远端 blob 长度必须等于新内容长度。同一实例因为 `touch({size})`
 * 把 inode 改小、`read` 按 `stat.size` 截取，是**看不出**旧尾巴的；所以每条
 * 用例都直接断言 `api.files` 里真实存下来的字节，并用第二个实例做冷启动复核。
 */
import { describe, it, expect } from 'vitest';
import { GiteeFS } from '../src/gitee-fs.js';

interface RemoteFile {
	content: Uint8Array;
	sha: string;
	date: string;
}

/** 内存版 Gitee Contents API：只如实记录"远端"落下来的字节，不维护任何 zen-fs 索引。 */
class FakeGiteeApi {
	readonly files = new Map<string, RemoteFile>();
	readonly dirs = new Set<string>();
	/** 远端写入次数（create/update/delete 各算一次），用于验证"内容不变不产生空 commit"。 */
	writes = 0;
	fellBackToDefaultBranch = false;
	autoInitializedEmptyRepo = false;
	currentBranch = 'main';
	private seq = 0;

	private norm(p: string): string {
		return p.startsWith('/') ? p : `/${p}`;
	}

	private nextSha(): string {
		this.seq += 1;
		return `fakesha${String(this.seq).padStart(8, '0')}`;
	}

	seed(path: string, text: string | Uint8Array): string {
		const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text;
		const full = this.norm(path);
		const sha = this.nextSha();
		this.files.set(full, { content: bytes, sha, date: new Date().toISOString() });
		const segs = full.slice(1).split('/');
		for (let i = 1; i < segs.length; i += 1) this.dirs.add(`/${segs.slice(0, i).join('/')}`);
		return sha;
	}

	has(path: string): boolean {
		return this.files.has(this.norm(path));
	}

	readText(path: string): string | undefined {
		const f = this.files.get(this.norm(path));
		return f ? new TextDecoder().decode(f.content) : undefined;
	}

	byteLength(path: string): number {
		return this.files.get(this.norm(path))?.content.length ?? -1;
	}

	async getTree(): Promise<any[]> {
		const out: any[] = [];
		for (const d of this.dirs) {
			out.push({ path: d.slice(1), mode: '040000', type: 'tree', sha: `dirsha-${d}` });
		}
		for (const [p, f] of this.files) {
			out.push({ path: p.slice(1), mode: '100644', type: 'blob', sha: f.sha, size: f.content.length });
		}
		return out;
	}

	async getRaw(path: string): Promise<Uint8Array> {
		const f = this.files.get(this.norm(path));
		if (!f) throw Object.assign(new Error(`Gitee API 404: ${path} not found`), { status: 404 });
		return f.content;
	}

	async getContents(path: string): Promise<any> {
		const full = this.norm(path);
		const f = this.files.get(full);
		if (!f) return [];
		return { type: 'file', name: full.slice(full.lastIndexOf('/') + 1), path: full.slice(1), sha: f.sha, size: f.content.length };
	}

	async getFileSha(path: string): Promise<string | null> {
		return this.files.get(this.norm(path))?.sha ?? null;
	}

	async getLastCommit(path: string): Promise<any | null> {
		const f = this.files.get(this.norm(path));
		return f ? { sha: f.sha, date: f.date, message: 'fake commit' } : null;
	}

	async getLatestCommitSha(): Promise<string> {
		return `fakecommit${String(this.seq).padStart(8, '0')}`;
	}

	async readRepoState(): Promise<any> {
		return { exists: true, defaultBranch: 'main', branches: ['main'], empty: false };
	}

	async createFile(path: string, content: Uint8Array): Promise<string> {
		this.writes += 1;
		return this.seed(path, content);
	}

	async updateFile(path: string, content: Uint8Array): Promise<string> {
		this.writes += 1;
		return this.seed(path, content);
	}

	async deleteFile(path: string): Promise<void> {
		this.writes += 1;
		this.files.delete(this.norm(path));
	}

	lastTreeTruncated = false;
}

async function makeFS(api: FakeGiteeApi, repo: string, opts: Record<string, unknown> = {}): Promise<GiteeFS> {
	const fs = new GiteeFS({
		token: 'fake-token',
		owner: 'fake-owner',
		repo,
		branch: 'main',
		disableAsyncCache: true,
		// 大 TTL：同实例读取不做远端探针，确保断言的是"本次写入本身的结果"。
		indexTtlMs: 60_000,
		...opts,
	} as any);
	(fs as any).api = api;
	await fs.ready();
	return fs;
}

/** 按 `stat.size` 读回全部内容——这正是适配器 `readFile` 的读法。 */
async function readAll(fs: GiteeFS, path: string): Promise<Uint8Array> {
	const st: any = await fs.stat(path);
	const buf = new Uint8Array(st.size);
	if (st.size > 0) await fs.read(path, buf, 0, st.size);
	return buf;
}

describe('writeFile = 整份替换（契约 §3.1）', () => {
	it('148 字节改成 90 字节：远端就是 90 字节，没有旧尾巴', async () => {
		const api = new FakeGiteeApi();
		api.seed('/contract/doc.json', 'A'.repeat(148));
		const fs = await makeFS(api, 'contract-shrink');

		await fs.writeFile('/contract/doc.json', 'B'.repeat(90));

		expect(api.byteLength('/contract/doc.json'), '远端 blob 必须整块替换').toBe(90);
		expect(api.readText('/contract/doc.json')).toBe('B'.repeat(90));

		const st: any = await fs.stat('/contract/doc.json');
		expect(st.size).toBe(90);
		expect(new TextDecoder().decode(await readAll(fs, '/contract/doc.json'))).toBe('B'.repeat(90));
	});

	it('冷启动的第二个实例读到的也是 90 字节（这条才是用户能看到的失败点）', async () => {
		const api = new FakeGiteeApi();
		api.seed('/contract/doc.json', 'A'.repeat(148));
		const writer = await makeFS(api, 'contract-cold-a');
		await writer.writeFile('/contract/doc.json', 'B'.repeat(90));

		const reader = await makeFS(api, 'contract-cold-b');
		const bytes = await readAll(reader, '/contract/doc.json');
		expect(bytes.length).toBe(90);
		expect(new TextDecoder().decode(bytes)).toBe('B'.repeat(90));
	});

	it('5 字节改成 12 字节：变长也按整块替换', async () => {
		const api = new FakeGiteeApi();
		api.seed('/contract/grow.txt', 'hello');
		const fs = await makeFS(api, 'contract-grow');

		await fs.writeFile('/contract/grow.txt', 'hello world!');

		expect(api.readText('/contract/grow.txt')).toBe('hello world!');
		expect(api.byteLength('/contract/grow.txt')).toBe(12);
		expect((await fs.stat('/contract/grow.txt') as any).size).toBe(12);
	});

	it('同一实例连续两次替换，第二次更短也不留尾巴', async () => {
		const api = new FakeGiteeApi();
		const fs = await makeFS(api, 'contract-twice');

		await fs.writeFile('/contract/twice.txt', 'X'.repeat(64));
		await fs.writeFile('/contract/twice.txt', 'Y'.repeat(7));

		expect(api.readText('/contract/twice.txt')).toBe('Y'.repeat(7));
		expect(api.byteLength('/contract/twice.txt')).toBe(7);
	});
});

describe('0 字节（契约 §3.5）', () => {
	it('远端存占位符，但对外 stat.size = 0、读取为空', async () => {
		const api = new FakeGiteeApi();
		const fs = await makeFS(api, 'contract-empty');

		await fs.writeFile('/contract/empty.txt', '');

		// Gitee 不能存 0 字节：远端是单个 \n。
		expect(api.byteLength('/contract/empty.txt')).toBe(1);
		expect(api.readText('/contract/empty.txt')).toBe('\n');
		// 占位符不得外泄。
		expect((await fs.stat('/contract/empty.txt') as any).size).toBe(0);
		expect((await readAll(fs, '/contract/empty.txt')).length).toBe(0);
	});

	it('从 20 字节改成 0 字节：远端只剩占位符', async () => {
		const api = new FakeGiteeApi();
		api.seed('/contract/to-empty.txt', 'Z'.repeat(20));
		const fs = await makeFS(api, 'contract-to-empty');

		await fs.writeFile('/contract/to-empty.txt', '');

		expect(api.readText('/contract/to-empty.txt')).toBe('\n');
		expect((await fs.stat('/contract/to-empty.txt') as any).size).toBe(0);
	});
});

describe('mtime 与索引登记', () => {
	it('{ mtime } 落到 sidecar，冷启动实例 stat 仍是它', async () => {
		const api = new FakeGiteeApi();
		const fs = await makeFS(api, 'contract-mtime');
		const mtime = 1700000000123;

		await fs.writeFile('/contract/note.txt', 'abc', { mtime });

		expect(api.readText('/contract/note.txt.mtime'), 'sidecar 必须写远端').toBe(String(mtime));

		const reader = await makeFS(api, 'contract-mtime-b');
		const st: any = await reader.stat('/contract/note.txt');
		expect(st.mtimeMs).toBe(mtime);
	});

	it('写进新目录后，同实例 readdir / stat 立刻能看到（本地索引登记）', async () => {
		const api = new FakeGiteeApi();
		const fs = await makeFS(api, 'contract-index');

		await fs.writeFile('/a/b/c.txt', 'deep');

		expect(await fs.exists('/a')).toBe(true);
		expect(await fs.exists('/a/b')).toBe(true);
		expect(await fs.readdir('/a')).toContain('b');
		expect(await fs.readdir('/a/b')).toContain('c.txt');
		expect((await fs.stat('/a/b/c.txt') as any).size).toBe(4);
	});

	it('writeFileWithMtime 写新目录新路径：索引登记齐全，同实例立刻可见', async () => {
		const api = new FakeGiteeApi();
		const fs = await makeFS(api, 'contract-with-mtime-new');
		const mtime = 1700000000456;

		await fs.writeFileWithMtime('/n1/n2/new.txt', 'mtime-body', mtime);

		expect(api.readText('/n1/n2/new.txt')).toBe('mtime-body');
		// 同实例：父目录、文件本身都必须在本地索引里，否则 readdir 抛 ENOENT。
		expect(await fs.readdir('/n1')).toContain('n2');
		expect(await fs.readdir('/n1/n2')).toContain('new.txt');
		const st: any = await fs.stat('/n1/n2/new.txt');
		expect(st.size).toBe(10);
		expect(st.mtimeMs).toBe(mtime);
	});

	it('writeFileWithMtime 也整份替换：写短内容不留尾巴', async () => {
		const api = new FakeGiteeApi();
		api.seed('/contract/wfm.txt', 'A'.repeat(120));
		const fs = await makeFS(api, 'contract-with-mtime-shrink');

		await fs.writeFileWithMtime('/contract/wfm.txt', 'B'.repeat(11), 1700000000789);

		expect(api.byteLength('/contract/wfm.txt')).toBe(11);
		expect(api.readText('/contract/wfm.txt')).toBe('B'.repeat(11));
		const reader = await makeFS(api, 'contract-with-mtime-shrink-b');
		const bytes = await readAll(reader, '/contract/wfm.txt');
		expect(new TextDecoder().decode(bytes)).toBe('B'.repeat(11));
	});

	it('内容完全一致只改 mtime：不产生多余的数据文件提交', async () => {
		const api = new FakeGiteeApi();
		api.seed('/contract/same.txt', 'same');
		const fs = await makeFS(api, 'contract-same');
		// 先读一次把远端内容放进 contentCache —— 真实同步流程里 preloadContents()
		// 也是这么做的；"内容不变"的判定是纯内存比较，缓存未命中时按"已变化"处理。
		await readAll(fs, '/contract/same.txt');
		const before = api.writes;

		await fs.writeFile('/contract/same.txt', 'same', { mtime: 1700000000999 });

		// 数据文件跳过；sidecar 因为是新 mtime 会写一次。
		expect(api.writes - before).toBe(1);
		expect(api.readText('/contract/same.txt')).toBe('same');
		expect(api.readText('/contract/same.txt.mtime')).toBe('1700000000999');
	});
});

describe('writeFileSync 同样整份替换', () => {
	it('同步写法也会把远端整块替换（短内容不留尾巴）', async () => {
		const api = new FakeGiteeApi();
		api.seed('/contract/sync.txt', 'Q'.repeat(100));
		const fs = await makeFS(api, 'contract-sync');

		fs.writeFileSync('/contract/sync.txt', 'R'.repeat(9));
		// 同步写到远端是排队执行的，等队列排空。
		await (fs as any).pending;

		expect(api.readText('/contract/sync.txt')).toBe('R'.repeat(9));
		expect(api.byteLength('/contract/sync.txt')).toBe(9);
		expect((await fs.stat('/contract/sync.txt') as any).size).toBe(9);
	});
});