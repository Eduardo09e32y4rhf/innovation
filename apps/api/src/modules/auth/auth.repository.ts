import { checkCouponEligibility } from '../coupons/coupon-rules';
import { defaultScheduleRows } from '../schedule/default-schedules';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { emptyToNull, normalizeDisplayName } from '../../common/utils/text-normalization';

@Injectable()
export class AuthRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findValidTrialInvite(email: string, tokenHash: string) {
    const recipient = await this.prisma.emailRecipient.findUnique({ where: { tokenHash } });
    if (!recipient || recipient.email !== email || recipient.status !== 'SENT' || recipient.activatedAt || !recipient.tokenExpiresAt || recipient.tokenExpiresAt < new Date()) return null;
    return recipient;
  }

  async consumeTrialInvite(recipientId: string, tokenHash: string) {
    const now = new Date();
    return this.prisma.$transaction(async tx => {
      const claimed = await tx.emailRecipient.updateMany({ where: { id: recipientId, tokenHash, status: 'SENT', activatedAt: null, tokenExpiresAt: { gt: now } }, data: { status: 'ACTIVATED', activatedAt: now, tokenHash: null } });
      if (!claimed.count) return false;
      const recipient = await tx.emailRecipient.findUnique({ where: { id: recipientId }, select: { email: true } });
      if (!recipient) return false;
      await tx.trialInvite.upsert({ where: { email: recipient.email }, update: { activatedAt: now }, create: { email: recipient.email, activatedAt: now } });
      return true;
    });
  }

  startInvitedTrial(data: { companyId: string; planId: string; seatQuantity: number; pricingVersion?: string | null; baseMonthlyPrice?: unknown; userMonthlyPrice?: unknown; discountPercent?: unknown }, days = 30) {
    return this.prisma.$transaction(async tx => {
      const now = new Date(); const trialEndsAt = new Date(now.getTime() + days * 86_400_000);
      await tx.company.update({ where: { id: data.companyId }, data: { status: 'ACTIVE', isActive: true, billingStatus: 'TRIAL', trialEndsAt, suspensionReason: null } });
      await tx.companySubscription.upsert({ where: { companyId: data.companyId }, create: { ...data, status: 'TRIAL', trialStartedAt: now, trialEndsAt } as any, update: { ...data, status: 'TRIAL', trialStartedAt: now, trialEndsAt } as any });
      return { applied: true as const, trialEndsAt };
    }, { isolationLevel: 'Serializable' });
  }

  findUserByEmail(email: string) {
    return this.prisma.user.findUnique({ where: { email: email.trim().toLowerCase() }, include: { company: true } });
  }

  findTemporaryCredential(userId: string) {
    return this.prisma.temporaryCredential.findUnique({ where: { userId } });
  }

  findSecurityAlertRecipients(companyId: string) {
    return this.prisma.user.findMany({ where: { companyId, isActive: true, role: 'ADMIN' }, select: { email: true }, orderBy: { createdAt: 'asc' } });
  }

  findUserById(id: string) {
    return this.prisma.user.findUnique({ where: { id }, include: { company: true } });
  }

  async issueEmailVerificationCode(email: string, codeHash: string, expiresAt: Date) {
    await this.prisma.candidateLoginCode.updateMany({
      where: { email, purpose: 'VERIFY', usedAt: null },
      data: { usedAt: new Date() },
    });
    await this.prisma.candidateLoginCode.create({
      data: { email, purpose: 'VERIFY', codeHash, expiresAt },
    });
  }

  findEmailVerificationCode(email: string) {
    return this.prisma.candidateLoginCode.findFirst({
      where: { email, purpose: 'VERIFY', usedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
  }

  consumeEmailVerificationCode(id: string) {
    return this.prisma.candidateLoginCode.update({
      where: { id },
      data: { usedAt: new Date() },
    });
  }

  incrementEmailVerificationAttempts(id: string) {
    return this.prisma.candidateLoginCode.update({
      where: { id },
      data: { attempts: { increment: 1 } },
    });
  }

  findCompanyByDocument(document: string) {
    return this.prisma.company.findUnique({ where: { document } });
  }

  findCompanyAuthContext(id: string) {
    return this.prisma.company.findUnique({
      where: { id },
      select: { id: true, name: true, slug: true, status: true, billingStatus: true, isActive: true, activeModules: true, trialEndsAt: true, recruitmentAccountType: true },
    });
  }

  findPublicPlan(id?: string) {
    if (id) {
      return this.prisma.platformPlan.findFirst({ where: { id, isActive: true, isHidden: false } });
    }
    return this.prisma.platformPlan.findFirst({
      where: { isActive: true, isHidden: false },
      orderBy: [{ isFree: 'asc' }, { price: 'asc' }],
    });
  }

  listPublicPlans() {
    return this.prisma.platformPlan.findMany({
      where: { isActive: true, isHidden: false },
      orderBy: { displayOrder: 'asc' },
      select: { id: true, name: true, description: true, price: true, cycle: true, maxUsers: true, maxEmployees: true, activeModules: true, isFree: true, code: true, commitmentMonths: true, discountPercent: true, baseMonthlyPrice: true, userMonthlyPrice: true, includedUnits: true, features: true, extraUnitLabel: true, asaasCycle: true, pricingVersion: true, isRecommended: true },
    });
  }

  async findInadimplenteCompanyByDocument(document: string) {
    if (!document) return null;
    return this.prisma.company.findFirst({
      where: {
        document: document,
        billingStatus: { in: ['PAST_DUE', 'CANCELED'] },
        status: { in: ['SUSPENDED', 'CANCELLED'] }
      }
    });
  }

  findCouponByCode(code: string) {
    return this.prisma.promotionCoupon.findUnique({ where: { code: code.trim().toUpperCase() } });
  }

  createSubscription(data: {
    companyId: string;
    planId: string;
    status: string;
    seatQuantity: number;
    pricingVersion?: string | null;
    baseMonthlyPrice?: unknown;
    userMonthlyPrice?: unknown;
    discountPercent?: unknown;
  }) {
    return this.prisma.companySubscription.upsert({
      where: { companyId: data.companyId },
      create: data as any,
      update: data as any,
    });
  }

  redeemTrialCoupon(data: {
    companyId: string;
    couponId: string;
    documentHash: string;
    trialDays: number;
    planId: string;
    seatQuantity: number;
    pricingVersion?: string | null;
    baseMonthlyPrice?: unknown;
    userMonthlyPrice?: unknown;
    discountPercent?: unknown;
  }) {
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const coupon = await tx.promotionCoupon.findUnique({ where: { id: data.couponId } });
      if (!coupon || !coupon.isActive || (coupon.startsAt && coupon.startsAt > now) || (coupon.expiresAt && coupon.expiresAt < now)) {
        return { applied: false as const, reason: 'COUPON_INVALID' };
      }
      if (coupon.maxRedemptions !== null && coupon.redemptionCount >= coupon.maxRedemptions) {
        return { applied: false as const, reason: 'COUPON_LIMIT_REACHED' };
      }
      const alreadyRedeemed = await tx.couponRedemption.findUnique({ where: { documentHash: data.documentHash } });
      if (alreadyRedeemed) return { applied: false as const, reason: 'TRIAL_ALREADY_USED' };

      const trialEndsAt = new Date(now);
      trialEndsAt.setUTCDate(trialEndsAt.getUTCDate() + data.trialDays);

      // Incremento condicional: duas requisições simultâneas não passam do limite (mesmo padrão do cupom de desconto).
      const counted = await tx.promotionCoupon.updateMany({
        where: { id: coupon.id, ...(coupon.maxRedemptions !== null ? { redemptionCount: { lt: coupon.maxRedemptions } } : {}) },
        data: { redemptionCount: { increment: 1 } },
      });
      if (!counted.count) return { applied: false as const, reason: 'COUPON_LIMIT_REACHED' };
      await tx.couponRedemption.create({
        data: { couponId: coupon.id, companyId: data.companyId, documentHash: data.documentHash },
      });
      await tx.company.update({
        where: { id: data.companyId },
        data: { status: 'ACTIVE', isActive: true, billingStatus: 'TRIAL', trialEndsAt, suspensionReason: null },
      });
      await tx.companySubscription.create({
        data: {
          companyId: data.companyId,
          planId: data.planId,
          status: 'TRIAL',
          seatQuantity: data.seatQuantity,
          trialStartedAt: now,
          trialEndsAt,
          pricingVersion: data.pricingVersion,
          baseMonthlyPrice: data.baseMonthlyPrice as any,
          userMonthlyPrice: data.userMonthlyPrice as any,
          discountPercent: data.discountPercent as any,
        },
      });
      return { applied: true as const, trialEndsAt };
    }, { isolationLevel: 'Serializable' });
  }

  /**
   * Teste grátis padrão (sem cupom de teste): um por documento. Usa um cupom de sistema inativo (não resgatável por código)
   * registrado em CouponRedemption sem cupom (couponId nulo). Cupom PERCENT/FIXED opcional
   * é resgatado na mesma transação e fica guardado na assinatura para as faturas pagas após o teste.
   */
  startDefaultTrial(data: {
    companyId: string; documentHash: string; trialDays: number; discountCouponId?: string | null;
    planId: string; seatQuantity: number; pricingVersion?: string | null; baseMonthlyPrice?: unknown; userMonthlyPrice?: unknown; discountPercent?: unknown;
  }) {
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      if (await tx.couponRedemption.findUnique({ where: { documentHash: data.documentHash } })) return { applied: false as const, reason: 'TRIAL_ALREADY_USED' };
      let couponFields: Record<string, unknown> = {};
      let discountCoupon: any = null;
      if (data.discountCouponId) {
        discountCoupon = await tx.promotionCoupon.findUnique({ where: { id: data.discountCouponId } });
        const check = checkCouponEligibility(discountCoupon, { planId: data.planId, seats: data.seatQuantity });
        if (!discountCoupon || !check.ok) return { applied: false as const, reason: check.ok ? 'COUPON_INVALID' : check.code };
        const discountHash = `D:${discountCoupon.id}:${data.documentHash}`;
        if (await tx.couponRedemption.findUnique({ where: { documentHash: discountHash } })) return { applied: false as const, reason: 'COUPON_ALREADY_USED' };
        const counted = await tx.promotionCoupon.updateMany({
          where: { id: discountCoupon.id, ...(discountCoupon.maxRedemptions !== null ? { redemptionCount: { lt: discountCoupon.maxRedemptions } } : {}) },
          data: { redemptionCount: { increment: 1 } },
        });
        if (!counted.count) return { applied: false as const, reason: 'COUPON_LIMIT_REACHED' };
        await tx.couponRedemption.create({ data: { couponId: discountCoupon.id, companyId: data.companyId, documentHash: discountHash } });
        couponFields = { couponId: discountCoupon.id, couponType: discountCoupon.type, couponValue: discountCoupon.value, couponCyclesLeft: discountCoupon.durationCycles };
      }
      const trialEndsAt = new Date(now);
      trialEndsAt.setUTCDate(trialEndsAt.getUTCDate() + data.trialDays);
      // Teste padrão: resgate sem cupom. O documentHash único é o que impede um 2º teste para o mesmo CPF/CNPJ.
      await tx.couponRedemption.create({ data: { couponId: null, companyId: data.companyId, documentHash: data.documentHash } });
      await tx.company.update({
        where: { id: data.companyId },
        data: { status: 'ACTIVE', isActive: true, billingStatus: 'TRIAL', trialEndsAt, suspensionReason: null },
      });
      await tx.companySubscription.create({
        data: {
          companyId: data.companyId, planId: data.planId, status: 'TRIAL', seatQuantity: data.seatQuantity,
          trialStartedAt: now, trialEndsAt, pricingVersion: data.pricingVersion,
          baseMonthlyPrice: data.baseMonthlyPrice as any, userMonthlyPrice: data.userMonthlyPrice as any, discountPercent: data.discountPercent as any,
          ...couponFields,
        } as any,
      });
      return { applied: true as const, trialEndsAt };
    }, { isolationLevel: 'Serializable' });
  }

  /** Resgate atômico de cupom de desconto (PERCENT/FIXED): reconfere regras, conta o uso e grava o desconto na assinatura. */
  redeemDiscountCoupon(data: {
    companyId: string; couponId: string; documentHash: string; planId: string; seatQuantity: number; status: string;
    pricingVersion?: string | null; baseMonthlyPrice?: unknown; userMonthlyPrice?: unknown; discountPercent?: unknown;
  }) {
    return this.prisma.$transaction(async (tx) => {
      const coupon = await tx.promotionCoupon.findUnique({ where: { id: data.couponId } });
      const check = checkCouponEligibility(coupon, { planId: data.planId, seats: data.seatQuantity });
      if (!coupon || !check.ok) return { applied: false as const, reason: check.ok ? 'COUPON_INVALID' : check.code };
      const redemptionHash = `D:${coupon.id}:${data.documentHash}`;
      if (await tx.couponRedemption.findUnique({ where: { documentHash: redemptionHash } })) return { applied: false as const, reason: 'COUPON_ALREADY_USED' };
      // Incremento condicional: duas requisições simultâneas não passam do limite.
      const counted = await tx.promotionCoupon.updateMany({
        where: { id: coupon.id, ...(coupon.maxRedemptions !== null ? { redemptionCount: { lt: coupon.maxRedemptions } } : {}) },
        data: { redemptionCount: { increment: 1 } },
      });
      if (!counted.count) return { applied: false as const, reason: 'COUPON_LIMIT_REACHED' };
      await tx.couponRedemption.create({ data: { couponId: coupon.id, companyId: data.companyId, documentHash: redemptionHash } });
      const { documentHash: _hash, couponId: _coupon, ...subscription } = data;
      const couponFields = { couponId: coupon.id, couponType: coupon.type, couponValue: coupon.value, couponCyclesLeft: coupon.durationCycles };
      await tx.companySubscription.upsert({
        where: { companyId: data.companyId },
        create: { ...(subscription as any), ...couponFields },
        update: { ...(subscription as any), ...couponFields },
      });
      return { applied: true as const };
    }, { isolationLevel: 'Serializable' });
  }

  deleteIncompleteCompany(id: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.user.deleteMany({ where: { companyId: id } });
      await tx.companySubscription.deleteMany({ where: { companyId: id } });
      return tx.company.deleteMany({ where: { id } });
    });
  }

  createCompanyWithAdmin(data: {
    recruitmentAccountType?: 'EMPLOYER' | 'RECRUITER';
    companyName: string;
    document: string | null;
    name: string;
    email: string;
    phone?: string;
    passwordHash: string;
    platformPlanId?: string;
    maxUsers: number;
    maxEmployees: number;
    activeModules: string[];
    isFree: boolean;
  }) {
    return this.prisma.company.create({
      data: {
        name: normalizeDisplayName(data.companyName),
        recruitmentAccountType: data.recruitmentAccountType ?? 'EMPLOYER',
        email: data.email,
        document: data.document,
        phone: emptyToNull(data.phone),
        status: data.isFree ? 'ACTIVE' : 'SUSPENDED',
        isActive: data.isFree,
        suspensionReason: data.isFree ? null : 'aguardando_primeiro_pagamento',
        billingStatus: data.isFree ? 'ACTIVE' : 'PENDING_PAYMENT',
        plan: data.isFree ? 'FREE' : 'PRO',
        trialEndsAt: null,
        platformPlanId: data.platformPlanId,
        maxUsers: data.maxUsers,
        maxEmployees: data.maxEmployees,
        activeModules: data.activeModules,
        schedules: { create: defaultScheduleRows() },
        users: {
          create: {
            name: normalizeDisplayName(data.name),
            email: data.email.trim().toLowerCase(),
            passwordHash: data.passwordHash,
            role: 'ADMIN',
            passwordChangedAt: new Date(),
            forcePasswordChange: false,
          },
        },
      },
      include: { users: true, platformPlan: true },
    });
  }

  updatePassword(userId: string, passwordHash: string, previousPasswords: string[] = [], onboardingState?: 'PROFILE_REQUIRED') {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id: userId },
        data: { passwordHash, previousPasswords, passwordChangedAt: new Date(), forcePasswordChange: false, failedLoginAttempts: 0, lockedUntil: null, resetPasswordCode: null, resetPasswordExpires: null, ...(onboardingState ? { onboardingState } : {}) },
      });
      await tx.temporaryCredential.deleteMany({ where: { userId } });
      return updated;
    });
  }

  incrementFailedLogins(userId: string) {
    return this.prisma.user.update({
      where: { id: userId },
      data: { failedLoginAttempts: { increment: 1 } },
    });
  }

  resetFailedLogins(userId: string) {
    return this.prisma.user.update({
      where: { id: userId },
      data: { failedLoginAttempts: 0, lockedUntil: null },
    });
  }

  setLockedUntil(userId: string, lockedUntil: Date) {
    return this.prisma.user.update({ where: { id: userId }, data: { lockedUntil } });
  }

  markEmailVerified(userId: string) {
    return this.prisma.user.updateMany({ where: { id: userId, emailVerifiedAt: null }, data: { emailVerifiedAt: new Date() } });
  }

  /** `code` e sempre o HMAC do codigo (ou null enquanto o pedido espera o RH emitir). */
  setResetCode(userId: string, code: string | null, expires: Date) {
    return this.prisma.user.update({
      where: { id: userId },
      data: { resetPasswordCode: code, resetPasswordExpires: expires },
    });
  }

  clearResetCode(userId: string) {
    return this.prisma.user.update({
      where: { id: userId },
      data: { resetPasswordCode: null, resetPasswordExpires: null },
    });
  }

  findUserWithEmployeeByEmail(email: string) {
    return this.prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
      include: { employee: true, company: true },
    });
  }
  searchEmployeesForPasswordReset(
    companyId: string,
    search: string,
  ) {
    const normalizedSearch = search.trim();

    return this.prisma.employee.findMany({
      where: {
        companyId,
        status: {
          not: 'TERMINATED',
        },
        userId: {
          not: null,
        },
        OR: [
          {
            name: {
              contains: normalizedSearch,
              mode: 'insensitive',
            },
          },
          {
            registration: {
              contains: normalizedSearch,
              mode: 'insensitive',
            },
          },
        ],
      },
      take: 20,
      orderBy: {
        name: 'asc',
      },
      select: {
        id: true,
        name: true,
        registration: true,
        email: true,
        position: true,
        department: true,
        userId: true,
        user: {
          select: {
            id: true,
            role: true,
            isActive: true,
          },
        },
      },
    });
  }

  findEmployeeUserForPasswordReset(
    companyId: string,
    employeeId: string,
  ) {
    return this.prisma.employee.findFirst({
      where: {
        id: employeeId,
        companyId,
        userId: {
          not: null,
        },
      },
      include: {
        user: true,
      },
    });
  }

  adminUpdatePassword(
    userId: string,
    passwordHash: string,
    previousPasswords: string[],
  ) {
    return this.prisma.user.update({
      where: {
        id: userId,
      },
      data: {
        passwordHash,
        previousPasswords,
        passwordChangedAt: new Date(),
        forcePasswordChange: true,
        failedLoginAttempts: 0,
        resetPasswordCode: null,
        resetPasswordExpires: null,
      },
    });
  }

  createAuditLog(data: { companyId: string; userId?: string; action: string; entity: string; entityId?: string; metadata?: any; ipAddress?: string; userAgent?: string }) {
    return this.prisma.auditLog.create({ data });
  }
  userSafeSelect() {
    return { id: true, companyId: true, name: true, email: true, role: true, isActive: true, createdAt: true, updatedAt: true };
  }
}
