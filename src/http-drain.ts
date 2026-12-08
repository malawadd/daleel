import type { RequestListener, Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import { sendJson } from './http.js';

export type DrainingHttpServer<Server extends HttpServer | HttpsServer> = Server & {
  /** Stop accepting requests and wait for accepted handlers, even when callers disconnect. */
  closeAfterHandlers(): Promise<void>;
};

/** Attach the sole request listener to an unconfigured Node HTTP or HTTPS server. */
export function attachRequestDrain<Server extends HttpServer | HttpsServer>(
  server: Server, handler: RequestListener, unavailable: { error: string; message?: string },
): DrainingHttpServer<Server> {
  if (server.listenerCount('request') !== 0) throw new Error('Attach the request drain before adding a request listener.');
  const handlers = new Set<Promise<void>>();
  let shutdown: Promise<void> | undefined;
  server.on('request', (request, response) => {
    if (shutdown) {
      response.setHeader('connection', 'close');
      sendJson(response, 503, unavailable);
      return;
    }
    const task = Promise.resolve().then(() => handler(request, response));
    handlers.add(task);
    void task.then(() => { handlers.delete(task); }, () => {
      handlers.delete(task);
      if (!response.destroyed) response.destroy();
    });
  });
  return Object.assign(server, {
    closeAfterHandlers(): Promise<void> {
      return shutdown ??= Promise.resolve().then(async () => {
        const closed = new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
        const [socket] = await Promise.allSettled([closed, ...handlers]);
        if (socket.status === 'rejected') throw socket.reason;
      });
    },
  });
}
