-- Novas vagas ocultam a remuneração por padrão; vagas existentes mantêm a preferência atual.
ALTER TABLE "Job"
  ALTER COLUMN "salaryHidden" SET DEFAULT true;
