'use strict';

/**
 * Capability declarations for supported standard browser providers.
 * Unsupported capabilities must be surfaced honestly; never spoofed.
 */
const PROVIDER_CAPABILITIES = Object.freeze({
  'chrome-stable': Object.freeze({
    id: 'chrome-stable',
    displayName: 'Google Chrome Stable',
    isolatedUserDataDir: true,
    multiInstance: true,
    normalLogin: true,
    autoUpdate: true,
    versionDetection: true,
    networkProxyConfig: true,
    permissionManagement: true,
    // Google Chrome 137+ disables --load-extension on branded builds.
    unpackedExtensionsCli: false,
    browserControlProtocol: 'optional-advanced',
    supportsStandardMode: true,
    supportsAdvancedMode: true,
    officialDownloadUrl: 'https://www.google.com/chrome/',
  }),
  'chrome-for-testing': Object.freeze({
    id: 'chrome-for-testing',
    displayName: 'Google Chrome for Testing',
    isolatedUserDataDir: true,
    multiInstance: true,
    normalLogin: true,
    autoUpdate: false,
    versionDetection: true,
    networkProxyConfig: true,
    permissionManagement: true,
    unpackedExtensionsCli: true,
    browserControlProtocol: 'cdp',
    supportsStandardMode: true,
    supportsAdvancedMode: true,
    officialDownloadUrl: 'https://googlechromelabs.github.io/chrome-for-testing/',
  }),
  chromium: Object.freeze({
    id: 'chromium',
    displayName: 'Chromium',
    isolatedUserDataDir: true,
    multiInstance: true,
    normalLogin: true,
    autoUpdate: false,
    versionDetection: true,
    networkProxyConfig: true,
    permissionManagement: true,
    unpackedExtensionsCli: true,
    browserControlProtocol: 'cdp',
    supportsStandardMode: true,
    supportsAdvancedMode: true,
    officialDownloadUrl: 'https://www.chromium.org/getting-involved/download-chromium/',
  }),
});

function getCapabilitiesForProvider(providerId) {
  const key = String(providerId || '').trim().toLowerCase();
  const base = PROVIDER_CAPABILITIES[key];
  if (!base) return null;
  return { ...base };
}

module.exports = {
  PROVIDER_CAPABILITIES,
  getCapabilitiesForProvider,
};
