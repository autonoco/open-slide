import type { IncomingMessage } from 'node:http';
import type { WebSocket, WebSocketServer } from 'vite';
import { AGENT_EVENT, type AgentSessionSummary, type AgentStreamEvent } from '../../agent/types.ts';
import { hostedAgentAccess } from '../../http/hosted-agent.ts';
import { isLoopbackRequest } from '../../http/request-guard.ts';

type ConnectionSource = Pick<WebSocketServer, 'on'>;

// Rides the HMR socket every page already holds: a stream per tab would use up
// the browser's six connections per host. Any network client can join that
// socket under --host, so only loopback sockets are sent events. A hosted
// workspace instead sends each person's socket only their own sessions' events.
export function createAgentBroadcast(
  ws: ConnectionSource,
  opts: { enabled: boolean; hosted: boolean; sessions: AgentSessionSummary[] },
): { send: (event: AgentStreamEvent) => void } {
  // Socket → the member it belongs to; null on a local dev server.
  const sockets = new Map<WebSocket, string | null>();
  // Session → its member, kept here so a removed session's last event still finds its owner.
  const owners = new Map<string, string | null>(opts.sessions.map((s) => [s.id, s.member ?? null]));
  ws.on('connection', (socket: WebSocket, req: IncomingMessage) => {
    if (!opts.enabled) return;
    let member: string | null = null;
    if (opts.hosted) {
      const access = hostedAgentAccess(req);
      if (!access) return;
      member = access.member;
    } else if (!isLoopbackRequest(req)) return;
    sockets.set(socket, member);
    socket.on('close', () => sockets.delete(socket));
  });

  const ownerOf = (event: AgentStreamEvent): string | null | undefined => {
    switch (event.type) {
      case 'session':
        owners.set(event.session.id, event.session.member ?? null);
        return event.session.member ?? null;
      case 'session-removed': {
        const owner = owners.get(event.sessionId);
        owners.delete(event.sessionId);
        return owner;
      }
      case 'slide-renamed':
        // A renamed deck is workspace state every open editor follows.
        return undefined;
      default:
        return owners.get(event.sessionId);
    }
  };

  return {
    send(event) {
      const owner = ownerOf(event);
      const everyone = event.type === 'slide-renamed';
      if (!everyone && owner === undefined) return;
      const frame = JSON.stringify({ type: 'custom', event: AGENT_EVENT, data: event });
      for (const [socket, member] of sockets) {
        if (!everyone && member !== owner) continue;
        if (socket.readyState === socket.OPEN) socket.send(frame);
      }
    },
  };
}
