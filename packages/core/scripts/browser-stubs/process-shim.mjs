// What a browser worker lacks: Babel reads process.env / process.versions / process.cwd() while resolving targets and config.
export const process = { env: {}, versions: { node: '0.0.0' }, cwd: () => '/', platform: 'browser', argv: [], nextTick: (f, ...a) => Promise.resolve().then(() => f(...a)), emitWarning: () => { }, browser: true };
