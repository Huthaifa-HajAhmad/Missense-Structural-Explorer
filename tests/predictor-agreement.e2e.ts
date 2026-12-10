import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { skipTour } from './support.js';

// Contract source: src/shared/predictorEvidence.ts (LOCAL_AGREEMENT_COPY / localPredictorAgreement)
// and src/components/evidence/PredictorInformationalSummary.tsx (post-PLM retirement,
// doc/PROTEIN_LANGUAGE_MODELS_DECISION.md). Comparison renders the compact coverage summary alongside
// predictor-unplotted-groups; Native score scales renders the per-reading groups ("No published band"
// and "Not scored").
test('informational agreement retains contributors and missingness across layouts', { tags: ['predictors'], timeout: 120_000 }, async ({ app, screen, browser }) => {
  await skipTour(browser);
  await app.open('/tools/evidence-preview/index.html');
  await screen.getByRole('combobox', 'Evidence').selectOption('Predictors');
  const row = screen.getByTestId('predictor-local-agreement');
  const unplotted = screen.getByTestId('predictor-unplotted-groups');
  await expect(row).toContainText('never change PP3 / BP4');
  await expect(row).toContainText('5 of 6 informational readings scored.');
  await expect(unplotted).toContainText('ESM1b');
  await expect(unplotted).toContainText('No result');
  await expect(unplotted).toContainText('Residue conservation');

  await screen.getByRole('tab', 'Native score scales').tap();
  await expect(row).toContainText('Not scored');
  await expect(row).toContainText('No published band');
  for (const width of [1440, 800]) {
    await browser.setViewport({ width, height: 1000 });
    for (const theme of ['light', 'dark']) {
      const dark = await browser.evaluate(() => document.documentElement.classList.contains('dark'));
      if (dark !== (theme === 'dark')) await screen.getByRole('button', 'Switch theme').tap();
      await expect(row).toContainText('No published band');
      await expect(row).toContainText('Not scored');
      expect(await browser.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await browser.evaluate(() => { document.querySelector('[data-testid="predictor-local-agreement"]')?.scrollIntoView({ block: 'center' }); return null; });
      await app.screenshot(`predictor-agreement-${width}-${theme}`);
    }
  }
  await screen.getByRole('combobox', 'Example').selectOption('Missing');
  await screen.getByRole('tab', 'Native score scales').tap();
  await expect(row).toContainText('0 of 6 informational readings scored.');
  await expect(row).toContainText('Not scored');
});
