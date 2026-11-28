-- Alinha o default da coluna de categoria da CNH com o @default([]) do schema.
-- A conversao de texto para array em 20261126133000 deixou a coluna sem default no Postgres.
ALTER TABLE "CandidateAccount"
  ALTER COLUMN "driverLicenseCategory" SET DEFAULT ARRAY[]::TEXT[];
