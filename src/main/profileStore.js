const fs = require('fs');
const path = require('path');

const DEFAULT_PROFILE = {
  name: 'Host',
  color: '#0a84ff',
  avatarDataUrl: '',
  onboarded: false,
  pinPromptDismissed: false,
};

const MAX_AVATAR_DATA_URL_CHARS = 180_000;

function normalizePatch(raw = {}) {
  const out = { ...raw };
  if (typeof out.displayName === 'string' && (!out.name || typeof out.name !== 'string')) {
    out.name = out.displayName;
  }
  if (typeof out.avatarColor === 'string' && (!out.color || typeof out.color !== 'string')) {
    out.color = out.avatarColor;
  }
  return out;
}

function sanitizeProfile(raw = {}) {
  const normalized = normalizePatch(raw);
  const name = typeof normalized.name === 'string' && normalized.name.trim()
    ? normalized.name.trim().slice(0, 28)
    : DEFAULT_PROFILE.name;

  const color = typeof normalized.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(normalized.color.trim())
    ? normalized.color.trim()
    : DEFAULT_PROFILE.color;

  let avatarDataUrl = '';
  if (
    typeof normalized.avatarDataUrl === 'string' &&
    /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(normalized.avatarDataUrl) &&
    normalized.avatarDataUrl.length <= MAX_AVATAR_DATA_URL_CHARS
  ) {
    avatarDataUrl = normalized.avatarDataUrl;
  }

  return {
    name,
    color,
    avatarDataUrl,
    onboarded: Boolean(normalized.onboarded),
    pinPromptDismissed: Boolean(normalized.pinPromptDismissed),
    updatedAt: Number(normalized.updatedAt) || Date.now(),
  };
}

class ProfileStore {
  constructor(userDataDir) {
    this.userDataDir = userDataDir;
    this.filePath = path.join(userDataDir, 'user-profile.json');
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) {
        return { ...DEFAULT_PROFILE };
      }
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return sanitizeProfile(parsed);
    } catch {
      return { ...DEFAULT_PROFILE };
    }
  }

  save(patch = {}) {
    const existing = this.load();
    const merged = sanitizeProfile({
      ...existing,
      ...normalizePatch(patch),
      updatedAt: Date.now(),
    });
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(merged, null, 2), 'utf8');
    return merged;
  }

  reset() {
    try {
      fs.rmSync(this.filePath, { force: true });
    } catch {
      // ignore missing file
    }
    return { ...DEFAULT_PROFILE };
  }
}

module.exports = {
  ProfileStore,
  DEFAULT_PROFILE,
  sanitizeProfile,
  MAX_AVATAR_DATA_URL_CHARS,
};
