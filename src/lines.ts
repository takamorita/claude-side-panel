import type { Socket } from 'node:net';

const MAX_LINE = 16 * 1024 * 1024;

/**
 * Passes on newline-delimited JSON one message at a time. Disconnects on a line over the limit or a line that is not a JSON object.
 * An exception in the receiver does not take down the extension or the MCP server with it.
 */
/** `maxLine` is asked after every chunk, so a connection can be held to a small line until it has proved itself */
export function readMessages<T extends object>(socket: Socket, onMessage: (message: T) => void, maxLine: () => number = () => MAX_LINE): void {
  let pending: string[] = []; // Data with no newline yet. Even for a large line, it is not rejoined or rescanned every time
  let size = 0;
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    let start = 0;
    let end: number;
    while (!socket.destroyed && (end = chunk.indexOf('\n', start)) >= 0) {
      const line = pending.join('') + chunk.slice(start, end);
      pending = [];
      size = 0;
      start = end + 1;
      if (!line) continue;
      const message = parse(line);
      if (!message) {
        socket.destroy();
        return;
      }
      try {
        onMessage(message as T);
      } catch (e) {
        console.error('Side Panel:', e);
      }
    }
    pending.push(chunk.slice(start));
    size += chunk.length - start;
    if (size > Math.min(MAX_LINE, maxLine())) socket.destroy();
  });
}

function parse(line: string): object | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}
