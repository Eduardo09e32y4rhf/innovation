'use client';

import React, { useEffect, useMemo } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { PageHeader } from '@/app/components/ui';
import { useAuth } from '@/app/contexts/AuthContext';
import { SupportWorkspace } from '@/app/components/support/support-workspace';
import { PlatformActions } from '@/app/components/support/platform-actions';
import { platformSupportWorkspaceApi } from '@/app/components/support/support-api';
import { RefundBlock } from '@/app/components/support/refund-block';
import { PLATFORM_FILTERS } from '@/app/components/support/support-model';

/** Fila de atendimento da plataforma: mesmos componentes da empresa, mais nota interna, atribuir, prioridade, situação e duplicado. */
export function SuporteView() {
  const { user, isDev } = useAuth();
  const role = String(user?.profile || user?.role || '').toUpperCase();
  const isSupportAgent = role === 'DEV' || role === 'COMERCIAL';
  const isN2 = role === 'DEV';
  const router = useRouter();
  const params = useParams();
  const query = useSearchParams();
  const tenant = String(params?.tenant || '');
  const companyId = query.get('companyId') || '';
  const ticketId = query.get('ticket');
  const workspaceApi = useMemo(() => platformSupportWorkspaceApi(companyId || undefined), [companyId]);

  useEffect(() => {
    if (user && !isSupportAgent) router.push(`/${tenant}/dashboard`);
  }, [user, isSupportAgent, router, tenant]);

  if (!isSupportAgent) return null;

  return (
    <div className="w-full min-w-0 px-[var(--page-pad-x)] py-[var(--page-pad-y)]">
      <div className="flex min-w-0 flex-col gap-4">
        <PageHeader
          title="Suporte operacional"
          subtitle={companyId ? `Fila da empresa selecionada · ${isN2 ? 'N2 técnico' : 'N1 atendimento'}.` : `Fila global de atendimento · ${isN2 ? 'N2 técnico' : 'N1 atendimento'}.`}
        />
        <SupportWorkspace
          mode="platform" userId={user?.id} api={workspaceApi} filters={PLATFORM_FILTERS} initialTicketId={ticketId}
          includeInternal={isN2} allowInternal={isN2}
          emptyListText="Nenhum chamado na fila."
          refundBlock={(ticket, refresh) => <RefundBlock ticket={ticket} userId={user?.id} isPlatform={isN2} onChanged={refresh} />}
          renderActions={(ticket, refresh) => <PlatformActions ticket={ticket} userId={user?.id} isN2={isN2} onChanged={refresh} />}
        />
      </div>
    </div>
  );
}
