import { describe, it, expect } from 'vitest';
import {
	encodeBase64,
	decodeBase64,
	apiPath,
	mtimePathFor,
	isMtimeSidecar,
	shaHash,
	sidecarToDataPath,
	isKeepPlaceholderSidecar,
	isDotMetaSidecar,
	isMetadataSidecarToDelete,
	baseNameOf,
	sidecarDataPathAny,
	shouldDeleteSidecar,
} from '../src/utils.js';

describe('utils', () => {
	describe('encodeBase64 / decodeBase64', () => {
		it('round-trips text', () => {
			const text = 'Hello, Gitee!';
			const data = new TextEncoder().encode(text);
			const encoded = encodeBase64(data);
			const decoded = decodeBase64(encoded);
			expect(new TextDecoder().decode(decoded)).toBe(text);
		});

		it('round-trips binary data', () => {
			const data = new Uint8Array([0, 1, 255, 128, 64, 32]);
			const encoded = encodeBase64(data);
			const decoded = decodeBase64(encoded);
			expect(decoded).toEqual(data);
		});

		it('handles empty data', () => {
			const data = new Uint8Array(0);
			const encoded = encodeBase64(data);
			expect(encoded).toBe('');
			const decoded = decodeBase64(encoded);
			expect(decoded).toEqual(data);
		});
	});

	describe('apiPath', () => {
		it('strips leading slashes', () => {
			expect(apiPath('/foo/bar')).toBe('foo/bar');
			expect(apiPath('//foo/bar')).toBe('foo/bar');
		});

		it('leaves paths without leading slash unchanged', () => {
			expect(apiPath('foo/bar')).toBe('foo/bar');
		});

		it('handles root path', () => {
			expect(apiPath('/')).toBe('');
		});
	});

	describe('mtimePathFor', () => {
		it('converts a file in the root to a sidecar path', () => {
			expect(mtimePathFor('/config.json')).toBe('/config.json.mtime');
		});

		it('converts a file in a subdirectory to a sidecar path', () => {
			expect(mtimePathFor('/documents/note.json')).toBe('/documents/note.json.mtime');
		});

		it('converts a deeply nested file to a sidecar path', () => {
			expect(mtimePathFor('/a/b/c/d.json')).toBe('/a/b/c/d.json.mtime');
		});

		it('handles a path with no leading slash', () => {
			expect(mtimePathFor('config.json')).toBe('config.json.mtime');
		});

		it('round-trips a dotfile (.keep) via sidecarToDataPath', () => {
			const sidecar = mtimePathFor('/nodes/.keep');
			expect(sidecar).toBe('/nodes/.keep.mtime');
			expect(sidecarToDataPath(sidecar)).toBe('/nodes/.keep');
		});
	});

	describe('isMtimeSidecar', () => {
		it('returns true for a dotted .mtime sidecar filename', () => {
			expect(isMtimeSidecar('.config.json.mtime')).toBe(true);
		});

		it('returns true for a simple .mtime sidecar filename', () => {
			expect(isMtimeSidecar('.note.mtime')).toBe(true);
		});

		it('returns false for a plain filename', () => {
			expect(isMtimeSidecar('config.json')).toBe(false);
		});

		it('returns true for a plain filename ending in .mtime (now treated as a sidecar)', () => {
			expect(isMtimeSidecar('config.mtime')).toBe(true);
		});

		it('returns false when the file starts with a dot but does not end with .mtime', () => {
			expect(isMtimeSidecar('.config.json')).toBe(false);
		});

		it('returns false for an empty string', () => {
			expect(isMtimeSidecar('')).toBe(false);
		});
	});

	describe('shaHash', () => {
		it('returns a positive number for a non-empty sha', () => {
			const result = shaHash('abc123');
			expect(result).toBeGreaterThan(0);
		});

		it('produces different outputs for different inputs', () => {
			expect(shaHash('abc123')).not.toBe(shaHash('def456'));
		});

		it('is deterministic for the same input', () => {
			expect(shaHash('abc123')).toBe(shaHash('abc123'));
		});

		it('returns a value that fits in a 32-bit integer range', () => {
			const result = shaHash('da39a3ee5e6b4b0d3255bfef95601890afd80709');
			expect(Number.isInteger(result)).toBe(true);
			expect(result).toBeGreaterThanOrEqual(0);
			expect(result).toBeLessThanOrEqual(0x7fffffff);
		});

		it('returns 0 for an empty string', () => {
			expect(shaHash('')).toBe(0);
		});
	});

	describe('sidecarToDataPath', () => {
		it('reverses a sidecar path in a subdirectory', () => {
			expect(sidecarToDataPath('/documents/note.json.mtime')).toBe('/documents/note.json');
		});

		it('reverses a sidecar path in the root', () => {
			expect(sidecarToDataPath('/config.json.mtime')).toBe('/config.json');
		});

		it('returns null for a path that is not a sidecar', () => {
			expect(sidecarToDataPath('/config.json')).toBeNull();
		});

		it('returns null when there is no filename between the dot and .mtime', () => {
			expect(sidecarToDataPath('.mtime')).toBeNull();
		});

		it('returns null when the path does not end with .mtime', () => {
			expect(sidecarToDataPath('/.config.json')).toBeNull();
		});

		it('reverses a dotfile sidecar (.keep.mtime) back to the dotfile', () => {
			expect(sidecarToDataPath('/nodes/.keep.mtime')).toBe('/nodes/.keep');
		});
	});

	describe('isKeepPlaceholderSidecar', () => {
		it('matches the sidecar of the .keep placeholder in any directory', () => {
			expect(isKeepPlaceholderSidecar('.keep.mtime')).toBe(true);
			expect(isKeepPlaceholderSidecar('/nodes/.keep.mtime')).toBe(true);
			expect(isKeepPlaceholderSidecar('app_data/.keep.mtime')).toBe(true);
		});

		it('does not match data files or other sidecars', () => {
			expect(isKeepPlaceholderSidecar('/nodes/.keep')).toBe(false);
			expect(isKeepPlaceholderSidecar('/nodes/x.json.mtime')).toBe(false);
			expect(isKeepPlaceholderSidecar('/nodes/.keep.mtime.bak')).toBe(false);
		});
	});

	// -----------------------------------------------------------------------
	// 侧车的“隐藏”与“删除”是两件事：
	//  - 隐藏（索引/快照里不出现）仍按路径判定，isMetadataSidecarToDelete 维持原样；
	//  - 删除改为“主文件不存在才删”（shouldDeleteSidecar），否则删了又写回会把
	//    mtime 推到现在，让 zen-fs-config 的墓碑误判“已被重建”。
	// -----------------------------------------------------------------------
	describe('侧车判定：隐藏（路径）与删除（孤儿）', () => {
		it('隐藏判定保持路径语义（点目录下的 .version 也会被隐藏）', () => {
			expect(isMetadataSidecarToDelete('.meta/backends/gitee.json.mtime')).toBe(true);
			expect(isMetadataSidecarToDelete('.meta/backends/gitee.json.version')).toBe(true);
			expect(isMetadataSidecarToDelete('.config/app-data-groups/golf/remote-storage.json.version.mtime')).toBe(true);
			expect(isDotMetaSidecar('gitee.json.version')).toBe(false);
		});

		it('baseNameOf / sidecarDataPathAny 能处理点目录下的侧车', () => {
			expect(baseNameOf('.meta/backends/gitee.json.version')).toBe('gitee.json.version');
			expect(baseNameOf('gitee.json')).toBe('gitee.json');
			expect(sidecarDataPathAny('.meta/backends/gitee.json.mtime')).toBe('.meta/backends/gitee.json');
			expect(sidecarDataPathAny('.meta/backends/gitee.json.version')).toBe('.meta/backends/gitee.json');
			expect(sidecarDataPathAny('.config/app-data-groups/golf/remote-storage.json.version.mtime')).toBe(
				'.config/app-data-groups/golf/remote-storage.json.version'
			);
			expect(sidecarDataPathAny('.meta/backends/gitee.json')).toBeNull();
		});

		it('删除判定：主文件存在 -> 保留（点目录下也一样）', () => {
			const paths = new Set([
				'.meta/backends/gitee.json',
				'.config/app-data-groups/golf/remote-storage.json.version',
				'golf/data/a.json',
				'golf/.note.json',
			]);
			expect(shouldDeleteSidecar('.meta/backends/gitee.json.mtime', paths)).toBe(false);
			expect(shouldDeleteSidecar('.meta/backends/gitee.json.version', paths)).toBe(false);
			expect(shouldDeleteSidecar('.config/app-data-groups/golf/remote-storage.json.version.mtime', paths)).toBe(false);
			expect(shouldDeleteSidecar('golf/data/a.json.mtime', paths)).toBe(false);
			expect(shouldDeleteSidecar('golf/.note.json.mtime', paths)).toBe(false);
		});

		it('删除判定：主文件不存在 -> 删（点目录下也一样）', () => {
			const paths = new Set(['.meta/backends/gitee.json']);
			expect(shouldDeleteSidecar('.meta/backends/gone.json.mtime', paths)).toBe(true);
			expect(shouldDeleteSidecar('.meta/backends/gone.json.version', paths)).toBe(true);
			// gitee.json 还在，它的 .version 要保留；但缺失的 remote-storage.json.version 就删
			expect(shouldDeleteSidecar('.meta/backends/gitee.json.version', paths)).toBe(false);
			expect(shouldDeleteSidecar('.config/app-data-groups/golf/remote-storage.json.version.mtime', paths)).toBe(true);
			expect(shouldDeleteSidecar('golf/data/a.json.mtime', paths)).toBe(true);
		});

		it('删除判定：.. 临时文件与嵌套侧车一律删（含子目录里的 ..）', () => {
			const paths = new Set(['golf/data/a.json']);
			expect(shouldDeleteSidecar('..tmp', paths)).toBe(true);
			expect(shouldDeleteSidecar('golf/..tmp', paths)).toBe(true);
			expect(shouldDeleteSidecar('.meta/..tmp', paths)).toBe(true);
			expect(shouldDeleteSidecar('golf/data/a.json.mtime.mtime', paths)).toBe(true);
			expect(shouldDeleteSidecar('golf/data/a.json', paths)).toBe(false); // 数据文件本身不动
		});

		it('.keep.mtime 按 .keep 是否存在判定', () => {
			expect(shouldDeleteSidecar('nodes/.keep.mtime', new Set(['nodes/.keep']))).toBe(false);
			expect(shouldDeleteSidecar('nodes/.keep.mtime', new Set())).toBe(true);
		});
	});
});
