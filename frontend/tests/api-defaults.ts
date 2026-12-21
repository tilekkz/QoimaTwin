import type { Page } from '@playwright/test';

export interface AuthMeStub {
  status: number;
  body: Record<string, unknown>;
}

const DEFAULT_AUTH_ME: AuthMeStub = {
  status: 200,
  body: { authenticated: false, username: null, role: null },
};

/**
 * Registers default API stubs so unstubbed /api/** calls never fall through to the Vite proxy.
 * Call this before any test-specific page.route() calls (Playwright evaluates routes LIFO).
 */
export async function routeApiDefaults(page: Page, authMe: AuthMeStub = DEFAULT_AUTH_ME): Promise<void> {
  await page.route('**/api/**', (route) =>
    route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'failed',
        error: { code: 'not_found', message: 'Unstubbed API route' },
      }),
    }),
  );
  await page.route('**/api/v3/auth/me', (route) =>
    route.fulfill({
      status: authMe.status,
      contentType: 'application/json',
      body: JSON.stringify(authMe.body),
    }),
  );
}
