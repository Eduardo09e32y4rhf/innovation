import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'crypto';
import { MercadoPagoService } from './mercadopago.service';

const make = (values: Record<string, string>) => new MercadoPagoService(new ConfigService(values));
const sign = (secret: string, dataId: string, requestId: string, ts: string) =>
  crypto.createHmac('sha256', secret).update(`id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`).digest('hex');

afterEach(() => vi.unstubAllGlobals());

describe('MercadoPagoService', () => {
  it('detecta modo pelo prefixo do token', () => {
    expect(make({}).mode()).toBe('unconfigured');
    expect(make({ MERCADOPAGO_ACCESS_TOKEN: 'TEST-123' }).mode()).toBe('sandbox');
    expect(make({ MERCADOPAGO_ACCESS_TOKEN: 'APP_USR-123' }).mode()).toBe('production');
  });

  it('valida a assinatura do webhook', () => {
    const service = make({ MERCADOPAGO_WEBHOOK_SECRET: 'segredo' });
    const ts = String(Date.now());
    const v1 = sign('segredo', 'ABC123', 'req-1', ts);
    expect(service.verifySignature({ signature: `ts=${ts},v1=${v1}`, requestId: 'req-1', dataId: 'ABC123' })).toBe(true);
    expect(service.verifySignature({ signature: `ts=${ts},v1=${v1}`, requestId: 'req-2', dataId: 'ABC123' })).toBe(false);
    expect(service.verifySignature({ signature: `ts=${ts},v1=deadbeef`, requestId: 'req-1', dataId: 'ABC123' })).toBe(false);
    expect(service.verifySignature({ requestId: 'req-1', dataId: 'ABC123' })).toBe(false);
  });

  it('rejeita replay: ts fora da janela de 5 min (ms ou s), aceita ts em segundos recente', () => {
    const service = make({ MERCADOPAGO_WEBHOOK_SECRET: 'segredo' });
    const old = String(Date.now() - 10 * 60 * 1000);
    expect(service.verifySignature({ signature: `ts=${old},v1=${sign('segredo', 'A1', 'r', old)}`, requestId: 'r', dataId: 'A1' })).toBe(false);
    const oldSeconds = String(Math.floor(Date.now() / 1000) - 3600);
    expect(service.verifySignature({ signature: `ts=${oldSeconds},v1=${sign('segredo', 'A1', 'r', oldSeconds)}`, requestId: 'r', dataId: 'A1' })).toBe(false);
    const recentSeconds = String(Math.floor(Date.now() / 1000));
    expect(service.verifySignature({ signature: `ts=${recentSeconds},v1=${sign('segredo', 'A1', 'r', recentSeconds)}`, requestId: 'r', dataId: 'A1' })).toBe(true);
  });

  it('rejeita assinatura quando não há segredo configurado', () => {
    expect(make({}).verifySignature({ signature: 'ts=1,v1=aa', requestId: 'r', dataId: '1' })).toBe(false);
  });

  it('mapeia status: só estorno/chargeback cancelam; recusa mantém a fatura aberta', () => {
    const service = make({});
    expect(service.mapStatus('approved')).toBe('PAID');
    expect(service.mapStatus('pending')).toBe('OPEN');
    expect(service.mapStatus('rejected')).toBe('OPEN');
    expect(service.mapStatus('refunded')).toBe('CANCELED');
    expect(service.mapStatus('charged_back')).toBe('CANCELED');
  });

  it('sem token, chamadas à API falham com erro claro (nunca resposta vazia)', async () => {
    await expect(make({}).getPayment('1')).rejects.toThrow(/MERCADOPAGO_ACCESS_TOKEN/);
  });

  it('cria preferencia com autenticacao, idempotencia e URLs de retorno no contrato esperado', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201, statusText: 'Created', json: async () => ({ id: 'pref-1', init_point: 'https://checkout.test/pref-1' }) });
    vi.stubGlobal('fetch', fetchMock);
    const service = make({ MERCADOPAGO_ACCESS_TOKEN: 'APP_USR-test', APP_URL: 'https://app.example.test' });

    await expect(service.createCheckoutPreference({ title: 'Plano RH', amount: 49.9, externalReference: 'invoice-1', payerEmail: 'billing@example.test', successPath: '/pagamento/sucesso' }))
      .resolves.toMatchObject({ id: 'pref-1' });

    const [url, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(url).toBe('https://api.mercadopago.com/checkout/preferences');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer APP_USR-test');
    expect(init.headers['X-Idempotency-Key']).toBe('pref:invoice-1');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(body.items).toEqual([{ id: 'invoice-1', title: 'Plano RH', quantity: 1, currency_id: 'BRL', unit_price: 49.9 }]);
    expect(body.notification_url).toBe('https://app.example.test/api/finance/webhook/mercadopago');
    expect(body.back_urls.success).toBe('https://app.example.test/pagamento/sucesso');
    expect(body.auto_return).toBe('approved');
  });

  it('envia estorno com chave idempotente estavel e valor parcial', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201, statusText: 'Created', json: async () => ({ id: 42, status: 'approved' }) });
    vi.stubGlobal('fetch', fetchMock);
    await expect(make({ MERCADOPAGO_ACCESS_TOKEN: 'APP_USR-test' }).refund('pay/42', 12.5, 'refund-op-7'))
      .resolves.toEqual({ id: 42, status: 'approved' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.mercadopago.com/v1/payments/pay%2F42/refunds');
    expect(init.method).toBe('POST');
    expect(init.headers['X-Idempotency-Key']).toBe('refund-op-7');
    expect(JSON.parse(init.body)).toEqual({ amount: 12.5 });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});
