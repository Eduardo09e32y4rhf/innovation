import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CandidateAuthGuard } from './candidate-account.guard';
import { CandidateAssessmentsService } from './candidate-assessments.service';
import { SaveCandidateAssessmentDto, ShareCandidateAssessmentDto } from './dto/candidate-assessment.dto';

@Controller('candidate-portal/assessments')
@UseGuards(CandidateAuthGuard)
export class CandidateAssessmentsController {
  constructor(private readonly service: CandidateAssessmentsService) {}
  @Get() @Header('Cache-Control', 'private, no-store')
  list(@Req() request: any, @Query('jobId', ParseUUIDPipe) jobId: string, @Query('preview') preview?: string) {
    return this.service.list(request.candidateAccount.id, jobId, preview !== '1');
  }
  @Post(':kind/start') @Throttle({ default: { limit: 15, ttl: 60000 } }) @Header('Cache-Control', 'private, no-store')
  start(@Req() request: any, @Param('kind') kind: string, @Query('jobId', ParseUUIDPipe) jobId: string) { return this.service.start(request.candidateAccount.id, jobId, kind); }
  @Put(':kind') @Throttle({ default: { limit: 60, ttl: 60000 } }) @Header('Cache-Control', 'private, no-store')
  save(@Req() request: any, @Param('kind') kind: string, @Query('jobId', ParseUUIDPipe) jobId: string, @Body() dto: SaveCandidateAssessmentDto) { return this.service.save(request.candidateAccount.id, jobId, kind, dto); }
  @Put(':kind/sharing') @Header('Cache-Control', 'private, no-store')
  share(@Req() request: any, @Param('kind') kind: string, @Query('jobId', ParseUUIDPipe) jobId: string, @Body() dto: ShareCandidateAssessmentDto) { return this.service.share(request.candidateAccount.id, jobId, kind, dto.shareConsent); }
}
