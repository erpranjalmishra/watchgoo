const AD_DOMAIN_SUFFIXES = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'adservice.google.com',
  'adservice.google.co.in',
  'adservice.google.co.uk',
  'imasdk.googleapis.com',
  'google-analytics.com',
  'googletagmanager.com',
  'taboola.com',
  'outbrain.com',
  'adnxs.com',
  'criteo.com',
  'criteo.net',
  'pubmatic.com',
  'rubiconproject.com',
  'openx.net',
  'casalemedia.com',
  'amazon-adsystem.com',
  'moatads.com',
  'adsafeprotected.com',
  'scorecardresearch.com',
  'quantserve.com',
  'advertising.com',
  'adform.net',
  'adsrvr.org',
  'mediavine.com',
  'adthrive.com',
  'popads.net',
  'propellerads.com',
  'mgid.com',
  'revcontent.com',
  'exoclick.com',
  '2mdn.net',
  'ads.youtube.com',
  'ads.yahoo.com',
  'ads.twitter.com',
  'adroll.com',
  'smartadserver.com',
  'spotxchange.com',
  'demdex.net',
  'omtrdc.net',
  'chartbeat.net',
  'onclickads.net',
  'acscdn.com',
  'alwingulla.com',
  'tsyndicate.com',
  'realsrv.com',
  'adtng.com',
  'exosrv.com',
  'popcash.net',
  'juicyads.com',
  'trafficjunky.com',
  'highperformanceformat.com',
  'profitablecpmrate.com',
  'bidgear.com',
  'hilltopads.com',
  'hilltopads.net',
  'clickadu.com',
  'adsterra.com',
  'adsterrads.com',
];

const AD_URL_PATTERNS = [
  /\/pagead\//i,
  /\/ptracking(?:\?|$)/i,
  /\/api\/stats\/ads(?:\?|$)/i,
  /\/get_midroll_info(?:\?|$)/i,
  /\/pcs\/activeview(?:\?|$)/i,
  /\/youtubei\/v1\/log_event(?:\?|$)/i,
  /[?&](?:adformat|ad_type|ad_block|adsid)=/i,
];

function matchesHostSuffix(hostname, suffix) {
  return hostname === suffix || hostname.endsWith(`.${suffix}`);
}

function shouldBlockAdRequest(rawUrl, resourceType = '') {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  if (resourceType === 'mainFrame') return false;

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const host = parsed.hostname.toLowerCase();

  // Never alter or block auth pages or core YouTube media playback streams
  if (
    host === 'accounts.google.com' ||
    host.endsWith('.accounts.google.com') ||
    host === 'accounts.youtube.com' ||
    matchesHostSuffix(host, 'googlevideo.com')
  ) {
    return false;
  }

  for (const suffix of AD_DOMAIN_SUFFIXES) {
    if (matchesHostSuffix(host, suffix)) {
      return true;
    }
  }

  // Block /pagead/ etc. across Google/YouTube & ad subdomains
  if (
    matchesHostSuffix(host, 'youtube.com') ||
    matchesHostSuffix(host, 'youtube-nocookie.com') ||
    matchesHostSuffix(host, 'google.com') ||
    /^ads?\./i.test(host)
  ) {
    const pathAndQuery = `${parsed.pathname}${parsed.search}`;
    if (AD_URL_PATTERNS.some((rx) => rx.test(pathAndQuery))) {
      return true;
    }
  }

  return false;
}

function getBaseDomain(hostname) {
  const parts = String(hostname || '').toLowerCase().split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  return parts.slice(-2).join('.');
}

function shouldBlockPopupNavigation(sourceUrl, popupUrl, adBlockEnabled = true) {
  if (!popupUrl || typeof popupUrl !== 'string') return true;
  if (/accounts\.google\.com|accounts\.youtube\.com|appleid\.apple\.com|login|oauth|auth/i.test(popupUrl)) {
    return false;
  }
  if (!adBlockEnabled) return false;
  if (shouldBlockAdRequest(popupUrl, 'subFrame')) return true;

  try {
    const popupHost = new URL(popupUrl).hostname.toLowerCase();
    if (!sourceUrl || sourceUrl === 'about:blank') return false;
    const sourceHost = new URL(sourceUrl).hostname.toLowerCase();
    // Third-party window.open popups from streaming embeds are almost always popunder ads
    return getBaseDomain(popupHost) !== getBaseDomain(sourceHost);
  } catch {
    return true;
  }
}

module.exports = {
  shouldBlockAdRequest,
  shouldBlockPopupNavigation,
};
