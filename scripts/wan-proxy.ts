// Local TCP proxy used only for repeatable WAN-condition benchmark simulations.
// It adds a fixed one-way latency to each forwarded chunk and paces bytes with a
// per-direction bandwidth cap. It is not a real carrier link and does not replace
// measuring a deployed public endpoint.
import net from "node:net";
import { performance } from "node:perf_hooks";

type Flags = Record<string, string | boolean>;

function parseArgs(argv: string[]): Flags {
  const flags: Flags = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined || value.startsWith("--"))
      throw new Error("Use --key value pairs");
    flags[key.slice(2)] = value;
  }
  return flags;
}

class QueuePipe {
  queue: Buffer[] = [];
  busy = false;
  ending = false;
  nextAvailable = 0;
  destination: net.Socket;
  halfRttMs: number;
  bytesPerMs: number;

  constructor(destination: net.Socket, halfRttMs: number, bytesPerMs: number) {
    this.destination = destination;
    this.halfRttMs = halfRttMs;
    this.bytesPerMs = bytesPerMs;
  }

  push(chunk: Buffer) {
    if (this.ending || chunk.byteLength === 0) return;
    this.queue.push(chunk);
    void this.pump();
  }

  end() {
    this.ending = true;
    void this.pump();
  }

  sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length > 0 && !this.destination.destroyed) {
        const chunk = this.queue.shift()!;
        const now = performance.now();
        const due = Math.max(now + this.halfRttMs, this.nextAvailable);
        this.nextAvailable = due + chunk.byteLength / this.bytesPerMs;
        const wait = due - now;
        if (wait > 0) await this.sleep(wait);
        if (this.destination.destroyed) break;
        if (!this.destination.write(chunk)) {
          await new Promise<void>((resolve) => this.destination.once("drain", resolve));
        }
      }
      if (this.ending && this.queue.length === 0 && !this.destination.destroyed)
        this.destination.end();
    } finally {
      this.busy = false;
    }
  }
}

const flags = parseArgs(process.argv.slice(2));
const listenPort = Number(flags.listen);
const [targetHost, targetPortText] = String(flags.target ?? "").split(":");
const targetPort = Number(targetPortText);
const rttMs = Number(flags["rtt-ms"] ?? 50);
const mbit = Number(flags.mbit ?? 20);
if (
  !Number.isInteger(listenPort) ||
  listenPort < 1 ||
  listenPort > 65535 ||
  !targetHost ||
  !Number.isInteger(targetPort) ||
  !(rttMs >= 0) ||
  !(mbit > 0)
) {
  throw new Error(
    "Usage: node scripts/wan-proxy.ts --listen PORT --target HOST:PORT [--rtt-ms 50] [--mbit 20]",
  );
}
const bytesPerMs = (mbit * 1_000_000) / 8 / 1000;
const active = new Set<net.Socket>();
const server = net.createServer({ allowHalfOpen: true }, (client) => {
  const upstream = net.connect({
    host: targetHost,
    port: targetPort,
    allowHalfOpen: true,
  });
  active.add(client);
  active.add(upstream);
  const clientPipe = new QueuePipe(upstream, rttMs / 2, bytesPerMs);
  const upstreamPipe = new QueuePipe(client, rttMs / 2, bytesPerMs);
  const destroyBoth = () => {
    client.destroy();
    upstream.destroy();
    active.delete(client);
    active.delete(upstream);
  };
  client.on("data", (chunk) => clientPipe.push(chunk));
  upstream.on("data", (chunk) => upstreamPipe.push(chunk));
  client.on("end", () => clientPipe.end());
  upstream.on("end", () => upstreamPipe.end());
  for (const socket of [client, upstream]) {
    socket.on("error", () => destroyBoth());
    socket.on("close", () => {
      if (client.destroyed && upstream.destroyed) {
        active.delete(client);
        active.delete(upstream);
      }
    });
  }
  client.on("close", () => {
    if (!upstream.destroyed && !clientPipe.ending) destroyBoth();
  });
  upstream.on("close", () => {
    if (!client.destroyed && !upstreamPipe.ending) destroyBoth();
  });
});
server.listen(listenPort, "127.0.0.1", () => {
  console.log(
    `WAN proxy listening on 127.0.0.1:${listenPort} -> ${targetHost}:${targetPort} (rtt ${rttMs} ms, ${mbit} Mbit/s per direction)`,
  );
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    for (const socket of active) socket.destroy();
    server.close(() => process.exit(0));
  });
}
