const os = require('os');

const VIRTUAL_KEYWORDS = [
  'vethernet',
  'hyper-v',
  'wsl',
  'vmware',
  'virtualbox',
  'vbox',
  'docker',
  'loopback',
  'pseudo',
  'teredo',
  'isatap',
  'hamachi',
  'radmin',
];

const OVERLAY_VPN_KEYWORDS = ['tailscale', 'zerotier', 'wireguard', 'nordlynx'];

function classifyAdapter(name) {
  const lower = (name || '').toLowerCase();
  if (OVERLAY_VPN_KEYWORDS.some((kw) => lower.includes(kw))) {
    return 'vpn-mesh';
  }
  if (VIRTUAL_KEYWORDS.some((kw) => lower.includes(kw))) {
    return 'virtual';
  }
  if (lower.includes('wi-fi') || lower.includes('wifi') || lower.includes('wlan') || lower.includes('wireless')) {
    return 'wifi';
  }
  if (lower.includes('ethernet') || lower.includes('lan') || lower.includes('local area')) {
    return 'ethernet';
  }
  return 'other';
}

function getNetworkAdapters() {
  const interfaces = os.networkInterfaces();
  const adapters = [];

  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!addresses) continue;
    for (const addr of addresses) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue; // APIPA link-local

      const kind = classifyAdapter(name);
      let priority = 50;
      if (kind === 'wifi') priority = 100;
      else if (kind === 'ethernet') priority = 95;
      else if (kind === 'other') priority = 70;
      else if (kind === 'vpn-mesh') priority = 60;
      else if (kind === 'virtual') priority = 10;

      // Prefer standard private LAN ranges slightly over carrier/virtual ranges
      if (addr.address.startsWith('192.168.')) priority += 10;
      else if (addr.address.startsWith('10.')) priority += 6;
      else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(addr.address)) priority += 4;

      adapters.push({
        name,
        address: addr.address,
        netmask: addr.netmask,
        kind,
        priority,
      });
    }
  }

  adapters.sort((a, b) => b.priority - a.priority);
  return adapters;
}

function getPreferredLanIp() {
  const adapters = getNetworkAdapters();
  return adapters.length > 0 ? adapters[0].address : '127.0.0.1';
}

module.exports = {
  classifyAdapter,
  getNetworkAdapters,
  getPreferredLanIp,
};
