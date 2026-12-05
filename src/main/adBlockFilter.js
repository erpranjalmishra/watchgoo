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

  // Never break core YouTube media chunks or player APIs, which would stall playback at ~20-30s
  if (matchesHostSuffix(host, 'googlevideo.com')) {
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

module.exports = {
  shouldBlockAdRequest,
};
