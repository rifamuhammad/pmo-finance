/** Demo scripts can replace transactions. Never run them against the working database. */
export function requireDemoDatabase() {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (process.env.NODE_ENV === 'production' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      !/_(demo|test)$/.test(url.pathname)) {
    throw new Error('Seed demo hanya untuk database lokal berakhiran _demo atau _test.');
  }
}
