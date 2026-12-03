import { useState, useCallback, useEffect, useRef } from "react";
import { safeExposureHref } from "@open-web-container/api";
import Terminal from "./components/Terminal";
import { useContainer } from "./hooks/useContainer";
import Editor from "@monaco-editor/react";
import { Allotment } from "allotment";
import "allotment/dist/style.css";
import { FileExplorer } from "./components/FileExplorer";
import { useFileTree } from "./hooks/useFileTree";
import { FolderOpen, Terminal as TerminalIcon, Code, Loader2, Save } from "lucide-react";
import { useShell } from "./hooks/useShell";
import { usePersistence } from "./hooks/usePersistence";
import type { SnapshotMeta, SnapshotServer } from "./persist/snapshot";
import { needsPackages, restartDirectory, restartLine, withInstall } from "./persist/restartLine";
import { previewUrl, setPreviewPorts, startPreviewGateway } from "./preview/gateway";

export default function App() {
	const { ready: containerReady, container, servers, gatewayEnabled, exposures, exposePort } = useContainer();
	const [exposeBusy, setExposeBusy] = useState<number | null>(null);
	const [exposeError, setExposeError] = useState("");
	const {
		ready: shellReady,
		output,
		sendCommand,
		shell,
	} = useShell(container, {
		osc: true,
	});

	const fileTree = useFileTree(containerReady, container);
	const [currentFile, setCurrentFile] = useState("");
	const [fileContent, setFileContent] = useState("");
	const [isDirty, setIsDirty] = useState(false);
	const [isSaving, setIsSaving] = useState(false);
	const [currentEditorContent, setCurrentEditorContent] = useState("");

	const commandLineRef = useRef("");
	const lastCommandRef = useRef("");
	const [serverCommands, setServerCommands] = useState<SnapshotServer[]>([]);
	const [restored, setRestored] = useState<SnapshotMeta | null>(null);

	/* Guest-asked exposure: the gateway mints the host name and port. One busy port at a time;
	   a refusal is shown to the user, never swallowed and never logged with gateway details. */
	const handleExpose = useCallback(async (port: number) => {
		if (exposeBusy !== null) return;
		setExposeBusy(port);
		setExposeError("");
		try {
			await exposePort(port, "http");
		} catch {
			setExposeError(`Could not expose :${port}. Check that the gateway is on.`);
		} finally {
			setExposeBusy(null);
		}
	}, [exposeBusy, exposePort]);

	/* The line being typed, kept so a port that starts listening can be remembered with the
	   command that started it -- a reload can then run the line again and have the server back. */
	const handleCommand = useCallback(
		async (input: string) => {
			if (input === "\r" || input === "\n") {
				const line = commandLineRef.current.trim();
				if (line) lastCommandRef.current = line;
				commandLineRef.current = "";
			} else if (input === "\b" || input === "\x7f") {
				commandLineRef.current = commandLineRef.current.slice(0, -1);
			} else if (!/[\x00-\x1f\x7f]/.test(input)) {
				/* xterm's onData groups a fast paste or an IME commit into one chunk; keep the
				   whole printable run so a remembered server command is not just its last key. */
				commandLineRef.current += input;
			}
			await sendCommand(input);
		},
		[sendCommand]
	);

	const handleEditorChange = (value: string | undefined) => {
		if (!currentFile || !value) return;
		setCurrentEditorContent(value);
		setIsDirty(value !== fileContent);
	};

	const handleSave = useCallback(async () => {
		if (!currentFile || !isDirty) return;

		setIsSaving(true);
		try {
			container?.writeFile(currentFile, currentEditorContent);
			setFileContent(currentEditorContent);
			setIsDirty(false);

			// Visual feedback for save success
			setTimeout(() => {
				setIsSaving(false);
			}, 500);
		} catch (error) {
			console.error("Failed to save:", error);
			setIsSaving(false);
		}
	}, [currentFile, currentEditorContent, isDirty]);

	// Add keyboard shortcut for save
	const handleKeyPress = useCallback(
		(event: KeyboardEvent) => {
			if ((event.ctrlKey || event.metaKey) && event.key === "s") {
				event.preventDefault();
				handleSave();
			}
		},
		[handleSave]
	);

	// Add keyboard event listener
	useEffect(() => {
		document.addEventListener("keydown", handleKeyPress);
		return () => {
			document.removeEventListener("keydown", handleKeyPress);
		};
	}, [handleKeyPress]);

	useEffect(() => {
		if (container) {
			container.writeFile(
				"/server.js",
				`
const http = require('http');

const server = http.createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/plain'});
    res.end('Hello World!');
});

const PORT = 3000;
server.listen(PORT, () => {
    console.log(\`Server running at http://localhost:\${PORT}/\`);
});`
			);
		}
	}, [container]);
	useEffect(() => {
		if (servers) {
			// Tell the service worker which ports this tab serves, so previews reach this tab
			// even when several tabs are open with servers on the same port number.
			setPreviewPorts(servers);
		}
	}, [servers]);

	useEffect(() => {
		/* A reading that names no port at all is a reading the container could not answer -- it is
		   busy running the very command that is listening -- and it says nothing about what has
		   stopped, so it must not forget the lines that are running. */
		if (servers.length === 0) return;
		setServerCommands((previous) => {
			const next = previous.filter((server) => servers.includes(server.port));
			for (const port of servers) {
				if (!next.some((server) => server.port === port)) {
					next.push({ port, command: lastCommandRef.current });
				}
			}
			const same = next.length === previous.length && next.every((server, index) => server === previous[index]);
			return same ? previous : next;
		});
	}, [servers]);

	useEffect(() => {
		if (!containerReady || !container) return;
		let stopGateway: (() => void) | null = null;
		let unmounted = false;
		startPreviewGateway(async (port, request) => {
			await container.waitForReady();
			return container.handleHttpRequest(
				{ method: request.method, url: request.path, headers: request.headers, body: request.body },
				port
			);
		}).then((stop) => {
			if (unmounted) stop?.();
			else stopGateway = stop;
		});
		return () => {
			unmounted = true;
			stopGateway?.();
		};
	}, [containerReady, container]);

	const handleSelectFile = async (path: string) => {
		// Prompt to save if there are unsaved changes
		if (isDirty) {
			const save = window.confirm("You have unsaved changes. Do you want to save them before switching files?");
			if (save) {
				handleSave();
			}
		}
		if (!container) {
			return;
		}

		setCurrentFile(path);
		const content = (await container.readFile(path)) || "";
		setFileContent(content);
		setCurrentEditorContent(content);
		setIsDirty(false);
	};

	const handleCreateFile = (path: string) => {
		container?.writeFile(path, "");
	};

	const handleCreateDirectory = (path: string) => {
		container?.createDirectory(path);
	};

	const handleDeletePath = (path: string) => {
		try {
			container?.deleteFile(path);
			if (path === currentFile) {
				setCurrentFile("");
				setFileContent("");
				setCurrentEditorContent("");
				setIsDirty(false);
			}
		} catch {
			// container?.deleteDirectory(path);
		}
	};

	usePersistence({
		containerReady,
		container,
		openFile: currentFile,
		servers: serverCommands,
		onRestored: setRestored
	});

	/* What the last load had: the file that was open comes back into the editor, and every line
	   that had a server listening runs again, which is what brings the server itself back. */
	useEffect(() => {
		if (!restored || !shellReady) return;
		const meta = restored;
		setRestored(null);
		if (meta.openFile) void handleSelectFile(meta.openFile);
		void (async () => {
			for (const server of meta.servers) {
				if (!server.command) continue;
				/* Only the part of the line that starts the server runs again (`restartLine`): the scaffold
				   or the install in front of it was done before the reload, and typed again
				   `create-next-app my-app && cd my-app && npm run dev` stops at the files the restore just
				   wrote, and the `&&` never reaches the server. The copy holds no node_modules (see
				   restartLine), so a project with a package.json installs its packages first. */
				let line = restartLine(server.command);
				const directory = restartDirectory(line);
				if (container && directory !== null && needsPackages(line)) {
					try {
						/* the container answers a missing file with an empty string */
						const manifest = await container.readFile((directory === "/" ? "" : directory) + "/package.json");
						if (manifest.trim() !== "") line = withInstall(line);
					} catch {
						/* nothing there to install from */
					}
				}
				/* The line the restore is running was not typed into this pane, so nothing has recorded
				   it. Put it where a typed line leaves it, or the next reading of the ports remembers
				   the port with no command at all and the server does not survive the reload after this
				   one. */
				commandLineRef.current = line;
				lastCommandRef.current = line;
				void handleCommand(line + "\r").catch(() => undefined);
			}
		})();
	}, [restored, shellReady, handleSelectFile, handleCommand, container]);

	if (!containerReady || !shellReady) {
		return (
			<div className="h-screen w-screen flex items-center justify-center bg-gray-900">
				<div className="text-center space-y-4">
					<Loader2 className="h-8 w-8 animate-spin text-blue-500 mx-auto" />
					<p className="text-gray-400">Initializing IDE...</p>
				</div>
			</div>
		);
	}

	return (
		<div className="h-screen w-screen flex flex-col bg-gray-900">
			{/* Header */}
			<div className="h-12 bg-gray-800 border-b border-gray-700 flex items-center px-4 justify-between">
				<div className="flex items-center space-x-2">
					<Code className="h-5 w-5 text-blue-400" />
					<h1 className="text-white font-semibold">Web IDE</h1>
					<span className="text-white font-semibold">running servers: {servers.length}</span>
						{servers.map((port) => (
							<a key={port} href={previewUrl(port, "/")} target="_blank" rel="noreferrer" className="text-sm text-blue-400 hover:text-blue-300 underline">
								Preview :{port}
							</a>
						))}
					<span className={`text-xs px-2 py-1 rounded ${gatewayEnabled ? "bg-green-800 text-green-200" : "bg-gray-700 text-gray-400"}`} title="Network egress outside the container">
						Network: {gatewayEnabled ? "gateway on" : "off"}
					</span>
					{servers.map((port) => (
						<button key={`expose-${port}`} onClick={() => { void handleExpose(port); }} disabled={!gatewayEnabled || exposeBusy !== null}
							className="text-xs text-gray-300 hover:text-white disabled:opacity-40" title="Ask the gateway for a host name that reaches this server">
							{exposeBusy === port ? "Exposing…" : `Expose :${port}`}
						</button>
					))}
					{exposures.map((exposure) => {
						const href = safeExposureHref(exposure.url);
						return href === null ? null : (
							<a key={exposure.id} href={href} target="_blank" rel="noreferrer" className="text-xs text-green-400 hover:text-green-300 underline">
								{href}
							</a>
						);
					})}
					{exposeError !== "" && <span className="text-xs text-red-400">{exposeError}</span>}
				</div>
				<div className="flex space-x-4">
					{/* Standard menu */}
					<div className="flex space-x-2">
						<button className="px-3 py-1 text-sm text-gray-300 hover:text-white transition-colors">File</button>
						<button className="px-3 py-1 text-sm text-gray-300 hover:text-white transition-colors">Edit</button>
						<button className="px-3 py-1 text-sm text-gray-300 hover:text-white transition-colors">View</button>
						<button className="px-3 py-1 text-sm text-gray-300 hover:text-white transition-colors">Help</button>
					</div>

					{/* Save button */}
					{currentFile && (
						<button
							onClick={handleSave}
							disabled={!isDirty || isSaving}
							className={`flex items-center space-x-1 px-3 py-1 rounded text-sm transition-all
                ${isDirty ? "bg-blue-500 hover:bg-blue-600 text-white" : "bg-gray-700 text-gray-400 cursor-not-allowed"}`}
						>
							<Save className={`h-4 w-4 ${isSaving ? "animate-spin" : ""}`} />
							<span>{isSaving ? "Saving..." : "Save"}</span>
						</button>
					)}
				</div>
			</div>

			{/* Path bar when file is open */}
			{currentFile && (
				<div className="h-8 bg-gray-800/50 border-b border-gray-700 flex items-center px-4">
					<span className="text-sm text-gray-400">
						{currentFile}
						{isDirty && <span className="text-yellow-500 ml-2">•</span>}
					</span>
				</div>
			)}

			{/* Main Content */}
			<div className="flex-1 overflow-hidden">
				<Allotment>
					{/* File Explorer */}
					<Allotment.Pane preferredSize="20%" minSize={200}>
						<div className="w-full h-full bg-gray-800 text-white">
							<div className="p-4 border-b border-gray-700 flex items-center space-x-2">
								<FolderOpen className="h-5 w-5 text-blue-400" />
								<h2 className="font-medium">Explorer</h2>
							</div>
							<div className="p-2">
								<FileExplorer files={fileTree} onCreateFile={handleCreateFile} onCreateDirectory={handleCreateDirectory} onDeletePath={handleDeletePath} onSelectFile={handleSelectFile} selectedFile={currentFile} />
							</div>
						</div>
					</Allotment.Pane>

					{/* Editor and Terminal */}
					<Allotment vertical>
						{/* Editor */}
						<Allotment.Pane>
							<div className="h-full bg-gray-900">
								{currentFile ? (
									<Editor
										defaultLanguage="javascript"
										theme="vs-dark"
										value={fileContent}
										onChange={handleEditorChange}
										path={currentFile}
										options={{
											minimap: { enabled: false },
											fontFamily: "'JetBrains Mono', monospace",
											fontSize: 14,
											lineHeight: 1.6,
											padding: { top: 16 },
											scrollBeyondLastLine: false,
										}}
									/>
								) : (
									<div className="h-full flex items-center justify-center">
										<div className="max-w-md p-6 text-center rounded-lg bg-gray-800 border border-gray-700">
											<Code className="h-12 w-12 text-blue-400 mx-auto mb-4" />
											<h3 className="text-lg font-medium text-white mb-2">Welcome to Web IDE</h3>
											<p className="text-gray-400">Select a file from the explorer to start editing</p>
										</div>
									</div>
								)}
							</div>
						</Allotment.Pane>

						{/* Terminal */}
						<Allotment.Pane minSize={150} preferredSize="30%">
							<div className="h-full bg-gray-900">
								<div className="p-2 border-t border-gray-700 bg-gray-800 flex items-center space-x-2">
									<TerminalIcon className="h-4 w-4 text-blue-400" />
									<h3 className="text-sm font-medium text-gray-300">Terminal</h3>
								</div>
								<Terminal onCommand={handleCommand} output={output} />
							</div>
						</Allotment.Pane>
					</Allotment>
				</Allotment>
			</div>
		</div>
	);
}
