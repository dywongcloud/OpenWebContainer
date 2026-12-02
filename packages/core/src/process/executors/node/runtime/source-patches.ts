/**
 * Exact-text changes to a few files of Next.js itself, made as the guest compiles them. A patch names a file by the
 * tail of its path, the text the file holds there, and the text that goes in its place; it applies only when that text
 * occurs exactly once, so another version of the package, or a file that was already changed, is left as it is.
 *
 * They exist because `next dev` does work at startup that an app in this container cannot use, and the guest engine
 * runs JavaScript far slower than a host.
 *
 *  - The MCP server is a protocol SDK with a schema library, built so an agent can talk to the dev server; nothing in a
 *    browser preview can reach it. It is off unless the app turns it on (`experimental.mcpServer: true`), and its
 *    middleware module is required when it is first used instead of when the hot reloader is loaded.
 */
interface SourcePatch {
    /** The file, by the tail of its path. */
    file: RegExp;
    /** The text it holds before the change; the patch applies only when this occurs exactly once. */
    from: string;
    to: string;
}

const PATCHES: readonly SourcePatch[] = [
    {
        file: /[\\/]next[\\/]dist[\\/]server[\\/]config-shared\.js$/,
        from: 'mcpServer: true,',
        to: 'mcpServer: false,'
    },
    {
        file: /[\\/]next[\\/]dist[\\/]server[\\/]dev[\\/]hot-reloader-webpack\.js$/,
        from: 'const _getmcpmiddleware = require("../mcp/get-mcp-middleware");',
        to: 'const _getmcpmiddleware = { get getMcpMiddleware () { return require("../mcp/get-mcp-middleware").getMcpMiddleware; } };'
    }
];

/** The source of `file` with every patch that names it and finds its text exactly once applied. */
export function patchSource(file: string, source: string): string {
    let patched = source;
    for (const patch of PATCHES) {
        if (!patch.file.test(file)) continue;
        const at = patched.indexOf(patch.from);
        if (at < 0 || patched.indexOf(patch.from, at + patch.from.length) >= 0) continue;
        patched = patched.slice(0, at) + patch.to + patched.slice(at + patch.from.length);
    }
    return patched;
}
