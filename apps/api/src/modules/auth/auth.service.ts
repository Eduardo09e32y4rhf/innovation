import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { loginFailures } from '../../common/metrics/app-metrics';
import { isCompanyDocumentOptional, normalizeCompanyDocument } from '../../common/company-document';
import { createHmac } from 'node:crypto';
import { AuthRepository } from './auth.repository';
import { ChangePasswordDto } from './dto/change-password.dto';
import { LoginDto } from './dto/login.dto';
import { RegisterCompanyDto } from './dto/register-company.dto';
import { RequestPasswordResetDto } from './dto/request-password-reset.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { SessionService } from './session.service';
import { SecurityStore } from './security-store';
import { MfaService } from './mfa.service';
import { MailService } from '../mail/mail.service';
import { emailVerificationCodeEmail, emailVerificationEmail, passwordResetEmail, securityAlertEmail } from '../mail/mail-templates';
import { ValidateResetCodeDto } from './dto/validate-reset-code.dto';
import type { JwtUser, UserRole } from '../../common/types/auth.types';
import { isPlatformOwner } from '../../common/constants/platform-owner';
import { isTemporaryCredentialUsable } from './temporary-credential';

import { NotificationsService } from '../notifications/notifications.service';
import { resetNoticeRoles } from '../notifications/notice-rules';
import { PlatformFinanceService } from '../finance/platform-finance.service';
import { PricingService } from '../finance/pricing.service';
import { computePrice } from '../finance/pricing';
import { resolveTrialDays, trialDaysDefault } from '../finance/trial-lifecycle';
import { checkCouponEligibility, couponDiscount } from '../coupons/coupon-rules';

// SEGURANÇA: e-mail do DEV proprietário da plataforma — definido via variável de ambiente
const LOGIN_DENIED_MESSAGE = 'Não foi possível entrar';
const PASSWORD_MAX_AGE_DAYS = 30;
/** Compartilhado com outros modulos (ex.: employees) que emitem link de "criar senha" pelo mesmo fluxo de reset. */
export const PASSWORD_RESET_PURPOSE = 'PASSWORD_RESET';
const RESET_DENIED_MESSAGE = 'Dados de validação incorretos';
const RESET_MAX_ATTEMPTS = 5;
const RESET_CODE_LENGTH = 8;
const RESET_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const RESET_CODE_TTL_MS = 30 * 60 * 1000;
const RESET_REQUEST_WINDOW_MS = 2 * 60 * 60 * 1000;
// Hash falso com o mesmo custo (12) dos reais: quem não existe gasta o mesmo tempo de bcrypt de quem existe.
let dummyHash: Promise<string> | null = null;
const burnPasswordCheck = async (password: string) => {
  dummyHash ??= bcrypt.hash('timing-equalizer', 12);
  await bcrypt.compare(password, await dummyHash);
};
const MFA_LOGIN_PURPOSE = 'MFA_LOGIN';
const EMAIL_VERIFY_PURPOSE = 'EMAIL_VERIFY';
const EMAIL_VERIFY_CODE_TTL_MS = 10 * 60 * 1000;
const EMAIL_VERIFY_MAX_ATTEMPTS = 5;

export interface RequestMeta { ipAddress?: string; userAgent?: string }

/** Bloqueio progressivo: 5ª falha = 15 min, depois dobra a cada nova falha (30, 60, 120 ... até 24 h). */
export function lockDurationMs(failedAttempts: number): number {
  if (failedAttempts < 5) return 0;
  return Math.min(24 * 60, 15 * 2 ** (failedAttempts - 5)) * 60_000;
}

const trialDaysCount = (end: Date | null) => (end ? Math.max(1, Math.round((end.getTime() - Date.now()) / 86_400_000)) : 0);

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly repository: AuthRepository,
    private readonly jwtService: JwtService,
    private readonly notificationsService: NotificationsService,
    private readonly platformFinance: PlatformFinanceService,
    private readonly pricingService: PricingService,
    private readonly sessions: SessionService,
    private readonly mfa: MfaService,
    private readonly mail: MailService,
    private readonly store: SecurityStore,
  ) {}

  /** Valores em número: o Decimal do Prisma sai no JSON como objeto {s,e,d} e o site lia R$ 0,00. */
  async publicPlans() {
    const plans = await this.repository.listPublicPlans();
    return plans.map((plan) => {
      // Preco de vitrine pela funcao unica de preco: a base cobre as unidades incluidas (minimo 1) por mes.
      const units = Math.max(1, plan.includedUnits ?? 0);
      let startingMonthly: number | null = null;
      try { startingMonthly = plan.isFree ? 0 : computePrice({ plan: { ...plan, commitmentMonths: 1 }, units }).cycleTotalCents / 100; } catch { startingMonthly = null; }
      return { ...plan, price: Number(plan.price), discountPercent: Number(plan.discountPercent), baseMonthlyPrice: Number(plan.baseMonthlyPrice), userMonthlyPrice: Number(plan.userMonthlyPrice), startingMonthlyPrice: startingMonthly, startingUnits: units, trialDays: plan.isFree ? 0 : trialDaysDefault(), signupEnabled: plan.code === 'RS' };
    });
  }

  async quotePublicPlan(dto: { planId: string; seatQuantity: number; couponCode?: string }) {
    const plan = await this.repository.findPublicPlan(dto.planId);
    if (!plan) throw new NotFoundException('O plano selecionado nao esta mais disponivel.');
    const pricing = {
      baseMonthlyPrice: plan.baseMonthlyPrice ? Number(plan.baseMonthlyPrice) : undefined,
      userMonthlyPrice: plan.userMonthlyPrice ? Number(plan.userMonthlyPrice) : undefined,
      price: plan.price ? Number(plan.price) : undefined,
      includedUnits: plan.includedUnits ?? 0,
      discountPercent: plan.discountPercent ? Number(plan.discountPercent) : undefined,
    };
    if (!dto.couponCode) return { ...this.pricingService.calculate(plan.commitmentMonths as 1 | 3 | 6 | 12, dto.seatQuantity, pricing), trialDays: plan.isFree ? 0 : trialDaysDefault(), couponApplied: false };
    const coupon = await this.repository.findCouponByCode(dto.couponCode);
    const check = checkCouponEligibility(coupon, { planId: plan.id, seats: dto.seatQuantity });
    if (!check.ok || !coupon) throw new BadRequestException({ code: check.ok ? 'COUPON_INVALID' : check.code, message: check.ok ? 'Cupom invalido, expirado ou indisponivel.' : check.message });
    const quote = this.pricingService.calculate(plan.commitmentMonths as 1 | 3 | 6 | 12, dto.seatQuantity, pricing, couponDiscount(coupon));
    return { ...quote, trialDays: plan.isFree ? 0 : resolveTrialDays(coupon.type === 'TRIAL_DAYS' ? coupon.trialDays : null), couponApplied: true, couponType: coupon.type, couponDurationCycles: coupon.durationCycles };
  }
  async registerCompany(dto: RegisterCompanyDto, requestMeta?: RequestMeta) {
    const email = dto.email.trim().toLowerCase();
    const inviteHash = dto.trialInviteToken ? createHash('sha256').update(dto.trialInviteToken).digest('hex') : undefined;
    const trialInvite = inviteHash ? await this.repository.findValidTrialInvite(email, inviteHash) : null;
    if (dto.trialInviteToken && !trialInvite) throw new BadRequestException('O convite não corresponde a este e-mail, expirou ou já foi utilizado.');
    const document = normalizeCompanyDocument(dto.document);
    // Padrao: CPF/CNPJ obrigatorio e valido. Ambiente de teste do robo (COMPANY_DOCUMENT_OPTIONAL=true): pode faltar e nao valida os digitos.
    if (!isCompanyDocumentOptional()) this.assertValidDocument(document ?? '');
    else if (process.env.NODE_ENV === 'production') this.logger.warn('COMPANY_DOCUMENT_OPTIONAL=true em producao: cadastro de empresa sem validar CPF/CNPJ.');
    this.assertStrongPassword(dto.password);
    const existing = await this.repository.findUserByEmail(email);
    if (existing) throw new ConflictException({ code: 'EMAIL_ALREADY_EXISTS', message: 'Este e-mail ja esta cadastrado. Entre na sua conta para continuar.' });
    const existingCompany = document ? await this.repository.findCompanyByDocument(document) : null;
    if (existingCompany) {
      throw new ConflictException({ code: 'COMPANY_DOCUMENT_EXISTS', message: 'Este CPF/CNPJ ja possui uma empresa cadastrada. Entre com o administrador existente.' });
    }

    const selectedPlan = await this.repository.findPublicPlan(dto.planId);
    if (!selectedPlan) throw new NotFoundException('O plano selecionado nao esta mais disponivel.');
    // Cadastro publico liberado so para Recrutamento e Selecao; os demais modulos ficam "em breve".
    // Trava no backend (nao so no front): um POST direto com outro planId nao pode furar isso.
    if (selectedPlan.code !== 'RS') {
      throw new BadRequestException('Este plano ainda nao esta disponivel para cadastro. Em breve!');
    }
    if (dto.seatQuantity > selectedPlan.maxUsers) {
      throw new BadRequestException(`O plano selecionado permite no maximo ${selectedPlan.maxUsers} usuarios.`);
    }
    const coupon = dto.couponCode ? await this.repository.findCouponByCode(dto.couponCode) : null;
    if (dto.couponCode) {
      const check = checkCouponEligibility(coupon, { planId: selectedPlan.id, seats: dto.seatQuantity });
      if (!check.ok) throw new BadRequestException({ code: check.code, message: check.message });
      // A trava de uso unico do cupom e feita pelo hash do documento: sem documento nao ha como aplicar o cupom.
      if (!document) throw new BadRequestException({ code: 'DOCUMENT_REQUIRED_FOR_COUPON', message: 'Informe o CPF/CNPJ para usar um cupom.' });
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);
    const company = await this.repository.createCompanyWithAdmin({
      ...dto,
      email,
      document,
      passwordHash,
      platformPlanId: selectedPlan?.id,
      maxUsers: dto.seatQuantity,
      maxEmployees: selectedPlan.maxEmployees ?? 50,
      activeModules: selectedPlan.activeModules?.includes('recruitment') ? selectedPlan.activeModules : ['recruitment'],
      isFree: selectedPlan?.isFree ?? false,
    });
    const admin = company.users[0];
    const subscriptionData = {
      companyId: company.id,
      planId: selectedPlan.id,
      status: selectedPlan.isFree ? 'ACTIVE' : 'PENDING_PAYMENT',
      seatQuantity: dto.seatQuantity,
      pricingVersion: selectedPlan.pricingVersion,
      baseMonthlyPrice: selectedPlan.baseMonthlyPrice,
      userMonthlyPrice: selectedPlan.userMonthlyPrice,
      discountPercent: selectedPlan.discountPercent,
    };

    let trial = false;
    let trialEndsAt: Date | null = null;
    let trialAlreadyUsed = false;
    try {
      const isTrialCoupon = coupon?.type === 'TRIAL_DAYS';
      const discountCoupon = coupon && !isTrialCoupon ? coupon : null;
      const redeemDiscount = async () => {
        const redemption = await this.repository.redeemDiscountCoupon({ ...subscriptionData, couponId: discountCoupon!.id, documentHash: this.documentHash(document as string), seatQuantity: dto.seatQuantity });
        if (!redemption.applied) {
          throw new ConflictException({ code: redemption.reason, message: redemption.reason === 'COUPON_ALREADY_USED' ? 'Este documento ja utilizou este cupom.' : 'Cupom indisponivel.' });
        }
      };
      if (trialInvite) {
        const started = await this.repository.startInvitedTrial(subscriptionData, 30);
        trial = true;
        trialEndsAt = started.trialEndsAt;
      } else if (selectedPlan.isFree) {
        // Plano gratis: ACTIVE, sem teste.
        if (discountCoupon) await redeemDiscount();
        else await this.repository.createSubscription(subscriptionData);
      } else if (document) {
        // Todo plano pago ganha teste (sem desconto). Cupom TRIAL_DAYS so vale se der MAIS dias que o padrao.
        const documentHash = this.documentHash(document);
        const days = resolveTrialDays(isTrialCoupon ? coupon!.trialDays : null);
        const started = isTrialCoupon && days > trialDaysDefault()
          ? await this.repository.redeemTrialCoupon({ ...subscriptionData, couponId: coupon!.id, documentHash, trialDays: days })
          : await this.repository.startDefaultTrial({ ...subscriptionData, documentHash, trialDays: days, discountCouponId: discountCoupon?.id });
        if (started.applied) {
          trial = true;
          trialEndsAt = started.trialEndsAt;
        } else if (started.reason === 'TRIAL_ALREADY_USED' && !isTrialCoupon) {
          // Documento ja usou o teste: segue como antes (pagar na hora), com aviso claro.
          trialAlreadyUsed = true;
          if (discountCoupon) await redeemDiscount();
          else await this.repository.createSubscription(subscriptionData);
        } else {
          throw new ConflictException({ code: started.reason, message: started.reason === 'TRIAL_ALREADY_USED' ? 'Este documento ja utilizou um periodo de teste.' : started.reason === 'COUPON_ALREADY_USED' ? 'Este documento ja utilizou este cupom.' : 'Cupom indisponivel.' });
        }
      } else {
        // Sem documento (somente ambiente de robo) nao ha como travar o teste: cobra na hora.
        await this.repository.createSubscription(subscriptionData);
      }
    } catch (error) {
      try {
        await this.repository.deleteIncompleteCompany(company.id);
      } catch (cleanupError) {
        this.logger.error(
          `Falha ao limpar cadastro incompleto da empresa ${company.id}: ${String(cleanupError)}`,
        );
      }
      throw error;
    }

    let checkout: { active: boolean; paymentUrl: string | null | undefined } = { active: Boolean(selectedPlan?.isFree), paymentUrl: null };
    let billingSetupPending = false;
    if (trial) {
      try {
        const account = await this.platformFinance.prepareTrialBillingAccount(company.id);
        billingSetupPending = account.pending;
      } catch (error) {
        // Uma falha no provedor nao pode impedir o empreendedor de usar o teste ja criado.
        billingSetupPending = true;
        this.logger.warn(`Conta financeira ${company.id} pendente de integracao: ${String(error)}`);
      }
    }
    if (!selectedPlan.isFree && !trial) {
      try {
        checkout = await this.platformFinance.ensureCompanyOnboardingBilling(company.id);
      } catch (error) {
        billingSetupPending = true;
        this.logger.error(`Cadastro ${company.id} criado, mas checkout Asaas ficou pendente: ${String(error)}`);
      }
    }

    if (trialInvite && inviteHash && !(await this.repository.consumeTrialInvite(trialInvite.id, inviteHash))) {
      await this.repository.deleteIncompleteCompany(company.id).catch(() => undefined);
      throw new ConflictException('Este convite já foi utilizado por outro cadastro.');
    }

    void this.sendEmailVerificationCode({ id: admin.id, email: admin.email, name: admin.name });

    return {
      ...(await this.buildAuthResponse({
        sub: admin.id,
        email: admin.email,
        name: admin.name,
        companyId: admin.companyId,
        role: this.resolveRole(admin),
        customPermissions: admin.customPermissions,
        companyStatus: company.status,
        billingStatus: company.billingStatus,
      }, false, requestMeta)),
      paymentUrl: checkout.paymentUrl,
      billingSetupPending,
      trial,
      trialEndsAt,
      trialAlreadyUsed,
      trialMessage: trial ? `Seu teste gratis de ${trialDaysCount(trialEndsAt)} dias comecou. Nao pedimos cartao agora; depois do teste cobramos o preco cheio do plano.` : trialAlreadyUsed ? 'Este CPF/CNPJ ja usou o teste gratis. Para ativar o plano, conclua o pagamento.' : null,
    };
  }

  async login(dto: LoginDto, requestMeta?: RequestMeta) {
    try { return await this.loginInner(dto, requestMeta); } catch (e) { if (e instanceof UnauthorizedException) loginFailures.inc(); throw e; }
  }

  private async loginInner(dto: LoginDto, requestMeta?: RequestMeta) {
    const user = await this.repository.findUserByEmail(dto.email);
    if (!user || !user.isActive) {
      await burnPasswordCheck(dto.password);
      await this.auditInvalidLogin(dto.email, requestMeta);
      throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);
    }

    this.assertNotLocked(user.lockedUntil);

    const role = this.resolveRole(user);
    if (!this.canAccessCompany(user.company, role)) {
      await burnPasswordCheck(dto.password);
      await this.auditInvalidLogin(dto.email, requestMeta, user.companyId, user.id);
      throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);
    }

    const passwordOk = await bcrypt.compare(dto.password, user.passwordHash);
    if (!passwordOk) {
      await this.registerFailure(user, dto.email, requestMeta);
      throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);
    }

    await this.assertTemporaryCredentialValid(user, requestMeta);

    // Segundo fator: não entrega sessão; devolve um desafio de 5 minutos.
    if (user.mfaEnabledAt) {
      const mfaToken = await this.jwtService.signAsync({ purpose: MFA_LOGIN_PURPOSE, sub: user.id, pwd: new Date(user.passwordChangedAt).getTime() }, { expiresIn: '5m' });
      return { mfaRequired: true as const, mfaToken, expiresInSeconds: 300 };
    }
    return this.completeLogin(user, requestMeta);
  }

  /** Senha provisoria vencida/revogada nao autentica: o usuario precisa de nova emissao. Roda apos a senha ser validada (nao revela contas). */
  private async assertTemporaryCredentialValid(user: any, requestMeta?: RequestMeta) {
    if (!user.forcePasswordChange) return;
    const credential = await this.repository.findTemporaryCredential(user.id);
    if (!credential || isTemporaryCredentialUsable(credential)) return;
    await this.auditInvalidLogin(user.email, requestMeta, user.companyId, user.id);
    throw new UnauthorizedException({ code: 'TEMPORARY_PASSWORD_EXPIRED', message: 'Senha provisoria expirada. Solicite uma nova ao administrador.' });
  }

  /** Conclui o login (senha — e MFA, se houver — já validados): zera tentativas, registra e cria a sessão. */
  private async completeLogin(user: any, requestMeta?: RequestMeta) {
    if (user.failedLoginAttempts > 0 || user.lockedUntil) await this.repository.resetFailedLogins(user.id);
    const role = this.resolveRole(user);

    // Histórico de acessos: cada login fica registrado com IP e dispositivo.
    void this.repository.createAuditLog({
      companyId: user.companyId, userId: user.id, action: 'LOGIN_SUCCESS', entity: 'Auth', entityId: user.id,
      metadata: { email: user.email, mfa: Boolean(user.mfaEnabledAt) }, ipAddress: requestMeta?.ipAddress, userAgent: requestMeta?.userAgent,
    }).catch(() => undefined);

    return this.buildAuthResponse(this.payloadFor(user, role), this.passwordChangeRequired(user), requestMeta);
  }

  private payloadFor(user: any, role: UserRole): JwtUser {
    return {
      passwordVersion: user.passwordChangedAt ? new Date(user.passwordChangedAt).getTime() : 0,
      sub: user.id,
      email: user.email,
      name: user.name,
      companyId: user.companyId,
      role,
      customPermissions: user.customPermissions,
      companyStatus: user.company?.status,
      billingStatus: user.company?.billingStatus,
      onboardingState: user.onboardingState ?? null,
      // Perfis de plataforma sem MFA ficam limitados às rotas de autenticação até configurar.
      ...(this.mfa.isEnforcedFor(role) && !user.mfaEnabledAt ? { mfaPending: true } : {}),
    };
  }

  private assertNotLocked(lockedUntil?: Date | null) {
    if (lockedUntil && lockedUntil > new Date()) {
      const minutes = Math.max(1, Math.ceil((lockedUntil.getTime() - Date.now()) / 60_000));
      throw new UnauthorizedException({ code: 'ACCOUNT_LOCKED', message: `Muitas tentativas incorretas. Tente novamente em ${minutes} min ou redefina sua senha.` });
    }
  }

  /** Conta a falha, aplica bloqueio progressivo e avisa o dono da conta por e-mail. */
  private async registerFailure(user: any, email: string, requestMeta?: RequestMeta) {
    const updated = await this.repository.incrementFailedLogins(user.id);
    await this.auditInvalidLogin(email, requestMeta, user.companyId, user.id);
    const lockMs = lockDurationMs(updated.failedLoginAttempts);
    if (!lockMs) return;
    const until = new Date(Date.now() + lockMs);
    await this.repository.setLockedUntil(user.id, until);
    void this.sendSecurityAlert(user, securityAlertEmail({
      name: user.name, title: 'Conta temporariamente bloqueada',
      detail: `Houve ${updated.failedLoginAttempts} tentativas de login incorretas. Por segurança a conta ficará bloqueada por ${Math.round(lockMs / 60_000)} minuto(s).`,
      ip: requestMeta?.ipAddress, userAgent: requestMeta?.userAgent, at: new Date(),
    }));
    this.assertNotLocked(until);
  }

  /** Segunda etapa do login: valida o código do app autenticador (ou um código de recuperação). */
  private async sendSecurityAlert(user: any, content: ReturnType<typeof securityAlertEmail>) {
    const admins = typeof this.repository.findSecurityAlertRecipients === 'function'
      ? await this.repository.findSecurityAlertRecipients(user.companyId)
      : [];
    const recipients = admins.length ? admins.map((admin) => admin.email) : [user.email];
    await Promise.allSettled(recipients.map((recipient) => this.mail.send(recipient, content)));
  }

  async verifyMfaLogin(dto: { mfaToken: string; code?: string; recoveryCode?: string }, requestMeta?: RequestMeta) {
    let payload: any;
    try { payload = await this.jwtService.verifyAsync(dto.mfaToken); } catch { throw new UnauthorizedException('Desafio expirado. Entre novamente.'); }
    if (payload?.purpose !== MFA_LOGIN_PURPOSE || !payload.sub) throw new UnauthorizedException('Desafio invalido.');
    const user = await this.repository.findUserById(payload.sub);
    if (!user || !user.isActive || Number(payload.pwd) !== new Date(user.passwordChangedAt).getTime()) throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);
    this.assertNotLocked(user.lockedUntil);
    const role = this.resolveRole(user);
    if (!this.canAccessCompany(user.company, role)) throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);

    const ok = await this.mfa.verifyLogin(user.id, { code: dto.code, recoveryCode: dto.recoveryCode });
    if (!ok) {
      await this.registerFailure(user, user.email, requestMeta);
      throw new UnauthorizedException('Codigo invalido.');
    }
    return this.completeLogin(user, requestMeta);
  }

  /** Troca o refresh token (rotação) e devolve um novo access token curto. */
  async refresh(refreshToken: string | undefined, requestMeta?: RequestMeta) {
    const rotated = await this.sessions.rotate(refreshToken ?? '', { ip: requestMeta?.ipAddress, userAgent: requestMeta?.userAgent });
    if (rotated.status === 'reuse') throw new UnauthorizedException({ code: 'SESSION_REUSED', message: 'Sessao encerrada por seguranca. Entre novamente.' });
    if (rotated.status !== 'ok') throw new UnauthorizedException({ code: 'SESSION_EXPIRED', message: 'Sessao expirada. Entre novamente.' });

    const user = await this.repository.findUserById(rotated.userId);
    const role = user ? this.resolveRole(user) : null;
    if (!user || !user.isActive || !role || !this.canAccessCompany(user.company, role)) {
      await this.sessions.revokeFamily(rotated.userId, rotated.family);
      throw new UnauthorizedException({ code: 'SESSION_EXPIRED', message: 'Sessao expirada. Entre novamente.' });
    }
    return this.buildAuthResponse(this.payloadFor(user, role), this.passwordChangeRequired(user), requestMeta, rotated.token);
  }

  async logout(refreshToken: string | undefined) {
    await this.sessions.revokeByToken(refreshToken);
    return { loggedOut: true };
  }

  async listSessions(userId: string, refreshToken: string | undefined) {
    return this.sessions.listActive(userId, await this.sessions.familyOf(refreshToken));
  }

  async revokeSession(userId: string, family: string) {
    const count = await this.sessions.revokeFamily(userId, family);
    if (!count) throw new NotFoundException('Sessao nao encontrada.');
    return { revoked: true };
  }

  async revokeOtherSessions(userId: string, refreshToken: string | undefined) {
    return { revoked: await this.sessions.revokeAllForUser(userId, (await this.sessions.familyOf(refreshToken)) ?? undefined) };
  }

  async mfaEnable(user: JwtUser, code: string, requestMeta?: RequestMeta, refreshToken?: string) {
    const { recoveryCodes } = await this.mfa.enable(user.sub, code);
    const fresh = await this.repository.findUserById(user.sub);
    if (!fresh) throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);
    void this.repository.createAuditLog({ companyId: fresh.companyId, userId: fresh.id, action: 'MFA_ENABLED', entity: 'User', entityId: fresh.id, metadata: {}, ipAddress: requestMeta?.ipAddress, userAgent: requestMeta?.userAgent }).catch(() => undefined);
    // Novo access token sem a limitação "mfaPending"; a sessão atual (cookie) é mantida.
    const role = this.resolveRole(fresh);
    const auth = await this.buildAuthResponse(this.payloadFor(fresh, role), this.passwordChangeRequired(fresh), requestMeta, refreshToken);
    return { ...auth, recoveryCodes };
  }

  /** Confirma o e-mail pelo link enviado no cadastro. */
  async verifyEmail(token?: string) {
    if (!token) throw new BadRequestException('Link invalido ou expirado.');
    let payload: any;
    try { payload = await this.jwtService.verifyAsync(token); } catch { throw new BadRequestException('Link invalido ou expirado.'); }
    if (payload?.purpose !== EMAIL_VERIFY_PURPOSE || !payload.sub) throw new BadRequestException('Link invalido ou expirado.');
    await this.repository.markEmailVerified(payload.sub);
    return { verified: true };
  }

  async sendVerificationEmail(user: { id: string; email: string; name: string }) {
    const token = await this.jwtService.signAsync({ purpose: EMAIL_VERIFY_PURPOSE, sub: user.id, email: user.email }, { expiresIn: '3d' });
    const base = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '');
    return this.mail.send(user.email, emailVerificationEmail({ name: user.name, url: `${base}/verify-email?token=${encodeURIComponent(token)}` }));
  }

  async sendEmailVerificationCode(user: { id: string; email: string; name: string }) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const codeHash = createHash('sha256').update(`${user.email}:${code}`).digest('hex');
    const repository = this.repository as AuthRepository & {
      issueEmailVerificationCode?: (email: string, hash: string, expiresAt: Date) => Promise<unknown>;
    };
    if (typeof repository.issueEmailVerificationCode === 'function') {
      await repository.issueEmailVerificationCode(user.email, codeHash, new Date(Date.now() + EMAIL_VERIFY_CODE_TTL_MS));
    }
    const mail = this.mail as MailService & { send?: (email: string, content: unknown) => Promise<{ sent: boolean }> };
    if (typeof mail.send !== 'function') return { sent: false };
    return mail.send(user.email, emailVerificationCodeEmail({ name: user.name, code, minutes: 10 }));
  }

  async verifyEmailCode(userId: string, code?: string) {
    const invalid = new BadRequestException('Codigo invalido ou expirado. Solicite um novo codigo.');
    if (!/^\d{6}$/.test(String(code ?? ''))) throw invalid;
    const user = await this.repository.findUserById(userId);
    if (!user) throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);
    if (user.emailVerifiedAt) return { verified: true, alreadyVerified: true };
    const row = await this.repository.findEmailVerificationCode(user.email);
    if (!row || row.attempts >= EMAIL_VERIFY_MAX_ATTEMPTS) throw invalid;
    const suppliedHash = createHash('sha256').update(`${user.email}:${code}`).digest('hex');
    const supplied = Buffer.from(suppliedHash, 'hex');
    const expected = Buffer.from(row.codeHash, 'hex');
    const match = supplied.length === expected.length && timingSafeEqual(supplied, expected);
    if (!match) {
      await this.repository.incrementEmailVerificationAttempts(row.id);
      throw invalid;
    }
    await this.repository.consumeEmailVerificationCode(row.id);
    await this.repository.markEmailVerified(user.id);
    return { verified: true };
  }

  async resendVerification(userId: string) {
    const user = await this.repository.findUserById(userId);
    if (!user) throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);
    if (user.emailVerifiedAt) return { alreadyVerified: true };
    const findCode = (this.repository as AuthRepository & { findEmailVerificationCode?: (email: string) => Promise<any> }).findEmailVerificationCode;
    const last = typeof findCode === 'function' ? await findCode.call(this.repository, user.email) : null;
    if (last && Date.now() - last.createdAt.getTime() < 60_000) {
      throw new HttpException('Aguarde um minuto antes de pedir outro codigo.', HttpStatus.TOO_MANY_REQUESTS);
    }
    const result = await this.sendEmailVerificationCode(user);
    return { sent: result.sent };
  }


  /** Resposta genérica e imediata para não revelar, nem por tempo de resposta, se o endereço corresponde a uma conta:
   * o trabalho real (DB + envio de e-mail) roda em segundo plano, nunca é aguardado aqui. */
  requestPasswordReset(dto: RequestPasswordResetDto, requestMeta: { ipAddress?: string; userAgent?: string }) {
    this.processPasswordResetRequest(dto, requestMeta).catch((err) => {
      this.logger.error(`Falha ao processar pedido de recuperacao: ${String(err)}`);
    });
    return { requested: true };
  }

  private async processPasswordResetRequest(dto: RequestPasswordResetDto, requestMeta: { ipAddress?: string; userAgent?: string }) {
    const user = await this.repository.findUserWithEmployeeByEmail(dto.email);
    if (!user || !user.isActive) return { requested: true };
    const role = this.resolveRole(user);
    if (!this.canAccessCompany(user.company, role)) return { requested: true };

    // SEG-08: o pedido so abre uma janela (sem codigo). O codigo nasce quando o RH/ADMIN o emite (issueResetCode),
    // aparece uma unica vez na resposta dele e so o HMAC fica no banco.
    const expires = new Date(Date.now() + RESET_REQUEST_WINDOW_MS);
    await this.repository.setResetCode(user.id, null, expires);

    await this.repository.createAuditLog({
      companyId: user.companyId,
      userId: user.id,
      action: 'PASSWORD_RESET_REQUESTED',
      entity: 'User',
      entityId: user.id,
      metadata: { email: user.email },
      ipAddress: requestMeta.ipAddress,
      userAgent: requestMeta.userAgent,
    });

    // Com e-mail configurado o próprio titular recebe o link (30 min, uso único) — sem depender do RH.
    if (this.mail.isConfigured()) {
      const token = await this.jwtService.signAsync({
        purpose: PASSWORD_RESET_PURPOSE, sub: user.id, email: user.email, passwordChangedAt: new Date(user.passwordChangedAt).getTime(),
      }, { expiresIn: '30m' });
      const base = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '');
      const sent = await this.mail.send(user.email, passwordResetEmail({ name: user.name, url: `${base}/reset-password?token=${encodeURIComponent(token)}`, minutes: 30 }));
      if (sent.sent) return { requested: true, channel: 'email' as const };
    }

    try {
      // O codigo vai so para perfis ACIMA de quem pediu (nunca gestores; ADMIN recupera por e-mail ou pelo DEV).
      const targetRoles = resetNoticeRoles(role);
      if (targetRoles.length) {
        await this.notificationsService.createSystemNotice(user.companyId, {
          title: 'Código de Recuperação de Senha',
          message: `O colaborador ${user.employee?.name || user.name} (Email: ${user.email}) solicitou recuperação de senha. Gere o código de recuperação (ele aparece uma única vez) e informe-o apenas ao colaborador presencialmente.`,
          priority: 'HIGH',
          targetRoles,
          excludeUserId: user.id,
          extraJson: { resetRequestUserId: user.id },
          expiresAt: expires,
        });
      }
    } catch (err) {
      this.logger.error(`Falha ao avisar o RH/ADMIN sobre o codigo de recuperacao: ${String(err)}`);
    }

    return { requested: true };
  }

  /** Alfabeto sem 0/O/1/I/L: 32 simbolos x 8 posicoes = 40 bits, sorteados com crypto.randomInt. */
  static generateResetCode(): string {
    let code = '';
    for (let i = 0; i < RESET_CODE_LENGTH; i += 1) code += RESET_CODE_ALPHABET[randomInt(RESET_CODE_ALPHABET.length)];
    return code;
  }

  /** HMAC-SHA256 com segredo do servidor, amarrado ao usuario: o banco nunca guarda o codigo. */
  private hashResetCode(userId: string, code: string): string {
    const secret = process.env.PASSWORD_RESET_CODE_SECRET || process.env.JWT_SECRET;
    if (!secret) {
      this.logger.error('JWT_SECRET (ou PASSWORD_RESET_CODE_SECRET) nao definido: nao da para proteger o codigo de recuperacao.');
      throw new InternalServerErrorException('Configuracao de seguranca indisponivel. Contate o suporte.');
    }
    return createHmac('sha256', secret).update(`${userId}:${String(code).trim().toUpperCase()}`).digest('hex');
  }

  /**
   * RH/ADMIN emite o codigo de um pedido de recuperacao pendente. O codigo e devolvido UMA vez (nao e guardado nem
   * enviado em Notification.extraJson); vale 30 min e 5 tentativas.
   */
  async issueResetCode(actor: JwtUser, targetUserId: string, requestMeta: { ipAddress?: string; userAgent?: string }) {
    const target = await this.repository.findUserById(targetUserId);
    const denied = new ForbiddenException('Não foi possível emitir o código.');
    if (!target || !target.isActive || target.companyId !== actor.companyId) throw denied;
    if (!target.resetPasswordExpires || target.resetPasswordExpires.getTime() <= Date.now()) throw denied; // sem pedido pendente
    if (!(resetNoticeRoles(this.resolveRole(target)) as string[]).includes(actor.role)) throw denied;

    const code = AuthService.generateResetCode();
    const expires = new Date(Date.now() + RESET_CODE_TTL_MS);
    await this.repository.setResetCode(target.id, this.hashResetCode(target.id, code), expires);
    await this.store.reset(`reset-attempts:${target.email.trim().toLowerCase()}`);
    await this.repository.createAuditLog({
      companyId: target.companyId, userId: actor.sub, action: 'PASSWORD_RESET_CODE_ISSUED', entity: 'User', entityId: target.id,
      metadata: { targetUserId: target.id }, ipAddress: requestMeta.ipAddress, userAgent: requestMeta.userAgent,
    });
    return { code, expiresAt: expires };
  }

  /** Cada falha conta; ao atingir o limite o código é invalidado (um código de 6 caracteres não pode ser forçado dentro das 2 h de validade). */
  private async failResetValidation(userId: string, email: string): Promise<never> {
    const key = `reset-attempts:${email}`;
    if ((await this.store.hit(key, 2 * 60 * 60)) >= RESET_MAX_ATTEMPTS) {
      await this.repository.clearResetCode(userId);
      await this.store.reset(key);
    }
    throw new UnauthorizedException(RESET_DENIED_MESSAGE);
  }

  async validateResetCode(dto: ValidateResetCodeDto) {
    const email = dto.email.trim().toLowerCase();
    const user = await this.repository.findUserWithEmployeeByEmail(dto.email);
    // Mesma mensagem em todas as falhas: não revela se a conta existe, se o código errou ou se expirou.
    if (!user || !user.isActive) throw new UnauthorizedException(RESET_DENIED_MESSAGE);

    const storedCode = Buffer.from(user.resetPasswordCode ?? '');
    const providedCode = Buffer.from(this.hashResetCode(user.id, dto.code));
    const codesMatch = storedCode.length === providedCode.length && timingSafeEqual(storedCode, providedCode);

    if (!user.resetPasswordCode || !codesMatch) return this.failResetValidation(user.id, email);
    if (user.resetPasswordExpires && new Date() > user.resetPasswordExpires) return this.failResetValidation(user.id, email);

    // Usuários sem ficha de funcionário (ADMIN, CEO, contabilidade...) são validados apenas pelo código entregue pela empresa.
    const employee = user.employee;
    if (employee) {
      const rawCpf = employee.cpf ? employee.cpf.replace(/\D/g, '') : '';
      const cpfStart = (dto.cpfStart ?? '').trim();
      if (rawCpf && (!cpfStart || !rawCpf.startsWith(cpfStart))) return this.failResetValidation(user.id, email);
      const empReg = (employee.registration || '').trim().toLowerCase();
      if (empReg && empReg !== (dto.registration ?? '').trim().toLowerCase()) return this.failResetValidation(user.id, email);
    }

    const token = await this.jwtService.signAsync({
      purpose: PASSWORD_RESET_PURPOSE,
      sub: user.id,
      email: user.email,
      passwordChangedAt: new Date(user.passwordChangedAt).getTime(),
    }, { expiresIn: '15m' });
    
    await this.repository.clearResetCode(user.id);
    
    return { valid: true, resetToken: token };
  }

  async resetPassword(dto: ResetPasswordDto, requestMeta: { ipAddress?: string; userAgent?: string }) {
    let payload: any;
    try {
      payload = await this.jwtService.verifyAsync(dto.token);
    } catch {
      throw new UnauthorizedException('Token invalido ou expirado');
    }
    if (payload?.purpose !== PASSWORD_RESET_PURPOSE || !payload.sub) throw new UnauthorizedException('Token invalido ou expirado');

    const user = await this.repository.findUserById(payload.sub);
    if (!user || !user.isActive) throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);
    const role = this.resolveRole(user);
    if (!this.canAccessCompany(user.company, role)) throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);
    if (Number(payload.passwordChangedAt) !== new Date(user.passwordChangedAt).getTime()) throw new UnauthorizedException('Token invalido ou expirado');

    const reused = await bcrypt.compare(dto.newPassword, user.passwordHash);
    if (reused) throw new ConflictException('A nova senha precisa ser diferente da senha atual');
    
    // Check previous passwords
    for (const oldHash of user.previousPasswords) {
      const matched = await bcrypt.compare(dto.newPassword, oldHash);
      if (matched) throw new ConflictException('Você não pode reutilizar senhas antigas');
    }

    this.assertStrongPassword(dto.newPassword);
    const passwordHash = await bcrypt.hash(dto.newPassword, 12);
    
    const nextPrevious = [user.passwordHash, ...user.previousPasswords].slice(0, 10);
    await this.repository.updatePassword(user.id, passwordHash, nextPrevious);
    await this.sessions.revokeAllForUser(user.id);
    void this.mail.send(user.email, securityAlertEmail({ name: user.name, title: 'Sua senha foi redefinida', detail: 'A senha da sua conta foi alterada por meio da recuperação de senha. Todas as sessões foram encerradas.', ip: requestMeta.ipAddress, userAgent: requestMeta.userAgent, at: new Date() }));
    
    await this.repository.createAuditLog({
      companyId: user.companyId,
      userId: user.id,
      action: 'PASSWORD_RESET_COMPLETED',
      entity: 'User',
      entityId: user.id,
      metadata: { reason: 'PASSWORD_RESET_TOKEN' },
      ipAddress: requestMeta.ipAddress,
      userAgent: requestMeta.userAgent,
    });
    return { changed: true };
  }

  async me(user: JwtUser) {
    const freshUser = await this.repository.findUserById(user.sub);
    if (!freshUser || !freshUser.isActive) throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);
    const role = this.resolveRole(freshUser);
    if (!this.canAccessCompany(freshUser.company, role)) throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);
    return {
      sub: freshUser.id,
      email: freshUser.email,
      name: freshUser.name,
      companyId: user.ghostMode ? user.companyId : freshUser.companyId,
      role,
      customPermissions: freshUser.customPermissions,
      companyStatus: freshUser.company?.status,
      billingStatus: freshUser.company?.billingStatus,
      onboardingState: freshUser.onboardingState ?? null,
      passwordChangeRequired: this.passwordChangeRequired(freshUser),
      emailVerified: Boolean(freshUser.emailVerifiedAt),
      mfaEnabled: Boolean(freshUser.mfaEnabledAt),
      mfaEnrollmentRequired: this.mfa.isEnforcedFor(role) && !freshUser.mfaEnabledAt,
    };
  }

  async changePassword(user: JwtUser, dto: ChangePasswordDto, requestMeta: { ipAddress?: string; userAgent?: string }, refreshToken?: string) {
    const freshUser = await this.repository.findUserById(user.sub);
    if (!freshUser || !freshUser.isActive) throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);
    const currentOk = await bcrypt.compare(dto.currentPassword, freshUser.passwordHash);
    if (!currentOk) throw new ConflictException('Senha atual invalida');
    
    const reused = await bcrypt.compare(dto.newPassword, freshUser.passwordHash);
    if (reused) throw new ConflictException('A nova senha precisa ser diferente da senha atual');
    
    // Check previous passwords
    for (const oldHash of freshUser.previousPasswords) {
      const matched = await bcrypt.compare(dto.newPassword, oldHash);
      if (matched) throw new ConflictException('Você não pode reutilizar senhas antigas');
    }

    this.assertStrongPassword(dto.newPassword);
    const passwordHash = await bcrypt.hash(dto.newPassword, 12);
    
    const nextPrevious = [freshUser.passwordHash, ...freshUser.previousPasswords].slice(0, 10);
    // CEO em onboarding: a troca de senha libera o preenchimento dos proprios dados (a identidade e comprovada na assinatura gov.br).
    const nextOnboarding = freshUser.role === 'CEO' && freshUser.onboardingState === 'PASSWORD_CHANGE' ? 'PROFILE_REQUIRED' : undefined;
    await this.repository.updatePassword(
      freshUser.id,
      passwordHash,
      nextPrevious,
      nextOnboarding,
    );
    // Troca de senha encerra as outras sessões; a atual (cookie) continua.
    const currentFamily = await this.sessions.familyOf(refreshToken, freshUser.id);
    await this.sessions.revokeAllForUser(freshUser.id, currentFamily ?? undefined);
    void this.mail.send(freshUser.email, securityAlertEmail({ name: freshUser.name, title: 'Sua senha foi alterada', detail: 'A senha da sua conta foi trocada. As outras sessões foram encerradas.', ip: requestMeta.ipAddress, userAgent: requestMeta.userAgent, at: new Date() }));
    
    await this.repository.createAuditLog({
      companyId: freshUser.companyId,
      userId: freshUser.id,
      action: 'PASSWORD_CHANGED',
      entity: 'User',
      entityId: freshUser.id,
      metadata: { reason: 'PASSWORD_POLICY_30_DAYS' },
      ipAddress: requestMeta.ipAddress,
      userAgent: requestMeta.userAgent,
    });
    const updatedUser = await this.repository.findUserById(freshUser.id);
    if (!updatedUser) throw new UnauthorizedException(LOGIN_DENIED_MESSAGE);
    const auth = await this.buildAuthResponse(this.payloadFor(updatedUser, this.resolveRole(updatedUser)), false, requestMeta, currentFamily ? refreshToken : undefined);
    return {
      ...auth,
      changed: true,
      passwordChangeRequired: false,
      onboardingState: updatedUser.onboardingState ?? null,
    };
  }

  private async auditInvalidLogin(email: string, requestMeta?: { ipAddress?: string; userAgent?: string }, companyId?: string, userId?: string) {
    if (!companyId) return;
    await this.repository.createAuditLog({
      companyId,
      userId,
      action: 'LOGIN_FAILED',
      entity: 'Auth',
      entityId: userId,
      metadata: { email: email.trim().toLowerCase() },
      ipAddress: requestMeta?.ipAddress,
      userAgent: requestMeta?.userAgent,
    }).catch(() => undefined);
  }

  private passwordChangeRequired(user: { passwordChangedAt?: Date | string | null; forcePasswordChange?: boolean }) {
    if (user.forcePasswordChange) return true;
    if (!user.passwordChangedAt) return true;
    const changedAt = new Date(user.passwordChangedAt);
    if (Number.isNaN(changedAt.getTime())) return true;
    const ageMs = Date.now() - changedAt.getTime();
    return ageMs >= PASSWORD_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  }

  /** Hash estável do documento para impedir reuso de teste/cupom. Sem TRIAL_DOCUMENT_HASH_SECRET usa o segredo do JWT (nunca falha o cadastro). */
  private documentHash(document: string) {
    const secret = process.env.TRIAL_DOCUMENT_HASH_SECRET || process.env.JWT_SECRET || process.env.SECRET_KEY;
    if (!secret) throw new InternalServerErrorException('Segredo de hash de documento nao configurado.');
    return createHmac('sha256', secret).update(document).digest('hex');
  }

  private assertValidDocument(document: string) {
    const digits = document.split('').map(Number);
    if (![11, 14].includes(digits.length) || /^(\d)\1+$/.test(document)) {
      throw new BadRequestException({ code: 'INVALID_DOCUMENT', message: 'Informe um CPF ou CNPJ valido.' });
    }
    const validCpf = () => {
      const calculate = (length: number) => {
        let sum = 0;
        for (let index = 0; index < length; index += 1) sum += digits[index] * (length + 1 - index);
        const remainder = (sum * 10) % 11;
        return remainder === 10 ? 0 : remainder;
      };
      return calculate(9) === digits[9] && calculate(10) === digits[10];
    };
    const validCnpj = () => {
      const calculate = (length: number) => {
        const weights = length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
        const sum = weights.reduce((total, weight, index) => total + digits[index] * weight, 0);
        const remainder = sum % 11;
        return remainder < 2 ? 0 : 11 - remainder;
      };
      return calculate(12) === digits[12] && calculate(13) === digits[13];
    };
    if ((digits.length === 11 && !validCpf()) || (digits.length === 14 && !validCnpj())) {
      throw new BadRequestException({ code: 'INVALID_DOCUMENT', message: 'Informe um CPF ou CNPJ valido.' });
    }
  }

  private assertStrongPassword(password: string) {
    if (password.length < 10 || !/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
      throw new BadRequestException('A senha precisa ter no minimo 10 caracteres, letra maiuscula, minuscula, numero e simbolo');
    }
  }
  private resolveRole(user: { id: string; email: string; role: UserRole }): UserRole {
    return isPlatformOwner(user) ? 'DEV' : user.role;
  }

  private canAccessCompany(company: { status?: string; billingStatus?: string } | null | undefined, role: UserRole) {
    if (role === 'DEV') return true;
    if (role === 'ADMIN') return Boolean(company && company.billingStatus !== 'CANCELED');
    if (company?.billingStatus === 'PAST_DUE' || company?.billingStatus === 'PENDING_PAYMENT') return true;
    return Boolean(company && (company.status ?? 'ACTIVE') === 'ACTIVE' && company.billingStatus !== 'CANCELED');
  }

  /** Monta a resposta de autenticação. Sem `existingRefresh`, abre uma sessão nova (refresh token no cookie, nunca no corpo). */
  private async buildAuthResponse(payload: JwtUser, passwordChangeRequired = false, requestMeta?: RequestMeta, existingRefresh?: string) {
    const company = await this.repository.findCompanyAuthContext(payload.companyId);
    if (!company) throw new UnauthorizedException('Company not found');
    // O inicio do teste altera a empresa depois da criacao do administrador.
    const currentPayload = { ...payload, companyStatus: company.status, billingStatus: company.billingStatus };

    const existingFamily = await this.sessions.familyOf(existingRefresh, payload.sub);
    const created = existingFamily ? null : await this.sessions.create(payload.sub, { ip: requestMeta?.ipAddress, userAgent: requestMeta?.userAgent });
    const refreshToken = existingFamily ? existingRefresh! : created!.token;
    const sessionFamily = existingFamily ?? created!.session.family;
    return {
      access_token: await this.jwtService.signAsync({ ...currentPayload, purpose: 'access', sessionFamily }),
      refreshToken,
      user: currentPayload,
      company: {
        ...company,
        slug: company.slug || company.id,
      },
      passwordChangeRequired,
      mfaEnrollmentRequired: Boolean(payload.mfaPending),
    };
  }
  async searchEmployeesForPasswordReset(
    actor: JwtUser,
    search: string,
  ) {
    this.assertCanResetEmployeePassword(actor);

    const normalizedSearch = search?.trim() ?? '';

    if (normalizedSearch.length < 2) {
      return [];
    }

    return this.repository.searchEmployeesForPasswordReset(
      actor.companyId,
      normalizedSearch,
    );
  }

  async adminResetEmployeePassword(
    actor: JwtUser,
    employeeId: string,
    newPassword: string,
    requestMeta?: {
      ipAddress?: string;
      userAgent?: string;
    },
  ) {
    this.assertCanResetEmployeePassword(actor);
    this.assertStrongPassword(newPassword);

    const employee =
      await this.repository.findEmployeeUserForPasswordReset(
        actor.companyId,
        employeeId,
      );

    if (!employee || !employee.user) {
      throw new NotFoundException(
        'Funcionário com acesso ao sistema não encontrado.',
      );
    }

    if (!employee.user.isActive) {
      throw new BadRequestException(
        'O acesso deste funcionário está desativado.',
      );
    }

    if (!this.canResetTargetRole(actor.role, employee.user.role)) {
      throw new ForbiddenException(
        'Você não possui permissão para redefinir a senha deste perfil.',
      );
    }

    if (employee.user.id === actor.sub) {
      throw new BadRequestException(
        'Para alterar a própria senha, utilize a opção Minha senha.',
      );
    }

    const samePassword = await bcrypt.compare(
      newPassword,
      employee.user.passwordHash,
    );

    if (samePassword) {
      throw new ConflictException(
        'A nova senha precisa ser diferente da senha atual do funcionário.',
      );
    }

    for (const previousHash of employee.user.previousPasswords ?? []) {
      const alreadyUsed = await bcrypt.compare(
        newPassword,
        previousHash,
      );

      if (alreadyUsed) {
        throw new ConflictException(
          'Esta senha já foi utilizada anteriormente pelo funcionário.',
        );
      }
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);

    const nextPreviousPasswords = [
      employee.user.passwordHash,
      ...(employee.user.previousPasswords ?? []),
    ].slice(0, 10);

    await this.repository.adminUpdatePassword(
      employee.user.id,
      passwordHash,
      nextPreviousPasswords,
    );

    await this.repository.createAuditLog({
      companyId: actor.companyId,
      userId: actor.sub,
      action: 'EMPLOYEE_PASSWORD_RESET_BY_ADMIN',
      entity: 'User',
      entityId: employee.user.id,
      metadata: {
        employeeId: employee.id,
        employeeName: employee.name,
        employeeRegistration: employee.registration,
        actorRole: actor.role,
        forcePasswordChange: true,
      },
      ipAddress: requestMeta?.ipAddress,
      userAgent: requestMeta?.userAgent,
    });

    return {
      reset: true,
      forcePasswordChange: true,
      employee: {
        id: employee.id,
        name: employee.name,
        registration: employee.registration,
      },
    };
  }

  private assertCanResetEmployeePassword(actor: JwtUser) {
    if (!['ADMIN', 'RH', 'DEV'].includes(actor.role)) {
      throw new ForbiddenException(
        'Você não possui permissão para redefinir senhas.',
      );
    }
  }

  private canResetTargetRole(
    actorRole: UserRole,
    targetRole: UserRole,
  ) {
    const allowedTargets: Record<UserRole, UserRole[]> = {
      DEV: [
        'CEO',
        'CONTABIL',
        'COMERCIAL',
        'ADMIN',
        'RH',
        'RH_RS',
        'GESTOR',
        'FUNCIONARIO',
        'CONSULTA',
      ],
      CEO: [
        'ADMIN',
        'RH',
        'RH_RS',
        'GESTOR',
        'FUNCIONARIO',
        'CONSULTA',
      ],
      CONTABIL: [],
      ADMIN: [
        'ADMIN',
        'RH',
        'RH_RS',
        'GESTOR',
        'FUNCIONARIO',
        'CONSULTA',
      ],
      RH: [
        'RH',
        'GESTOR',
        'FUNCIONARIO',
        'CONSULTA',
      ],
      COMERCIAL: [],
      RH_RS: [],
      GESTOR: [],
      FUNCIONARIO: [],
      CONSULTA: [],
    };

    return allowedTargets[actorRole]?.includes(targetRole) ?? false;
  }
}
