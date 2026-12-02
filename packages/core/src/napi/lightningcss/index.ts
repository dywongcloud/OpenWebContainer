/*
 * Node-API shim for lightningcss (lightningcss.linux-x64-gnu.node and its musl twin).
 *
 * lightningcss is a CSS parser, transformer and minifier written in Rust. @tailwindcss/node (the compiler behind every Tailwind CSS v4
 * loader) imports it at load time and calls `transform` once, in `optimize()`, when a production build asks for minified CSS: it lowers
 * nesting and media-query ranges for the browsers it lists and minifies.
 *
 * This shim answers `transform` and `transformStyleAttribute` with the CSS it was given, unchanged: nothing is minified, nothing is
 * lowered, no source map is produced. Tailwind's output is valid CSS as it is, and a browser that runs this container's preview reads
 * nested rules and `oklch()`; a build that must reach browsers older than Chrome 120, Safari 17.2 or Firefox 117 needs the native
 * add-on. A call that depends on what the native code does, a visitor, `bundle`, or `cssModules`, fails with a named error instead of
 * answering with CSS the caller did not ask for.
 */

interface BufferLike {
    from(data: ArrayBuffer | ArrayLike<number>, byteOffset?: number, length?: number): Uint8Array;
}

export interface LightningCssHost {
    Buffer: BufferLike;
}

interface TransformOptions {
    filename?: string;
    code: Uint8Array;
    visitor?: object;
    cssModules?: unknown;
    analyzeDependencies?: unknown;
}

interface TransformResult {
    code: Uint8Array;
    map: undefined;
    exports: undefined;
    references: undefined;
    dependencies: undefined;
    warnings: never[];
}

function unavailable(what: string): Error {
    const error = new Error(`ERR_OWC_LIGHTNINGCSS_NATIVE_UNAVAILABLE: lightningcss ${what} needs the native add-on, which cannot run in this container; its transform is served by a shim that returns the CSS unchanged`);
    (error as Error & { code: string }).code = 'ERR_OWC_LIGHTNINGCSS_NATIVE_UNAVAILABLE';
    return error;
}

export function createAddon(host: LightningCssHost): Record<string, (options: TransformOptions) => unknown> {
    function transform(options: TransformOptions): TransformResult {
        if (options === null || typeof options !== 'object' || !(options.code instanceof Uint8Array)) {
            throw new TypeError('lightningcss: options.code must be a Buffer');
        }
        if (options.visitor !== undefined && Object.keys(options.visitor).length > 0) throw unavailable('a visitor');
        if (options.cssModules) throw unavailable('cssModules');
        if (options.analyzeDependencies) throw unavailable('analyzeDependencies');
        const copy = new Uint8Array(options.code.length);
        copy.set(options.code);
        return {
            // a Node Buffer, as the native add-on returns: the caller reads it with .toString()
            code: host.Buffer.from(copy.buffer, 0, copy.length),
            map: undefined,
            exports: undefined,
            references: undefined,
            dependencies: undefined,
            warnings: []
        };
    }
    function bundle(): never {
        throw unavailable('bundle');
    }
    return {
        transform,
        transformStyleAttribute: transform,
        bundle,
        bundleAsync: async () => bundle()
    };
}
