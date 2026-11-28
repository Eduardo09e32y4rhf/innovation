DROP INDEX IF EXISTS "CandidatePortalAssessment_accountId_kind_key";
ALTER TABLE "CandidatePortalAssessment" DROP CONSTRAINT IF EXISTS "CandidatePortalAssessment_status_check";
ALTER TABLE "CandidatePortalAssessment"
  ADD COLUMN "jobId" UUID,
  ADD COLUMN "sourceAssessmentId" UUID,
  ADD COLUMN "notificationSentAt" TIMESTAMP(3),
  ADD CONSTRAINT "CandidatePortalAssessment_status_check" CHECK ("status" IN ('NOT_STARTED', 'IN_PROGRESS', 'COMPLETED')),
  ADD CONSTRAINT "CandidatePortalAssessment_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE UNIQUE INDEX "CandidatePortalAssessment_accountId_jobId_kind_key" ON "CandidatePortalAssessment"("accountId", "jobId", "kind");
CREATE INDEX "CandidatePortalAssessment_accountId_kind_status_completedAt_idx" ON "CandidatePortalAssessment"("accountId", "kind", "status", "completedAt");
CREATE INDEX "CandidatePortalAssessment_jobId_status_idx" ON "CandidatePortalAssessment"("jobId", "status");