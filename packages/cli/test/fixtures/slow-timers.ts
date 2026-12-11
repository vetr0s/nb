// Preloaded into `nb attach`, so that its timers take 20 times as long.
const start = globalThis.setTimeout;
globalThis.setTimeout = Object.assign((run: () => void, ms: number) => start(run, ms * 20), start);

export {}; // a module, so that `start` is not a global
