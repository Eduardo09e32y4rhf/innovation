import { expect, test } from '@playwright/test';

const companyId = 'company-e2e';
const jobId = '33333333-3333-4333-8333-333333333333';

test('candidatura pública pede conta antes de coletar dados e não envia candidatura', async ({ page }) => {
  let applicationRequests = 0;

  await page.route(`**/public/jobs/${jobId}`, async (route) => {
    await route.fulfill({
      json: {
        id: jobId,
        companyId,
        title: 'Analista de QA',
        description: 'Validar fluxos criticos do produto.',
        location: 'Remoto',
        employmentType: 'CLT',
        benefits: [],
        status: 'OPEN',
        company: {
          id: companyId,
          name: 'Empresa E2E',
          primaryColor: '#0f766e',
        },
      },
    });
  });
  await page.route(`**/public/jobs/${jobId}/apply`, async (route) => {
    applicationRequests += 1;
    await route.fulfill({ json: { message: 'Candidatura recebida.' } });
  });

  await page.goto(`/carreiras/${companyId}/${jobId}`);
  await expect(page.getByRole('heading', { name: 'Analista de QA' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Criar conta gratuita' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Já tenho conta' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Nome completo' })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: /Autorizo o tratamento/ })).toHaveCount(0);
  expect(applicationRequests).toBe(0);
});
