import { Global, Module } from '@nestjs/common';
import { NominatimService } from '../geocoding/nominatim.service';
import { RedisService } from './redis.service';

@Global()
@Module({
  providers: [RedisService, NominatimService],
  exports: [RedisService, NominatimService],
})
export class RedisModule {}
