/**
 * What a reload types again to bring a server back, and which files the container's copy keeps.
 *
 * The playground remembers a server by the line that was typed when its port appeared. Typed again as written, a line that did more than start
 * the server does that work again: `npx create-next-app@latest my-app --yes && cd my-app && npm run dev` scaffolds into a `my-app` the restore has
 * just filled, `create-next-app` stops at "The directory my-app contains files that could conflict", the `&&` chain ends there and no server comes
 * back. Only the last command of a chain starts the server; the commands before it that say where and with what it runs (`cd`, `export`, a plain
 * `NAME=value`) are kept and the rest is dropped.
 *
 * What an install or a build wrote is not copied (`isBulk`). The copy is text, and a package is not only text: `next` has a 100 MB native
 * add-on, TypeScript a 9 MB script, and nearly every framework a font, an image or a WebAssembly module. A file over the size limit was left out and
 * a binary file came back with its bytes replaced, in a package npm believes is installed, so `next dev` after a reload downloaded the add-on
 * again and died in the 30 s budget of the tar extraction (measured in Chrome). The restored project has no `node_modules`; the restart line
 * installs first (`withInstall`).
 */

/** A command that changes where or with what the next command runs, so the command after it needs it. */
const SETUP = /^(?:cd|pushd|popd|export|unset|set|source|\.|umask|alias)(?:\s|$)|^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s*)+$/;

/**
 * The commands of a line, split at `&&` and `;` outside quotes and brackets. Null where the line is not a plain chain: an `||` (the command
 * after it is a fallback, not the server), a single `&` (a command left running in the background), or an unbalanced quote or bracket.
 */
function chain(line: string): string[] | null {
	const parts: string[] = [];
	let current = "";
	let quote = "";
	let depth = 0;
	for (let index = 0; index < line.length; index++) {
		const char = line[index];
		const next = line[index + 1];
		if (quote) {
			current += char;
			if (char === "\\" && quote === '"' && next !== undefined) {
				current += next;
				index++;
			} else if (char === quote) {
				quote = "";
			}
			continue;
		}
		if (char === "\\" && next !== undefined) {
			current += char + next;
			index++;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			current += char;
			continue;
		}
		if (char === "(" || char === "{") depth++;
		if (char === ")" || char === "}") depth--;
		if (depth === 0) {
			if (char === "&" && next === "&") {
				parts.push(current);
				current = "";
				index++;
				continue;
			}
			if (char === ";") {
				parts.push(current);
				current = "";
				continue;
			}
			if ((char === "|" && next === "|") || (char === "&" && next !== "&" && line[index - 1] !== "&" && line[index - 1] !== ">" && next !== ">")) return null;
		}
		current += char;
	}
	if (quote || depth !== 0) return null;
	parts.push(current);
	return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

/** The line to type again after a reload for a server that was started by `line`. */
export function restartLine(line: string): string {
	const trimmed = line.trim();
	const parts = chain(trimmed);
	if (!parts || parts.length < 2) return trimmed;
	const last = parts[parts.length - 1];
	if (SETUP.test(last)) return trimmed;
	return [...parts.slice(0, -1).filter((part) => SETUP.test(part)), last].join(" && ");
}

/**
 * Files an install or a build wrote and can write again. They are not copied: see the top of this file. A person's own files are, and a path
 * that only looks like one (`node_modules.txt`) is.
 */
export function isBulk(path: string): boolean {
	return path.startsWith("/.npm/") || path.includes("/node_modules/") || path.includes("/.next/") || path.includes("/.cache/");
}

/**
 * The directory the commands of `line` run in, from the directory the shell starts in (`/`): each `cd` of the line applied in turn. Null when a
 * `cd` is not a plain path (a variable, a tilde, `-`, a glob, quotes) or the line is not a plain chain.
 */
export function restartDirectory(line: string): string | null {
	const parts = chain(line.trim());
	if (!parts) return null;
	let directory = "/";
	for (const part of parts) {
		const match = /^cd\s+([^\s$~*?"'`\\;&|<>()-][^\s$~*?"'`\\;&|<>()]*)$/.exec(part);
		if (!match) {
			if (/^cd(?:\s|$)/.test(part)) return null;
			continue;
		}
		const names: string[] = match[1].startsWith("/") ? [] : directory.split("/").filter(Boolean);
		for (const name of match[1].split("/")) {
			if (name === "" || name === ".") continue;
			if (name === "..") names.pop();
			else names.push(name);
		}
		directory = "/" + names.join("/");
	}
	return directory;
}

/** Whether the last command of `line` is one that needs the project's packages: `npm run dev`, `npm start`, `npx next dev`, `yarn dev`, `next build`. */
export function needsPackages(line: string): boolean {
	const parts = chain(line.trim());
	if (!parts || parts.length === 0) return false;
	const last = parts[parts.length - 1];
	if (/^(?:npm|pnpm|yarn|bun)\s+(?:install|i|ci|add|remove|uninstall|update|init)\b/.test(last)) return false;
	return /^(?:npm|npx|pnpm|yarn|bun|next|vite|nuxt|astro|remix)(?:\s|$)/.test(last);
}

/** `line` with `npm install` in front of its last command: `cd my-app && npm install && npm run dev`. */
export function withInstall(line: string): string {
	const parts = chain(line.trim());
	if (!parts || parts.length === 0) return line.trim();
	return [...parts.slice(0, -1), "npm install", parts[parts.length - 1]].join(" && ");
}
