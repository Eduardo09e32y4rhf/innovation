import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, Equals, IsArray, IsBoolean, IsEmail, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateBy, IsDateString } from 'class-validator';
import { isValidInternationalPhoneInput } from '../international-phone';

export class ApplyJobDto {
  @IsString()
  @MaxLength(180)
  name!: string;

  @IsEmail()
  @MaxLength(240)
  email!: string;

  @IsString()
  @MaxLength(40)
  @ValidateBy({
    name: 'isInternationalPhone',
    validator: {
      validate: isValidInternationalPhoneInput,
      defaultMessage: () => 'Informe um telefone com código do país, DDD/área e número válido (8 a 15 dígitos).',
    },
  })
  phone!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  linkedinUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  coverLetter?: string;

  /** Dados opcionais para a análise de compatibilidade; nunca eliminam a candidatura. */
  @IsOptional()
  @IsString()
  @MaxLength(9)
  postalCode?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100_000_000)
  salaryExpectation?: number;

  @IsOptional()
  @IsDateString()
  availableFrom?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(80)
  yearsExperience?: number;

  @IsOptional()
  @Transform(({ value }) => {
    if (Array.isArray(value)) return value;
    if (typeof value !== 'string') return value;
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch { /* allow comma-separated form input */ }
    return value.split(',').map((item: string) => item.trim()).filter(Boolean);
  })
  @IsArray()
  @ArrayMaxSize(40)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  reportedSkills?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  website?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  source?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  gender?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  race?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  pcd?: string;

  /** RS-C-18: opt-in separado e revogavel do banco de talentos (so vale apos confirmar pelo e-mail). */
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  talentPoolOptIn?: boolean;

  /** RS-D-06: consentimento separado para os dados sensiveis de diversidade (genero, raca, PcD). */
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  sensitiveConsent?: boolean;

  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  @Equals(true, { message: 'Consentimento obrigatorio para enviar a candidatura.' })
  consent!: boolean;
}
