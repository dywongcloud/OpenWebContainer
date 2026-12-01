/**
 * `next/font` for a build without native SWC. Next's SWC runs a transform on every module that
 * turns a font function call into the import of a stylesheet carrying the call as its query:
 *
 *     import { Inter } from 'next/font/google'
 *     const inter = Inter({ subsets: ['latin'] })
 *   ->
 *     import inter from 'next/font/google/target.css?{"path":"app/layout.tsx","import":"Inter",
 *                                                   "arguments":[{"subsets":["latin"]}],"variableName":"inter"}'
 *
 * Next's webpack config then sends that stylesheet through next-font-loader, which reads the query
 * (next-font-loader/index.js, `JSON.parse(this.resourceQuery.slice(1))`), fetches or reads the font,
 * and answers the module `{ className, style, variable }`. Without the transform the font function
 * is the proxy `next/font/google` exports, which throws on its first call: every page of a
 * create-next-app project, whose layout calls one, fails to render.
 *
 * This is the same transform as a Babel plugin, run by the shim next to the `next/babel` preset.
 * It keeps the transform's contract: a font function is called at the top of the module, its
 * result is bound by a variable declaration, and every argument is a literal, because the call is
 * evaluated by the loader at build time and not by the module at run time.
 */

/** A Babel AST node. The shim is bundled for a guest with no Babel types to import. */
type Node = { type: string; [key: string]: any };

interface BabelApi {
    types: {
        identifier(name: string): Node;
        stringLiteral(value: string): Node;
        importDeclaration(specifiers: Node[], source: Node): Node;
        importDefaultSpecifier(local: Node): Node;
        exportNamedDeclaration(declaration: Node | null, specifiers: Node[]): Node;
        exportSpecifier(local: Node, exported: Node): Node;
    };
}

interface ProgramPath {
    node: Node;
    scope: {
        crawl(): void;
        getBinding(name: string): { referencePaths: ReferencePath[] } | undefined;
    };
    hub: { buildError(node: Node, message: string, ErrorClass: ErrorConstructor): Error };
    traverse(visitor: Record<string, (path: IdentifierPath) => void>): void;
}

interface ReferencePath {
    findParent(test: (path: { node: Node }) => boolean): unknown;
}

interface IdentifierPath {
    node: Node;
    scope: { hasBinding(name: string, noGlobals?: boolean): boolean };
    isReferencedIdentifier(): boolean;
    buildCodeFrameError(message: string): Error;
}

export interface NextFontOptions {
    /** The modules whose exports are font functions: `next/font/google` and `next/font/local`. */
    loaders: string[];
    /** The module's path from the project root, which the loader names in its errors. */
    relativeFilePathFromRoot: string;
}

const NOT_ASSIGNED = 'Font loaders must be called and assigned to a const in the module scope';
const NAMESPACE_IMPORT = "Font loaders can't have namespace imports";
const NOT_LITERAL = 'Font loader values must be explicitly written literals.';

/** Whether the source names a font module at all, so a module with no font import skips the plugin. */
export function mentionsFontLoader(source: string, loaders: string[]): boolean {
    for (const loader of loaders) if (source.indexOf(loader) >= 0) return true;
    return false;
}

/** The loaders Next lists in the `fontLoaders` option of a transform, or none. */
export function fontLoadersOf(option: unknown): { loaders: string[]; relativeFilePathFromRoot: string | undefined } {
    if (option === null || typeof option !== 'object') return { loaders: [], relativeFilePathFromRoot: undefined };
    const record = option as { fontLoaders?: unknown; relativeFilePathFromRoot?: unknown };
    const loaders = Array.isArray(record.fontLoaders)
        ? record.fontLoaders.filter((name): name is string => typeof name === 'string')
        : [];
    return {
        loaders,
        relativeFilePathFromRoot: typeof record.relativeFilePathFromRoot === 'string' ? record.relativeFilePathFromRoot : undefined
    };
}

/** A wrapper that has no run-time meaning: the literal under it is the value. */
function unwrapped(node: Node): Node {
    let current = node;
    while (
        current.type === 'ParenthesizedExpression' || current.type === 'TSAsExpression'
        || current.type === 'TSSatisfiesExpression' || current.type === 'TSNonNullExpression'
        || current.type === 'TSTypeAssertion'
    ) current = current.expression;
    return current;
}

/** Reads an expression that is written out as a literal, or throws `NOT_LITERAL` naming the node. */
function literalOf(node: Node, fail: (node: Node, message: string) => Error): unknown {
    const value = unwrapped(node);
    switch (value.type) {
        case 'StringLiteral':
        case 'NumericLiteral':
        case 'BooleanLiteral':
            return value.value;
        case 'NullLiteral':
            return null;
        case 'TemplateLiteral':
            if (value.expressions.length === 0 && value.quasis.length === 1) return value.quasis[0].value.cooked;
            throw fail(value, NOT_LITERAL);
        case 'UnaryExpression': {
            const operand = unwrapped(value.argument);
            if (value.operator === '-' && operand.type === 'NumericLiteral') return -operand.value;
            if (value.operator === '+' && operand.type === 'NumericLiteral') return operand.value;
            throw fail(value, NOT_LITERAL);
        }
        case 'ArrayExpression':
            return value.elements.map((element: Node | null) => {
                if (element === null || element.type === 'SpreadElement') throw fail(value, NOT_LITERAL);
                return literalOf(element, fail);
            });
        case 'ObjectExpression': {
            const out: Record<string, unknown> = {};
            for (const property of value.properties as Node[]) {
                if (property.type !== 'ObjectProperty' || property.computed === true) throw fail(property, NOT_LITERAL);
                const key = property.key.type === 'Identifier' ? property.key.name
                    : property.key.type === 'StringLiteral' || property.key.type === 'NumericLiteral' ? String(property.key.value)
                    : undefined;
                if (key === undefined) throw fail(property, NOT_LITERAL);
                out[key] = literalOf(property.value, fail);
            }
            return out;
        }
        default:
            throw fail(value, NOT_LITERAL);
    }
}

/** The Babel plugin that rewrites the font calls of one module. */
export function createNextFontPlugin(options: NextFontOptions): (api: BabelApi) => { name: string; visitor: Record<string, (path: ProgramPath) => void> } {
    return function nextFont(api) {
        const t = api.types;
        return {
            name: 'owc-next-font',
            visitor: {
                Program(program) {
                    const body = program.node.body as Node[];
                    const fonts = new Map<string, { loader: string; imported: string }>();
                    for (const statement of body) {
                        if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') continue;
                        const loader = statement.source.value as string;
                        if (options.loaders.indexOf(loader) < 0) continue;
                        for (const specifier of statement.specifiers as Node[]) {
                            if (specifier.type === 'ImportSpecifier' && specifier.importKind !== 'type') {
                                const imported = specifier.imported.type === 'StringLiteral' ? specifier.imported.value : specifier.imported.name;
                                fonts.set(specifier.local.name, { loader, imported });
                            } else if (specifier.type === 'ImportDefaultSpecifier') {
                                // next/font/local's default export: the loader reads an empty name as the default
                                fonts.set(specifier.local.name, { loader, imported: '' });
                            } else if (specifier.type === 'ImportNamespaceSpecifier') {
                                throw program.hub.buildError(specifier, NAMESPACE_IMPORT, SyntaxError);
                            }
                        }
                    }
                    if (fonts.size === 0) return;
                    const fail = (node: Node, message: string): Error => program.hub.buildError(node, message, SyntaxError);
                    const rewritten: Node[] = [];
                    // SWC puts the stylesheet imports ahead of the module's own, so the font CSS comes before the user's
                    const fontImports: Array<{ node: Node; name: string }> = [];
                    for (const statement of body) {
                        if (statement.type === 'ImportDeclaration' && options.loaders.indexOf(statement.source.value) >= 0) {
                            // the font bindings go; a namespace import of the module, if any, stays
                            const remaining = (statement.specifiers as Node[]).filter((specifier) => !fonts.has(specifier.local.name));
                            if (remaining.length === 0 && statement.specifiers.length > 0) continue;
                            statement.specifiers = remaining;
                            rewritten.push(statement);
                            continue;
                        }
                        const exported = statement.type === 'ExportNamedDeclaration'
                            && statement.declaration !== null && statement.declaration !== undefined
                            && statement.declaration.type === 'VariableDeclaration';
                        const declaration: Node | undefined = statement.type === 'VariableDeclaration' ? statement
                            : exported ? statement.declaration : undefined;
                        if (declaration === undefined) { rewritten.push(statement); continue; }
                        const kept: Node[] = [];
                        const imports: Node[] = [];
                        const names: string[] = [];
                        for (const declarator of declaration.declarations as Node[]) {
                            const call = declarator.init === null || declarator.init === undefined ? undefined : unwrapped(declarator.init);
                            const font = call !== undefined && call.type === 'CallExpression' && call.callee.type === 'Identifier'
                                ? fonts.get(call.callee.name) : undefined;
                            if (call === undefined || font === undefined) { kept.push(declarator); continue; }
                            if (declarator.id.type !== 'Identifier') throw fail(declarator, NOT_ASSIGNED);
                            const variableName = declarator.id.name as string;
                            const args = (call.arguments as Node[]).map((argument) => {
                                if (argument.type === 'SpreadElement') throw fail(argument, NOT_LITERAL);
                                return literalOf(argument, fail);
                            });
                            const query = JSON.stringify({ path: options.relativeFilePathFromRoot, import: font.imported, arguments: args, variableName });
                            const declaration = t.importDeclaration(
                                [t.importDefaultSpecifier(t.identifier(variableName))],
                                t.stringLiteral(font.loader + '/target.css?' + query)
                            );
                            imports.push(declaration);
                            fontImports.push({ node: declaration, name: variableName });
                            names.push(variableName);
                        }
                        if (imports.length === 0) { rewritten.push(statement); continue; }
                        if (kept.length > 0) {
                            declaration.declarations = kept;
                            rewritten.push(statement);
                        }
                        if (exported) rewritten.push(t.exportNamedDeclaration(null, names.map((name) => t.exportSpecifier(t.identifier(name), t.identifier(name)))));
                    }
                    program.node.body = [...fontImports.map((entry) => entry.node), ...rewritten];
                    program.scope.crawl();
                    // a font function the transform did not rewrite is a use it does not support: a call anywhere
                    // but a module-scope declaration, an alias, an array element, a spread
                    program.traverse({
                        Identifier(identifier) {
                            const name = identifier.node.name as string;
                            if (fonts.has(name) && identifier.isReferencedIdentifier() && !identifier.scope.hasBinding(name, true)) {
                                throw identifier.buildCodeFrameError(NOT_ASSIGNED);
                            }
                        }
                    });
                    // A font nothing reads as a value still has its stylesheet imported, as with SWC: the import is
                    // then a bare one, which the TypeScript pass cannot take for an unused binding and drop.
                    for (const entry of fontImports) {
                        const binding = program.scope.getBinding(entry.name);
                        const read = binding !== undefined && binding.referencePaths.some((path) => !path.findParent((parent) => parent.node.type === 'TSTypeQuery'));
                        if (!read) entry.node.specifiers = [];
                    }
                }
            }
        };
    };
}
