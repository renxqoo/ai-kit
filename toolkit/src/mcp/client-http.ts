import * as http from "node:http";
import * as https from "node:https";
import { Readable } from "node:stream";

// MCP sessions multiplex many independent HTTP requests. Retain enough idle
// sockets for the next burst instead of spending an ephemeral port per POST.
export function createPostPool(endpoint: URL, capacity: number) {
  const protocol = endpoint.protocol === "https:" ? https : http;
  const agent = new protocol.Agent({
    keepAlive: true,
    maxSockets: capacity,
    maxFreeSockets: Math.min(512, capacity),
  });
  return {
    close: () => agent.destroy(),
    fetch(url: string | URL, init?: RequestInit): Promise<Response> {
      // Only MCP JSON POSTs use this pool. Keep long-lived GET streams,
      // session termination and OAuth exchanges outside the POST budget.
      if (String(url) !== endpoint.href || init?.method !== "POST" || typeof init.body !== "string")
        return globalThis.fetch(url, init);
      const body = init.body;
      return new Promise((resolve, reject) => {
        const request = protocol.request(
          endpoint,
          {
            method: "POST",
            agent,
            headers: Object.fromEntries(new Headers(init.headers)),
            signal: init.signal ?? undefined,
          },
          (response) => {
            try {
              const status = response.statusCode!;
              const headers = new Headers();
              for (let i = 0; i < response.rawHeaders.length; i += 2)
                headers.append(response.rawHeaders[i]!, response.rawHeaders[i + 1]!);
              // MCP notification acknowledgments have no payload. Drain them so
              // cancellation by the SDK cannot discard the keep-alive socket.
              const empty = status === 202 || status === 204 || status === 205 || status === 304;
              if (empty) response.resume();
              // Node and DOM declarations differ on getReader overloads.
              // IncomingMessage is a byte stream until setEncoding is used.
              const stream = empty
                ? null
                : (Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>);
              resolve(new Response(stream, { status, headers }));
            } catch (error) {
              response.destroy();
              reject(error);
            }
          },
        );
        request.once("error", reject);
        request.end(body);
      });
    },
  };
}
