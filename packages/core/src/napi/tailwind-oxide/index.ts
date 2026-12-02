/*
 * Node-API shim for @tailwindcss/oxide (tailwindcss-oxide.linux-x64-gnu.node and its musl twin).
 *
 * The add-on's one export Tailwind CSS v4 uses is the Scanner class; see scanner.ts for what it finds and how it differs from the Rust
 * parser's reading. Tailwind's compiler and its bundler loaders (@tailwindcss/postcss, @tailwindcss/turbopack, ...) are plain
 * JavaScript and run in the guest unchanged: with this shim and the lightningcss one, `@import "tailwindcss"` in a stylesheet is compiled
 * by the project's own tailwindcss package.
 */
import { Scanner as BaseScanner, ScannerFs, SourceEntry } from './scanner';

export interface TailwindOxideHost {
    fs: ScannerFs;
}

/** The exports of the add-on: `new Scanner({ sources })`. */
export function createAddon(host: TailwindOxideHost): { Scanner: new (options?: { sources?: SourceEntry[] }) => BaseScanner } {
    class Scanner extends BaseScanner {
        constructor(options?: { sources?: SourceEntry[] }) {
            super(host.fs, options);
        }
    }
    return { Scanner };
}
