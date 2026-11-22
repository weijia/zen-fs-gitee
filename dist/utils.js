/**
 * Convert a Uint8Array to a Base64 string.
 * Compatible with browsers.
 */
export function encodeBase64(data) {
    let binary = '';
    const len = data.byteLength;
    for (let i = 0; i < len; i++) {
        binary += String.fromCharCode(data[i]);
    }
    return btoa(binary);
}
/**
 * Convert a Base64 string to a Uint8Array.
 */
export function decodeBase64(base64) {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}
/**
 * Strip leading slashes from a path for Gitee API usage.
 */
export function apiPath(path) {
    return path.replace(/^\/+/, '');
}
// ---------------------------------------------------------------------------
// mtime Sidecar Helpers
// ---------------------------------------------------------------------------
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
export function mtimePathFor(filePath) {
    // Guard against nested sidecars: callers must pass the *data* file path, not
    // a sidecar path. If a `.mtime` path slips through, warn and return it
    // unchanged instead of producing a doubly-suffixed `*.mtime.mtime`.
    if (filePath.endsWith('.mtime')) {
        console.warn(`[zen-fs-gitee] mtimePathFor received a path that already ends with ".mtime" (${filePath}); ` +
            `returning it unchanged to avoid a nested sidecar. Pass the data file path instead.`);
        return filePath;
    }
    const lastSlash = filePath.lastIndexOf('/');
    const dir = lastSlash >= 0 ? filePath.slice(0, lastSlash + 1) : '';
    const fileName = lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
    const mtimeFileName = `${fileName}.mtime`;
    return `${dir}${mtimeFileName}`;
}
/**
 * Check whether a filename is a .mtime sidecar file.
 *
 * note.json.mtime → true
 * note.json       → false
 */
export function isMtimeSidecar(name) {
    return name.endsWith('.mtime') && name.length > 6;
}
/**
 * Reverse: given a sidecar path, return the data file path.
 *
 * /documents/note.json.mtime → /documents/note.json
 * /nodes/.keep.mtime         → /nodes/.keep
 * Returns null if the path is not a valid sidecar.
 */
export function sidecarToDataPath(sidecarPath) {
    const lastSlash = sidecarPath.lastIndexOf('/');
    const dir = lastSlash >= 0 ? sidecarPath.slice(0, lastSlash + 1) : '';
    const fileName = lastSlash >= 0 ? sidecarPath.slice(lastSlash + 1) : sidecarPath;
    if (!fileName.endsWith('.mtime'))
        return null;
    const dataFilename = fileName.slice(0, -6); // remove trailing '.mtime'
    if (dataFilename === '')
        return null; // e.g. '.mtime' has no filename
    return `${dir}${dataFilename}`;
}
/**
 * Byte-for-byte equality of two Uint8Arrays.
 * Used to detect content-identical writes so the data file (and its commit)
 * can be skipped while only the `.mtime` sidecar is updated.
 */
export function bytesEqual(a, b) {
    if (a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i])
            return false;
    }
    return true;
}
/**
 * Hash a blob SHA to a numeric value for use as mtimeMs proxy.
 * Different content → different SHA → different hash → detected as change.
 */
export function shaHash(sha) {
    let hash = 0;
    for (let i = 0; i < sha.length; i++) {
        hash = ((hash << 5) - hash + sha.charCodeAt(i)) | 0;
    }
    return Math.abs(hash);
}
// ---------------------------------------------------------------------------
// Dot-prefixed metadata sidecar helpers (.name.mtime / .name.version)
// ---------------------------------------------------------------------------
/**
 * Suffixes that mark a dotfile as a metadata sidecar eligible for auto-cleanup.
 */
export const DOT_META_SUFFIXES = ['.mtime', '.version'];
/**
 * Case 1 — single-dot metadata sidecar: name starts with '.' and contains one
 * of {@link DOT_META_SUFFIXES} (`.mtime` / `.version`), e.g. `.note.json.mtime`.
 * (`..note.json.mtime` also matches here, but is additionally covered by
 * {@link isDoubleDotFile} — see {@link isMetadataSidecarToDelete}.)
 */
export function isDotMetaSidecar(name) {
    if (!name.startsWith('.'))
        return false;
    return DOT_META_SUFFIXES.some((s) => name.includes(s));
}
/**
 * Case 2 — double-dot file: ANY name that starts with `..`, regardless of
 * whether it carries a `.version`/`.mtime` marker. These are deleted wholesale
 * (e.g. `..tmp`, `..note.json.mtime`).
 */
export function isDoubleDotFile(name) {
    return name.startsWith('..');
}
/**
 * Files that should be auto-deleted: EITHER deletion case above (OR, never
 * AND). A file matches if it is a single-dot `.version`/`.mtime` sidecar OR any
 * `..`-prefixed file. Used by `init()` / `createSnapshot()` cleanup.
 */
export function isMetadataSidecarToDelete(name) {
    return isDotMetaSidecar(name) || isDoubleDotFile(name);
}
/**
 * `<dir>/.keep.mtime` — the mtime sidecar of the backend-internal `.keep`
 * placeholder. `.keep` is hidden from readdir()/createSnapshot(), but its
 * sidecar is a real Git file; if it survives a directory delete, Git keeps the
 * directory alive and it reappears on the next pull.
 *
 * Path-based on purpose: tree entries are repo-relative paths (e.g.
 * `app_data/.keep.mtime`), not basenames.
 */
export function isKeepPlaceholderSidecar(nameOrPath) {
    const slash = nameOrPath.lastIndexOf('/');
    const base = slash >= 0 ? nameOrPath.slice(slash + 1) : nameOrPath;
    return base === '.keep.mtime';
}
/**
 * Basename of a repo-relative path (or of a bare filename).
 */
export function baseNameOf(pathOrName) {
    const slash = pathOrName.lastIndexOf('/');
    return slash >= 0 ? pathOrName.slice(slash + 1) : pathOrName;
}
/**
 * Reverse map for ANY metadata sidecar, regardless of location:
 * `documents/note.json.mtime`   → `documents/note.json`
 * `documents/.note.json.mtime`  → `documents/.note.json`
 * `.meta/backends/x.json.version` → `.meta/backends/x.json`
 * Returns null when the path is not a sidecar.
 */
export function sidecarDataPathAny(sidecarPath) {
    const slash = sidecarPath.lastIndexOf('/');
    const dir = slash >= 0 ? sidecarPath.slice(0, slash + 1) : '';
    const fileName = slash >= 0 ? sidecarPath.slice(slash + 1) : sidecarPath;
    for (const suffix of DOT_META_SUFFIXES) {
        if (!fileName.endsWith(suffix))
            continue;
        const dataFilename = fileName.slice(0, -suffix.length);
        if (dataFilename === '')
            return null; // e.g. `.mtime` has no filename
        return `${dir}${dataFilename}`;
    }
    return null;
}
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
export function shouldDeleteSidecar(sidecarPath, allDataPaths) {
    const base = baseNameOf(sidecarPath);
    if (base.startsWith('..'))
        return true;
    const dataPath = sidecarDataPathAny(sidecarPath);
    if (!dataPath)
        return false; // not a sidecar — this IS a data file
    const dataBase = baseNameOf(dataPath);
    // Nested sidecar (`x.json.mtime.mtime`, `x.json.version.version`) — never legit.
    if (dataBase.endsWith('.mtime.mtime') || dataBase.endsWith('.version.version'))
        return true;
    // `.version` files carry the content hash the sync engine relies on; they must
    // never be pruned on a heuristic (a momentarily missing data file would cost a
    // full re-read). Only `.mtime` sidecars follow the orphan rule below.
    // NOTE: `x.json.version.mtime` is the mtime of the `.version` file — a real
    // repo file — so it is kept whenever `x.json.version` exists.
    if (!base.endsWith('.mtime'))
        return false;
    return !allDataPaths.has(dataPath);
}
//# sourceMappingURL=utils.js.map