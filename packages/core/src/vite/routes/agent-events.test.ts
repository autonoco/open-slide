import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'vite';
import { describe, expect, it } from 'vitest';
import { AGENT_EVENT, type AgentStreamEvent } from '../../agent/types.ts';
import { createAgentBroadcast } from './agent-events.ts';

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  send(frame: string) {
    this.sent.push(frame);
  }
}

const hostedHeaders = (member: string) => ({
  'x-buttons-member': member,
  'x-buttons-app': 'slides',
  'x-buttons-agent-grant': 'grant',
  'x-buttons-agent-chat': 'https://api.example.com/v1/agents/cindy/chat/app-ticket',
});

function setup(
  enabled = true,
  hosted = false,
  sessions: { id: string; member?: string }[] = [{ id: 's1' }],
) {
  let onConnection: ((socket: WebSocket, req: IncomingMessage) => void) | undefined;
  const ws = {
    on: (event: string, listener: typeof onConnection) => {
      if (event === 'connection') onConnection = listener;
    },
  };
  const { send: broadcast } = createAgentBroadcast(ws as never, {
    enabled,
    hosted,
    sessions: sessions as never,
  });
  const connect = (remoteAddress: string, headers: Record<string, string> = {}) => {
    const socket = new FakeSocket();
    onConnection?.(
      socket as unknown as WebSocket,
      { socket: { remoteAddress }, headers } as unknown as IncomingMessage,
    );
    return socket;
  };
  return { broadcast, connect };
}

const event: AgentStreamEvent = { type: 'session-removed', sessionId: 's1' };

describe('createAgentBroadcast', () => {
  it('sends agent events as an HMR custom event to loopback sockets', () => {
    const { broadcast, connect } = setup();
    const v4 = connect('127.0.0.1');
    const v6 = connect('::1');
    const mapped = connect('::ffff:127.0.0.1');
    broadcast(event);
    for (const socket of [v4, v6, mapped]) {
      expect(socket.sent.map((f) => JSON.parse(f))).toEqual([
        { type: 'custom', event: AGENT_EVENT, data: event },
      ]);
    }
  });

  it('never sends to network clients', () => {
    const { broadcast, connect } = setup();
    const lan = connect('192.168.1.20');
    broadcast(event);
    expect(lan.sent).toEqual([]);
  });

  it('sends nothing when the agent is disabled', () => {
    const { broadcast, connect } = setup(false);
    const local = connect('127.0.0.1');
    broadcast(event);
    expect(local.sent).toEqual([]);
  });

  it('skips sockets that are closing or closed', () => {
    const { broadcast, connect } = setup();
    const closing = connect('127.0.0.1');
    closing.readyState = 2;
    const closed = connect('127.0.0.1');
    closed.emit('close');
    closed.readyState = 1;
    broadcast(event);
    expect(closing.sent).toEqual([]);
    expect(closed.sent).toEqual([]);
  });

  it('sends a hosted session only to its own member, and never to loopback', () => {
    const { broadcast, connect } = setup(true, true, [
      { id: 's1', member: 'user_a' },
      { id: 's2', member: 'user_b' },
    ]);
    const a = connect('10.0.0.5', hostedHeaders('user_a'));
    const b = connect('10.0.0.6', hostedHeaders('user_b'));
    const local = connect('127.0.0.1');
    broadcast({ type: 'session-removed', sessionId: 's1' });
    broadcast({ type: 'delta', sessionId: 's2', itemId: 'i', text: 'x' });
    broadcast({ type: 'slide-renamed', from: 'untitled', to: 'deck' });
    expect(a.sent.map((f) => JSON.parse(f).data.type)).toEqual([
      'session-removed',
      'slide-renamed',
    ]);
    expect(b.sent.map((f) => JSON.parse(f).data.type)).toEqual(['delta', 'slide-renamed']);
    expect(local.sent).toEqual([]);
  });

  it("learns a new session's member from its session event", () => {
    const { broadcast, connect } = setup(true, true, []);
    const a = connect('10.0.0.5', hostedHeaders('user_a'));
    const b = connect('10.0.0.6', hostedHeaders('user_b'));
    broadcast({ type: 'delta', sessionId: 's9', itemId: 'i', text: 'lost' });
    broadcast({
      type: 'session',
      session: {
        id: 's9',
        provider: 'openclaw',
        member: 'user_b',
        title: 't',
        createdAt: '',
        updatedAt: '',
        status: 'idle',
        slideId: null,
      },
    });
    broadcast({ type: 'delta', sessionId: 's9', itemId: 'i', text: 'x' });
    expect(a.sent).toEqual([]);
    expect(b.sent.map((f) => JSON.parse(f).data.type)).toEqual(['session', 'delta']);
  });
});
