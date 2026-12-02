/**
 * Result of stat-ing a path in the virtual file system
 */
export interface PathStat {
    /**
     * A character device under `/dev` reports `file`, the only other kind this interface names, and
     * is told apart by its `mode`: it carries `S_IFCHR`, the way a host's `/dev/null` carries it.
     */
    type: 'file' | 'dir';
    size: number;
    mtimeMs: number;
    /**
     * The permission bits, which a guest's `fs.statSync` reports as `mode` and every search for an
     * executable (`isexe`, and `which` behind it) reads. A file system with no modes of its own
     * leaves it out, and the guest falls back to `0o644` for a file and `0o755` for a directory.
     */
    mode?: number;
}

/**
 * export interface for file system operations
 */
export interface IFileSystem {
    writeFile(path: string, content: string): void;
    writeBuffer(path: string, buffer: Buffer): void;
    readFile(path: string): string | undefined;
    readBuffer(path: string): Buffer | undefined;
    deleteFile(path: string, recursive?: boolean): void;
    listFiles(basePath?: string): string[];
    resolvePath(path: string, basePath?: string): string;
    fileExists(path: string): boolean;
    resolveModulePath(specifier: string, basePath?: string): string;
    createDirectory(path: string, mode?: number): void;
    deleteDirectory(path: string): void;
    listDirectory(path: string): string[];
    isDirectory(path: string): boolean;
    normalizePath(path: string): string;
    statPath(path: string): PathStat | undefined;
    readdirNames(path: string): string[] | undefined;
    readBytes(path: string): Uint8Array | undefined;
    writeBytes(path: string, data: Uint8Array, mode?: number): void;
    /**
     * Applies a mode to a name that already exists, the way chmod(2) does. A shell chmod
     * that only wrote the command module's side table left the exec bit invisible to every
     * reader of the file system's own stat (git's statPath among them). An implementation
     * with no modes of its own leaves this out and the side table alone stands.
     */
    chmodPath?(path: string, mode: number): void;
    /**
     * Adds bytes to the end of a file, which is what `fs.appendFileSync` asks for. `writeBytes`
     * rewrites the whole file, so an append built on it costs the file's whole size every call and
     * a log that grows by appends never finishes; a file system that appends writes only the bytes
     * it was given. One without a way to do it leaves this out, and the caller writes the file
     * whole.
     */
    appendBytes?(path: string, data: Uint8Array, mode?: number): void;
    /**
     * How many times the files this file system holds have been changed through its own methods (a write, a removal, a rename, a
     * mode, a time, a link), by anyone who can reach them. A reader that keeps something it read can keep it for as long as this
     * number stays what it was; one that sees the number move asks again. An implementation that does not count leaves this out
     * and is always asked.
     */
    readonly changeCount?: number;
    /** Records a symlink the guest created, so module resolution can follow it. */
    setSymlink?(target: string, linkPath: string): void;
    /** The path a symlinked prefix resolves to, or the path itself when no link covers it. */
    realPath?(path: string): string;
    removePath(path: string, recursive?: boolean): void;
    renamePath(from: string, to: string): void;
    /**
     * Moves a path's modification time, which is what `touch` and `tar -x` need. A file system
     * without timestamps leaves it out and keeps the time the write left behind.
     */
    utimes?(path: string, mtimeMs: number): void;
}
