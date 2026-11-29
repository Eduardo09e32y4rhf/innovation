'use client';

import { TurnstileWidget } from '@/app/_components/turnstile-widget';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { AuthAlert, AuthShell, authButton, authInput, authLink } from '@/app/_components/auth/auth-shell';
import { PasswordField, isStrongPassword } from '@/app/_components/auth/password-field';
import { PlanCard } from '@/app/_components/plan-card';
import type { Company, User as AuthUser } from '@/app/contexts/AuthContext';
import { api, type PublicPlanQuote, type PublicPlatformPlan, type RecruitmentAccountType } from '@/app/lib/api';
import { persistAuthSession } from '@/app/lib/auth-session';
import { useI18n } from '@/app/contexts/I18nContext';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Ambiente de teste do robo: CPF/CNPJ pode ficar em branco e nao e validado. Precisa casar com COMPANY_DOCUMENT_OPTIONAL da API. */
const DOCUMENTO_OPCIONAL = process.env.NEXT_PUBLIC_COMPANY_DOCUMENT_OPTIONAL === 'true';
const brl = (value: number) => value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

function maskDocument(raw: string) {
  const d = raw.replace(/\D/g, '').slice(0, 14);
  if (d.length <= 11) return d.replace(/^(\d{3})(\d)/, '$1.$2').replace(/^(\d{3})\.(\d{3})(\d)/, '$1.$2.$3').replace(/\.(\d{3})(\d)/, '.$1-$2');
  return d.replace(/^(\d{2})(\d)/, '$1.$2').replace(/^(\d{2})\.(\d{3})(\d)/, '$1.$2.$3').replace(/\.(\d{3})(\d)/, '.$1/$2').replace(/(\d{4})(\d)/, '$1-$2');
}

function validDocument(raw: string) {
  const d = raw.replace(/\D/g, '');
  if (![11, 14].includes(d.length) || /^(\d)\1+$/.test(d)) return false;
  const digits = d.split('').map(Number);
  if (d.length === 11) {
    const calc = (len: number) => { let s = 0; for (let i = 0; i < len; i += 1) s += digits[i] * (len + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
    return calc(9) === digits[9] && calc(10) === digits[10];
  }
  const calc = (len: number) => {
    const w = len === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const r = w.reduce((t, weight, i) => t + digits[i] * weight, 0) % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return calc(12) === digits[12] && calc(13) === digits[13];
}

function normalizePhoneDigits(raw: string, defaultCountry = '55'): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let d = trimmed.replace(/\D/g, '');
  if (!d) return '';

  if (trimmed.startsWith('00')) {
    d = d.slice(2);
  } else if (!trimmed.startsWith('+') && d.length <= 11 && !d.startsWith(defaultCountry)) {
    d = `${defaultCountry}${d}`;
  }

  return d.slice(0, 15);
}

function maskPhone(raw: string) {
  const d = normalizePhoneDigits(raw);
  if (!d) return '';

  if (d.startsWith('55') && d.length > 2) {
    const cc = d.slice(0, 2);
    const area = d.slice(2, 4);
    const local = d.slice(4);
    if (!area) return `+${cc}`;
    if (local.length <= 4) return `+${cc} (${area}) ${local}`.trim();
    if (local.length <= 8) return `+${cc} (${area}) ${local.slice(0, 4)}-${local.slice(4)}`;
    return `+${cc} (${area}) ${local.slice(0, 5)}-${local.slice(5)}`;
  }

  const ccLen = d.length > 11 ? (d.startsWith('1') ? 1 : d.length >= 13 ? 3 : 2) : 1;
  const cc = d.slice(0, ccLen);
  const rest = d.slice(ccLen);
  if (!rest) return `+${cc}`;

  const areaLen = rest.length > 8 ? 2 : 0;
  const area = areaLen ? rest.slice(0, areaLen) : '';
  const local = areaLen ? rest.slice(areaLen) : rest;
  const grouped =
    local.length > 6
      ? `${local.slice(0, local.length - 4)}-${local.slice(-4)}`
      : local.length > 4
        ? `${local.slice(0, 3)} ${local.slice(3)}`
        : local;

  return area ? `+${cc} (${area}) ${grouped}` : `+${cc} ${grouped}`;
}

function CadastroForm() {
  const { t } = useI18n();
  const search = useSearchParams();
  const [accountType, setAccountType] = useState<RecruitmentAccountType>(() => search.get('perfil') === 'recrutador' ? 'RECRUITER' : 'EMPLOYER');
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [verificationCode, setVerificationCode] = useState('');
  const [signupDestination, setSignupDestination] = useState('');
  const [form, setForm] = useState({ companyName: '', document: '', name: '', email: search.get('email') ?? '', phone: '', password: '', couponCode: '' });
  const [seats, setSeats] = useState(() => Math.max(1, Math.min(10_000, Number(search.get('seats')) || 1)));
  const [planId, setPlanId] = useState(() => { const id = search.get('planId') ?? ''; return UUID.test(id) ? id : ''; });
  const [accepted, setAccepted] = useState(false);
  const [plans, setPlans] = useState<PublicPlatformPlan[] | null>(null);
  const [plansError, setPlansError] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const [quote, setQuote] = useState<{ key: string; data: PublicPlanQuote } | null>(null);
  const [quoteError, setQuoteError] = useState<{ key: string; message: string } | null>(null);
  const [quoteAttempt, setQuoteAttempt] = useState(0);

  const loadPlans = useCallback(() => {
    setPlansError(''); setPlans(null);
    api.auth.publicPlans()
      .then((items) => {
        const list = Array.isArray(items) ? items : [];
        setPlans(list);
        // Cadastro publico liberado so para Recrutamento e Selecao (code 'RS'); os demais ficam "Em breve".
        setPlanId((current) => list.some((p) => p.id === current && p.code === 'RS') ? current : (list.find((p) => p.code === 'RS') ?? list[0])?.id ?? '');
        const rs = list.find((p) => p.code === 'RS');
        if (rs) setSeats((current) => Math.min(rs.maxUsers, Math.max(current, rs.includedUnits || 1)));
      })
      .catch((cause) => setPlansError(cause instanceof Error ? cause.message : 'Não foi possível carregar os planos.'));
  }, []);
  useEffect(loadPlans, [loadPlans]);

  const plan = plans?.find((item) => item.id === planId) ?? null;
  const couponCode = form.couponCode.trim().toUpperCase();
  const quoteKey = JSON.stringify([planId, seats, couponCode, quoteAttempt]);
  const currentQuote = quote?.key === quoteKey ? quote.data : null;
  const currentQuoteError = quoteError?.key === quoteKey ? quoteError.message : '';
  const signupEnabled = Boolean(plan?.code === 'RS' && plan.signupEnabled !== false);
  const trialDays = currentQuote?.trialDays ?? plan?.trialDays;

  useEffect(() => {
    if (step !== 2 || !plan || !signupEnabled || plan.isFree) return;
    let active = true;
    const timeout = window.setTimeout(() => {
      api.auth.quotePublicPlan({ planId: plan.id, seatQuantity: seats, couponCode: couponCode || undefined })
        .then((data) => { if (active) { setQuote({ key: quoteKey, data }); setQuoteError(null); } })
        .catch((cause) => { if (active) { setQuote(null); setQuoteError({ key: quoteKey, message: cause instanceof Error ? cause.message : 'Não foi possível confirmar o preço.' }); } });
    }, 400);
    return () => { active = false; window.clearTimeout(timeout); };
  }, [step, plan, signupEnabled, seats, couponCode, quoteKey]);
  const set = (key: keyof typeof form, value: string) => setForm((prev) => ({ ...prev, [key]: value }));

  const stepOneError = useMemo(() => {
    if (form.companyName.trim().length < 2) return 'Informe o nome da empresa.';
    if (!DOCUMENTO_OPCIONAL && !validDocument(form.document)) return 'Informe um CPF ou CNPJ válido.';
    if (form.name.trim().length < 2) return 'Informe seu nome completo.';
    if (!/^\S+@\S+\.\S+$/.test(form.email.trim())) return 'Informe um e-mail válido.';
    if (!isStrongPassword(form.password)) return 'A senha não atende a todos os requisitos.';
    return '';
  }, [form]);

  function next(event: FormEvent) {
    event.preventDefault();
    if (stepOneError) return setError(stepOneError);
    setError(''); setStep(2);
  }

  async function verifyEmailCode(event: FormEvent) {
    event.preventDefault();
    if (!/^\d{6}$/.test(verificationCode)) return setError('Digite o código de 6 dígitos recebido por e-mail.');
    setLoading(true); setError('');
    try {
      await api.auth.verifyEmailCode(verificationCode);
      window.location.assign(signupDestination);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível confirmar o e-mail.');
      setLoading(false);
    }
  }

  async function resendVerification() {
    setLoading(true); setError('');
    try {
      await api.auth.resendVerification();
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível reenviar o código.');
    } finally {
      setLoading(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    if (stepOneError) { setStep(1); return setError(stepOneError); }
    if (!plan) return setError('Selecione um plano.');
    if (!signupEnabled) return setError('Escolha o plano de Recrutamento e Seleção para continuar.');
    if (!plan.isFree && !currentQuote) return setError(currentQuoteError || 'Aguarde a confirmação do preço do plano.');
    if (plan.maxUsers && seats > plan.maxUsers) return setError(`Este plano permite no máximo ${plan.maxUsers} usuários.`);
    if (!accepted) return setError('Aceite os Termos de Uso e a Política de Privacidade para continuar.');
    pending.current = true; setLoading(true); setError('');
    try {
      const normalizedPhone = normalizePhoneDigits(form.phone);
      const response = await api.auth.registerCompany({
        recruitmentAccountType: accountType,
        companyName: form.companyName.trim(), document: form.document.replace(/\D/g, '') || undefined, name: form.name.trim(), email: form.email.trim().toLowerCase(),
        phone: normalizedPhone ? `+${normalizedPhone}` : undefined, password: form.password, planId: plan.id, seatQuantity: seats, couponCode: form.couponCode.trim() || undefined,
        trialInviteToken: search.get('trialInviteToken') || undefined,
      });
      const sessionUser: AuthUser = {
        id: response.user.sub, name: response.user.name, email: response.user.email, profile: String(response.user.role).toLowerCase(), role: response.user.role,
        companyId: response.user.companyId, companyStatus: response.user.companyStatus, billingStatus: response.user.billingStatus,
      };
      persistAuthSession(response.access_token, sessionUser, response.company as Company, Boolean(response.passwordChangeRequired), false);
      const tenant = response.company.slug || response.company.id;
      setSignupDestination(response.trial || plan.isFree ? `/${tenant}/dashboard/jobs` : `/${tenant}/fatura-pendente?autoCheckout=1`);
      setVerificationCode('');
      setStep(3);
      setLoading(false);
      pending.current = false;
      return;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível criar a conta. Tente novamente.');
      pending.current = false; setLoading(false);
    }
  }

  return (
    <AuthShell wide full={step === 2} title={t('Comece a contratar')} subtitle={step === 1 ? t('Etapa 1 de 3 · Sua conta de recrutamento') : step === 2 ? t('Etapa 2 de 3 · Teste grátis, plano e confirmação') : t('Etapa 3 de 3 · Confirme seu e-mail')}
      footer={<>{t('Já tem conta?')} <Link href="/login" className="font-semibold text-white underline">{t('Entrar')}</Link></>}>
      <div className="mb-5 flex gap-2" aria-hidden="true">
        {[1, 2, 3].map((n) => <span key={n} className={`h-1.5 flex-1 rounded-full ${n <= step ? 'bg-gradient-to-r from-fuchsia-500 to-purple-600' : 'bg-zinc-200'}`} />)}
      </div>

      {step === 1 ? (
        <form onSubmit={next} className="space-y-4">
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-zinc-700">{t('Como você vai usar o Innovation?')}</legend>
            <label className="flex min-h-11 items-start gap-3 rounded-xl border border-zinc-200 p-3"><input type="radio" name="account-type" value="EMPLOYER" checked={accountType === 'EMPLOYER'} onChange={() => setAccountType('EMPLOYER')} className="mt-1 h-6 w-6 shrink-0 accent-purple-600" /><span><strong className="block text-sm text-zinc-800">{t('Sou empreendedor / pequena empresa')}</strong><span className="text-xs text-zinc-600">{t('Vou divulgar vagas e contratar para o meu negócio.')}</span></span></label>
            <label className="flex min-h-11 items-start gap-3 rounded-xl border border-zinc-200 p-3"><input type="radio" name="account-type" value="RECRUITER" checked={accountType === 'RECRUITER'} onChange={() => setAccountType('RECRUITER')} className="mt-1 h-6 w-6 shrink-0 accent-purple-600" /><span><strong className="block text-sm text-zinc-800">{t('Sou recrutador / consultoria')}</strong><span className="text-xs text-zinc-600">{t('Vou conduzir processos seletivos para meus clientes.')}</span></span></label>
          </fieldset>
          <p className="text-sm text-zinc-600">{t('Está procurando emprego?')} <Link href="/carreiras/conta/entrar?modo=cadastro" className={authLink}>{t('Crie sua conta gratuita de candidato')}</Link>.</p>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="c-company" label={t(accountType === 'EMPLOYER' ? 'Nome do seu negócio' : 'Nome da consultoria ou nome profissional')}><input id="c-company" required maxLength={120} autoComplete="organization" className={authInput} value={form.companyName} onChange={(e) => set('companyName', e.target.value)} /></Field>
            <Field id="c-doc" label={t(DOCUMENTO_OPCIONAL ? 'CNPJ ou CPF (opcional em teste)' : 'CNPJ ou CPF')}>
              <input id="c-doc" required={!DOCUMENTO_OPCIONAL} inputMode="numeric" className={authInput} value={form.document} onChange={(e) => set('document', maskDocument(e.target.value))} aria-invalid={!DOCUMENTO_OPCIONAL && form.document.replace(/\D/g, '').length >= 11 && !validDocument(form.document)} />
            </Field>
            <Field id="c-name" label={t('Seu nome')}><input id="c-name" required autoComplete="name" className={authInput} value={form.name} onChange={(e) => set('name', e.target.value)} /></Field>
            <Field id="c-phone" label={t('Telefone / WhatsApp (opcional)')}><input id="c-phone" type="tel" autoComplete="tel" placeholder={t('+55 (11) 91234-5678')} className={authInput} value={form.phone} onChange={(e) => set('phone', maskPhone(e.target.value))} /></Field>
          </div>
          <Field id="c-email" label={t('E-mail de acesso')}><input id="c-email" required type="email" autoComplete="email" className={authInput} value={form.email} readOnly={search.get('trialInviteActivated') === '1'} onChange={(e) => set('email', e.target.value)} />{search.get('trialInviteActivated') === '1' && <span className="mt-1 block text-xs text-slate-500">Este é o e-mail vinculado ao convite.</span>}</Field>
          <PasswordField label={t('Senha')} value={form.password} onChange={(v) => set('password', v)} autoComplete="new-password" showRules />
          {error && <AuthAlert>{error}</AuthAlert>}
          <button type="submit" className={authButton}>{t('Continuar')}</button>
        </form>
      ) : step === 2 ? (
        <form onSubmit={submit} className="space-y-4">
          {plansError && <AuthAlert>{plansError} <button type="button" className="font-semibold underline" onClick={loadPlans}>Tentar de novo</button></AuthAlert>}
          {!plansError && plans === null && <p role="status" className="text-sm text-zinc-500">{t('Carregando planos…')}</p>}
          {plans && plans.length === 0 && <AuthAlert kind="info">Nenhum plano disponível no momento. <Link href="/suporte" className="font-semibold underline">{t('Fale com o suporte')}</Link>.</AuthAlert>}

          {plans && plans.length > 0 && (
            <fieldset className="space-y-2">
              <legend className="mb-2 text-sm font-medium text-zinc-700">{t('Escolha o plano da sua empresa')}</legend>
              <p className="mb-2 text-xs text-zinc-500">{t('Por enquanto, o cadastro é só para o módulo de Recrutamento e Seleção. Os demais módulos chegam em breve.')}</p>
              <div role="radiogroup" aria-label="Plano" className="grid gap-4 pt-3 md:grid-cols-3">
                {plans.map((item) => <PlanCard key={item.id} plan={item} tone="light" selected={item.id === planId} disabled={item.code !== 'RS'} onSelect={() => setPlanId(item.id)} />)}
              </div>
            </fieldset>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="c-seats" label={t(plan?.code === 'RS' ? 'Vagas por mês' : 'Colaboradores')}><input id="c-seats" type="number" min={1} max={plan?.maxUsers || 10000} required className={authInput} value={seats} onChange={(e) => setSeats(Math.max(1, Math.floor(Number(e.target.value)) || 1))} /></Field>
            <Field id="c-coupon" label={t('Cupom de desconto ou extensão do teste (opcional)')}><input id="c-coupon" autoComplete="off" className={authInput} value={form.couponCode} onChange={(e) => set('couponCode', e.target.value.trim())} /></Field>
          </div>

          {plan && !plan.isFree && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800"><strong>{trialDays ? `${trialDays} dias grátis, sem cartão.` : 'Teste grátis, sem cartão.'}</strong> Um teste por CPF/CNPJ. Criamos sua assinatura e seu cadastro de cobrança junto com a conta. Não é necessário abrir conta no provedor de pagamento.</p>}
          {plan && !plan.isFree && !currentQuote && !currentQuoteError && <p role="status" className="text-sm text-zinc-500">Confirmando preço e período de teste…</p>}
          {currentQuoteError && <AuthAlert>{currentQuoteError} <button type="button" className="font-semibold underline" onClick={() => setQuoteAttempt((value) => value + 1)}>Tentar novamente</button></AuthAlert>}
          {currentQuote && <p className="rounded-lg bg-zinc-50 px-3 py-2 text-sm text-zinc-700">Após o teste: <strong>{brl(currentQuote.total)} por {currentQuote.commitmentMonths === 1 ? 'mês' : `ciclo de ${currentQuote.commitmentMonths} meses`}</strong>. {seats} vagas contratadas por mês.{currentQuote.couponApplied ? ' Cupom aplicado conforme as condições da promoção.' : ''} Você acompanha os vencimentos e pode cancelar em Faturas.</p>}

          <label className="flex items-start gap-2 text-sm text-zinc-600">
            <input type="checkbox" className="mt-1 h-6 w-6 shrink-0 accent-purple-600" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
            <span>{t('Li e aceito os')} <Link href="/termos" target="_blank" className={authLink}>{t('Termos de Uso')}</Link> e a <Link href="/privacidade" target="_blank" className={authLink}>{t('Política de Privacidade')}</Link>.</span>
          </label>

          {error && <AuthAlert>{error}</AuthAlert>}
          <div className="flex gap-3">
            <button type="button" onClick={() => { setStep(1); setError(''); }} disabled={loading} className="min-h-11 rounded-lg border border-zinc-300 px-4 text-sm font-medium text-zinc-700 hover:bg-zinc-50">{t('Voltar')}</button>
            <button type="submit" disabled={loading || !signupEnabled || !accepted || Boolean(plan && !plan.isFree && !currentQuote)} className={authButton}>{loading ? t('Criando conta…') : plan?.isFree ? t('Criar minha conta') : t('Criar conta e começar teste grátis')}</button>
          </div>
          <TurnstileWidget />
        </form>
      ) : (
        <form onSubmit={verifyEmailCode} className="space-y-4">
          <AuthAlert kind="info">Enviamos um código de 6 dígitos para <strong>{form.email}</strong>. Digite-o abaixo para confirmar seu e-mail.</AuthAlert>
          <Field id="c-verification" label="Código de confirmação">
            <input id="c-verification" required inputMode="numeric" autoComplete="one-time-code" maxLength={6} className={`${authInput} text-center text-xl tracking-[0.45em]`} value={verificationCode} onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
          </Field>
          {error && <AuthAlert>{error}</AuthAlert>}
          <button type="submit" disabled={loading || verificationCode.length !== 6} className={authButton}>{loading ? 'Confirmando…' : 'Confirmar e-mail'}</button>
          <button type="button" disabled={loading} onClick={resendVerification} className="block w-full text-center text-sm font-semibold text-purple-700 underline">Enviar outro código</button>
        </form>
      )}
    </AuthShell>
  );
}

function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return <div><label htmlFor={id} className="mb-1.5 block text-sm font-medium text-zinc-700">{label}</label>{children}</div>;
}

export default function CadastroPage() {
  return <Suspense fallback={<p role="status" className="p-6 text-center">Carregando…</p>}><CadastroForm /></Suspense>;
}
