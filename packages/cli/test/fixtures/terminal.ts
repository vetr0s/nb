// Preloaded into `nb attach`, so that it takes the test's pipe for a terminal. A test can't open a real one everywhere.
Object.defineProperty(process.stdin, "isTTY", { value: true });
