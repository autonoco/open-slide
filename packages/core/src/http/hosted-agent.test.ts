import { describe, expect, it } from 'vitest';
import { hostedAgentAccess, hostedAgentSlug, isHostedWorkspace } from './hosted-agent.ts';

const headers = (overrides: Record<string, string | undefined> = {}) => ({
  headers: {
    'x-buttons-member': 'user_a',
    'x-buttons-app': 'slides',
    'x-buttons-agent-grant': 'grant',
    'x-buttons-agent-chat': 'https://api.example.com/v1/agents/sarah-greene/chat/app-ticket',
    ...overrides,
  },
});

describe('hostedAgentAccess', () => {
  it('reads the four headers the registry forwards', () => {
    const access = hostedAgentAccess(headers());
    expect(access).toEqual({
      member: 'user_a',
      app: 'slides',
      grant: 'grant',
      chatUrl: 'https://api.example.com/v1/agents/sarah-greene/chat/app-ticket',
    });
    expect(access && hostedAgentSlug(access)).toBe('sarah-greene');
  });

  it.each([
    ['x-buttons-member', undefined],
    ['x-buttons-member', 'user a'],
    ['x-buttons-app', 'Slides'],
    ['x-buttons-agent-grant', undefined],
    ['x-buttons-agent-chat', 'http://api.example.com/v1/agents/a/chat/app-ticket'],
    ['x-buttons-agent-chat', 'not a url'],
  ])('refuses a request whose %s is %s', (name, value) => {
    expect(hostedAgentAccess(headers({ [name]: value }))).toBeNull();
  });

  it('accepts a local registry', () => {
    expect(
      hostedAgentAccess(
        headers({ 'x-buttons-agent-chat': 'http://localhost:8788/v1/agents/a/chat/app-ticket' }),
      ),
    ).not.toBeNull();
  });
});

describe('isHostedWorkspace', () => {
  it('follows VITE_BUTTONS_HOSTED', () => {
    expect(isHostedWorkspace({ VITE_BUTTONS_HOSTED: 'true' })).toBe(true);
    expect(isHostedWorkspace({})).toBe(false);
  });
});
