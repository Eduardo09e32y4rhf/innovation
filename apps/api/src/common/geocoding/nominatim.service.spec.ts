import { afterEach, describe, expect, it, vi } from 'vitest';
import { NominatimService } from './nominatim.service';

const makeRedis = () => {
  const cache = new Map<string, string>();
  const setSlot = vi.fn().mockResolvedValue('OK');
  return {
    cache,
    setSlot,
    service: new NominatimService({
      get: async (key: string) => cache.get(key) ?? null,
      set: async (key: string, value: string) => { cache.set(key, value); },
      del: async (key: string) => { cache.delete(key); },
      getStatus: () => true,
      getClient: () => ({ set: setSlot }),
    } as any),
  };
};

afterEach(() => vi.unstubAllGlobals());

describe('NominatimService', () => {
  it('identifies the application, reserves a shared slot and caches successful address searches', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [{ lat: '-23.5505', lon: '-46.6333' }],
    });
    vi.stubGlobal('fetch', fetchMock);
    const { service, setSlot } = makeRedis();

    await expect(service.findCoordinates(' Av. Paulista  ')).resolves.toEqual({ latitude: -23.5505, longitude: -46.6333 });
    await expect(service.findCoordinates('Av. Paulista')).resolves.toEqual({ latitude: -23.5505, longitude: -46.6333 });

    expect(setSlot).toHaveBeenCalledWith('nominatim:public-api:request-slot', '1', 'PX', 1100, 'NX');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(new URL(String(url)).searchParams.get('q')).toBe('Av. Paulista');
    expect(init.headers).toMatchObject({ 'User-Agent': 'InnovationRHConnect/1.0', 'Accept-Language': 'pt-BR' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('uses the same throttled client for reverse lookups and rejects invalid coordinates without network traffic', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ display_name: 'Avenida Paulista, São Paulo', address: { road: 'Avenida Paulista' } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const { service } = makeRedis();

    await expect(service.reverse(Number.NaN, -46.63)).resolves.toBeNull();
    await expect(service.reverse(-23.55, -46.63)).resolves.toMatchObject({ address: { road: 'Avenida Paulista' } });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/reverse?format=json&lat=-23.55&lon=-46.63');
  });

  it('waits for a Redis slot held by another API instance before sending the next request', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => [] });
    vi.stubGlobal('fetch', fetchMock);
    const { service, setSlot } = makeRedis();
    setSlot.mockResolvedValueOnce(null).mockResolvedValueOnce('OK');

    await expect(service.findCoordinates('Campinas')).resolves.toBeNull();

    expect(setSlot).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rechecks the shared cache after waiting so concurrent lookups do not duplicate provider calls', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { ok: true, status: 200, json: async () => [{ lat: '-23.55', lon: '-46.63' }] };
    });
    vi.stubGlobal('fetch', fetchMock);
    const { service, setSlot } = makeRedis();
    setSlot.mockResolvedValueOnce('OK').mockResolvedValueOnce(null);

    const results = await Promise.all([
      service.findCoordinates('Campinas'),
      service.findCoordinates('Campinas'),
    ]);

    expect(results).toEqual([
      { latitude: -23.55, longitude: -46.63 },
      { latitude: -23.55, longitude: -46.63 },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
