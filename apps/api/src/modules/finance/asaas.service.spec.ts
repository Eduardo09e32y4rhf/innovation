import { afterEach, describe, expect, it, vi } from 'vitest';
import { AsaasService } from './asaas.service';

const config = (values: Record<string, string>) => ({ get: (key: string) => values[key] }) as any;

afterEach(() => vi.unstubAllGlobals());

describe('AsaasService provider contract', () => {
  it('sends the access token, JSON payload and bounded request signal to the configured API', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ id: 'cus_123' }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const service = new AsaasService(config({
      ASAAS_API_KEY: 'key_test_123',
      ASAAS_API_URL: 'https://sandbox.example.test/v3/',
    }));

    await expect(service.createCustomer({ name: 'Empresa Teste', cpfCnpj: '12345678901' }))
      .resolves.toEqual({ id: 'cus_123' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://sandbox.example.test/v3/customers');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      'Content-Type': 'application/json',
      access_token: 'key_test_123',
      'User-Agent': 'Innovation-RH/1.0',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body)).toEqual({ name: 'Empresa Teste', cpfCnpj: '12345678901' });
  });

  it('preserves the explicit default that applies subscription changes to pending payments', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'sub_123' }) });
    vi.stubGlobal('fetch', fetchMock);
    const service = new AsaasService(config({ ASAAS_API_KEY: 'key_test_123', ASAAS_API_URL: 'https://sandbox.example.test/v3' }));

    await service.updateSubscription('sub/123', { value: 99.9 });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://sandbox.example.test/v3/subscriptions/sub%2F123');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ value: 99.9, updatePendingPayments: true });
  });

  it('distinguishes definitive provider validation errors from transient server failures', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 422, statusText: 'Unprocessable', json: async () => ({ errors: [{ description: 'CPF inválido' }] }) })
      .mockResolvedValueOnce({ ok: false, status: 503, statusText: 'Unavailable', json: async () => ({ errors: [{ description: 'temporarily unavailable' }] }) });
    vi.stubGlobal('fetch', fetchMock);
    const service = new AsaasService(config({ ASAAS_API_KEY: 'key_test_123', ASAAS_API_URL: 'https://sandbox.example.test/v3' }));

    await expect(service.createCustomer({ name: 'Empresa Teste', cpfCnpj: '1' })).rejects.toThrow('Asaas recusou: CPF inválido');
    await expect(service.createCustomer({ name: 'Empresa Teste', cpfCnpj: '1' })).rejects.toThrow('Asaas: temporarily unavailable');
  });
});
