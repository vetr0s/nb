// A session client for tests: keeps everything it is sent and can wait for a message.
import type { ServerBroadcast } from "@nb/protocol";
import type { SessionClient } from "../../src/session/session.ts";

/** A client that keeps everything it is sent. */
export class FakeClient implements SessionClient {
  readonly got: ServerBroadcast[] = [];
  private waiters: { match: (m: ServerBroadcast) => boolean; resolve: (m: ServerBroadcast) => void }[] = [];

  send(message: ServerBroadcast): void {
    this.got.push(message);
    for (const waiter of this.waiters.filter((w) => w.match(message))) {
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.resolve(message);
    }
  }

  /** The next message (from now on) that matches. */
  next(match: (m: ServerBroadcast) => boolean): Promise<ServerBroadcast> {
    return new Promise((resolve) => this.waiters.push({ match, resolve }));
  }

  types(): string[] {
    return this.got.map((m) => m.type);
  }

  clear(): void {
    this.got.length = 0;
  }
}
