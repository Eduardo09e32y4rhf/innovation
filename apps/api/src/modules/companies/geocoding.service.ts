import { Injectable, Logger } from '@nestjs/common';
import { NominatimService } from '../../common/geocoding/nominatim.service';

@Injectable()
export class GeocodingService {
  private readonly logger = new Logger(GeocodingService.name);

  constructor(private readonly nominatim: NominatimService) {}

  async findCoordinates(address: string): Promise<{ latitude: number; longitude: number } | null> {
    try {
      return await this.nominatim.findCoordinates(address);
    } catch (error) {
      this.logger.error('Error in geocoding service', error);
      return null;
    }
  }
}
