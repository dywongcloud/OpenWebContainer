/**
 * The Scanner of @tailwindcss/oxide in JavaScript.
 *
 * Tailwind CSS v4 builds its CSS from the class names it finds in a project's files. The finding is done by oxide, a Rust add-on
 * (crates/oxide: a file walker that honours .gitignore, and a parser that reads class names out of any text). Everything else in
 * Tailwind -- the compiler, the design system, the loaders -- is JavaScript, so the one native part this container has to stand in for
 * is this class: `new Scanner({ sources })`, `scan()`, `scanFiles()`, `getCandidatesWithPositions()` and the getters `files`,
 * `scannedFiles`, `globs` and `normalizedSources`.
 *
 * What is the same as oxide's:
 *  - a source `{ base, pattern: '**\/*' }` is "detect sources": every text file under `base` except what a .gitignore, a hidden or generated
 *    directory (node_modules, .next, dist, ...) or a binary, media or lock file excludes; any other pattern is a glob relative to `base`;
 *    a negated source removes the files it matches.
 *  - a candidate is a word that may be a class name. Tailwind builds CSS for the candidates it recognizes and ignores the rest.
 *
 * What is not: oxide's parser knows the grammar of the files it reads (a class in a string, a template literal, a Vue attribute) and
 * reports far fewer words. This one reports every word, and the words inside a `[...]` group whole, so it never reports fewer than oxide
 * does for the same text -- measured against the native add-on on a stock create-next-app project (every utility oxide found is found) --
 * and reports more: a prose word such as `inline` or `container` in a README becomes the utility of that name. Extra candidates add rules
 * for class names nothing uses; they cost bytes, never a wrong style. A missed candidate would lose a style, which is why the extractor
 * errs towards more.
 */

/** The file operations the scanner needs; the host's NapiFileSystem has them. Paths are absolute. */
export interface ScannerFs {
    read(path: string): Uint8Array | undefined;
    readdir(path: string): string[] | undefined;
    stat(path: string): 'file' | 'dir' | undefined;
}

export interface SourceEntry {
    base: string;
    pattern: string;
    negated: boolean;
}

export interface GlobEntry {
    base: string;
    pattern: string;
}

export interface ChangedContent {
    file?: string;
    content?: string;
    extension: string;
}

export interface CandidateWithPosition {
    candidate: string;
    position: number;
}

/** Directories no source detection descends into, wherever they are. */
const IGNORED_DIRECTORIES = new Set([
    'node_modules', '.git', '.hg', '.svn', '.next', '.nuxt', '.turbo', '.svelte-kit', '.cache', '.vercel', '.output',
    'dist', 'build', 'out', 'coverage', 'target', '__pycache__'
]);

/** Files whose extension marks them as not text a class name is written in. CSS and SVG are not here: oxide reads them. */
const IGNORED_EXTENSIONS = new Set([
    'scss', 'sass', 'less', 'styl', 'lock', 'log', 'map', 'node', 'wasm', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'bmp',
    'tiff', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp3', 'mp4', 'm4a', 'webm', 'mov', 'ogg', 'wav', 'zip', 'gz', 'tgz', 'br', 'tar',
    '7z', 'pdf', 'sqlite', 'sqlite3', 'db', 'so', 'dylib', 'exe', 'bin', 'tsbuildinfo'
]);

const IGNORED_FILES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'next-env.d.ts']);

/** A word longer than this is a blob (a data URL, a minified line), not a class name. */
const MAX_CANDIDATE = 300;
/** Past this many characters a file is minified output or data: its words are reported, its brackets are not walked. */
const MAX_BRACKET_SCAN = 300000;
/** The longest `[...]` group the bracket pass follows. */
const MAX_BRACKET_GROUP = 160;

function isSeparator(char: string): boolean {
    return char === ' ' || char === '\n' || char === '\t' || char === '\r' || char === '"' || char === "'" || char === '`' || char === '<' || char === '>';
}

function addWord(word: string, add: (word: string) => void): void {
    if (word.length === 0 || word.length > MAX_CANDIDATE) return;
    // a URL is not a class name, and `[https://...]` would be taken for an arbitrary property
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(word) || /^\[[A-Za-z-]+:\/\//.test(word)) return;
    add(word);
}

/**
 * Reports the words of `text` that may be class names: each run of characters that no whitespace, quote, backtick or angle bracket
 * ends; with its code punctuation split off where it has some (`className={cn("a", b)}` has `cn`, `a` and `b` in it); and each word that
 * holds a closed `[...]` group, quotes and parentheses inside it kept (`bg-[url('/a.png')]`, `w-[calc(100%-1rem)]`).
 */
export function extractCandidates(text: string, add: (word: string) => void): void {
    const words = /[^\s"'`<>]+/g;
    let match: RegExpExecArray | null;
    while ((match = words.exec(text)) !== null) {
        const word = match[0];
        addWord(word, add);
        if (/[(){},;=\\]/.test(word)) {
            for (const piece of word.split(/[(){},;=\\]+/)) if (piece !== '' && piece !== word) addWord(piece, add);
        }
        const trimmed = word.replace(/[:;,.)}\\]+$/, '');
        if (trimmed !== '' && trimmed !== word) addWord(trimmed, add);
    }
    if (text.length > MAX_BRACKET_SCAN || text.indexOf('[') < 0) return;
    const length = text.length;
    let from = 0;
    while (from < length) {
        const open = text.indexOf('[', from);
        if (open < 0) break;
        let start = open;
        while (start > 0 && !isSeparator(text[start - 1])) start--;
        let depth = 0;
        let end = open;
        let closed = false;
        for (; end < length && end - open < MAX_BRACKET_GROUP; end++) {
            const char = text[end];
            if (char === '[') {
                depth++;
            } else if (char === ']') {
                depth--;
                if (depth === 0) {
                    end++;
                    closed = true;
                    break;
                }
            } else if (char === ' ' || char === '\n' || char === '\t' || char === '\r') {
                // a class name has no white space; `>` is allowed inside the group, it is the child combinator of [&>*]:p-2
                break;
            }
        }
        if (!closed) {
            from = open + 1;
            continue;
        }
        while (end < length && !isSeparator(text[end])) end++;
        const word = text.slice(start, end);
        addWord(word, add);
        const trimmed = word.replace(/[:;,.)}\\]+$/, '');
        if (trimmed !== '' && trimmed !== word) addWord(trimmed, add);
        from = end;
    }
}

/** A glob as a regular expression over a `/`-separated path: `*`, `**`, `?`, `[...]` and `{a,b}`. */
export function globToRegExp(glob: string): RegExp {
    let out = '';
    for (let i = 0; i < glob.length; i++) {
        const char = glob[i];
        if (char === '*') {
            if (glob[i + 1] === '*') {
                i++;
                if (glob[i + 1] === '/') {
                    i++;
                    out += '(?:.*/)?';
                } else {
                    out += '.*';
                }
            } else {
                out += '[^/]*';
            }
        } else if (char === '?') {
            out += '[^/]';
        } else if (char === '{') {
            const close = glob.indexOf('}', i);
            if (close < 0) {
                out += '\\{';
                continue;
            }
            out += '(?:' + glob.slice(i + 1, close).split(',').map((part) => globToRegExp(part).source.slice(1, -1)).join('|') + ')';
            i = close;
        } else if (char === '[') {
            const close = glob.indexOf(']', i);
            if (close < 0) {
                out += '\\[';
                continue;
            }
            out += glob.slice(i, close + 1);
            i = close;
        } else if ('\\^$+.()|/'.indexOf(char) >= 0) {
            out += '\\' + char;
        } else {
            out += char;
        }
    }
    return new RegExp('^' + out + '$');
}

interface IgnoreRule {
    pattern: RegExp;
    directoriesOnly: boolean;
    anchored: boolean;
}

/** The lines of a .gitignore (without negations) as rules over a path relative to the directory the file is in. */
function ignoreRules(text: string): IgnoreRule[] {
    const rules: IgnoreRule[] = [];
    for (const raw of text.split('\n')) {
        let line = raw.replace(/\r$/, '').trim();
        if (line === '' || line[0] === '#' || line[0] === '!') continue;
        const directoriesOnly = line.endsWith('/');
        if (directoriesOnly) line = line.slice(0, -1);
        const anchored = line.startsWith('/') || line.slice(0, -1).indexOf('/') >= 0;
        if (line.startsWith('/')) line = line.slice(1);
        rules.push({ pattern: globToRegExp(line), directoriesOnly, anchored });
    }
    return rules;
}

function ignored(rules: IgnoreRule[], relative: string, isDirectory: boolean): boolean {
    for (const rule of rules) {
        if (rule.directoriesOnly && !isDirectory) continue;
        if (rule.anchored) {
            if (rule.pattern.test(relative)) return true;
        } else {
            for (const part of relative.split('/')) if (rule.pattern.test(part)) return true;
        }
    }
    return false;
}

interface IgnoreLevel {
    rules: IgnoreRule[];
    /** The directory the .gitignore is in, relative to the source's base ('' for the base). */
    directory: string;
}

function join(directory: string, name: string): string {
    return directory.endsWith('/') ? directory + name : directory + '/' + name;
}

export class Scanner {
    private readonly sources: SourceEntry[];
    private matched = new Set<string>();
    private readonly globEntries: GlobEntry[];
    private readonly words = new Map<string, string[]>();

    constructor(private readonly fs: ScannerFs, options?: { sources?: SourceEntry[] }) {
        this.sources = ((options && options.sources) || []).map((source) => ({
            base: source.base.length > 1 && source.base.endsWith('/') ? source.base.slice(0, -1) : source.base,
            pattern: source.pattern,
            negated: Boolean(source.negated)
        }));
        this.globEntries = this.sources.filter((source) => !source.negated).map((source) => ({ base: source.base, pattern: source.pattern }));
    }

    private text(file: string): string | undefined {
        const bytes = this.fs.read(file);
        return bytes === undefined ? undefined : new TextDecoder('utf-8').decode(bytes);
    }

    private walk(source: SourceEntry, into: Set<string>): void {
        const detect = source.pattern === '**/*' || source.pattern === '**';
        const glob = detect ? null : globToRegExp(source.pattern);
        const visit = (directory: string, relative: string, levels: IgnoreLevel[]): void => {
            const names = this.fs.readdir(directory);
            if (names === undefined) return;
            let here = levels;
            if (detect) {
                const gitignore = this.fs.read(join(directory, '.gitignore'));
                if (gitignore !== undefined) {
                    here = levels.concat([{ rules: ignoreRules(new TextDecoder('utf-8').decode(gitignore)), directory: relative }]);
                }
            }
            for (const name of names) {
                if (detect && (name[0] === '.' || IGNORED_DIRECTORIES.has(name))) continue;
                const entryRelative = relative === '' ? name : relative + '/' + name;
                const entry = join(directory, name);
                const kind = this.fs.stat(entry);
                if (kind === undefined) continue;
                if (detect) {
                    let skip = false;
                    for (const level of here) {
                        const local = level.directory === '' ? entryRelative : entryRelative.slice(level.directory.length + 1);
                        if (ignored(level.rules, local, kind === 'dir')) {
                            skip = true;
                            break;
                        }
                    }
                    if (skip) continue;
                }
                if (kind === 'dir') {
                    visit(entry, entryRelative, here);
                    continue;
                }
                if (detect) {
                    if (IGNORED_FILES.has(name)) continue;
                    const dot = name.lastIndexOf('.');
                    if (dot >= 0 && IGNORED_EXTENSIONS.has(name.slice(dot + 1).toLowerCase())) continue;
                    into.add(entry);
                } else if (glob !== null && glob.test(entryRelative)) {
                    into.add(entry);
                }
            }
        };
        visit(source.base, '', []);
    }

    private files_(): Set<string> {
        const files = new Set<string>();
        for (const source of this.sources) if (!source.negated) this.walk(source, files);
        for (const source of this.sources) {
            if (!source.negated) continue;
            const removed = new Set<string>();
            this.walk(source, removed);
            for (const file of removed) files.delete(file);
        }
        return files;
    }

    scan(): string[] {
        const candidates = new Set<string>();
        this.matched = this.files_();
        for (const file of this.matched) {
            const text = this.text(file);
            if (text === undefined) continue;
            const found = new Set<string>();
            extractCandidates(text, (word) => found.add(word));
            this.words.set(file, [...found]);
            for (const word of found) candidates.add(word);
        }
        return [...candidates];
    }

    scanFiles(input: ChangedContent[]): string[] {
        const found = new Set<string>();
        for (const item of input || []) {
            let text = item.content;
            if (text === undefined && item.file !== undefined) text = this.text(item.file);
            if (typeof text === 'string') extractCandidates(text, (word) => found.add(word));
        }
        return [...found];
    }

    getCandidatesWithPositions(input: ChangedContent): CandidateWithPosition[] {
        let text = input.content;
        if (text === undefined && input.file !== undefined) text = this.text(input.file);
        const out: CandidateWithPosition[] = [];
        const seen = new Set<string>();
        const words = /[^<>"'`\s]+/g;
        let match: RegExpExecArray | null;
        while ((match = words.exec(text || '')) !== null) {
            const key = match[0] + '@' + match.index;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ candidate: match[0], position: match.index });
        }
        return out;
    }

    get files(): string[] {
        return [...this.matched];
    }

    get scannedFiles(): string[] {
        return [...this.matched];
    }

    get globs(): GlobEntry[] {
        return this.globEntries.map((entry) => ({ base: entry.base, pattern: entry.pattern }));
    }

    get normalizedSources(): GlobEntry[] {
        return this.sources.map((source) => ({ base: source.base, pattern: source.negated ? '!' + source.pattern : source.pattern }));
    }
}
