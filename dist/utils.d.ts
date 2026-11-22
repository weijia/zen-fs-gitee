/**
 * Convert a Uint8Array to a Base64 string.
 * Compatible with browsers.
 */
export declare function encodeBase64(data: Uint8Array): string;
/**
 * Convert a Base64 string to a Uint8Array.
 */
export declare function decodeBase64(base64: string): Uint8Array;
/**
 * Strip leading slashes from a path for Gitee API usage.
 */
export declare function apiPath(path: string): string;
/**
 * Compute the .mtime sidecar path for a given file path.
 *
 * /documents/note.json → /documents/note.json.mtime
 * /documents/.note.json → /documents/.note.json.mtime
 * /config.json         → /config.json.mtime
 * /.keep               → /.keep.mtime
 *
 * NOTE: the sidecar is the data file name with `.mtime` appended — NO leading
 * dot. This round-trips every name (including dotfiles) through
 * {@link sidecarToDataPath}: `.keep` → `.keep.mtime` → `.keep`. The previous
 * leading-dot convention (`.keep` → `.keep.mtime`, then reverse-stripping the
 * leading dot → `keep`) could not round-trip dotfiles, hence the pure-suffix
 * form. Trade-off: a user file literally named `*.mtime` is treated as a
 * sidecar.
 */
export declare function mtimePathFor(filePath: string): string;
/**
 * Check whether a filename is a .mtime sidecar file.
 *
 * note.json.mtime → true
 * note.json       → false
 */
export declare function isMtimeSidecar(name: string): boolean;
/**
 * Reverse: given a sidecar path, return the data file path.
 *
 * /documents/note.json.mtime → /documents/note.json
 * /nodes/.keep.mtime         → /nodes/.keep
 * Returns null if the path is not a valid sidecar.
 */
export declare function sidecarToDataPath(sidecarPath: string): string | null;
/**
 * Byte-for-byte equality of two Uint8Arrays.
 * Used to detect content-identical writes so the data file (and its commit)
 * can be skipped while only the `.mtime` sidecar is updated.
 */
export declare function bytesEqual(a: Uint8Array, b: Uint8Array): boolean;
/**
 * Hash a blob SHA to a numeric value for use as mtimeMs proxy.
 * Different content → different SHA → different hash → detected as change.
 */
export declare function shaHash(sha: string): number;
/**
 * Suffixes that mark a dotfile as a metadata sidecar eligible for auto-cleanup.
 */
export declare const DOT_META_SUFFIXES: readonly [".mtime", ".version"];
/**
 * Case 1 — single-dot metadata sidecar: name starts with '.' and contains one
 * of {@link DOT_META_SUFFIXES} (`.mtime` / `.version`), e.g. `.note.json.mtime`.
 * (`..note.json.mtime` also matches here, but is additionally covered by
 * {@link isDoubleDotFile} — see {@link isMetadataSidecarToDelete}.)
 */
export declare function isDotMetaSidecar(name: string): boolean;
/**
 * Case 2 — double-dot file: ANY name that starts with `..`, regardless of
 * whether it carries a `.version`/`.mtime` marker. These are deleted wholesale
 * (e.g. `..tmp`, `..note.json.mtime`).
 */
export declare function isDoubleDotFile(name: string): boolean;
/**
 * Files that should be auto-deleted: EITHER deletion case above (OR, never
 * AND). A file matches if it is a single-dot `.version`/`.mtime` sidecar OR any
 * `..`-prefixed file. Used by `init()` / `createSnapshot()` cleanup.
 */
export declare function isMetadataSidecarToDelete(name: string): boolean;
/**
 * `<dir>/.keep.mtime` — the mtime sidecar of the backend-internal `.keep`
 * placeholder. `.keep` is hidden from readdir()/createSnapshot(), but its
 * sidecar is a real Git file; if it survives a directory delete, Git keeps the
 * directory alive and it reappears on the next pull.
 *
 * Path-based on purpose: tree entries are repo-relative paths (e.g.
 * `app_data/.keep.mtime`), not basenames.
 */
export declare function isKeepPlaceholderSidecar(nameOrPath: string): boolean;
/**
 * Basename of a repo-relative path (or of a bare filename).
 */
export declare function baseNameOf(pathOrName: string): string;
/**
 * Reverse map for ANY metadata sidecar, regardless of location:
 * `documents/note.json.mtime`   → `documents/note.json`
 * `documents/.note.json.mtime`  → `documents/.note.json`
 * `.meta/backends/x.json.version` → `.meta/backends/x.json`
 * Returns null when the path is not a sidecar.
 */
export declare function sidecarDataPathAny(sidecarPath: string): string | null;
/**
 * Whether a repo file should be deleted as metadata garbage.
 *
 * The rule is `data file missing`, not `name starts with a dot`:
 *  - any `..`-prefixed file                  → always delete (legacy temp file)
 *  - `*.mtime` / `*.version` whose data file → delete only when the data file
 *    is absent from `allDataPaths` (repo-relative paths, no leading slash).
 *    Nested sidecars (`x.json.mtime.mtime`) count as orphaned.
 *  - everything else                         → keep
 *
 * Path-based on purpose: a sidecar living in `.meta/` or `.config/` is still a
 * valid sidecar and must survive as long as its data file exists.
 */
export declare function shouldDeleteSidecar(sidecarPath: string, allDataPaths: ReadonlySet<string>): boolean;
//# sourceMappingURL=utils.d.ts.map