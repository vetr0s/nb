// Message types shared by the kernel, server, web app and CLI. This package is
// the contract: a message changes here first, then every side in the same change.
// Kernel messages are NDJSON over fd 3; client messages travel over the server's
// WebSocket. Binary data never rides in a message, only its sha256 blob hash.
export {};
