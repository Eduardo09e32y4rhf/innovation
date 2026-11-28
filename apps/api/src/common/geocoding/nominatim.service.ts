import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { outboundFetch, TIMEOUT_PUBLIC_LOOKUP_MS } from '../http/outbound';
import { RedisService } from '../redis/redis.service';

const BASE_URL = 'https://nominatim.openstreetmap.org';
const USER_AGENT = 'InnovationRHConnect/1.0';
const CACHE_TTL_SECONDS = 60 * 60 * 24 * 30;
const REQUEST_INTERVAL_MS = 1_100;
const THROTTLE_KEY = 'nominatim:public-api:request-slot';

export interface NominatimReverseResult {
  address?: Record<string, string>;
  display_name?: string;
}

export interface NominatimRequestOptions {
  timeoutMs?: number;
  queueWaitMs?: number;
}

@Injectable()
export class NominatimService {
  private readonly logger = new Logger(NominatimService.name);
  private localNextRequestAt = 0;

  constructor(private readonly redis: RedisService) {}

  async findCoordinates(address: string): Promise<{ latitude: number; longitude: number } | null> {
    const query = address.trim().replace(/\s+/g, ' ');
    if (!query) return null;

    const url = new URL('/search', BASE_URL);
    url.search = new URLSearchParams({ format: 'json', q: query, limit: '1' }).toString();
    const result = await this.request<unknown[]>(url, `search:${query.toLocaleLowerCase('pt-BR')}`);
    if (!Array.isArray(result) || !result.length) return null;

    const latitude = Number((result[0] as { lat?: unknown })?.lat);
    const longitude = Number((result[0] as { lon?: unknown })?.lon);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
    return { latitude, longitude };
  }

  reverse(latitude: number, longitude: number, options: NominatimRequestOptions = {}): Promise<NominatimReverseResult | null> {
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return Promise.resolve(null);
    const params = new URLSearchParams({
      format: 'json',
      lat: String(latitude),
      lon: String(longitude),
      zoom: '18',
      addressdetails: '1',
    });
    return this.request<NominatimReverseResult>(new URL(`/reverse?${params}`, BASE_URL), `reverse:${latitude.toFixed(5)}:${longitude.toFixed(5)}`, options);
  }

  private async request<T>(url: URL, cacheIdentity: string, options: NominatimRequestOptions = {}): Promise<T | null> {
    const cacheKey = `nominatim:cache:${createHash('sha256').update(cacheIdentity).digest('hex')}`;
    const cached = await this.redis.get(cacheKey);
    if (cached !== null) {
      try { return JSON.parse(cached) as T; } catch { await this.redis.del(cacheKey); }
    }

    const slot = await this.waitForRequestSlot(options.queueWaitMs ?? 10_000, cacheKey);
    if ('cached' in slot) {
      if (slot.cached === null) return null;
      try { return JSON.parse(slot.cached) as T; } catch { await this.redis.del(cacheKey); return null; }
    }
    // Outra instância pode ter preenchido o cache enquanto esta chamada esperava o slot.
    const cachedAfterWaiting = await this.redis.get(cacheKey);
    if (cachedAfterWaiting !== null) {
      try { return JSON.parse(cachedAfterWaiting) as T; } catch { await this.redis.del(cacheKey); }
    }

    try {
      const response = await outboundFetch(url, {
        headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'pt-BR' },
      }, { timeoutMs: options.timeoutMs ?? TIMEOUT_PUBLIC_LOOKUP_MS });
      if (!response.ok) {
        this.logger.warn(`Nominatim respondeu HTTP ${response.status}; consulta ignorada.`);
        return null;
      }

      const result = await response.json() as T;
      await this.redis.set(cacheKey, JSON.stringify(result), CACHE_TTL_SECONDS);
      return result;
    } catch (error) {
      this.logger.warn(`Nominatim indisponível; consulta ignorada: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** Reserva um slot global no Redis; em indisponibilidade usa espaçamento por processo. */
  private async waitForRequestSlot(maxWaitMs: number, cacheKey: string): Promise<{ acquired: true } | { acquired: false; cached: string | null }> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (this.redis.getStatus()) {
        try {
          const reserved = await this.redis.getClient().set(THROTTLE_KEY, '1', 'PX', REQUEST_INTERVAL_MS, 'NX');
          if (reserved === 'OK') return { acquired: true };
          await new Promise((resolve) => setTimeout(resolve, 100));
          const cached = await this.redis.get(cacheKey);
          if (cached !== null) return { acquired: false, cached };
          continue;
        } catch {
          // Redis pode cair entre getStatus e SET. A API segue usando o limite local.
        }
      }

      const now = Date.now();
      if (now >= this.localNextRequestAt) {
        this.localNextRequestAt = now + REQUEST_INTERVAL_MS;
        return { acquired: true };
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, this.localNextRequestAt - now)));
      const cached = await this.redis.get(cacheKey);
      if (cached !== null) return { acquired: false, cached };
    }

    this.logger.warn(`Fila do Nominatim excedeu ${maxWaitMs} ms; consulta descartada para evitar sobrecarga do serviço.`);
    return { acquired: false, cached: null };
  }
}
