'use strict';

const { BrowserProvider } = require('./browser-provider');
const { ChromeStableProvider, chromeStableCandidatePaths } = require('./chrome-stable-provider');
const { ChromeTestingProvider } = require('./chrome-testing-provider');
const { ChromiumProvider } = require('./chromium-provider');
const { discoverStandardBrowsers, createProvider } = require('./browser-discovery');
const { PROVIDER_CAPABILITIES, getCapabilitiesForProvider } = require('./browser-capabilities');
const {
  OFFICIAL_UPDATE_CHANNELS,
  getUpdatePolicyForProvider,
  checkProviderUpdateStatus,
} = require('./browser-update-policy');
const {
  VERIFICATION_STATUS,
  isLegacyForbiddenBinaryPath,
  resolveRealNonLinkFile,
  inspectPeArchitectureSync,
  computeFileSha256,
  isOfficialGoogleChromeInstallDir,
  verifyBrowserBinary,
  verifyBrowserBinarySync,
} = require('./binary-verification');

module.exports = {
  BrowserProvider,
  ChromeStableProvider,
  ChromeTestingProvider,
  ChromiumProvider,
  chromeStableCandidatePaths,
  discoverStandardBrowsers,
  createProvider,
  PROVIDER_CAPABILITIES,
  getCapabilitiesForProvider,
  OFFICIAL_UPDATE_CHANNELS,
  getUpdatePolicyForProvider,
  checkProviderUpdateStatus,
  VERIFICATION_STATUS,
  isLegacyForbiddenBinaryPath,
  resolveRealNonLinkFile,
  inspectPeArchitectureSync,
  computeFileSha256,
  isOfficialGoogleChromeInstallDir,
  verifyBrowserBinary,
  verifyBrowserBinarySync,
};
