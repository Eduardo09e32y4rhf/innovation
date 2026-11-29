import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export const WORK_MODES = ['PRESENCIAL', 'HIBRIDO', 'REMOTO'] as const;

class JobLanguageTranslationDto {
  @IsOptional()
  @IsString()
  @MaxLength(160)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(12000)
  description?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  requirements?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  benefits?: string[];
}

class JobTranslationsDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => JobLanguageTranslationDto)
  en?: JobLanguageTranslationDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => JobLanguageTranslationDto)
  es?: JobLanguageTranslationDto;
}

class JobFieldsDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => JobTranslationsDto)
  translations?: JobTranslationsDto;

  @IsOptional()
  @IsString()
  @MaxLength(180)
  location?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  employmentType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  salaryRange?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  benefits?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  requirements?: string[];

  @IsOptional()
  @IsIn(['OPEN', 'CLOSED', 'DRAFT', 'PAUSED', 'FILLED'])
  status?: 'OPEN' | 'CLOSED' | 'DRAFT' | 'PAUSED' | 'FILLED';

  @IsOptional()
  @IsString()
  @MaxLength(120)
  department?: string;

  @IsOptional()
  @IsIn(WORK_MODES as unknown as string[])
  workMode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  seniority?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  openings?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  salaryMin?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  salaryMax?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  salaryTarget?: number | null;

  @IsOptional()
  @IsIn(['LOW', 'NORMAL', 'HIGH', 'CRITICAL'])
  urgency?: 'LOW' | 'NORMAL' | 'HIGH' | 'CRITICAL';

  @IsOptional()
  @IsDateString()
  desiredStartDate?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  maxRadiusKm?: number | null;

  @IsOptional()
  @IsBoolean()
  hardRadius?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(2)
  salaryTolerance?: number;

  @IsOptional()
  @IsBoolean()
  hardSalary?: boolean;

  @IsOptional()
  @IsObject()
  matchWeights?: Record<string, number>;

  /** Nota minima da triagem (0 a 100%). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100)
  screeningMinScore?: number | null;

  @IsOptional()
  @IsIn(['FLAG', 'REJECT'])
  screeningAction?: 'FLAG' | 'REJECT' | null;

  /** Roteiro de entrevista: perguntas sugeridas para quem entrevista. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  interviewGuide?: string[];

  /** Documentos exigidos na admissao desta vaga (vazio = kit do tipo de contrato). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(80)
  @ValidateNested({ each: true })
  @Type(() => RequiredDocumentDto)
  requiredDocuments?: RequiredDocumentDto[];

  @IsOptional()
  @IsBoolean()
  salaryHidden?: boolean;

  @IsOptional()
  @IsDateString()
  deadline?: string | null;

  @IsOptional()
  @IsUUID()
  pipelineId?: string | null;

  /** Processo interno: só funcionários da empresa se candidatam (pela matrícula); não aparece no portal público. */
  @IsOptional()
  @IsBoolean()
  isInternal?: boolean;

  /** Vaga confidencial (reposição/substituição): fora das listas públicas, acessível só por link direto. */
  @IsOptional()
  @IsBoolean()
  confidential?: boolean;

  /** Vaga afirmativa para pessoas com deficiencia (PCD). */
  @IsOptional()
  @IsBoolean()
  pcd?: boolean;

  /** Custo fixo do recrutamento desta vaga em reais (anuncios, agencia, testes). Base do custo por contratacao. */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10_000_000)
  costAmount?: number | null;
}

export class CreateJobDto extends JobFieldsDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(12000)
  description!: string;
}

export class RequiredDocumentDto {
  @IsString()
  @MaxLength(60)
  label!: string;

  @IsOptional()
  @IsBoolean()
  required?: boolean;
}

export class UpdateJobDto extends JobFieldsDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(12000)
  description?: string;
}
