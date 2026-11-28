import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { CandidateAssessmentsService } from './candidate-assessments.service';
import { REQUIRED_ASSESSMENTS } from './candidate-assessment.rules';

@Injectable()
export class CandidateApplicationGuard implements CanActivate {
  constructor(private readonly assessments: CandidateAssessmentsService) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest();
    const account = request.candidateAccount;
    if (!account) throw new UnauthorizedException('Entre na sua conta para se candidatar.');
    if (!account.verifiedAt) throw new ForbiddenException('Confirme seu e-mail antes de enviar a candidatura.');
    const jobId = String(request.params?.jobId ?? '');
    if (!jobId) throw new ForbiddenException('Abra as avaliações a partir da vaga à qual deseja se candidatar.');
    const rows = await this.assessments.list(account.id, jobId);
    if (REQUIRED_ASSESSMENTS.some(kind => !rows.some(row => row.kind === kind && row.status === 'COMPLETED'))) {
      throw new ForbiddenException({ message: 'Conclua Português, Matemática e Redação para esta vaga antes de enviar a candidatura.', fields: { assessments: 'Avaliações obrigatórias pendentes' }, next: `/carreira/avaliacoes?jobId=${encodeURIComponent(jobId)}` });
    }
    return true;
  }
}
