import { SpawnPayload, WorkerMessage, WorkerRequestMessage, WorkerResponse, WorkerResponseMessage } from 'worker-code';
import { OpenWebContainer } from './container';
import { Process, ProcessEvent } from './process';
import { setAsyncLowerer } from './process/executors/node/runtime/async-lowering';
import { createBabelLowerer } from './process/executors/node/runtime/babel-lowerer';

let container: OpenWebContainer;
const processOutputs = new Map<number, string[]>();
const MAX_OUTPUT_BUFFER = 1000; // Maximum lines to keep in buffer


self.onmessage = async function (e: MessageEvent<WorkerMessage>) {
    const { type, id } = e.data;

    switch (type) {
        case 'initialize':
            let { payload } = e.data;
            // The Next.js runtime keeps request state in an AsyncLocalStorage, which survives an await only in
            // lowered code: the guest lowers the modules of a Next process (see async-lowering.ts).
            // A module the lowering cannot handle runs as written; say so, because the Next.js runtime loses its
            // request state at the first await of such a module.
            if (payload.asyncLowering !== false) {
                setAsyncLowerer(createBabelLowerer(), (file, reason) => {
                    console.warn('[open-web-container] async lowering skipped ' + file + ': ' + reason);
                });
            }
            // Initialize container when worker starts
            container = new OpenWebContainer({ debug: payload.debug,
                guestBudgetMs: payload.guestBudgetMs,
                uplink: payload.uplink ?? null,
                gatewayFetch: payload.gatewayFetch ?? null,
                onServerListen:(port)=>{
                    sendWorkerResponse({ type: 'onServerListen', id, payload:{port} });
                },
                onServerClose:(port)=>{
                    sendWorkerResponse({ type: 'onServerClose', id, payload:{port} });
                },
                /* An id-less broadcast: any id-bearing message would resolve a pending request of
                   that id regardless of its type, so an exposure snapshot must never carry one. */
                onExposure:(exposures)=>{
                    sendWorkerResponse({ type: 'onExposure', payload: { exposures } });
                }
             });
            // Send back confirmation
            sendWorkerResponse({ type: 'initialized', id });
            break;
        case 'spawn':
            try {
                let payload: SpawnPayload = e.data.payload;

                const process = await container.spawn(payload.command, payload.args, payload.parentPid, {
                    env: payload.options.env,
                    cwd: payload.options.cwd
                });

                // Set up process event handlers
                setupProcessHandlers(process);

                sendWorkerResponse({
                    type: 'spawned',
                    id,
                    payload: { pid: process.pid }
                });
            } catch (error: any) {
                sendWorkerResponse({
                    type: 'error',
                    id,
                    payload: { error: error.message }
                });
            }
            break;

        case 'writeInput':
            try {
                const { payload } = e.data;
                const { pid, input } = payload;
                const process = container.getProcess(pid);
                if (process) {
                    process.writeInput(input);
                    sendWorkerResponse({ type: 'inputWritten', id });
                } else {
                    throw new Error(`Process ${pid} not found`);
                }
            } catch (error: any) {
                sendWorkerResponse({
                    type: 'error',
                    id,
                    payload: { error: error.message }
                });
            }
            break;

        case 'terminate':
            try {
                const { payload } = e.data;
                const { pid } = payload;
                const process = container.getProcess(pid);
                if (process) {
                    await process.terminate();
                    processOutputs.delete(pid);
                    sendWorkerResponse({ type: 'terminated', id, payload: { pid, exitCode: 0 } });
                }
            } catch (error: any) {
                sendWorkerResponse({
                    type: 'error',
                    id,
                    payload: { error: error.message }
                });
            }
            break;

        case 'getStats':
            try {
                const stats = {
                    network: container.getNetworkStats(),
                    processes: container.listProcesses().map(p => ({
                        pid: p.pid,
                        type: p.type,
                        state: p.state,
                        uptime: p.uptime
                    }))
                };
                sendWorkerResponse({ type: 'stats', id, payload: stats });
            }
            catch (error: any) {
                sendWorkerResponse({
                    type: 'error',
                    id,
                    payload: { error: error.message }
                });
            }
            break;

        case 'configureGateway':
            try {
                const gateway = e.data.payload;
                container.configureGateway(gateway);
                sendWorkerResponse({ type: 'gatewayConfigured', id, payload: { enabled: gateway !== null } });
            } catch (error) {
                sendWorkerResponse({ type: 'error', id, payload: { error: fixedError(error) } });
            }
            break;
        case 'expose':
            try {
                const { port, kind } = e.data.payload;
                const exposure = await container.expose(port, kind);
                sendWorkerResponse({ type: 'exposed', id, payload: { exposure } });
            } catch (error) {
                sendWorkerResponse({ type: 'error', id, payload: { error: fixedError(error) } });
            }
            break;
        case 'dispose':
            try {
                await container.dispose();
                sendWorkerResponse({ type: 'disposed', id });
            }
            catch (error: any) {
                sendWorkerResponse({
                    type: 'error',
                    id,
                    payload: { error: error.message }
                });
            }
            break;

        case 'writeFile':
            try {
                const { path, content } = e.data.payload;
                await container.writeFile(path, content);
                sendWorkerResponse({
                    type: 'fileWritten',
                    id,
                });
            }
            catch (error: any) {
                sendWorkerResponse({
                    type: 'error',
                    id,
                    payload: { error: error.message }
                });
            }
            break;
        case 'readFile':
            try {
                const {  path } = e.data.payload;
                const content = await container.readFile(path);
                sendWorkerResponse({
                    type: 'fileRead',
                    id,
                    payload: { content: content ||'' }
                });
            }
            catch (error: any) {
                sendWorkerResponse({
                    type: 'error',
                    id,
                    payload: { error: error.message }
                });
            }
            break;
        case 'deleteFile':
            try {
                const { path, recursive } = e.data.payload;
                await container.deleteFile(path);
                sendWorkerResponse({
                    type: 'fileDeleted',
                    id,
                });
            }
            catch (error: any) {
                sendWorkerResponse({
                    type: 'error',
                    id,
                    payload: { error: error.message }
                });
            }
            break;
        case 'listFiles':
            try {
                const { path } = e.data.payload;
                const files = await container.listFilesPaced(path);
                sendWorkerResponse({
                    type: 'fileList',
                    id,
                    payload: { files }
                });
            }
            catch (error: any) {
                sendWorkerResponse({
                    type: 'error',
                    id,
                    payload: { error: error.message }
                });
            }
            break;
        case 'createDirectory':
            try {
                const {  path } = e.data.payload;
                await container.createDirectory(path);
                sendWorkerResponse({
                    type: 'directoryCreated',
                    id,
                });
            }
            catch (error: any) {
                sendWorkerResponse({
                    type: 'error',
                    id,
                    payload: { error: error.message }
                });
            }
            break;
        case 'listDirectory':
            try {
                const {  path } = e.data.payload;
                const files = await container.listDirectory(path);
                sendWorkerResponse({
                    type: 'directoryList',
                    id,
                    payload: { directories: files }
                });
            }
            catch (error: any) {
                sendWorkerResponse({
                    type: 'error',
                    id,
                    payload: { error: error.message }
                });
            }
            break;
        case 'deleteDirectory':
            try {
                const { path } = e.data.payload;
                await container.deleteDirectory(path);
                sendWorkerResponse({
                    type: 'directoryDeleted',
                    id,
                });
            }
            catch (error: any) {
                sendWorkerResponse({
                    type: 'error',
                    id,
                    payload: { error: error.message }
                });
            }
            break;
        
        case 'listServers':
            try {
                const servers = container.listServers();
                sendWorkerResponse({
                    type: 'serverList',
                    id,
                    payload: {ports:servers.map(s=>s.port) }
                });
            }
            catch (error: any) {
                sendWorkerResponse({
                    type: 'error',
                    id,
                    payload: { error: error.message }
                });
            }
        break;
        case 'httpRequest':
            const { request, port } = e.data.payload;
            const { id:reqId,method, url, headers, body,path } = request;
            try {
                const response = await container.handleHttpRequest({
                    hostname:'localhost',
                    port,
                    path,
                    url,
                    method,
                    headers,
                    body,
                },port);
                sendWorkerResponse({
                    type: 'httpResponse',
                    id,
                    payload: {
                        response: {
                            id: reqId,
                            status: response.status,
                            statusText: response.statusText,
                            headers: Object.fromEntries((response.headers as any).entries()),
                            /* Keep the body as bytes: decoding to UTF-8 text here would
                               corrupt every byte >= 0x80, and a null-body status (204/205/304)
                               must cross as null or the page cannot rebuild the Response. */
                            body: response.body ? new Uint8Array(await response.arrayBuffer()) : null
                        },
                        port
                    }
                });
            }
            catch (error: any) {
                sendWorkerResponse({
                    type: 'networkError',
                    id,
                    payload: { port, response:{
                        id: reqId, error: error.message
                    } }
                });
            }
            break;
    }
};

/**
 * A fixed, token-free answer. An upstream error string can carry a gateway URL or handshake detail,
 * so no part of it is echoed back to the page or into a console line. The parameter is accepted so
 * every caught exception is explicitly handled at its call site.
 */
function fixedError(_error: unknown): string {
    return 'the gateway operation could not be completed';
}

function sendWorkerResponse(response: WorkerResponse) {
    self.postMessage(response);
}

function setupProcessHandlers(process: Process) {
    // Initialize output buffer for this process
    processOutputs.set(process.pid, []);

    process.addEventListener(ProcessEvent.MESSAGE, (data) => {
        // Store output
        const outputs = processOutputs.get(process.pid) || [];
        if (data.stdout) outputs.push(data.stdout);
        if (data.stderr) outputs.push(data.stderr);

        // Trim buffer if too large
        if (outputs.length > MAX_OUTPUT_BUFFER) {
            outputs.splice(0, outputs.length - MAX_OUTPUT_BUFFER);
        }

        processOutputs.set(process.pid, outputs);

        if (!!data.stderr) {
            sendWorkerResponse({
                type: 'processError',
                payload: {
                    pid: process.pid,
                    error: data.stderr
                }
            });
        }
        else {
            // Send output to main thread
            sendWorkerResponse({
                type: 'processOutput',
                payload: {
                    pid: process.pid,
                    output: data.stdout || data.stderr||"",
                    isError: !!data.stderr
                }
            });
        }
    });

    process.addEventListener(ProcessEvent.EXIT, (data) => {
        sendWorkerResponse({
            type: 'processExit',
            payload: {
                pid: process.pid,
                exitCode: data.exitCode||0
            }
        });
    });
}
