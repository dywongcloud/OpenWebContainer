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
 *
 * And one for a reason of behavior, not speed: the container runs Next 16 on webpack (see defaultNextBundler), and a scaffold's
 * Tailwind CSS is wired for Turbopack only -- `turbopack.rules` names `@tailwindcss/turbopack` as the loader of every `*.css` file, and
 * there is no PostCSS configuration -- so on webpack the stylesheet was served as written, `@import "tailwindcss"` and all, and the page
 * had none of its utilities. Next ignores `turbopack.rules` on webpack, as it should in a real project, where choosing webpack means
 * configuring webpack. Here webpack was not chosen, so the rules that name a loader are also run as webpack rules (see TURBOPACK_RULES).
 */
interface SourcePatch {
    /** The file, by the tail of its path. */
    file: RegExp;
    /** The text it holds before the change; the patch applies only when this occurs exactly once. */
    from: string;
    to: string;
}

/**
 * Run after Next has decided whether the app configures CSS itself (a webpack rule that matches CSS turns Next's own CSS support off,
 * so these rules must come after that decision) and before it injects React Refresh. For each key of `turbopack.rules` the rule items
 * that name loaders, have no `condition`, and produce CSS (`as` absent or `*.css`) are added as webpack rules that run first
 * (`enforce: 'pre'`): the loader sees the stylesheet as written, and what it returns goes on through Next's CSS loaders. A key is a glob
 * matched against the file name (no `/` in it) or the path from the project directory. Items whose output is not CSS (`as: '*.js'`),
 * with a `condition`, or without loaders are left to Turbopack.
 */
const TURBOPACK_RULES = String.raw`;(function (rules) {
        if (!rules || typeof rules !== 'object') return;
        var out = webpackConfig.module && webpackConfig.module.rules;
        if (!Array.isArray(out)) return;
        var posix = function (p) { return String(p).replace(/\\/g, '/'); };
        var root = posix(dir).replace(/\/$/, '') + '/';
        var toRegExp = function (glob) {
            var source = '';
            for (var i = 0; i < glob.length; i++) {
                var c = glob[i];
                if (c === '*') {
                    if (glob[i + 1] === '*') {
                        i++;
                        if (glob[i + 1] === '/') { i++; source += '(?:.*/)?'; } else source += '.*';
                    } else source += '[^/]*';
                } else if (c === '?') source += '[^/]';
                else if (c === '{' && glob.indexOf('}', i) > 0) {
                    var close = glob.indexOf('}', i);
                    source += '(?:' + glob.slice(i + 1, close).split(',').map(function (part) { return toRegExp(part).source.slice(1, -1); }).join('|') + ')';
                    i = close;
                } else if ('\\^$+.()|[]{}/'.indexOf(c) >= 0) source += '\\' + c;
                else source += c;
            }
            return new RegExp('^' + source + '$');
        };
        Object.keys(rules).forEach(function (key) {
            var hasPath = key.indexOf('/') >= 0;
            var pattern = toRegExp(hasPath ? key.replace(/^\.\//, '') : key);
            [].concat(rules[key]).forEach(function (item) {
                if (!item || typeof item !== 'object' || !Array.isArray(item.loaders) || item.loaders.length === 0 || item.condition) return;
                if (item.as !== undefined && !/\.css$/.test(String(item.as))) return;
                out.push({
                    enforce: 'pre',
                    test: function (resource) {
                        var file = posix(resource);
                        var relative = file.indexOf(root) === 0 ? file.slice(root.length) : file;
                        return pattern.test(hasPath ? relative : relative.slice(relative.lastIndexOf('/') + 1));
                    },
                    use: item.loaders.map(function (loader) { return typeof loader === 'string' ? { loader: loader } : { loader: loader.loader, options: loader.options }; })
                });
            });
        });
    })(config.turbopack && config.turbopack.rules);
    // Inject missing React Refresh loaders so that development mode is fast:`;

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
    },
    {
        file: /[\\/]next[\\/]dist[\\/]build[\\/]webpack-config\.js$/,
        from: '// Inject missing React Refresh loaders so that development mode is fast:',
        to: TURBOPACK_RULES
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
