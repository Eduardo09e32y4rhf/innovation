import { Injectable } from '@nestjs/common';
import { isRecruiterOnlyAccount } from '../../common/utils/recruiter-account';
import { emptyToNull, normalizeDisplayName } from '../../common/utils/text-normalization';
import { CompaniesRepository } from './companies.repository';
import { UpdateCompanyDto } from './dto/update-company.dto';
import { GeocodingService } from './geocoding.service';

@Injectable()
export class CompaniesService {
  constructor(
    private readonly repository: CompaniesRepository,
    private readonly geocodingService: GeocodingService
  ) {}

  async me(companyId: string) {
    const company = await this.repository.findMe(companyId);
    const missing = this.profileMissingFields(company);
    return { ...company, profileStatus: { complete: missing.length === 0, missing } };
  }

  profileMissingFields(company: any) {
    const required: Array<[string, string]> = [
      ['document', 'CNPJ ou CPF'],
      ['legalName', 'Razão social'],
      ['name', 'Nome fantasia'],
      ['email', 'E-mail da empresa'],
      ['zipCode', 'CEP'],
      ['street', 'Rua / avenida'],
      ['streetNumber', 'Número'],
      ['neighborhood', 'Bairro'],
      ['city', 'Cidade'],
      ['state', 'UF'],
    ];
    return required.filter(([key]) => !String(company?.[key] ?? '').trim()).map(([, label]) => label);
  }

  async isRecruiterOnly(companyId: string) {
    const company = await this.repository.findMe(companyId);
    return isRecruiterOnlyAccount(company.activeModules);
  }

  async updateMe(companyId: string, dto: UpdateCompanyDto) {
    const data: any = {
      ...dto,
      ...(dto.name !== undefined ? { name: normalizeDisplayName(dto.name) } : {}),
      ...(dto.document !== undefined ? { document: emptyToNull(dto.document) } : {}),
      logoUrl: dto.logoUrl === null ? null : dto.logoUrl?.trim(),
    };

    if (dto.street || dto.streetNumber || dto.neighborhood || dto.city || dto.state || dto.zipCode) {
      const fullAddress = [
        dto.street,
        dto.streetNumber,
        dto.neighborhood,
        dto.city,
        dto.state,
        dto.zipCode,
        'Brasil'
      ].filter(Boolean).join(', ');

      data.address = fullAddress;
      const coords = await this.geocodingService.findCoordinates(fullAddress);
      
      if (coords) {
        data.latitude = coords.latitude;
        data.longitude = coords.longitude;
      }
    }

    return this.repository.updateMe(companyId, data);
  }

  getHolidays(companyId: string) {
    return this.repository.getHolidays(companyId);
  }

  updateHolidays(companyId: string, holidays: { name: string; date: string; scope?: 'NATIONAL' | 'STATE' | 'MUNICIPAL' }[]) {
    return this.repository.updateHolidays(companyId, holidays);
  }
}
