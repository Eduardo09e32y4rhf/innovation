ALTER TABLE "Job"
  ADD COLUMN "salaryTarget" INTEGER,
  ADD COLUMN "matchWeights" JSONB,
  ADD COLUMN "urgency" TEXT NOT NULL DEFAULT 'NORMAL',
  ADD COLUMN "desiredStartDate" TIMESTAMP(3),
  ADD COLUMN "maxRadiusKm" INTEGER,
  ADD COLUMN "hardRadius" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "salaryTolerance" DOUBLE PRECISION NOT NULL DEFAULT 0.1,
  ADD COLUMN "hardSalary" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "JobCriterion"
  ADD COLUMN "minYears" INTEGER;

ALTER TABLE "Application"
  ADD COLUMN "postalCode" VARCHAR(9),
  ADD COLUMN "salaryExpectation" DECIMAL(12,2),
  ADD COLUMN "availableFrom" TIMESTAMP(3),
  ADD COLUMN "yearsExperience" INTEGER,
  ADD COLUMN "reportedSkills" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "matchingScore" INTEGER,
  ADD COLUMN "matchingFit" TEXT,
  ADD COLUMN "matchingBreakdown" JSONB,
  ADD COLUMN "matchingFlags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "matchingCalculatedAt" TIMESTAMP(3);

CREATE INDEX "Application_companyId_jobId_matchingFit_idx"
  ON "Application"("companyId", "jobId", "matchingFit");
