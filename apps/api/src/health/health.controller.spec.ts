import { HttpException } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../database/prisma.service';
import { RedisService } from '../common/redis/redis.service';
import { HealthController } from './health.controller';

const make = (query: () => Promise<unknown>, redisUp = true) =>
  new HealthController({ $queryRaw: query } as never, { getStatus: () => redisUp } as never);

async function httpApp(query: () => Promise<unknown>, redisUp: boolean): Promise<NestFastifyApplication> {
  const moduleRef = await Test.createTestingModule({
    controllers: [HealthController],
    providers: [
      { provide: PrismaService, useValue: { $queryRaw: query } },
      { provide: RedisService, useValue: { getStatus: () => redisUp } },
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

describe('HealthController', () => {
  it('live nao depende de banco nem Redis', () => {
    const query = vi.fn();
    expect(make(query, false).live().status).toBe('ok');
    expect(query).not.toHaveBeenCalled();
  });

  it('ready: banco ok -> 200, Redis fora e apenas degradado', async () => {
    const res = await make(async () => 1, false).ready();
    expect(res).toMatchObject({ status: 'ok', redis: { status: 'degraded (optional)' } });
  });

  it('ready: banco fora -> 503', async () => {
    const err = await make(async () => { throw new Error('ECONNREFUSED'); }).ready().catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(503);
  });

  it('banco pendurado nao pendura o health: responde 503 em ~2s', async () => {
    vi.useFakeTimers();
    const pending = make(() => new Promise(() => undefined)).check().catch((e) => e);
    await vi.advanceTimersByTimeAsync(2100);
    const err = await pending;
    vi.useRealTimers();
    expect((err as HttpException).getStatus()).toBe(503);
  });
});

describe('HealthController HTTP (Nest + Fastify)', () => {
  it('GET /health/live retorna 200 sem consultar dependências', async () => {
    const query = vi.fn().mockRejectedValue(new Error('database unavailable'));
    const app = await httpApp(query, false);
    try {
      const response = await app.inject({ method: 'GET', url: '/health/live' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ status: 'ok' });
      expect(query).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('GET /health/ready retorna 200 com banco acessível e Redis degradado', async () => {
    const app = await httpApp(async () => 1, false);
    try {
      const response = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ status: 'ok', database: { status: 'ok' }, redis: { status: 'degraded (optional)' } });
    } finally { await app.close(); }
  });

  it('GET /health/ready retorna 503 quando o banco está indisponível', async () => {
    const app = await httpApp(async () => { throw new Error('ECONNREFUSED'); }, true);
    try {
      const response = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ status: 'error', database: { status: 'error' } });
    } finally { await app.close(); }
  });
});
