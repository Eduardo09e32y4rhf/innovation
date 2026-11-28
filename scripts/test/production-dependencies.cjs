const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const apiRequire = createRequire(path.resolve(__dirname, '../../apps/api/package.json'));

(async () => {
  // Actual v4 call sites used by Bull's timer manager and ExcelJS's XLSX writer.
  const TimerManager = apiRequire('bull/lib/timer-manager');
  const manager = new TimerManager();
  const id = manager.set('compatibility-test', 60000, () => {});
  manager.clear(id);
  assert.match(id, /^[a-f0-9-]{36}$/);
  const ExcelJS = apiRequire('exceljs');
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Teste'); sheet.addRow([10]);
  sheet.addConditionalFormatting({ ref: 'A1', rules: [{ type: 'dataBar', minLength: 0, maxLength: 100, cfvo: [{ type: 'min' }, { type: 'max' }], color: { argb: 'FF5B2BD6' } }] });
  const bytes = await book.xlsx.writeBuffer();
  const restored = new ExcelJS.Workbook(); await restored.xlsx.load(bytes);
  assert.equal(restored.getWorksheet('Teste').getCell('A1').value, 10);

  const app = require('fastify')({ logger: false });
  try {
    await app.register(require('@fastify/static'), { root: path.resolve(__dirname, '../../apps/web/public'), prefix: '/assets/' });
    await app.register(apiRequire('@fastify/multipart'), { limits: { files: 1, fileSize: 1024 * 1024 } });
    assert.equal((await app.inject('/assets/fonts/inter/Inter-400.ttf')).statusCode, 200);
    assert.equal((await app.inject('/assets/does-not-exist')).statusCode, 404);
  } finally { await app.close(); }

  // SDKs atualizados: exercita as superfícies usadas pela API sem chamar provedores externos.
  const OpenAI = apiRequire('openai');
  const openai = new OpenAI({ apiKey: 'compatibility-test-key', timeout: 15000, maxRetries: 1 });
  assert.equal(typeof openai.moderations.create, 'function');
  assert.equal(typeof openai.chat.completions.create, 'function');

  const baileys = apiRequire('@whiskeysockets/baileys');
  assert.equal(typeof baileys.default, 'function');
  assert.equal(typeof baileys.downloadMediaMessage, 'function');

  const mailer = apiRequire('nodemailer').createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
  try {
    const mail = await mailer.sendMail({ from: 'sender@example.test', to: 'recipient@example.test', subject: 'Compatibility smoke', text: 'ok' });
    assert.deepEqual(mail.envelope.to, ['recipient@example.test']);
    assert.match(mail.message.toString(), /Subject: Compatibility smoke/i);
  } finally { mailer.close(); }

  const maxmind = apiRequire('maxmind');
  assert.equal(typeof maxmind.open, 'function');

  const LokiTransport = apiRequire('winston-loki');
  assert.equal(typeof (LokiTransport.default ?? LokiTransport), 'function');

  const Sentry = apiRequire('@sentry/node');
  Sentry.init({ dsn: '', enabled: false, defaultIntegrations: false });
  await Sentry.close(500);
  console.log('Production dependency compatibility: Bull timers, ExcelJS, Fastify static/multipart, OpenAI, Baileys, Nodemailer, MaxMind, Loki and Sentry passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
