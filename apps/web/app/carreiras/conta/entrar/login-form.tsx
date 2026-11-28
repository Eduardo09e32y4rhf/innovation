'use client';

import { TurnstileWidget } from '@/app/_components/turnstile-widget';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/app/components/ui/button';
import { PortalFooter, PortalHeader } from '../../_components/portal-chrome';
import { candidateApi, getCandidateToken, setCandidateToken } from '../../_lib/candidate-api';
import { useI18n } from '@/app/contexts/I18nContext';
import { decodeJobRef } from '../../_lib/job-ref';

type Mode = 'login' | 'register' | 'forgot' | 'reset';

/** Só volta para caminhos do próprio portal (evita redirecionamento aberto). */
function safeNext(value: string | null) {
  const ref = value?.match(/^\/v\/([\w-]{22})(?:[?#].*)?$/)?.[1];
  if (value && ref && decodeJobRef(ref)) return value;
  return value && /^\/carreiras?(\/|$)/.test(value) && !value.startsWith('//') ? value : '/carreira';
}

const TITLE: Record<Mode, string> = { login: 'Entrar', register: 'Criar minha conta', forgot: 'Esqueci minha senha', reset: 'Criar nova senha' };
const emailOk = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.trim());

export function LoginForm() {
  const { t } = useI18n();
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNext(params.get('next'));
  const [mode, setMode] = useState<Mode>(() => params.get('modo') === 'cadastro' ? 'register' : 'login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => { if (getCandidateToken()) router.replace(next); }, [router, next]);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);

  function go(target: Mode) { setMode(target); setError(''); setInfo(''); setPassword(''); setCode(''); }

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError('');
    try { await action(); } catch (cause) { setError(t(cause instanceof Error ? cause.message : 'Não foi possível concluir. Tente novamente.')); } finally { setBusy(false); }
  }

  const enter = (result: { token: string }) => { setCandidateToken(result.token); router.replace(next); };

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!emailOk(email)) { setError(t('Informe um e-mail válido.')); return; }
    const mail = email.trim().toLowerCase();
    if (mode === 'login') {
      if (!password) { setError(t('Informe sua senha.')); return; }
      void run(async () => enter(await candidateApi.login(mail, password)));
    } else if (mode === 'register') {
      if (name.trim().length < 3) { setError(t('Informe seu nome completo.')); return; }
      if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) { setError(t('A senha precisa ter 8 ou mais caracteres, com letras e números.')); return; }
      void run(async () => enter(await candidateApi.register(mail, password, name.trim())));
    } else if (mode === 'forgot') {
      void run(async () => { await candidateApi.forgotPassword(mail); setMode('reset'); setInfo(t('Se este e-mail tiver conta, enviamos um código de 6 números. Ele vale por 10 minutos.')); });
    } else {
      if (!/^\d{6}$/.test(code)) { setError(t('O código tem 6 números.')); return; }
      if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) { setError(t('A nova senha precisa ter 8 ou mais caracteres, com letras e números.')); return; }
      void run(async () => enter(await candidateApi.resetPassword(mail, code, password)));
    }
  }

  const linkBtn = 'min-h-11 font-semibold text-[#7240da] underline';
  return (
    <div className="min-h-screen bg-[#fbfafc] text-[#241b38]">
    <PortalHeader><Link href="/carreiras" className="inline-flex min-h-11 items-center rounded-lg border border-[#e9e5f0] px-4 text-[13px] font-semibold text-[#7240da] hover:border-[#c7b0ed]">← {t('Vagas')}</Link></PortalHeader>
    <main className="mx-auto grid max-w-[1200px] items-center gap-6 px-4 py-6 sm:px-9 md:grid-cols-[1.1fr_1fr] md:gap-12 md:py-14 pb-20">
      <section aria-label="Área do candidato" className="relative overflow-hidden rounded-[18px] border border-[#e4d9f4] bg-[#f0eafa] px-6 py-7 sm:px-9 sm:py-10">
        <span aria-hidden="true" className="pointer-events-none absolute -right-2 -top-6 text-[140px] leading-none text-[#e4d7f6] sm:text-[240px]">↗</span>
        <div className="relative">
          <p className="flex items-center gap-2 text-[11px] font-bold tracking-[2px] text-[#7240da]"><span className="h-[7px] w-[7px] rounded-full bg-[#8955e2]" /> {t('ÁREA DO CANDIDATO')}</p>
          <h2 className="my-4 max-w-[480px] text-[28px] font-bold leading-[1.1] tracking-[-0.03em] sm:text-[40px]">{t('Seu próximo ')}<em className="not-italic text-[#7240da]">{t('capítulo')}</em>{t(' começa aqui.')}</h2>
          <ul className="space-y-2.5 text-sm text-[#5d5470]">
            <li className="flex gap-2.5"><span className="text-[#7240da]">↗</span>{t('Acompanhe cada etapa das suas candidaturas.')}</li>
            <li className="flex gap-2.5"><span className="text-[#7240da]">↗</span>{t('Veja quantas pessoas estão em cada fase.')}</li>
            <li className="flex gap-2.5"><span className="text-[#7240da]">↗</span>{t('Candidate-se em poucos cliques, quando quiser reutilizar seus dados.')}</li>
          </ul>
        </div>
      </section>
      <div className="w-full max-w-md space-y-5 justify-self-center rounded-[18px] border border-[#e9e5f0] bg-white p-6 shadow-[0_14px_36px_#51227708] sm:p-8 md:justify-self-start">
        <div className="space-y-2">
          <h1 className="text-2xl font-bold tracking-tight">{t(TITLE[mode])}</h1>
          <p className="text-sm leading-6 text-[#5b5473]">
            {mode === 'login' && t('Área exclusiva de candidatos: acompanhe suas candidaturas e se candidate com os dados já salvos.')}
            {mode === 'register' && t('Sua conta é gratuita, sem plano ou dados de cobrança. Use em todas as vagas e escolha quando reutilizar seus dados.')}
            {mode === 'forgot' && t('Informe seu e-mail e enviamos um código para criar uma nova senha.')}
            {mode === 'reset' && t('Digite o código que enviamos e escolha a nova senha.')}
          </p>
        </div>
        {info && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-sm font-medium text-emerald-800">{info}</p>}
        {error && <p ref={errorRef} tabIndex={-1} role="alert" className="rounded-lg bg-rose-50 p-3 text-sm font-medium text-rose-800">{error}</p>}
        <form onSubmit={submit} className="space-y-4" noValidate>
          {mode === 'register' && (
            <label className="block space-y-1.5"><span className="text-sm font-semibold">{t('Nome completo')}</span>
              <input autoComplete="name" required maxLength={120} className="input-v2 min-h-12 text-base" value={name} onChange={(event) => setName(event.target.value)} /></label>
          )}
          <label className="block space-y-1.5"><span className="text-sm font-semibold">{t('E-mail (seu usuário)')}</span>
            <input type="email" autoComplete="email" inputMode="email" required maxLength={240} className="input-v2 min-h-12 text-base" value={email} onChange={(event) => setEmail(event.target.value)} readOnly={mode === 'reset'} /></label>
          {mode === 'reset' && (
            <label className="block space-y-1.5"><span className="text-sm font-semibold">{t('Código recebido')}</span>
              <input autoComplete="one-time-code" inputMode="numeric" maxLength={6} className="input-v2 min-h-12 text-center text-2xl font-bold tracking-[0.4em]" value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))} /></label>
          )}
          {mode !== 'forgot' && (
            <label className="block space-y-1.5"><span className="text-sm font-semibold">{t(mode === 'reset' ? 'Nova senha' : 'Senha')}</span>
              <span className="flex gap-2">
                <input type={show ? 'text' : 'password'} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required maxLength={128} className="input-v2 min-h-12 flex-1 text-base" value={password} onChange={(event) => setPassword(event.target.value)} />
                <button type="button" aria-pressed={show} onClick={() => setShow((value) => !value)} className="min-h-12 rounded-[10px] border border-[#d5cceb] px-3 text-sm font-semibold hover:bg-[#f1ecfb]">{t(show ? 'Ocultar senha' : 'Mostrar senha')}</button>
              </span>
              {mode !== 'login' && <span className="block text-xs text-[#5b5473]">{t('Mínimo de 8 caracteres, com letras e números.')}</span>}
            </label>
          )}
          {mode !== 'reset' && <TurnstileWidget />}
          <Button type="submit" className="w-full !bg-[#7240da] hover:!bg-[#5b29be]" isLoading={busy}>{mode === 'login' ? t('Entrar') : mode === 'register' ? t('Criar conta') : mode === 'forgot' ? t('Enviar código') : t('Salvar nova senha')}</Button>
        </form>
        <div className="flex flex-wrap justify-between gap-x-4 text-sm">
          {mode === 'login' && <><button type="button" className={linkBtn} onClick={() => go('register')}>{t('Criar conta')}</button><button type="button" className={linkBtn} onClick={() => go('forgot')}>{t('Esqueci minha senha')}</button></>}
          {mode === 'register' && <button type="button" className={linkBtn} onClick={() => go('login')}>{t('Já tenho conta')}</button>}
          {(mode === 'forgot' || mode === 'reset') && <button type="button" className={linkBtn} onClick={() => go('login')}>{t('Voltar para entrar')}</button>}
          {mode === 'reset' && <button type="button" className={linkBtn} onClick={() => go('forgot')}>{t('Enviar outro código')}</button>}
        </div>
        <p className="text-xs leading-5 text-[#5b5473]">{t('Ao continuar, você concorda com a')} <Link className="underline" href="/carreiras/privacidade">{t('Política de privacidade')}</Link> {t('do portal.')}</p>
      </div>
    </main>
    <PortalFooter />
    </div>
  );
}
