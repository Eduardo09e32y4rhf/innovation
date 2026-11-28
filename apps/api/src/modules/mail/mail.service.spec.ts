import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createTransportMock, smtpSendMock } = vi.hoisted(() => ({
  createTransportMock: vi.fn(),
  smtpSendMock: vi.fn(),
}));
vi.mock('nodemailer', () => ({ createTransport: createTransportMock }));

import { MailService } from './mail.service';

const ENV_KEYS = [
  'NODE_ENV', 'MAIL_FROM', 'RESEND_API_KEY', 'AWS_SES_REGION', 'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS',
] as const;
const savedEnv = new Map<string, string | undefined>();
const message = { subject: 'Aviso', html: '<p>Conteúdo</p>', text: 'Conteúdo' };

beforeEach(() => {
  savedEnv.clear();
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  smtpSendMock.mockReset().mockResolvedValue({});
  createTransportMock.mockReset().mockReturnValue({ sendMail: smtpSendMock });
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('MailService provider contracts', () => {
  it('envia Resend com payload v1, anexo base64 e limite de tempo', async () => {
    process.env.RESEND_API_KEY = 're_test';
    process.env.MAIL_FROM = 'Innovation <no-reply@example.test>';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);

    await expect(new MailService().send('person@example.test', {
      ...message,
      attachments: [{ filename: 'dados.txt', content: 'olá', contentType: 'text/plain' }],
    })).resolves.toMatchObject({ sent: true, provider: 'resend' });

    const [url, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer re_test');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(body.from).toBe('Innovation <no-reply@example.test>');
    expect(body.to).toEqual(['person@example.test']);
    expect(body.attachments).toEqual([{ filename: 'dados.txt', content: Buffer.from('olá').toString('base64'), content_type: 'text/plain' }]);
  });

  it('assina o pedido SES v2 com SigV4 e encaminha token temporário', async () => {
    process.env.MAIL_FROM = 'no-reply@example.test';
    process.env.AWS_SES_REGION = 'us-east-1';
    process.env.AWS_ACCESS_KEY_ID = 'AKIA_TEST';
    process.env.AWS_SECRET_ACCESS_KEY = 'secret-test';
    process.env.AWS_SESSION_TOKEN = 'session-test';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);

    await expect(new MailService().send('person@example.test', message)).resolves.toMatchObject({ sent: true, provider: 'ses' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://email.us-east-1.amazonaws.com/v2/email/outbound-emails');
    expect(init.method).toBe('POST');
    expect(init.headers.host).toBe('email.us-east-1.amazonaws.com');
    expect(init.headers['x-amz-security-token']).toBe('session-test');
    expect(init.headers['x-amz-content-sha256']).toMatch(/^[a-f0-9]{64}$/);
    expect(init.headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIA_TEST\/\d{8}\/us-east-1\/ses\/aws4_request,/);
    expect(JSON.parse(init.body)).toMatchObject({ FromEmailAddress: 'no-reply@example.test', Destination: { ToAddresses: ['person@example.test'] } });
  });

  it('configura SMTP com limites de conexão e socket e envia conteúdo', async () => {
    process.env.MAIL_FROM = 'no-reply@example.test';
    process.env.SMTP_HOST = 'smtp.example.test';
    process.env.SMTP_USER = 'user';
    process.env.SMTP_PASS = 'secret';
    process.env.SMTP_PORT = '465';
    process.env.SMTP_SECURE = 'true';

    await expect(new MailService().send('person@example.test', message)).resolves.toMatchObject({ sent: true, provider: 'smtp' });
    expect(createTransportMock).toHaveBeenCalledWith({
      host: 'smtp.example.test', port: 465, secure: true,
      auth: { user: 'user', pass: 'secret' }, connectionTimeout: 8000, socketTimeout: 12000,
    });
    expect(smtpSendMock).toHaveBeenCalledWith(expect.objectContaining({ from: 'no-reply@example.test', to: 'person@example.test', subject: 'Aviso' }));
  });

  it('converte falha do provedor em resultado recuperável para o chamador', async () => {
    process.env.RESEND_API_KEY = 're_test';
    process.env.MAIL_FROM = 'no-reply@example.test';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 429, text: async () => 'rate limited' }));

    await expect(new MailService().send('person@example.test', message)).resolves.toMatchObject({
      sent: false, provider: 'resend', error: 'Resend 429: rate limited',
    });
  });
});
