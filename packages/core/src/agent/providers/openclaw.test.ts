import * as gateway from '@openclaw/gateway-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderEvent, ProviderRunOptions } from '../provider.ts';
import {
  createOpenClawProvider,
  createTurnReducer,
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
    const sessionKey = (events[0] as { id: string }).id;
    expect(events).toEqual([{ type: 'session-id', id: sessionKey }]);
    expect(sessionKey).toMatch(/^desk-chat:user_a:[0-9a-f-]{36}$/);
    expect(fetch).toHaveBeenCalledWith(
      access.chatUrl,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ grant: 'grant', session_key: sessionKey }),
      }),
    );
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

describe('messageText', () => {
  it('reads text blocks and plain strings', () => {
    expect(messageText(assistant('a'))).toBe('a');
    expect(messageText({ content: 'b' })).toBe('b');
    expect(messageText({ text: 'c' })).toBe('c');
    expect(messageText(null)).toBe('');
  });
});
