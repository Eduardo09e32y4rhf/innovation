import { NominatimService, type NominatimRequestOptions } from '../../common/geocoding/nominatim.service';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import type { JwtUser } from '../../common/types/auth.types';
import { ManualTimeTrackDto } from './dto/manual-time-track.dto';
import { RegisterTimeDto } from './dto/register-time.dto';
import { UpdateTimeTrackDto } from './dto/update-time-track.dto';
import { TimeTrackRepository } from './time-track.repository';
import { RedisService } from '../../common/redis/redis.service';
import { WorkScheduleRulesService } from './work-schedule-rules.service';
import { TimeCalculationRulesService } from './time-calculation-rules';
import { getOvertimePolicy } from './overtime-policy';
import { PrismaService } from '../../database/prisma.service';
import { getDistanceInMeters } from '../../common/utils/geo.utils';
import { saoPauloDayOfWeek, toDateOnly } from '../../common/utils/date.utils';
import { TimeZoneService } from '../../common/services/timezone.service';
import { assertTimePeriodOpen } from './period-lock';

interface ReverseGeocodeOptions extends NominatimRequestOptions {
  includePostcode?: boolean;
}

const REASON_LABEL: Record<string, string> = {
  ajuste_erro_marcacao: 'AJUSTE - ERRO MARCAÇÃO',
  ajuste_atestado_integral: 'ATESTADO INTEGRAL',
  ajuste_feriado: 'FERIADO',
  ajuste_abono_atestado_horas: 'ABONO - ATESTADO DE HORAS',
  ajuste_folga_dsr: 'FOLGA',
  ajuste_abono_folga: 'ABONO - FOLGA (BANCO)',
  ajuste_abono_banco_saida_antecipada: 'ABONO - BANCO SAÍDA ANTECIPADA',
  ajuste_abono_atraso: 'ABONO - ATRASO',
  ajuste_suspensao: 'SUSPENSÃO',
};

export interface RegisterContext {
  geo?: { outOfFence: boolean; reason?: string; address?: string | null };
  result?: { type?: string; timestamp?: Date; workDate?: Date; trackId?: string };
}

@Injectable()
export class TimeTrackService implements OnApplicationBootstrap {
  constructor(
    private readonly repository: TimeTrackRepository,
    private readonly redis: RedisService,
    private readonly rulesService: WorkScheduleRulesService,
    private readonly timeCalcRules: TimeCalculationRulesService,
    private readonly prisma: PrismaService,
    private readonly tzService: TimeZoneService,
    @Optional() private readonly nominatim?: NominatimService,
  ) {}

  private readonly PUNCH_LOCK_TTL = 8;

  private async getStreetName(latitude: number, longitude: number, options: ReverseGeocodeOptions = {}): Promise<string | null> {
    try {
      const { includePostcode = true, ...requestOptions } = options;
      const data = await this.nominatim?.reverse(latitude, longitude, { timeoutMs: 5_000, queueWaitMs: 500, ...requestOptions });
      const addr = data?.address;
      if (addr) {
        const road = addr.road || addr.pedestrian || addr.street || '';
        const suburb = addr.suburb || addr.neighbourhood || addr.city_district || '';
        const city = addr.city || addr.town || addr.village || '';
        const postcode = includePostcode ? addr.postcode || '' : '';
        const parts = [road, suburb, city, postcode].filter(Boolean);
        if (parts.length > 0) return parts.join(' - ');
      }
      return data?.display_name || null;
    } catch (e) {
      this.logger.error(`Nominatim Geocoding error: ${String(e)}`);
    }
    return null;
  }

  /** Usado pelo registro de ponto para compartilhar fila, cache e limite do Nominatim. */
  reverseGeocode(latitude: number, longitude: number, options: ReverseGeocodeOptions = {}): Promise<string | null> {
    return this.getStreetName(latitude, longitude, options);
  }
  private readonly logger = new Logger(TimeTrackService.name);

  async list(companyId: string, actor: JwtUser, month?: string) {
    const { start, end } = this.resolveMonth(month);
    if (actor.role === 'ADMIN' || actor.role === 'RH' || actor.role === 'DEV' || actor.role === 'CONSULTA') {
      const tracks = await this.repository.list(companyId, start, end);
      return this.filterRestrictedTracks(tracks, actor);
    }
    if (actor.role === 'GESTOR') {
      const tracks = await this.repository.listForManager(companyId, actor.sub, actor.email, start, end);
      return this.filterRestrictedTracks(tracks, actor);
    }
    const employee = await this.repository.findEmployeeByUserId(companyId, actor.sub, actor.email);
    if (!employee || !this.canAccessEmployee(actor, employee)) return [];
    return this.repository.listForEmployee(companyId, employee.id, start, end);
  }

  async listEmployeeMonth(companyId: string, actor: JwtUser, employeeId: string, month?: string) {
    await this.ensureCanAccessEmployee(companyId, actor, employeeId);
    const { start, end } = this.resolveMonth(month);
    return this.repository.listEmployeeMonth(companyId, employeeId, start, end);
  }

  async manual(companyId: string, actor: JwtUser, dto: ManualTimeTrackDto) {
    try {
      const employee = await this.ensureCanAccessEmployee(companyId, actor, dto.employeeId);
      const date = this.parseDateOnly(dto.date, 'Invalid date');
      this.validateEmployeeDateRange(employee, date);
      await assertTimePeriodOpen(this.prisma, companyId, employee.id, date);

      // Validação de Interjornada da CLT (11h mínimas)
      if (dto.entry) {
         const previousDate = new Date(date);
         previousDate.setDate(previousDate.getDate() - 1);
         const previousTrack = await this.repository.findByEmployeeDate(companyId, employee.id, previousDate);
         
         if (previousTrack && previousTrack.exit) {
            const entryTime = this.tzService.parseFromBRT(dto.entry);
            
            if (!isNaN(entryTime.getTime())) {
               const exitTime = previousTrack.exit;
               const diffHours = (entryTime.getTime() - exitTime.getTime()) / (1000 * 60 * 60);
               
               if (diffHours > 0 && diffHours < 11) {
                  const isFullDayAdjustment = dto.reason?.toLowerCase().includes('atestado') || dto.reason?.toLowerCase().includes('licença') || dto.reason?.toLowerCase().includes('abono');
                  if (!isFullDayAdjustment) {
                      throw new BadRequestException(`Erro de Interjornada: O descanso foi de apenas ${diffHours.toFixed(1)}h. A CLT exige 11h minimas.`);
                  }
               }
            }
         }
      }
      const isFutureAllowed = dto.reason === 'ajuste_atestado_integral' || dto.reason === 'ajuste_feriado' || dto.reason === 'ajuste_suspensao' || dto.reason === 'ajuste_folga_dsr' || dto.reason === 'ajuste_abono_folga' || dto.reason === 'ajuste_abono_banco_saida_antecipada' || dto.reason === 'ajuste_abono_atraso' || dto.reason === 'ajuste_abono_atestado_horas';
      this.validateManualTimestamp(employee, dto.entry, dto.lunchStart, dto.lunchReturn, dto.exit, date, isFutureAllowed);
      
      return await this.applyManual(companyId, actor, employee, dto.date, dto);
    } catch (error: any) {
      if (error instanceof BadRequestException || error instanceof ForbiddenException || error instanceof NotFoundException || error instanceof ConflictException) {
        throw error;
      }
      throw new BadRequestException(error.message || 'Erro ao lançar ponto manual. Verifique os dados fornecidos.');
    }
  }

  async register(companyId: string, actor: JwtUser, dto: RegisterTimeDto, ctx?: RegisterContext) {
    if (actor.role === 'DEV' || actor.role === 'COMERCIAL' || actor.role === 'CONSULTA') {
      throw new ForbiddenException('Este perfil nao bate ponto');
    }
    const isManual = Boolean(dto.manualReason);
    if (isManual && !dto.type) throw new BadRequestException('Informe qual marcacao manual sera ajustada.');
    
    const employee = isManual && dto.employeeId
      ? await this.ensureCanAccessEmployee(companyId, actor, dto.employeeId)
      : await this.repository.findEmployeeByUserId(companyId, actor.sub, actor.email);
    
    if (!employee) throw new ForbiddenException('Seu usuário ainda não está vinculado a um funcionário ativo. Procure o RH.');
    if (employee.userId && employee.userId !== actor.sub) throw new ForbiddenException('Este funcionario ja esta vinculado a outro usuario. Procure o RH.');
    if (!employee.userId) await this.repository.updateEmployeeUserLink(companyId, employee.id, actor.sub);
    if (employee.status !== 'ACTIVE') throw new ForbiddenException('Funcionario desligado ou inativo nao pode bater ponto.');

    let targetDate: Date;
    let timestampToRecord: Date;

    if (!isManual) {
      if (dto.timestamp) throw new ForbiddenException('Ponto regular nao permite alterar data/hora. Use ajuste manual para correcoes.');
      const now = new Date();
      targetDate = toDateOnly(now);
      timestampToRecord = now;
      this.validateEmployeeDateRange(employee, targetDate);
    } else {
      timestampToRecord = new Date(dto.timestamp!);
      if (Number.isNaN(timestampToRecord.getTime())) throw new BadRequestException('Invalid timestamp');
      targetDate = toDateOnly(timestampToRecord);
      this.validateEmployeeDateRange(employee, targetDate);
      const targetDateStr = targetDate.toISOString().slice(0, 10);
      const isFutureAllowed = dto.manualReason === 'ajuste_atestado_integral' || dto.manualReason === 'ajuste_feriado' || dto.manualReason === 'ajuste_suspensao' || dto.manualReason === 'ajuste_folga_dsr' || dto.manualReason === 'ajuste_abono_folga' || dto.manualReason === 'ajuste_abono_banco_saida_antecipada' || dto.manualReason === 'ajuste_abono_atraso' || dto.manualReason === 'ajuste_abono_atestado_horas';
      this.validateManualTimestamp(employee, undefined, undefined, undefined, undefined, targetDate, isFutureAllowed);
    }

    await assertTimePeriodOpen(this.prisma, companyId, employee.id, targetDate);

    const dateStr = targetDate.toISOString().slice(0, 10);
    const lockKey = `punch-lock:${companyId}:${employee.id}:${dateStr}`;
    const acquired = await this.redis.acquireLock(lockKey, this.PUNCH_LOCK_TTL);
    if (!acquired) throw new BadRequestException('Batida de ponto ja esta sendo processada. Tente novamente em instantes.');

    try {
      let type: any = dto.type;
      if (!isManual) {
        type = await this.resolveNextPunchType(companyId, employee.id, targetDate);
        if (!type) throw new BadRequestException('Todas as marcacoes de hoje ja foram registradas.');
      } else {
        if (!type) throw new BadRequestException('Informe qual marcacao sera ajustada.');
      }
      const field = this.typeToField(type!);

      const currentTrack = await this.repository.findByEmployeeDate(companyId, employee.id, targetDate);

      const { employeeForCalculation, rule, holiday } = await this.resolveCalculationContext(companyId, employee, targetDate);

      const calculation = this.timeCalcRules.calculateTotals(
        {
          entryTime: field === 'entry' ? timestampToRecord : currentTrack?.entry,
          lunchStartTime: field === 'lunchStart' ? timestampToRecord : currentTrack?.lunchStart,
          lunchReturnTime: field === 'lunchReturn' ? timestampToRecord : currentTrack?.lunchReturn,
          exitTime: field === 'exit' ? timestampToRecord : currentTrack?.exit,
          workDate: targetDate,
          manualReason: dto.manualReason,
          // 'APPROVED' tambem e o valor padrao de quem nao precisa de aprovacao: autorizacao real tem aprovador registrado.
          overtimeAuthorized: currentTrack?.overtimeApprovalStatus === 'APPROVED' && Boolean(currentTrack?.overtimeApprovedByUserId),
        },
        employeeForCalculation,
        rule,
        holiday,
      );

      const { policy: overtimeHandling } = await getOvertimePolicy(this.prisma, companyId);
      const overtimeTotal = calculation.overtime50Minutes + calculation.overtime100Minutes;
      const overtimeToBank = overtimeHandling === 'BANK' ? overtimeTotal : 0;

      const updateData: any = {
        companyId,
        entry: calculation.sortedTimestamps?.entryTime || (field === 'entry' ? timestampToRecord : currentTrack?.entry),
        lunchStart: calculation.sortedTimestamps?.lunchStartTime || (field === 'lunchStart' ? timestampToRecord : currentTrack?.lunchStart),
        lunchReturn: calculation.sortedTimestamps?.lunchReturnTime || (field === 'lunchReturn' ? timestampToRecord : currentTrack?.lunchReturn),
        exit: calculation.sortedTimestamps?.exitTime || (field === 'exit' ? timestampToRecord : currentTrack?.exit),
        totalWorked: calculation.totalWorkedMinutes,
        dailyBalance: calculation.dailyBalanceMinutes,
        overtime50Minutes: calculation.overtime50Minutes,
        overtime100Minutes: calculation.overtime100Minutes,
        nightShiftMinutes: calculation.nightShiftMinutes,
        incidentType: calculation.incidentType,
        lateMinutes: calculation.lateMinutes,
        earlyLeaveMinutes: calculation.earlyLeaveMinutes,
        absenceMinutes: calculation.absenceMinutes,
        overtimeExceedsLimit: calculation.overtimeExceedsLimit,
        overtimeApprovalStatus: calculation.overtimeApprovalNeeded ? 'PENDING' : 'APPROVED',
        overtimeHandling,
        overtimeBankMinutes: overtimeToBank,
        overtimePaymentMinutes: overtimeTotal - overtimeToBank,
      };

      if (!isManual) {
        updateData.observation = null;
        if (dto.latitude !== undefined) updateData.latitude = dto.latitude;
        if (dto.longitude !== undefined) updateData.longitude = dto.longitude;
        
        if (ctx?.geo) {
          if (ctx.geo.address) updateData.locationAddress = ctx.geo.address;
          if (ctx.geo.outOfFence) {
            updateData.manualStatus = 'pending';
            updateData.manualReason = ctx.geo.reason ?? 'Ponto fora da area permitida';
          }
        } else {
        // GEOFENCING LOGIC
        let isOutOfLocation = false;
        let distanceVal = 0;

        if (!employee.allowExternalWork && dto.latitude && dto.longitude) {
          const company = await this.prisma.company.findUnique({ where: { id: companyId }, select: { latitude: true, longitude: true, radiusTolerance: true } });
          if (company?.latitude && company?.longitude) {
            const distance = getDistanceInMeters(dto.latitude, dto.longitude, company.latitude, company.longitude);
            const tolerance = company.radiusTolerance || 150;
            if (distance > tolerance) {
              isOutOfLocation = true;
              distanceVal = Math.round(distance);
              await this.repository.createGeofenceNotification(companyId, employee as any, dateStr, timestampToRecord.toLocaleTimeString('pt-BR', {hour:'2-digit',minute:'2-digit'}), distance);
            }
          }
        }

        if (isOutOfLocation) {
          updateData.manualStatus = 'pending';
          updateData.manualReason = 'Ponto fora do local permitido (' + distanceVal + 'm)';

          if (dto.latitude && dto.longitude) {
             // Geocodificacao e HTTP externo: limite de 2s para nao travar o botao de bater ponto.
             const address = await Promise.race([
               this.getStreetName(dto.latitude, dto.longitude).catch(() => null),
               new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
             ]);
             updateData.observation = 'BATIDA FACIAL - ENDERECO: ' + (address || 'Desconhecido');
          }
        }

        }      } else {
        updateData.observation = dto.observation ?? `Lancamento manual - ${dto.manualReason}`;
        if (dto.latitude !== undefined) updateData.latitude = dto.latitude;
        if (dto.longitude !== undefined) updateData.longitude = dto.longitude;
        updateData.manualReason = dto.manualReason;
        updateData.manualStatus = 'pending';
      }

      const saved = await this.repository.upsert(employee.id, targetDate, updateData);
      if (ctx) ctx.result = { type, timestamp: timestampToRecord, workDate: targetDate, trackId: saved.id };
      await this.syncCalculatedOccurrences(companyId, saved);
      return saved;
    } finally {
      await this.redis.releaseLock(lockKey);
    }
  }

  async update(companyId: string, actor: JwtUser, id: string, dto: UpdateTimeTrackDto) {
    const current = await this.repository.findById(companyId, id);
    if (!current) throw new NotFoundException('Time track not found');
    
    await this.ensureCanAccessEmployee(companyId, actor, current.employeeId);
    await assertTimePeriodOpen(this.prisma, companyId, current.employeeId, current.date);

    const employee = await this.prisma.employee.findUnique({ where: { id: current.employeeId } });
    if (!employee) throw new NotFoundException('Employee not found');

    const { employeeForCalculation, rule, holiday } = await this.resolveCalculationContext(companyId, employee, current.date);

    const nextEntry = dto.entry !== undefined ? this.parseOptionalDate(dto.entry) : current.entry;
    const nextLunchStart = dto.lunchStart !== undefined ? this.parseOptionalDate(dto.lunchStart) : current.lunchStart;
    const nextLunchReturn = dto.lunchReturn !== undefined ? this.parseOptionalDate(dto.lunchReturn) : current.lunchReturn;
    const nextExit = dto.exit !== undefined ? this.parseOptionalDate(dto.exit) : current.exit;
    const nextObservation = dto.observation !== undefined ? (dto.observation?.trim() || null) : current.observation;

    const calculation = this.timeCalcRules.calculateTotals(
      {
        entryTime: nextEntry,
        lunchStartTime: nextLunchStart,
        lunchReturnTime: nextLunchReturn,
        exitTime: nextExit,
        workDate: current.date,
        manualReason: current.manualReason,
        overtimeAuthorized: current.overtimeApprovalStatus === 'APPROVED' && Boolean(current.overtimeApprovedByUserId),
      },
      employeeForCalculation,
      rule,
      holiday,
    );

    const updateData = {
      entry: calculation.sortedTimestamps?.entryTime ?? nextEntry,
      lunchStart: calculation.sortedTimestamps?.lunchStartTime ?? nextLunchStart,
      lunchReturn: calculation.sortedTimestamps?.lunchReturnTime ?? nextLunchReturn,
      exit: calculation.sortedTimestamps?.exitTime ?? nextExit,
      observation: nextObservation,
      totalWorked: calculation.totalWorkedMinutes,
      dailyBalance: calculation.dailyBalanceMinutes,
      overtime50Minutes: calculation.overtime50Minutes,
      overtime100Minutes: calculation.overtime100Minutes,
      nightShiftMinutes: calculation.nightShiftMinutes,
      incidentType: calculation.incidentType,
      lateMinutes: calculation.lateMinutes,
      earlyLeaveMinutes: calculation.earlyLeaveMinutes,
      absenceMinutes: calculation.absenceMinutes,
      overtimeExceedsLimit: calculation.overtimeExceedsLimit,
      overtimeApprovalStatus: calculation.overtimeApprovalNeeded && current.overtimeApprovalStatus === 'REJECTED' ? 'REJECTED'
        : calculation.overtimeApprovalNeeded && current.overtimeApprovalStatus !== 'APPROVED' ? 'PENDING' : 'APPROVED',
      overtimeHandling: current.overtimeHandling,
      overtimeBankMinutes: current.overtimeHandling === 'BANK' ? (calculation.overtime50Minutes + calculation.overtime100Minutes) : (current.overtimeHandling === 'SPLIT' ? Math.floor((calculation.overtime50Minutes + calculation.overtime100Minutes) / 2) : 0),
      overtimePaymentMinutes: current.overtimeHandling === 'PAYMENT' ? (calculation.overtime50Minutes + calculation.overtime100Minutes) : (current.overtimeHandling === 'SPLIT' ? Math.ceil((calculation.overtime50Minutes + calculation.overtime100Minutes) / 2) : 0),
    };

    const result = await this.repository.update(companyId, id, updateData);
    if (!result.count) throw new NotFoundException('Time track not found');
    const saved = await this.repository.findById(companyId, id);
    if (saved) await this.syncCalculatedOccurrences(companyId, saved);
    return saved;
  }

  /**
   * Correcao unica dos dias gravados com o dia da semana deslocado (segunda tratada como domingo).
   * Roda em segundo plano depois de subir, uma vez (marcador no Redis), nos ultimos 120 dias; e idempotente.
   */
  onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    void this.backfillWeekdayFix();
  }

  private async backfillWeekdayFix() {
    const flag = 'fix:time-track-weekday:v1';
    try {
      if (await this.redis.get(flag)) return;
      const to = new Date();
      const from = new Date(to.getTime() - 120 * 86400000);
      const companies = await this.prisma.timeTrack.findMany({ where: { date: { gte: from, lte: to } }, distinct: ['companyId'], select: { companyId: true } });
      let total = 0;
      for (const { companyId } of companies) total += (await this.recalculateRange(companyId, from, to)).recalculated;
      await this.redis.set(flag, new Date().toISOString());
      this.logger.log(`Correcao do dia da semana no ponto: ${total} registros recalculados.`);
    } catch (error) {
      this.logger.warn(`Correcao do dia da semana no ponto adiada: ${(error as Error).message}`);
    }
  }

  /**
   * Refaz os totais dos registros do periodo a partir das marcacoes (mesmo calculo do update()).
   * Corrige dias gravados com calculo antigo. Periodo fechado e ajuste de banco de horas ficam como estao.
   */
  async recalculateRange(companyId: string, from: Date, to: Date, employeeId?: string) {
    const tracks = await this.prisma.timeTrack.findMany({
      where: { companyId, date: { gte: from, lte: to }, ...(employeeId ? { employeeId } : {}) },
      select: { id: true, manualReason: true },
    });
    const system = { sub: 'system', role: 'ADMIN', companyId } as JwtUser;
    const bank = new Set(['ajuste_folga_dsr', 'ajuste_abono_folga', 'ajuste_abono_banco_saida_antecipada', 'ajuste_abono_atraso']);
    let recalculated = 0, skipped = 0;
    for (const track of tracks) {
      if (track.manualReason && bank.has(track.manualReason)) { skipped++; continue; }
      try { await this.update(companyId, system, track.id, {} as UpdateTimeTrackDto); recalculated++; } catch { skipped++; }
    }
    return { recalculated, skipped };
  }

  async listPending(companyId: string, actor: JwtUser) {
    if (actor.role === 'ADMIN' || actor.role === 'RH' || actor.role === 'DEV') {
      const tracks = await this.repository.listPending(companyId);
      return this.filterRestrictedTracks(tracks, actor);
    }
    if (actor.role === 'GESTOR') {
      const tracks = await this.repository.listPendingForManager(companyId, actor.sub, actor.email);
      return this.filterRestrictedTracks(tracks, actor);
    }
    return [];
  }

  async approveOvertime(
    companyId: string,
    actor: JwtUser,
    id: string,
    approve: boolean,
    handling?: 'BANK' | 'PAYMENT' | 'SPLIT',
  ) {
    if (!['ADMIN', 'RH', 'GESTOR', 'DEV'].includes(actor.role)) {
      throw new ForbiddenException('Only managers can approve overtime');
    }

    const track = await this.repository.findById(companyId, id);
    if (!track) throw new NotFoundException('Time track not found');
    await assertTimePeriodOpen(this.prisma, companyId, track.employeeId, track.date);

    const totalOvertime = track.overtime50Minutes + track.overtime100Minutes;
    let bankMinutes = 0;
    let paymentMinutes = 0;
    // Sem escolha explicita, vale a politica da empresa (banco ou pagamento).
    handling = handling ?? (await getOvertimePolicy(this.prisma, companyId)).policy;

    if (handling === 'BANK') {
      bankMinutes = totalOvertime;
      paymentMinutes = 0;
    } else if (handling === 'SPLIT') {
      bankMinutes = Math.floor(totalOvertime / 2);
      paymentMinutes = totalOvertime - bankMinutes;
    } else {
      bankMinutes = 0;
      paymentMinutes = totalOvertime;
    }

    const updated = await this.repository.update(companyId, id, {
      overtimeApprovalStatus: approve ? 'APPROVED' : 'REJECTED',
      overtimeApprovedAt: new Date(),
      overtimeApprovedByUserId: actor.sub,
      overtimeHandling: handling,
      overtimeBankMinutes: bankMinutes,
      overtimePaymentMinutes: paymentMinutes,
    });
    // O saldo do banco e derivado dos dias aprovados dentro da validade (overtime-policy.ts); nao ha mais incremento separado.

    // Autorizada, a extra passa a abater atraso/saida antecipada; recusada, o debito fica inteiro.
    await this.update(companyId, actor, id, {} as UpdateTimeTrackDto);
    return updated;
  }

  private async updateOvertimeBank(companyId: string, employeeId: string, minutesToAdd: number) {
    await this.prisma.overtimeBank.upsert({
      where: { companyId_employeeId: { companyId, employeeId } },
      update: {
        balanceMinutes: { increment: minutesToAdd },
        accumulatedMinutes: { increment: minutesToAdd },
        lastUpdatedAt: new Date(),
      },
      create: {
        companyId,
        employeeId,
        balanceMinutes: minutesToAdd,
        accumulatedMinutes: minutesToAdd,
      },
    });
  }

  async approveManual(companyId: string, actor: JwtUser, id: string, approved: boolean) {
    const track = await this.repository.findById(companyId, id);
    if (!track) throw new NotFoundException('Time track not found');
    await assertTimePeriodOpen(this.prisma, companyId, track.employeeId, track.date);
    if (track.manualStatus !== 'pending') throw new BadRequestException('Este ponto nao esta pendente de aprovacao');
    if (actor.role === 'GESTOR') {
      const managerEmployee = await this.repository.findEmployeeByUserId(companyId, actor.sub, actor.email);
      if (!managerEmployee) throw new ForbiddenException('Permissao insuficiente');
      const employee = await this.repository.findEmployee(companyId, track.employeeId);
      if (!employee || employee.managerId !== managerEmployee.id) throw new ForbiddenException('Permissao insuficiente');
    }
    const status = approved ? 'approved' : 'rejected';
    return this.repository.updateManualStatus(companyId, id, status);
  }

  async batchApproveManual(companyId: string, actor: JwtUser, ids: string[], approved: boolean) {
    if (!Array.isArray(ids) || ids.length === 0) throw new BadRequestException('A lista de IDs nao pode estar vazia');
    if (ids.length > 100) throw new BadRequestException('Máximo de 100 registros por lote');
    const results = [];
    // Doing it sequentially to reuse validation logic
    for (const id of ids) {
      try {
        const result = await this.approveManual(companyId, actor, id, approved);
        results.push({ id, status: 'success', data: result });
      } catch (err: any) {
        results.push({ id, status: 'error', message: err.message });
      }
    }
    return { results };
  }
  async revokeManual(companyId: string, actor: JwtUser, id: string, reason: string) {
    if (actor.role !== 'ADMIN' && actor.role !== 'RH' && actor.role !== 'DEV') {
      throw new ForbiddenException('Apenas RH pode revogar um ajuste de ponto.');
    }
    const track = await this.repository.findById(companyId, id);
    if (!track) throw new NotFoundException('Time track not found');
    await assertTimePeriodOpen(this.prisma, companyId, track.employeeId, track.date);
    if (track.manualStatus !== 'approved') throw new BadRequestException('Apenas ajustes aprovados podem ser revogados.');
    return this.repository.updateManualStatus(companyId, id, 'revoked', reason);
  }

  async delete(companyId: string, actor: JwtUser, id: string) {
    const track = await this.repository.findById(companyId, id);
    if (!track) throw new NotFoundException('Time track not found');
    await assertTimePeriodOpen(this.prisma, companyId, track.employeeId, track.date);

    const result = await this.repository.delete(companyId, id);
    if (!result.count) throw new NotFoundException('Time track not found');
    return { deleted: true };
  }

  private validateEmployeeDateRange(employee: { admissionDate: Date | string; terminationDate?: Date | string | null }, requestedDate: Date) {
    const admission = new Date(employee.admissionDate);
    const admissionDate = toDateOnly(admission);
    if (requestedDate < admissionDate) throw new BadRequestException(`Nao e permitido lancar ponto anterior a data de admissao (${this.formatDateOnly(admissionDate)}).`);
    if (employee.terminationDate) {
      const termination = new Date(employee.terminationDate);
      const terminationDate = toDateOnly(termination);
      if (requestedDate > terminationDate) throw new BadRequestException(`Nao e permitido lancar ponto posterior a data de demissao (${this.formatDateOnly(terminationDate)}).`);
    }
  }

  private validateManualTimestamp(
    employee: { admissionDate: Date | string; terminationDate?: Date | string | null },
    entry?: string | null,
    lunchStart?: string | null,
    lunchReturn?: string | null,
    exit?: string | null,
    date?: Date,
    isFutureAllowed: boolean = false,
  ) {
    const now = new Date();
    const today = toDateOnly(now);
    if (date) {
      this.validateEmployeeDateRange(employee, date);
      if (date > today && !isFutureAllowed) throw new BadRequestException('Ajuste manual nao permite lancamento em datas futuras.');
    }
    const timeFields = [
      { label: 'Entrada', value: entry },
      { label: 'Saída almoço', value: lunchStart },
      { label: 'Retorno almoço', value: lunchReturn },
      { label: 'Saída', value: exit },
    ];
    for (const field of timeFields) {
      if (!field.value) continue;
      
      let hours, minutes;
      if (field.value.includes('T')) {
          const d = new Date(field.value);
          if (isNaN(d.getTime())) continue;
          hours = d.getHours();
          minutes = d.getMinutes();
      } else {
          const parts = field.value.split(':').map(Number);
          hours = parts[0];
          minutes = parts[1];
      }
      
      if (isNaN(hours) || isNaN(minutes)) continue;
      const fieldDate = new Date(now);
      fieldDate.setHours(hours, minutes, 0, 0);
      if (date && toDateOnly(date).getTime() === today.getTime() && fieldDate > now) {
        throw new BadRequestException(`Ajuste manual nao permite lancamento de horario futuro para "${field.label}". Agora sao ${now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}.`);
      }
    }
  }

  private formatDateOnly(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  private async resolveCalculationContext(companyId: string, employee: any, date: Date) {
    const [baseRule, userSchedule, exception, holiday] = await Promise.all([
      employee.workScheduleRuleId
        ? this.prisma.workScheduleRule.findFirst({ where: { id: employee.workScheduleRuleId, companyId } })
        : Promise.resolve(null),
      this.prisma.userSchedule.findFirst({
        where: {
          companyId,
          employeeId: employee.id,
          startDate: { lte: date },
          OR: [{ endDate: null }, { endDate: { gte: date } }],
        },
        include: { schedule: true },
        orderBy: { startDate: 'desc' },
      }),
      this.prisma.scheduleException.findFirst({ where: { companyId, employeeId: employee.id, date } }),
      this.prisma.holiday.findFirst({ where: { OR: [{ companyId }, { companyId: null }], date } }),
    ]);

    if (!userSchedule?.schedule) {
      return { employeeForCalculation: employee, rule: baseRule, holiday };
    }

    const schedule = userSchedule.schedule;
    let entry = userSchedule.entryTimeOverride ?? schedule.entryTime ?? employee.standardEntry ?? baseRule?.standardEntry;
    let lunchStart = userSchedule.lunchStartTimeOverride ?? schedule.lunchStartTime ?? employee.standardLunchStart;
    let lunchReturn = userSchedule.lunchReturnTimeOverride ?? schedule.lunchReturnTime ?? employee.standardLunchReturn;
    let exit = userSchedule.exitTimeOverride ?? schedule.exitTime ?? employee.standardExit ?? baseRule?.standardExit;
    let restDays = [...schedule.restDays];

    if (exception?.exceptionType === 'COMPENSACAO') {
      entry = exception.altEntryTime ?? entry;
      exit = exception.altExitTime ?? exit;
      restDays = restDays.filter((day) => day !== date.getUTCDay());
    } else if (exception) {
      restDays = Array.from(new Set([...restDays, date.getUTCDay()]));
    }

    if (schedule.scaleType === '12x36' && schedule.cycleStartDate) {
      const elapsedDays = Math.floor((date.getTime() - schedule.cycleStartDate.getTime()) / 86400000);
      if (Math.abs(elapsedDays) % 2 === 1) restDays = Array.from(new Set([...restDays, date.getUTCDay()]));
    }

    const firstPeriod = this.minutesBetweenClockTimes(entry, lunchStart || exit);
    const secondPeriod = lunchReturn && exit ? this.minutesBetweenClockTimes(lunchReturn, exit) : 0;
    const scheduledMinutes = firstPeriod + secondPeriod;
    const dailyMinutes = scheduledMinutes > 0
      ? scheduledMinutes
      : (baseRule?.dailyMinutes ?? this.parseWorkloadToMinutes(employee.dailyWorkload) ?? 480);

    return {
      employeeForCalculation: {
        ...employee,
        standardEntry: entry,
        standardLunchStart: lunchStart,
        standardLunchReturn: lunchReturn,
        standardExit: exit,
        workScale: schedule.scaleType,
        isNightShift: schedule.isNightShift,
      },
      rule: {
        ...(baseRule || {}),
        standardEntry: entry,
        standardLunchStart: lunchStart,
        standardLunchReturn: lunchReturn,
        standardExit: exit,
        dailyMinutes,
        weeklyMinutes: dailyMinutes * Math.max(1, schedule.workDays.length),
        breakMinutes: lunchStart && lunchReturn
          ? this.minutesBetweenClockTimes(lunchStart, lunchReturn)
          : (baseRule?.breakMinutes ?? 60),
        restDaysOfWeek: restDays,
        workScale: schedule.scaleType,
        cycleWorkHours: schedule.cycleWorkHours,
        cycleRestHours: schedule.cycleRestHours,
        nightShiftEnabled: schedule.isNightShift || baseRule?.nightShiftEnabled,
        nightStartTime: schedule.nightStartTime ?? baseRule?.nightStartTime ?? '22:00',
        nightEndTime: schedule.nightEndTime ?? baseRule?.nightEndTime ?? '05:00',
      },
      holiday,
    };
  }

  private minutesBetweenClockTimes(start?: string | null, end?: string | null): number {
    if (!start || !end) return 0;
    const [startHour, startMinute] = start.split(':').map(Number);
    const [endHour, endMinute] = end.split(':').map(Number);
    const startTotal = startHour * 60 + (startMinute || 0);
    const endTotal = endHour * 60 + (endMinute || 0);
    return (endTotal - startTotal + 1440) % 1440;
  }
  private async applyManual(companyId: string, actor: JwtUser, employee: { id: string; dailyWorkload?: string | null; workScheduleRuleId?: string | null; }, dateValue: string, dto: Pick<ManualTimeTrackDto, 'entry' | 'lunchStart' | 'lunchReturn' | 'exit' | 'reason' | 'observation'>) {
    const { policy: manualPolicy } = await getOvertimePolicy(this.prisma, companyId);
    const date = this.parseDateOnly(dateValue, 'Invalid date');
    const isFullDayAdjustment = dto.reason === 'ajuste_atestado_integral' || dto.reason === 'ajuste_feriado' || dto.reason === 'ajuste_suspensao';
    const isBanco = dto.reason === 'ajuste_folga_dsr' || dto.reason === 'ajuste_abono_folga' || dto.reason === 'ajuste_abono_banco_saida_antecipada' || dto.reason === 'ajuste_abono_atraso';
    
    const entry = isFullDayAdjustment ? null : this.parseOptionalDate((dto as any).entry);
    const lunchStart = isFullDayAdjustment ? null : this.parseOptionalDate((dto as any).lunchStart);
    const lunchReturn = isFullDayAdjustment ? null : this.parseOptionalDate((dto as any).lunchReturn);
    const exit = isFullDayAdjustment ? null : this.parseOptionalDate((dto as any).exit);

    const { employeeForCalculation, rule, holiday } = await this.resolveCalculationContext(companyId, employee, date);

    let totalsData: any = {};
    if (isBanco) {
      const workload = this.parseWorkloadToMinutes(employee.dailyWorkload) ?? (rule?.dailyMinutes || 480);
      const sortedTimestamps = { entryTime: entry, lunchStartTime: lunchStart, lunchReturnTime: lunchReturn, exitTime: exit };
      if (dto.reason === 'ajuste_folga_dsr' || dto.reason === 'ajuste_abono_atraso') {
        // Folga/DSR e atraso abonado nunca entram como saldo negativo.
        totalsData = { totalWorked: 0, dailyBalance: 0, lateMinutes: 0, earlyLeaveMinutes: 0, absenceMinutes: null, sortedTimestamps };
      } else if (dto.reason === 'ajuste_abono_banco_saida_antecipada' && entry && exit) {
        // Saida antecipada abonada pelo banco: desconta so os minutos que faltaram, nao a jornada inteira.
        const calc = this.timeCalcRules.calculateTotals({ entryTime: entry, lunchStartTime: lunchStart, lunchReturnTime: lunchReturn, exitTime: exit, workDate: date }, employeeForCalculation, rule, holiday);
        totalsData = { totalWorked: calc.totalWorkedMinutes, dailyBalance: Math.min(0, calc.dailyBalanceMinutes ?? 0), lateMinutes: 0, earlyLeaveMinutes: 0, absenceMinutes: null, sortedTimestamps: calc.sortedTimestamps ?? sortedTimestamps };
      } else {
        // Folga de banco: desconta a jornada do dia do saldo do banco.
        totalsData = { totalWorked: 0, dailyBalance: -workload, sortedTimestamps };
      }
      // Substituir um dia trabalhado por folga também limpa os cálculos anteriores do registro.
      totalsData = {
        overtime50Minutes: 0, overtime100Minutes: 0, nightShiftMinutes: 0,
        lateMinutes: 0, earlyLeaveMinutes: 0, absenceMinutes: 0, incidentType: null,
        overtimeExceedsLimit: false, overtimeApprovalStatus: 'APPROVED',
        overtimeHandling: manualPolicy, overtimeBankMinutes: 0, overtimePaymentMinutes: 0,
        ...totalsData,
      };
    } else {
      const calculation = this.timeCalcRules.calculateTotals(
        { entryTime: entry, lunchStartTime: lunchStart, lunchReturnTime: lunchReturn, exitTime: exit, workDate: date, manualReason: dto.reason },
        employeeForCalculation,
        rule,
        holiday,
      );
      totalsData = {
        totalWorked: calculation.totalWorkedMinutes,
        dailyBalance: calculation.dailyBalanceMinutes,
        overtime50Minutes: calculation.overtime50Minutes,
        overtime100Minutes: calculation.overtime100Minutes,
        nightShiftMinutes: calculation.nightShiftMinutes,
        incidentType: calculation.incidentType,
        lateMinutes: calculation.lateMinutes,
        earlyLeaveMinutes: calculation.earlyLeaveMinutes,
      absenceMinutes: calculation.absenceMinutes,
        overtimeExceedsLimit: calculation.overtimeExceedsLimit,
        overtimeApprovalStatus: calculation.overtimeApprovalNeeded ? 'PENDING' : 'APPROVED',
        overtimeHandling: manualPolicy,
        overtimeBankMinutes: manualPolicy === 'BANK' ? calculation.overtime50Minutes + calculation.overtime100Minutes : 0,
        overtimePaymentMinutes: manualPolicy === 'BANK' ? 0 : calculation.overtime50Minutes + calculation.overtime100Minutes,
        sortedTimestamps: calculation.sortedTimestamps,
      };
    }

    const data = {
      companyId,
      entry: totalsData.sortedTimestamps?.entryTime ?? entry,
      lunchStart: totalsData.sortedTimestamps?.lunchStartTime ?? lunchStart,
      lunchReturn: totalsData.sortedTimestamps?.lunchReturnTime ?? lunchReturn,
      exit: totalsData.sortedTimestamps?.exitTime ?? exit,
      observation: this.buildObservation(dto.reason, dto.observation),
      manualReason: dto.reason,
      manualStatus: ['ADMIN', 'RH', 'DEV'].includes(actor.role) ? 'approved' : 'pending',
      ...totalsData
    };
    
    delete data.sortedTimestamps;

    const saved = await this.repository.upsert(employee.id, date, data);
    await this.syncCalculatedOccurrences(companyId, saved);
    return saved;
  }

  private async syncCalculatedOccurrences(companyId: string, track: any) {
    await this.prisma.timeOccurrence.deleteMany({ where: { companyId, timeTrackId: track.id } });

    const occurrences: Array<{ type: any; minutes: number; reason: string }> = [];
    if ((track.lateMinutes ?? 0) > 0) occurrences.push({ type: 'LATE_ARRIVAL', minutes: track.lateMinutes, reason: 'Atraso calculado pelo ponto' });
    if ((track.earlyLeaveMinutes ?? 0) > 0) occurrences.push({ type: 'EARLY_LEAVE', minutes: track.earlyLeaveMinutes, reason: 'Saida antecipada calculada pelo ponto' });
    if ((track.absenceMinutes ?? 0) > 0 && !track.entry && !track.exit) occurrences.push({ type: 'ABSENCE', minutes: track.absenceMinutes, reason: 'Falta calculada pelo ponto' });
    if ((track.overtime50Minutes ?? 0) > 0) occurrences.push({ type: 'OVERTIME', minutes: track.overtime50Minutes, reason: 'Hora extra 50% calculada pelo ponto' });
    if ((track.overtime100Minutes ?? 0) > 0) occurrences.push({ type: 'OVERTIME', minutes: track.overtime100Minutes, reason: 'Hora extra 100% calculada pelo ponto' });
    if ((track.nightShiftMinutes ?? 0) > 0) occurrences.push({ type: 'OVERTIME', minutes: track.nightShiftMinutes, reason: 'Adicional noturno calculado pelo ponto' });
    if (track.manualReason) occurrences.push({ type: 'MANUAL_ADJUSTMENT', minutes: 0, reason: track.manualReason });

    if (!occurrences.length) return;
    await this.prisma.timeOccurrence.createMany({
      data: occurrences.map((occurrence) => ({
        companyId,
        employeeId: track.employeeId,
        timeTrackId: track.id,
        type: occurrence.type,
        date: track.date,
        minutes: occurrence.minutes,
        status: track.manualStatus === 'pending' ? 'PENDING' : 'APPROVED',
        reason: occurrence.reason,
        observation: track.observation,
      })),
    });
  }
  private async ensureEmployee(companyId: string, employeeId: string) {
    const employee = await this.repository.findEmployee(companyId, employeeId);
    if (!employee) throw new NotFoundException('Employee not found');
    return employee;
  }

  private async ensureCanAccessEmployee(companyId: string, actor: JwtUser, employeeId: string) {
    const employee = await this.ensureEmployee(companyId, employeeId);
    if (!this.canAccessEmployee(actor, employee)) throw new NotFoundException('Employee not found');
    if (actor.role === 'ADMIN' || actor.role === 'RH' || actor.role === 'DEV' || actor.role === 'CONSULTA') return employee;
    const sameEmail = Boolean(employee.email && actor.email && employee.email.toLowerCase() === actor.email.toLowerCase());
    if (employee.userId === actor.sub || sameEmail) return employee;
    throw new NotFoundException('Employee not found');
  }

  private async resolveNextPunchType(companyId: string, employeeId: string, date: Date): Promise<NonNullable<RegisterTimeDto['type']> | null> {
    const current = await this.repository.findByEmployeeDate(companyId, employeeId, date);
    if (!current?.entry) return 'ENTRY';
    if (!current.lunchStart) return 'LUNCH_START';
    if (!current.lunchReturn) return 'LUNCH_RETURN';
    if (!current.exit) return 'EXIT';
    return null;
  }

  private typeToField(type: NonNullable<RegisterTimeDto['type']>) {
    const map = { ENTRY: 'entry', LUNCH_START: 'lunchStart', LUNCH_RETURN: 'lunchReturn', EXIT: 'exit' } as const;
    return map[type];
  }

  private canAccessEmployee(actor: JwtUser, employee?: { user?: { role?: string } | null } | null) {
    if (!employee) return false;
    if (actor.role === 'DEV') return true;
    return String(employee.user?.role || '').toUpperCase() !== 'DEV';
  }

  private filterRestrictedTracks<T extends { employee?: { user?: { role?: string } | null } | null }>(tracks: T[], actor: JwtUser) {
    if (actor.role === 'DEV') return tracks;
    return tracks.filter((track) => this.canAccessEmployee(actor, track.employee));
  }

  private resolveMonth(month?: string) {
    const key = month ?? this.tzService.formatToBRT(new Date(), 'yyyy-MM');
    if (!/^\d{4}-\d{2}$/.test(key)) throw new BadRequestException('Invalid month');
    const [year, value] = key.split('-').map(Number);
    if (value < 1 || value > 12) throw new BadRequestException('Invalid month');
    const start = new Date(Date.UTC(year, value - 1, 1));
    const end = new Date(Date.UTC(year, value, 1));
    return { start, end };
  }

  private parseDateOnly(val: string | null | undefined, errorMessage: string): Date {
    if (!val) throw new BadRequestException(errorMessage);
    if (/^\d{4}-\d{2}-\d{2}$/.test(val)) {
      return new Date(`${val}T00:00:00.000Z`);
    }
    const date = new Date(val);
    if (isNaN(date.getTime())) throw new BadRequestException(errorMessage);
    return toDateOnly(date);
  }

  private parseDate(val: string | null | undefined, errorMessage: string): Date {
    const date = new Date(val || '');
    if (Number.isNaN(date.getTime())) throw new BadRequestException(errorMessage);
    return date;
  }

  private parseOptionalDate(value?: string | null) {
    if (value === null || value === undefined || value === '') return null;
    return this.parseDate(value, 'Invalid timestamp');
  }

  private buildObservation(reason: string, detail?: string) {
    const label = REASON_LABEL[reason] ?? reason;
    const cleanDetail = detail?.trim();
    return cleanDetail ? `${label} - ${cleanDetail}` : label;
  }

  // toDateOnly is now imported from common/utils/date.utils.ts

  private parseWorkloadToMinutes(workload?: string | null): number | null {
    if (!workload) return null;
    const match = workload.match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    return parseInt(match[1], 10) * 60 + parseInt(match[2], 10);
  }
}
