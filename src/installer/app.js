(function () {
  const { WatchTogetherIcons: Icons } = window;
  const $ = (id) => document.getElementById(id);

  const instState = {
    step: 'welcome',
    name: 'Host',
    color: '#0a84ff',
    avatarDataUrl: '',
    installedExePath: '',
    defaultInstallDir: '',
  };

  function setStep(nextStep) {
    instState.step = nextStep;
    const steps = ['welcome', 'profile', 'installing', 'done'];
    const panelMap = {
      welcome: 'stepWelcome',
      profile: 'stepProfile',
      installing: 'stepInstalling',
      done: 'stepDone',
    };
    const activeIdx = steps.indexOf(nextStep);
    steps.forEach((s, idx) => {
      $(panelMap[s])?.classList.toggle('active', s === nextStep);
      const pill = document.querySelector(`[data-step-indicator="${s}"]`);
      if (pill) {
        pill.classList.toggle('active', s === nextStep);
        pill.classList.toggle('done', idx < activeIdx);
      }
    });
  }

  function renderAvatar(el, { name, color, avatar }) {
    if (!el) return;
    el.style.background = color || '#0a84ff';
    el.textContent = '';
    if (avatar && avatar.startsWith('data:image/')) {
      const img = document.createElement('img');
      img.className = 'avatar-img';
      img.alt = '';
      img.src = avatar;
      el.appendChild(img);
    } else {
      el.textContent = (String(name || 'H').trim() || 'H')[0].toUpperCase();
    }
  }

  async function resizeImageToAvatarDataUrl(file, size = 192) {
    if (!file || !String(file.type || '').startsWith('image/')) {
      throw new Error('Select a valid PNG, JPG, or WebP photo.');
    }
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('Could not decode image file.'));
        image.src = url;
      });
      const side = Math.min(img.naturalWidth || img.width || size, img.naturalHeight || img.height || size);
      const sx = Math.max(0, Math.floor(((img.naturalWidth || img.width) - side) / 2));
      const sy = Math.max(0, Math.floor(((img.naturalHeight || img.height) - side) / 2));
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#090b10';
      ctx.fillRect(0, 0, size, size);
      ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
      let dataUrl = canvas.toDataURL('image/jpeg', 0.86);
      if (dataUrl.length > 150000) {
        dataUrl = canvas.toDataURL('image/jpeg', 0.72);
      }
      return dataUrl;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function syncProfilePreview() {
    instState.name = $('instNameInput').value.trim() || 'Host';
    renderAvatar($('instAvatarPreview'), {
      name: instState.name,
      color: instState.color,
      avatar: instState.avatarDataUrl,
    });
    $('instRemovePhotoBtn').classList.toggle('hidden', !instState.avatarDataUrl);
  }

  $('winMinBtn').addEventListener('click', () => {
    window.watchAPI.installerWindowAction('minimize');
  });
  $('winCloseBtn').addEventListener('click', () => {
    window.watchAPI.installerWindowAction('close');
  });

  $('goProfileStepBtn').addEventListener('click', () => setStep('profile'));
  $('backToWelcomeBtn').addEventListener('click', () => setStep('welcome'));
  $('browseInstallDirBtn')?.addEventListener('click', async () => {
    try {
      const picked = await window.watchAPI.pickInstallDir(instState.defaultInstallDir);
      if (picked) {
        instState.defaultInstallDir = picked;
        $('installDirText').textContent = picked;
      }
    } catch {
      // ignore cancelled folder selection
    }
  });

  $('instAvatarBtn').addEventListener('click', () => $('instAvatarFileInput').click());
  $('instChoosePhotoBtn').addEventListener('click', () => $('instAvatarFileInput').click());
  $('instAvatarFileInput').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    $('instAvatarFileInput').value = '';
    if (!file) return;
    try {
      instState.avatarDataUrl = await resizeImageToAvatarDataUrl(file);
      syncProfilePreview();
    } catch {
      // ignore invalid image
    }
  });
  $('instRemovePhotoBtn').addEventListener('click', () => {
    instState.avatarDataUrl = '';
    syncProfilePreview();
  });
  $('instNameInput').addEventListener('input', syncProfilePreview);
  $('instColorSwatches').addEventListener('click', (e) => {
    const btn = e.target.closest('.swatch');
    if (!btn) return;
    instState.color = btn.dataset.color;
    document.querySelectorAll('#instColorSwatches .swatch').forEach((s) => {
      s.classList.toggle('active', s === btn);
    });
    syncProfilePreview();
  });

  window.watchAPI.onInstallerProgress(({ percent, message }) => {
    if (typeof percent === 'number') {
      const clamped = Math.max(0, Math.min(100, percent));
      $('installProgressBar').style.width = `${clamped}%`;
      $('installPercentText').textContent = `${clamped}%`;
    }
    if (message) {
      $('installStatusText').textContent = message;
    }
  });

  async function performInstall() {
    setStep('installing');
    $('installProgressBar').style.width = '5%';
    $('installPercentText').textContent = '5%';
    $('installStatusText').textContent = 'Preparing WatchTogether installation...';
    $('installErrorText').classList.add('hidden');
    $('retryInstallBtn').classList.add('hidden');

    const finalName = $('instNameInput').value.trim() || 'Host';
    const createStartMenu = $('optStartMenu').checked;
    const createDesktop = $('optDesktop').checked;

    try {
      const res = await window.watchAPI.runInstallerCopy({
        targetDir: instState.defaultInstallDir || undefined,
        createDesktop,
        createStartMenu,
        profile: {
          name: finalName,
          color: instState.color,
          avatarDataUrl: instState.avatarDataUrl || '',
          onboarded: true,
        },
      });

      instState.installedExePath = res.exePath || '';
      renderAvatar($('doneUserAvatar'), {
        name: finalName,
        color: instState.color,
        avatar: instState.avatarDataUrl,
      });
      $('doneHeadline').textContent = `Welcome, ${finalName}!`;
      $('chipProfileName').textContent = `${finalName} saved`;
      $('chipStartMenu').classList.toggle('hidden', !createStartMenu);
      $('chipDesktop').classList.toggle('hidden', !createDesktop);
      $('finishPinCard').classList.toggle('hidden', !$('optAskPin').checked);

      setStep('done');
    } catch (err) {
      $('installErrorText').textContent = err.message || 'Installation failed.';
      $('installErrorText').classList.remove('hidden');
      $('retryInstallBtn').classList.remove('hidden');
    }
  }

  $('startInstallBtn').addEventListener('click', performInstall);
  $('retryInstallBtn').addEventListener('click', performInstall);

  $('instPinTaskbarBtn').addEventListener('click', async () => {
    const btn = $('instPinTaskbarBtn');
    btn.disabled = true;
    try {
      const res = await window.watchAPI.promptTaskbarPin();
      if (res.alreadyPinned || res.pinnedAutomatically) {
        $('pinFeedbackText').textContent = 'WatchTogether has been pinned to your Windows Taskbar!';
        btn.innerHTML = Icons.label('check', 'Pinned to Taskbar', { size: 13 });
      } else {
        $('pinFeedbackText').textContent = 'Shortcut folder opened — right-click WatchTogether and select "Pin to taskbar".';
        btn.innerHTML = Icons.label('pin', 'Open Shortcut Again', { size: 13 });
        btn.disabled = false;
      }
    } catch (err) {
      $('pinFeedbackText').textContent = err.message || 'Use Start Menu -> right-click WatchTogether -> Pin to taskbar.';
      btn.disabled = false;
    }
  });

  $('launchAppBtn').addEventListener('click', async () => {
    $('launchAppBtn').disabled = true;
    await window.watchAPI.launchInstalledApp(instState.installedExePath);
  });

  $('closeDoneBtn').addEventListener('click', () => {
    window.watchAPI.installerWindowAction('close');
  });

  document.addEventListener('click', (e) => {
    const link = e.target.closest('[data-external-url]');
    if (link && window.watchAPI?.openExternal) {
      e.preventDefault();
      window.watchAPI.openExternal(link.dataset.externalUrl);
    }
  });

  async function initInstaller() {
    Icons.hydrate(document);
    try {
      const [info, savedProfile] = await Promise.all([
        window.watchAPI.getAppInfo(),
        window.watchAPI.loadUserProfile(),
      ]);
      if (info?.version) $('installerVersionPill').textContent = `v${info.version}`;
      if (info?.defaultInstallDir) {
        instState.defaultInstallDir = info.defaultInstallDir;
        $('installDirText').textContent = info.defaultInstallDir;
      }
      if (savedProfile && typeof savedProfile === 'object') {
        if (savedProfile.name) $('instNameInput').value = savedProfile.name;
        if (savedProfile.color) {
          instState.color = savedProfile.color;
          document.querySelectorAll('#instColorSwatches .swatch').forEach((s) => {
            s.classList.toggle('active', s.dataset.color === instState.color);
          });
        }
        if (savedProfile.avatarDataUrl) {
          instState.avatarDataUrl = savedProfile.avatarDataUrl;
        }
      }
    } catch {
      // use defaults
    }
    syncProfilePreview();
  }

  initInstaller();
})();
