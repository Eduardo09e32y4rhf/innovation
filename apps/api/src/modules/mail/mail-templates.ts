/** Templates de e-mail transacional (HTML simples, compatível com clientes antigos + versão texto). */
/** Anexo de texto (ex.: convite de agenda .ics). SES simples nao leva anexo: o e-mail sai sem ele. */
export interface MailAttachment { filename: string; content: string; contentType: string }
export interface MailContent { subject: string; html: string; text: string; attachments?: MailAttachment[] }

const BRAND = '#8b00c5';
export const escapeHtml = (value: string) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string));

export function layout(title: string, bodyHtml: string, cta?: { label: string; url: string }) {
  const button = cta ? `<p style="margin:28px 0"><a href="${escapeHtml(cta.url)}" style="background:${BRAND};color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;display:inline-block">${escapeHtml(cta.label)}</a></p><p style="font-size:12px;color:#666">Se o botão não funcionar, copie este endereço no navegador:<br><span style="word-break:break-all">${escapeHtml(cta.url)}</span></p>` : '';
  return `<!doctype html><html><body style="margin:0;background:#f4f1f8;font-family:Arial,Helvetica,sans-serif;color:#1f1b2d"><table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px"><table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden"><tr><td style="background:${BRAND};color:#fff;padding:18px 28px;font-size:18px;font-weight:700">Innovation RH Connect</td></tr><tr><td style="padding:28px"><h1 style="font-size:20px;margin:0 0 14px">${escapeHtml(title)}</h1>${bodyHtml}${button}</td></tr><tr><td style="padding:16px 28px;background:#faf7fd;font-size:11px;color:#777">Você recebeu este e-mail porque há uma conta associada a este endereço. Se não reconhece esta ação, ignore a mensagem ou fale com o suporte.</td></tr></table></td></tr></table></body></html>`;
}

export function passwordResetEmail(input: { name: string; url: string; minutes: number }): MailContent {
  return {
    subject: 'Redefinição de senha — Innovation RH Connect',
    html: layout('Redefinir sua senha', `<p>Olá, ${escapeHtml(input.name)}.</p><p>Recebemos um pedido para redefinir a senha da sua conta. O link vale por ${input.minutes} minutos e só pode ser usado uma vez.</p><p>Se não foi você, ignore este e-mail: sua senha continua a mesma.</p>`, { label: 'Criar nova senha', url: input.url }),
    text: `Olá, ${input.name}.\n\nPara redefinir sua senha acesse (válido por ${input.minutes} minutos, uso único):\n${input.url}\n\nSe não foi você, ignore este e-mail.`,
  };
}

export function passwordResetCodeEmail(input: { name: string; code: string; minutes: number }): MailContent {
  return {
    subject: 'Código de recuperação de senha — Innovation RH Connect',
    html: layout('Recuperar sua senha', `<p>Olá, ${escapeHtml(input.name)}.</p><p>Seu código de recuperação é <strong style="font-size:22px;letter-spacing:4px">${escapeHtml(input.code)}</strong>.</p><p>Ele vale por ${input.minutes} minutos. Se você não solicitou a recuperação, ignore esta mensagem.</p>`),
    text: `Olá, ${input.name}.\n\nSeu código de recuperação é ${input.code}. Ele vale por ${input.minutes} minutos.\n\nSe você não solicitou, ignore esta mensagem.`,
  };
}

/** Acesso novo: nunca mostra senha nenhuma. A pessoa cria a propria senha pelo link (mesmo fluxo de "esqueci a senha"). */
export function welcomeAccessEmail(input: { name: string; email: string; url: string; minutes: number }): MailContent {
  return {
    subject: 'Bem-vindo(a) à Innovation RH Connect',
    html: layout('Bem-vindo(a)!', `<p>Olá, ${escapeHtml(input.name)}.</p><p>Seu acesso foi criado. Use o e-mail <strong>${escapeHtml(input.email)}</strong> para entrar.</p><p>Clique no botão abaixo para criar sua senha. O link vale por ${input.minutes} minutos e só pode ser usado uma vez.</p>`, { label: 'Criar minha senha', url: input.url }),
    text: `Olá, ${input.name}.\n\nSeu acesso foi criado. E-mail: ${input.email}\n\nCrie sua senha acessando (válido por ${input.minutes} minutos, uso único):\n${input.url}`,
  };
}

export function temporaryAccessEmail(input: { name: string; email: string; password: string; expiresAt: Date }): MailContent {
  const expires = input.expiresAt.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const loginUrl = `${(process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '')}/login`;
  return {
    subject: 'Seu acesso ao Innovation RH Connect',
    html: layout('Seu acesso foi criado', `<p>Olá, ${escapeHtml(input.name)}.</p><p>Entre com o e-mail <strong>${escapeHtml(input.email)}</strong> e a senha provisória <strong>${escapeHtml(input.password)}</strong>.</p><p>Ela expira em ${escapeHtml(expires)}. Você deverá criar uma nova senha ao entrar.</p>`, { label: 'Entrar na plataforma', url: loginUrl }),
    text: `Olá, ${input.name}.\n\nSeu acesso foi criado. E-mail: ${input.email}\nSenha provisória: ${input.password}\nExpira em: ${expires}\nTroque a senha ao entrar.\n${loginUrl}`,
  };
}

export function emailVerificationEmail(input: { name: string; url: string }): MailContent {
  return {
    subject: 'Confirme seu e-mail — Innovation RH Connect',
    html: layout('Confirme seu e-mail', `<p>Olá, ${escapeHtml(input.name)}. Falta só confirmar que este e-mail é seu.</p>`, { label: 'Confirmar e-mail', url: input.url }),
    text: `Olá, ${input.name}.\n\nConfirme seu e-mail acessando:\n${input.url}`,
  };
}

export function emailVerificationCodeEmail(input: { name: string; code: string; minutes: number }): MailContent {
  return {
    subject: 'Seu código de confirmação — Innovation RH Connect',
    html: layout('Confirme seu e-mail', `<p>Olá, ${escapeHtml(input.name)}.</p><p>Use este código para confirmar que o seu e-mail é válido:</p><p style="margin:20px 0;font-size:30px;letter-spacing:8px;font-weight:800;color:#4c1d95">${escapeHtml(input.code)}</p><p style="font-size:12px;color:#666">O código expira em ${input.minutes} minutos.</p>`),
    text: `Olá, ${input.name}.\n\nSeu código de confirmação é: ${input.code}\nEle expira em ${input.minutes} minutos.\n`,
  };
}

export function userInviteEmail(input: { name: string; company: string; loginUrl: string; invitedBy?: string }): MailContent {
  return {
    subject: `Você foi convidado para ${input.company} — Innovation RH Connect`,
    html: layout(`Seu acesso à ${escapeHtml(input.company)}`, `<p>Olá, ${escapeHtml(input.name)}.</p><p>${input.invitedBy ? `${escapeHtml(input.invitedBy)} liberou` : 'Foi liberado'} o seu acesso. A senha provisória é entregue por quem criou o acesso e deve ser trocada no primeiro login.</p>`, { label: 'Entrar na plataforma', url: input.loginUrl }),
    text: `Olá, ${input.name}.\n\nSeu acesso a ${input.company} foi liberado. Entre em ${input.loginUrl} com a senha provisória informada por quem criou o acesso.`,
  };
}

export function securityAlertEmail(input: { name: string; title: string; detail: string; ip?: string | null; userAgent?: string | null; at: Date }): MailContent {
  const when = input.at.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const where = [input.ip ? `IP ${input.ip}` : '', input.userAgent ? input.userAgent.slice(0, 120) : ''].filter(Boolean).join(' · ');
  return {
    subject: `Alerta de segurança: ${input.title}`,
    html: layout(input.title, `<p>Olá, ${escapeHtml(input.name)}.</p><p>${escapeHtml(input.detail)}</p><p style="background:#faf7fd;padding:12px;border-radius:8px;font-size:13px">${escapeHtml(when)}${where ? `<br>${escapeHtml(where)}` : ''}</p><p>Se não foi você, troque sua senha imediatamente e avise o administrador.</p>`),
    text: `Olá, ${input.name}.\n\n${input.title}\n${input.detail}\n${when}${where ? `\n${where}` : ''}\n\nSe não foi você, troque sua senha imediatamente.`,
  };
}

export function candidateAssessmentStageEmail(input: { name: string; stage: 'ESSAY' | 'PREFERENCES'; url: string }): MailContent {
  const essay = input.stage === 'ESSAY';
  const title = essay ? 'Sua redação está liberada' : 'Sua próxima etapa está liberada';
  const detail = essay
    ? 'Você concluiu Português e Matemática. Agora, acesse o portal para escrever uma redação de pelo menos 150 palavras. Ela fica privada e só é compartilhada com empresas se você autorizar.'
    : 'Você concluiu a redação. Os questionários de preferências de trabalho e rotina profissional já estão disponíveis no portal. Eles não são diagnóstico psicológico nem geram reprovação automática.';
  return {
    subject: `${title} — Innovation RH Connect`,
    html: layout(title, `<p>Olá, ${escapeHtml(input.name)}.</p><p>${escapeHtml(detail)}</p>`, { label: 'Continuar no portal do candidato', url: input.url }),
    text: `Olá, ${input.name}.\n\n${detail}\n\nAcesse o portal: ${input.url}`,
  };
}
