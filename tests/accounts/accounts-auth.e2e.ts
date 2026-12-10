import { test } from '@e2e-dev/web';
import { credentials, expect, secrets } from 'e2e';
import { skipTour } from '../support.js';

test(
  'first-admin setup, invite fragment redemption, sign-out gate, and sign-in work end-to-end in accounts mode',
  { tags: ['accounts'], timeout: 180_000 },
  async ({ app, browser, screen }) => {
    const admin = credentials.user('admin');
    const member = credentials.user('member');
    const setupSecret = secrets.get('setupSecret');

    await skipTour(browser);

    // 1. Unauthenticated root visit in AUTH_MODE=accounts blocks the workspace behind the Sign in gate.
    await app.open('/');
    await expect(screen.getByRole('heading', 'Sign in')).toBeVisible({ timeout: 60_000 });
    await expect(
      screen.getByText('This workspace asks everyone to sign in before running analyses.')
    ).toBeVisible();

    // 2. Complete first-admin setup at /setup; secrets & passwords remain opaque Secret handles.
    await app.open('/setup');
    await expect(screen.getByRole('heading', 'Set up your workspace')).toBeVisible();
    await screen.getByLabel('Setup secret').fill(setupSecret);
    await screen.getByLabel('Your name').fill('Ada Lovelace');
    await screen.getByLabel('Email').fill(admin.username);
    await screen.getByLabel('Password', { exact: true }).fill(admin.password);
    await screen.getByLabel('Confirm password').fill(admin.password);
    await screen.getByRole('button', 'Create admin account').click();

    // Setup signs the admin in, leaves /setup, and opens Team settings so they can invite colleagues.
    await expect(screen.getByRole('button', 'Account: Ada Lovelace')).toBeVisible();
    await expect(screen.getByLabel('Email address')).toBeVisible();

    // 3. Create a one-time member invite link and extract its #invite= fragment path.
    await screen.getByLabel('Email address').fill(member.username);
    await screen.getByRole('button', 'Create invite link').click();
    const inviteInput = screen.getByRole('textbox', 'Invite link');
    await expect(inviteInput).toBeVisible();
    const inviteHref = await browser.evaluate(() => {
      const el = document.querySelector<HTMLInputElement>('input[aria-label="Invite link"]');
      return el?.value ?? '';
    });
    expect(inviteHref).toContain('/#invite=');
    const fragmentIndex = inviteHref.indexOf('/#invite=');
    const invitePath = inviteHref.slice(fragmentIndex);

    // Close settings dialog if open and sign the admin out.
    await browser.evaluate(() => {
      const closeBtn = document.querySelector<HTMLButtonElement>('[aria-label="Close settings"]');
      closeBtn?.click();
      return true;
    });
    await screen.getByRole('button', 'Account: Ada Lovelace').click();
    await screen.getByRole('menuitem', 'Sign out').click();
    await expect(screen.getByRole('heading', 'Sign in')).toBeVisible();

    // 4. Re-visiting /setup after an admin exists must show that setup is permanently closed.
    await app.open('/setup');
    await expect(screen.getByRole('heading', 'Setup is already complete')).toBeVisible();

    // 5. Open the #invite= link: the token must be scrubbed from window.location.hash immediately.
    await app.open(invitePath);
    await expect(screen.getByRole('heading', 'Join the workspace')).toBeVisible();
    await expect(screen.getByText(member.username)).toBeVisible();
    expect(await browser.evaluate(() => window.location.hash)).toBe('');

    await screen.getByLabel('Your name').fill('Grace Hopper');
    await screen.getByLabel('Password', { exact: true }).fill(member.password);
    await screen.getByLabel('Confirm password').fill(member.password);
    await screen.getByRole('button', 'Create account').click();

    await expect(screen.getByRole('button', 'Account: Grace Hopper')).toBeVisible();

    // 6. Sign out and verify regular password sign-in restores the member's authenticated workspace.
    await screen.getByRole('button', 'Account: Grace Hopper').click();
    await screen.getByRole('menuitem', 'Sign out').click();
    await expect(screen.getByRole('heading', 'Sign in')).toBeVisible();

    await screen.getByLabel('Email').fill(member.username);
    await screen.getByLabel('Password').fill(member.password);
    await screen.getByRole('button', 'Sign in').click();
    await expect(screen.getByRole('button', 'Account: Grace Hopper')).toBeVisible();
  }
);
