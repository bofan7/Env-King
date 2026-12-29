'use strict';

const { ChromeStableProvider } = require('./chrome-stable-provider');
const { ChromeTestingProvider } = require('./chrome-testing-provider');
const { ChromiumProvider } = require('./chromium-provider');
const { isLegacyForbiddenBinaryPath } = require('./binary-verification');

/**
 * Discover verified standard browsers without touching legacy Wayfern/OpenBrowser-148 trees
 * or OPENBROWSER_KERNEL_ROOT / OPENBROWSER_INSTALLED_KERNEL_ROOT environment variables.
 */
async function discoverStandardBrowsers(options = {}) {
  const providers = [
    new ChromeStableProvider({
      ...(options.chromeStable || {}),
      ...(options.env ? { env: options.env } : {}),
    }),
    ...(options.chromeForTesting?.executablePath ? [new ChromeTestingProvider(options.chromeForTesting)] : []),
    ...(options.chromium?.executablePath ? [new ChromiumProvider(options.chromium)] : []),
  ];
  const entries = [];
  for (const provider of providers) {
    const found = await provider.discover();
    for (const item of found) {
      if (!isLegacyForbiddenBinaryPath(item.path)) {
        entries.push(item);
      }
    }
  }
  return entries;
}

function createProvider(providerId, options = {}) {
  const id = String(providerId || 'chrome-stable').trim().toLowerCase();
  if (id === 'chrome-stable') return new ChromeStableProvider(options);
  if (id === 'chrome-for-testing') return new ChromeTestingProvider(options);
  if (id === 'chromium') return new ChromiumProvider(options);
  throw new Error(`Unsupported or blocked browser provider: ${providerId}`);
}

module.exports = {
  discoverStandardBrowsers,
  createProvider,
};
