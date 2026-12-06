import { createServer } from "./server.ts";

const token = crypto.randomUUID();
const server = createServer({ port: 7878, token });
console.log(`nb server on ${server.url} token ${token}`);
