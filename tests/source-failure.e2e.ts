import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { skipTour } from './support.js';

const NO_ANSWER = {
  error: {
    code: 'SOURCE_NO_ANSWER',
    message: 'UniProt did not answer in time.',
    details: { sourceFailure: { source: 'UniProt', step: 'numbering', subject: 'p.Ser252Asn', cause: 'timeout', elapsedMs: 8001 } },
  },
};

test('a source that does not answer is named, and the run can be tried again', { tags: ['search'] }, async ({ app, screen, browser }) => {
  await skipTour(browser);
  await browser.setViewport({ width: 1440, height: 1000 });
  let asked = 0;
  await browser.route('**/numbering-proof', route => {
    asked += 1;
    return route.fulfill({ status: 503, headers: { 'Retry-After': '5' }, json: NO_ANSWER });
  });
  await app.open('/');
  await screen.getByRole('textbox', /^Variant/).fill('KIF1A p.Ser252Asn');
  await screen.getByRole('button', 'Analyse variant').tap();

  await expect(screen.getByText('UniProt did not answer in time', { exact: true })).toBeVisible();
  await expect(screen.getByText('Analysis not started', { exact: true })).toBeVisible();
  await app.screenshot('source-failure');
  expect(asked).toBe(1);

  await screen.getByRole('button', 'Try again').tap();
  await expect(screen.getByText('UniProt did not answer in time', { exact: true })).toBeVisible();
  await expect.poll(() => asked).toBe(2);
});
