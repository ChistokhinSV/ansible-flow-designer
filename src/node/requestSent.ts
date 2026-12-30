// AFD-564: a request that starts something and gets no answer may have started it all the same. Only
// one that never left this machine (no connection) surely did nothing.
import type { ClientRequest } from 'node:http';

/** Follows a request's connection: the function says whether the request may have been sent. */
export function mayBeSent(req: ClientRequest, tls: boolean): () => boolean {
  let sent = false;
  req.once('socket', (socket) => {
    // A kept-alive connection is there already.
    if (req.reusedSocket || !socket.connecting) sent = true;
    else
      socket.once(tls ? 'secureConnect' : 'connect', () => {
        sent = true;
      });
  });
  return () => sent;
}
