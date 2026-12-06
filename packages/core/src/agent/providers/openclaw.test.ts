import * as gateway from '@openclaw/gateway-client';
import { afterEach, describe, expect, it, vi } from 'vitest';

// A stand-in for the published client's socket, so a whole turn runs without a box.
const fakeGateway = vi.hoisted(() => ({
  requests: [] as { method: string; params: unknown }[],
  answer: (_method: string): Promise<unknown> => new Promise(() => {}),
  autoHello: true,
  client: null as null | { opts: { onEvent: (evt: unknown) => void } },
}));

vi.mock('@openclaw/gateway-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openclaw/gateway-client')>();
  class GatewayClient {
    constructor(readonly opts: { onHelloOk: () => void; onEvent: (evt: unknown) => void }) {
      fakeGateway.client = this;
    }
    start() {
      if (fakeGateway.autoHello) queueMicrotask(() => this.opts.onHelloOk());
    }
    stop() {}
    request(method: string, params: unknown) {
      fakeGateway.requests.push({ method, params });
      return fakeGateway.answer(method);
    }
  }
  return { ...actual, GatewayClient };
});

import type { ProviderEvent, ProviderRunOptions } from '../provider.ts';
import {
  agentIdentityFrom,
  createOpenClawProvider,
  createTurnReducer,
  fetchAgentIdentity,
  hostedAppInstructions,
  messageText,
  openclawSessionKey,
} from './openclaw.ts';

const assistant = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] });
const chat = (runId: string, state: string, text: string, extra: Record<string, unknown> = {}) => ({
  event: 'chat',
  payload: { runId, sessionKey: 'k', state, message: assistant(text), ...extra },
});

function options(overrides: Partial<ProviderRunOptions> = {}) {
  const events: ProviderEvent[] = [];
  const opts: ProviderRunOptions = {
    cwd: '/workspace/project',
    writableRoots: [],
    prompt: 'Make the title bigger',
    systemPromptAppend: 'panel rules',
    resume: null,
    resumeAt: null,
    model: null,
    effort: null,
    permissionMode: 'auto',
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    askUser: async () => null,
    requestPermission: async () => false,
    hosted: null,
    ...overrides,
  };
  return { opts, events };
}

afterEach(() => {
  vi.unstubAllGlobals();
  fakeGateway.requests = [];
  fakeGateway.answer = () => new Promise(() => {});
  fakeGateway.client = null;
  fakeGateway.autoHello = true;
});

describe('createTurnReducer', () => {
  it('streams one run as text and ends with its final reply', () => {
    const { opts, events } = options();
    const turn = createTurnReducer(gateway, opts);
    expect(turn.started('r1')).toBeNull();
    turn.event(chat('r1', 'delta', 'Hel'));
    turn.event(chat('r1', 'delta', 'Hello'));
    expect(turn.event(chat('r1', 'final', 'Hello there.', { stopReason: 'end_turn' }))).toBe(
      'done',
    );
    expect(events).toEqual([
      { type: 'text-start', id: 'oc-r1' },
      { type: 'text-delta', id: 'oc-r1', text: 'Hel' },
      { type: 'text-delta', id: 'oc-r1', text: 'lo' },
      { type: 'text-end', id: 'oc-r1', text: 'Hello there.' },
      { type: 'result', durationMs: null, costUsd: null },
    ]);
  });

  it('holds frames that arrive before chat.send answers, and drops other runs', () => {
    const { opts, events } = options();
    const turn = createTurnReducer(gateway, opts);
    turn.event(chat('other', 'final', 'not ours'));
    turn.event(chat('r1', 'final', 'Done.'));
    expect(turn.started('r1')).toBe('done');
    expect(events).toEqual([
      { type: 'text-end', id: 'oc-r1', text: 'Done.' },
      { type: 'result', durationMs: null, costUsd: null },
    ]);
  });

  it('turns a trailing question block into panel questions', () => {
    const { opts, events } = options();
    const turn = createTurnReducer(gateway, opts);
    turn.started('r1');
    const block =
      'Before I start:\n<open-slide-questions>[{"header":"Pages","question":"How many pages?","multiSelect":false,"options":[{"label":"5"},{"label":"10"}]}]</open-slide-questions>';
    turn.event(chat('r1', 'final', block));
    expect(events[0]).toMatchObject({ type: 'text-end', id: 'oc-r1' });
    expect(events[0]).not.toMatchObject({ text: block });
    expect(events[1]).toMatchObject({
      type: 'questions',
      questions: [{ header: 'Pages', question: 'How many pages?' }],
    });
  });

  it("reports a failed run with the Gateway's own message", () => {
    const { opts, events } = options();
    const turn = createTurnReducer(gateway, opts);
    turn.started('r1');
    turn.event(chat('r1', 'delta', 'Work'));
    expect(
      turn.event({
        event: 'chat',
        payload: { runId: 'r1', state: 'error', errorMessage: 'model account unavailable' },
      }),
    ).toBe('done');
    expect(events.at(-1)).toEqual({ type: 'error', text: 'model account unavailable' });
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'result' }));
  });

  it('ends an aborted run without an error', () => {
    const { opts, events } = options();
    const turn = createTurnReducer(gateway, opts);
    turn.started('r1');
    expect(turn.event({ event: 'chat', payload: { runId: 'r1', state: 'aborted' } })).toBe('done');
    expect(events).toEqual([]);
  });

  it('shows tool calls the box reports', () => {
    const { opts, events } = options();
    const turn = createTurnReducer(gateway, opts);
    turn.started('r1');
    const tool = (data: Record<string, unknown>) => ({
      event: 'session.tool',
      payload: { runId: 'r1', data: { toolCallId: 't1', name: 'exec', ...data } },
    });
    turn.event(tool({ phase: 'start', args: { command: 'node hosted-apps.js' } }));
    turn.event(tool({ phase: 'result', result: { ok: true } }));
    expect(events).toEqual([
      {
        type: 'tool-start',
        id: 'oc-tool-t1',
        name: 'exec',
        title: 'exec',
        detail: '{"command":"node hosted-apps.js"}',
      },
      { type: 'tool-end', id: 'oc-tool-t1', ok: true },
    ]);
  });
});

describe('createOpenClawProvider', () => {
  const access = {
    member: 'user_a',
    app: 'slides',
    grant: 'grant',
    chatUrl: 'https://api.example.com/v1/agents/cindy/chat/app-ticket',
  };

  it('runs only for a hosted person', async () => {
    const { opts } = options();
    await expect(createOpenClawProvider().run(opts)).rejects.toThrow('hosted workspace');
  });

  it("opens a new numbered session of the member's own and reports the registry's refusal", async () => {
    const fetch = vi.fn(async () =>
      Response.json(
        { error: { code: 'CHAT_TICKET_FORBIDDEN', message: 'grant expired' } },
        { status: 403 },
      ),
    );
    vi.stubGlobal('fetch', fetch);
    const { opts, events } = options({ hosted: access });
    await expect(createOpenClawProvider().run(opts)).rejects.toThrow(
      'The agent chat refused this workspace (403, CHAT_TICKET_FORBIDDEN: grant expired).',
    );
    // A refused ticket keeps no key, so a resend opens a new session with its instructions.
    expect(events).toEqual([]);
    const sent = JSON.parse(
      (fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    );
    const sessionKey = sent.session_key as string;
    expect(sessionKey).toMatch(/^desk-chat:user_a:[0-9a-f-]{36}$/);
    expect(fetch).toHaveBeenCalledWith(
      access.chatUrl,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ grant: 'grant', session_key: sessionKey }),
      }),
    );
  });

  const ticketed = () =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ socket_url: 'wss://box.example.com/chat?t=ticket' })),
    );

  it('keeps the session key once the agent accepts the first message', async () => {
    ticketed();
    fakeGateway.answer = async (method) => (method === 'chat.send' ? { runId: 'r1' } : {});
    const { opts, events } = options({ hosted: access });
    const run = createOpenClawProvider().run(opts);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const sessionKey = (events[0] as { id: string }).id;
    expect(events).toEqual([{ type: 'session-id', id: sessionKey }]);
    expect(fakeGateway.requests[0]).toMatchObject({ method: 'chat.send', params: { sessionKey } });
    fakeGateway.client?.opts.onEvent(chat('r1', 'final', 'Done'));
    await run;
    expect(events.at(-1)).toEqual({ type: 'result', durationMs: null, costUsd: null });
  });

  it('stops the whole session when Stop comes before chat.send answers', async () => {
    ticketed();
    const controller = new AbortController();
    const { opts, events } = options({ hosted: access, signal: controller.signal });
    fakeGateway.answer = async (method) => {
      if (method === 'chat.abort') return { ok: true };
      return new Promise(() => {});
    };
    const run = createOpenClawProvider().run(opts);
    await vi.waitFor(() => expect(fakeGateway.requests).toHaveLength(1));
    const sessionKey = (fakeGateway.requests[0]?.params as { sessionKey?: string })?.sessionKey;
    controller.abort();
    await run;
    expect(fakeGateway.requests[1]).toEqual({ method: 'chat.abort', params: { sessionKey } });
    expect(events).toEqual([]);
  });

  it('sends no message when Stop comes during the handshake', async () => {
    ticketed();
    fakeGateway.autoHello = false;
    fakeGateway.answer = async () => ({ ok: true });
    const controller = new AbortController();
    const { opts } = options({ hosted: access, signal: controller.signal });
    const run = createOpenClawProvider().run(opts);
    await vi.waitFor(() => expect(fakeGateway.client).not.toBeNull());
    controller.abort();
    (fakeGateway.client as unknown as { opts: { onHelloOk: () => void } }).opts.onHelloOk();
    await run;
    expect(fakeGateway.requests.map((r) => r.method)).toEqual(['chat.abort']);
  });

  it('stops only its own run once chat.send answered', async () => {
    ticketed();
    const controller = new AbortController();
    const resume = openclawSessionKey('user_a');
    const { opts } = options({ hosted: access, resume, signal: controller.signal });
    fakeGateway.answer = async (method) => (method === 'chat.send' ? { runId: 'r1' } : {});
    const run = createOpenClawProvider().run(opts);
    await vi.waitFor(() => expect(fakeGateway.requests).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await run;
    expect(fakeGateway.requests[1]).toEqual({
      method: 'chat.abort',
      params: { sessionKey: resume, runId: 'r1' },
    });
  });

  it('resumes the session it opened before', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({}, { status: 503 }),
    );
    vi.stubGlobal('fetch', fetch);
    const resume = openclawSessionKey('user_a');
    const { opts, events } = options({ hosted: access, resume });
    await expect(createOpenClawProvider().run(opts)).rejects.toThrow('(503)');
    expect(events).toEqual([]);
    expect(JSON.parse(fetch.mock.calls[0]?.[1]?.body as string)).toEqual({
      grant: 'grant',
      session_key: resume,
    });
  });
});

describe('hostedAppInstructions', () => {
  it('sends the agent to the skill that bundles the project skills, with a one-step edit', () => {
    const text = hostedAppInstructions('slides');
    expect(text).toContain('autono-slides skill');
    expect(text).toContain("--app slides --path '/__host/files?path=slides/<id>/index.tsx'");
    expect(text).toContain('one read and one write');
  });
});

describe('messageText', () => {
  it('reads text blocks and plain strings', () => {
    expect(messageText(assistant('a'))).toBe('a');
    expect(messageText({ content: 'b' })).toBe('b');
    expect(messageText({ text: 'c' })).toBe('c');
    expect(messageText(null)).toBe('');
  });
});

describe('agentIdentityFrom', () => {
  it('keeps a name and an image avatar the panel can show', () => {
    expect(
      agentIdentityFrom({ name: ' Larry David ', avatar: 'data:image/png;base64,AAAA' }),
    ).toEqual({ name: 'Larry David', avatar: 'data:image/png;base64,AAAA' });
    expect(agentIdentityFrom({ name: 'A', avatar: 'https://cdn.example.com/a.png' })).toEqual({
      name: 'A',
      avatar: 'https://cdn.example.com/a.png',
    });
  });

  it('drops anything else', () => {
    expect(agentIdentityFrom({ name: '  ', avatar: 'data:image/svg+xml;base64,AAAA' })).toEqual({
      name: null,
      avatar: null,
    });
    expect(agentIdentityFrom({ avatar: 'http://cdn.example.com/a.png' }).avatar).toBeNull();
    expect(agentIdentityFrom({ avatar: 'A' }).avatar).toBeNull();
    expect(agentIdentityFrom(null)).toEqual({ name: null, avatar: null });
  });
});

describe('fetchAgentIdentity', () => {
  const access = {
    member: 'user_a',
    app: 'slides',
    grant: 'grant',
    chatUrl: 'https://api.example.com/v1/agents/larry/chat/app-ticket',
  };

  it("asks for the agent of the member's own fresh session", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ socket_url: 'wss://box.example.com/chat?t=ticket' }),
    );
    vi.stubGlobal('fetch', fetch);
    fakeGateway.answer = async () => ({ name: 'Larry David', avatar: 'data:image/png;base64,AA' });
    await expect(fetchAgentIdentity(access, new AbortController().signal)).resolves.toEqual({
      name: 'Larry David',
      avatar: 'data:image/png;base64,AA',
    });
    const sessionKey = JSON.parse(fetch.mock.calls[0]?.[1]?.body as string).session_key;
    expect(sessionKey).toMatch(/^desk-chat:user_a:[0-9a-f-]{36}$/);
    expect(fakeGateway.requests).toEqual([
      { method: 'agent.identity.get', params: { sessionKey } },
    ]);
  });

  it("reports the Gateway's refusal", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ socket_url: 'wss://box.example.com/chat?t=ticket' })),
    );
    fakeGateway.answer = async () => {
      throw new Error('method not allowed');
    };
    await expect(fetchAgentIdentity(access, new AbortController().signal)).rejects.toThrow(
      'method not allowed',
    );
  });

  it('stops waiting when cancelled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ socket_url: 'wss://box.example.com/chat?t=ticket' })),
    );
    const controller = new AbortController();
    const pending = fetchAgentIdentity(access, controller.signal);
    await vi.waitFor(() => expect(fakeGateway.requests).toHaveLength(1));
    controller.abort();
    await expect(pending).rejects.toThrow('cancelled');
  });
});
