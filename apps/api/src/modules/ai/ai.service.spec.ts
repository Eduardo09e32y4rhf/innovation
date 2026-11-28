import { beforeEach, describe, expect, it, vi } from 'vitest';

const { OpenAIMock, setMockClient } = vi.hoisted(() => {
  let mockClient: any;
  const OpenAIMock = vi.fn(function OpenAIConstructor() { return mockClient; });
  return { OpenAIMock, setMockClient: (client: any) => { mockClient = client; } };
});
vi.mock('openai', () => ({ default: OpenAIMock }));

import { AiService } from './ai.service';

describe('AiService OpenAI contract', () => {
  let service: AiService;
  let client: {
    moderations: { create: ReturnType<typeof vi.fn> };
    chat: { completions: { create: ReturnType<typeof vi.fn> } };
  };
  const guardrails = { checkInputSafety: vi.fn(() => ({ allowed: true, sanitizedText: 'entrada validada' })) };
  const usage = { isBudgetAvailable: vi.fn(() => true), recordUsage: vi.fn() };

  beforeEach(() => {
    client = {
      moderations: { create: vi.fn() },
      chat: { completions: { create: vi.fn() } },
    };
    setMockClient(client);
    OpenAIMock.mockClear();
    guardrails.checkInputSafety.mockReset().mockReturnValue({ allowed: true, sanitizedText: 'entrada validada' });
    usage.isBudgetAvailable.mockReset().mockReturnValue(true);
    usage.recordUsage.mockReset();

    const values: Record<string, string> = {
      OPENAI_API_KEY: 'sk-test',
      OPENAI_AI_ENABLED: 'true',
      OPENAI_MODEL_FAST: 'gpt-4o-mini',
      OPENAI_MODEL_REASONING: 'gpt-4o',
    };
    service = new AiService({ get: (key: string) => values[key] } as never, guardrails as never, usage as never);
    expect(OpenAIMock).toHaveBeenCalledWith({ apiKey: 'sk-test', timeout: 15000, maxRetries: 1 });
  });

  it('uses the moderation endpoint with the provided text', async () => {
    client.moderations.create.mockResolvedValue({ results: [{ flagged: true }] });

    await expect(service.moderateText('texto para moderar')).resolves.toMatchObject({ flagged: true });
    // O limite configurado no cliente também cobre a chamada de moderação.
    expect(client.moderations.create).toHaveBeenCalledWith({ input: 'texto para moderar' });
  });

  it('sends structured output through Chat Completions and records token usage', async () => {
    client.chat.completions.create.mockResolvedValue({
      choices: [{ message: { content: '{"ok":true}' } }],
      usage: { prompt_tokens: 12, completion_tokens: 4 },
    });
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };

    await expect(service.generateStructured<{ ok: boolean }>('system', 'user input', 'reply', schema, {
      tenantId: 'company-1', actorId: 'user-1',
    })).resolves.toEqual({ ok: true });

    expect(client.chat.completions.create).toHaveBeenCalledWith({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'entrada validada' },
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'reply', strict: true, schema } },
      temperature: 0.2,
    }, { timeout: 15000 });
    expect(usage.recordUsage).toHaveBeenCalledWith('company-1', 12, 4, { actorId: 'user-1' });
  });

  it('keeps the deterministic fallback when OpenAI fails', async () => {
    client.chat.completions.create.mockRejectedValue(new Error('network unavailable'));

    await expect(service.generateStructured('system', 'user input', 'reply', {}, { fallbackData: { ok: false } }))
      .resolves.toEqual({ ok: false });
    expect(usage.recordUsage).not.toHaveBeenCalled();
  });
});
