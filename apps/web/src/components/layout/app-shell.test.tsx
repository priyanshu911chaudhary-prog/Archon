import { ARCHON_APP_NAME, ARCHON_VERSION } from '@archon/shared/browser';
import { fireEvent, render, screen } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import RootLayout from '@/app/layout';
import { AppShell } from '@/components/layout/app-shell';
import { PublicEnvValidationError } from '@/lib/env';

describe('apps/web AppShell', () => {
  const originalApiBaseUrl = process.env.NEXT_PUBLIC_API_BASE_URL;

  afterEach(() => {
    if (originalApiBaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_API_BASE_URL;
    } else {
      process.env.NEXT_PUBLIC_API_BASE_URL = originalApiBaseUrl;
    }
  });

  it('renders a single skip link, banner, primary navigation, focusable main landmark, and footer', () => {
    render(
      <AppShell>
        <h1>Workspace Content</h1>
      </AppShell>,
    );

    expect(screen.getAllByRole('banner')).toHaveLength(1);
    expect(screen.getAllByRole('navigation', { name: 'Primary' })).toHaveLength(1);
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getAllByRole('contentinfo')).toHaveLength(1);

    const skipLinks = screen.getAllByRole('link', { name: 'Skip to main content' });
    expect(skipLinks).toHaveLength(1);
    const skipLink = skipLinks[0];
    expect(skipLink).toHaveAttribute('href', '#main-content');

    const main = screen.getByRole('main');
    expect(main).toHaveAttribute('id', 'main-content');
    expect(main).toHaveAttribute('tabindex', '-1');

    skipLink?.focus();
    expect(skipLink).toHaveFocus();
    main.focus();
    expect(main).toHaveFocus();
  });

  it('renders brand and home links targeting root without fabricated repo or job links', () => {
    render(
      <AppShell>
        <h1>Workspace Content</h1>
      </AppShell>,
    );

    const brandLink = screen.getByRole('link', { name: ARCHON_APP_NAME });
    const homeLink = screen.getByRole('link', { name: 'Home' });
    expect(brandLink).toHaveAttribute('href', '/');
    expect(homeLink).toHaveAttribute('href', '/');
    expect(screen.getByText(`v${ARCHON_VERSION}`)).toBeInTheDocument();

    const allLinks = screen.getAllByRole('link');
    const hrefs = allLinks.map((link) => link.getAttribute('href'));
    expect(hrefs).toEqual(['#main-content', '/', '/']);
    expect(
      hrefs.some((href) => (href ?? '').startsWith('/repos/') || (href ?? '').startsWith('/jobs/')),
    ).toBe(false);
  });

  it('switches appearance without remounting or replacing application content', () => {
    render(
      <AppShell>
        <input aria-label="Preserved input" defaultValue="original" />
      </AppShell>,
    );
    const field = screen.getByRole('textbox', { name: 'Preserved input' });
    fireEvent.change(field, { target: { value: 'investigation' } });
    const toggle = screen.getByRole('button', { name: 'Dark appearance' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('textbox', { name: 'Preserved input' })).toBe(field);
    expect(field).toHaveValue('investigation');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('textbox', { name: 'Preserved input' })).toBe(field);
  });

  it('composes cleanly in RootLayout with public env validation and zero duplicate landmarks', () => {
    process.env.NEXT_PUBLIC_API_BASE_URL = 'http://127.0.0.1:4000';
    const html = renderToStaticMarkup(
      <RootLayout>
        <h1>Route Heading</h1>
      </RootLayout>,
    );

    expect(html).toContain('lang="en"');
    expect(html).toContain('id="main-content"');
    expect(html).toContain('Route Heading');
    expect(html.match(/<header\b/g)).toHaveLength(1);
    expect(html.match(/<main\b/g)).toHaveLength(1);
    expect(html.match(/<footer\b/g)).toHaveLength(1);

    delete process.env.NEXT_PUBLIC_API_BASE_URL;
    expect(() =>
      renderToStaticMarkup(
        <RootLayout>
          <h1>Route Heading</h1>
        </RootLayout>,
      ),
    ).toThrow(PublicEnvValidationError);
  });
});
