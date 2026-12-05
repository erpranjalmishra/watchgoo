(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.WatchTogetherIcons = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const UI_PATHS = {
    'brand-mark':
      '<path d="M5.5 6.8a1.4 1.4 0 0 1 2.1-1.2l7 4.2a1.4 1.4 0 0 1 0 2.4l-7 4.2a1.4 1.4 0 0 1-2.1-1.2V6.8Z" fill="currentColor" opacity="0.32" stroke="none"/><path d="M9.5 6.3a1.5 1.5 0 0 1 2.2-1.3l7.6 4.5a1.5 1.5 0 0 1 0 2.6l-7.6 4.5a1.5 1.5 0 0 1-2.2-1.3V6.3Z" fill="currentColor" opacity="0.22"/><path d="M12.2 9.4 16.4 12l-4.2 2.6V9.4Z" fill="currentColor" stroke="none"/>',
    globe:
      '<circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a13.5 13.5 0 0 1 0 18a13.5 13.5 0 0 1 0-18Z"/>',
    film:
      '<rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="M7.5 4.5v15M16.5 4.5v15M3 9.5h4.5M3 14.5h4.5M16.5 9.5H21M16.5 14.5H21"/>',
    display:
      '<rect x="2.5" y="4" width="19" height="12.5" rx="2.5"/><path d="M8.5 20h7M12 16.5V20"/>',
    video:
      '<rect x="2.5" y="6.5" width="13.5" height="11" rx="2.6"/><path d="m16 10.2 5-2.7v9l-5-2.7"/>',
    'video-off':
      '<path d="M10.5 6.5h3a2.5 2.5 0 0 1 2.5 2.5v2m0 3.2V15a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 15V9A2.5 2.5 0 0 1 5 6.5h1.5"/><path d="m16 10.2 5-2.7v9l-5-2.7"/><path d="m3 3 18 18"/>',
    mic:
      '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 10.5a6.5 6.5 0 0 0 13 0M12 17v4M8.5 21h7"/>',
    'mic-off':
      '<path d="M9 9V6a3 3 0 0 1 6 0v3.2"/><path d="M15 12.2A3 3 0 0 1 9 11M18.3 11A6.5 6.5 0 0 1 7.2 15.6"/><path d="M5.5 10.5c0 1.4.4 2.7 1.2 3.8M12 17v4M8.5 21h7M3 3l18 18"/>',
    music:
      '<path d="M9 17.5V6.2l10-1.9v11.3"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="16.5" cy="15.6" r="2.5"/>',
    sliders:
      '<path d="M4 7h16M4 17h16M8.5 4.5v5M15.5 14.5v5M4 12h16M13 9.5v5"/>',
    waveform:
      '<path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4"/>',
    host:
      '<path d="M5 17.5h14l1.2-8-4.5 3.2L12 6.5 8.3 12.7 3.8 9.5 5 17.5Z"/>',
    join:
      '<path d="M15 3h3.5A2.5 2.5 0 0 1 21 5.5v13a2.5 2.5 0 0 1-2.5 2.5H15"/><path d="m10 16.5 4.5-4.5L10 7.5M14.5 12H3"/>',
    link:
      '<path d="M10 13a4.5 4.5 0 0 0 6.4 0l2.4-2.4a4.5 4.5 0 0 0-6.4-6.4L11 5.6"/><path d="M14 11a4.5 4.5 0 0 0-6.4 0l-2.4 2.4a4.5 4.5 0 1 0 6.4 6.4L13 18.4"/>',
    bolt:
      '<path d="M13 2.5 5 13h6l-1 8.5L19 11h-6l0-8.5Z"/>',
    lock:
      '<rect x="5" y="10.5" width="14" height="9.5" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
    unlock:
      '<rect x="5" y="10.5" width="14" height="9.5" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 7.6-1.7"/>',
    grid:
      '<rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.8"/>',
    stage:
      '<rect x="3" y="4.5" width="18" height="11" rx="2.5"/><rect x="3" y="17.5" width="5" height="2.5" rx="1"/><rect x="9.5" y="17.5" width="5" height="2.5" rx="1"/><rect x="16" y="17.5" width="5" height="2.5" rx="1"/>',
    send:
      '<path d="M12 18V6M6.5 11.5 12 6l5.5 5.5"/>',
    invite:
      '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m4 7 8 6 8-6"/>',
    wifi:
      '<path d="M3 9.5a13.5 13.5 0 0 1 18 0M6.5 13a8.5 8.5 0 0 1 11 0M10 16.5a3.5 3.5 0 0 1 4 0"/><circle cx="12" cy="19.5" r="1" fill="currentColor" stroke="none"/>',
    rocket:
      '<path d="M14.5 4.5c3.5-.5 5 1 4.5 4.5-.6 3.5-3.4 6.3-6.8 6.8l-4-4c.5-3.4 3.3-6.2 6.3-7.3Z"/><path d="M8.5 12.2 5 12.8l-2 2.7 3.7.8.8 3.7 2.7-2 .6-3.5"/><circle cx="14.5" cy="9.5" r="1.2" fill="currentColor" stroke="none"/>',
    arrowLeft:
      '<path d="m14.5 6.5-5.5 5.5 5.5 5.5"/>',
    arrowRight:
      '<path d="m9.5 6.5 5.5 5.5-5.5 5.5"/>',
    refresh:
      '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4.5v4.5h-4.5"/>',
    sync:
      '<path d="M4.5 10.5A7.8 7.8 0 0 1 17.8 6.7"/><path d="M18 3.5v3.5h-3.5"/><path d="M19.5 13.5A7.8 7.8 0 0 1 6.2 17.3"/><path d="M6 20.5V17h3.5"/>',
    broadcast:
      '<circle cx="12" cy="12" r="2" fill="currentColor" stroke="none"/><path d="M8.2 15.8a5.4 5.4 0 0 1 0-7.6M15.8 8.2a5.4 5.4 0 0 1 0 7.6M5.2 18.8a9.6 9.6 0 0 1 0-13.6M18.8 5.2a9.6 9.6 0 0 1 0 13.6"/>',
    folder:
      '<path d="M3.5 6.5A2.5 2.5 0 0 1 6 4h3.8l2 2.5H18a2.5 2.5 0 0 1 2.5 2.5v8.5A2.5 2.5 0 0 1 18 20H6a2.5 2.5 0 0 1-2.5-2.5V6.5Z"/>',
    subtitles:
      '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M7 11.5h4M13 11.5h4M7 15h6M15 15h2"/>',
    volume:
      '<path d="M11 5.5 6.5 9.5H3.5v5h3L11 18.5v-13Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.2 6a8.5 8.5 0 0 1 0 12"/>',
    fullscreen:
      '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    settings:
      '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.6 1.6 0 0 0-1.4 1Z"/>',
    chat:
      '<path d="M4.5 6.5A3 3 0 0 1 7.5 3.5h9a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H10l-4.5 4v-4A3 3 0 0 1 4.5 13.5v-7Z"/>',
    people:
      '<circle cx="9" cy="8.5" r="3"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><circle cx="16.5" cy="9.5" r="2.2"/><path d="M16 14.2a4.5 4.5 0 0 1 4.5 4.8"/>',
    image:
      '<rect x="3.5" y="4.5" width="17" height="15" rx="2.8"/><circle cx="8.8" cy="9.5" r="1.5" fill="currentColor" stroke="none"/><path d="m4.5 17 4.8-4.8a1.5 1.5 0 0 1 2.1 0l2.1 2.1 2-2a1.5 1.5 0 0 1 2.1 0L20.5 15"/>',
    'eye-off':
      '<path d="M3 3l18 18"/><path d="M10.6 10.6a2.2 2.2 0 0 0 2.8 2.8"/><path d="M9.4 5.3A10.4 10.4 0 0 1 12 5c6 0 9.5 7 9.5 7a16.5 16.5 0 0 1-3.1 4M6.6 6.6C4 8.5 2.5 12 2.5 12S6 19 12 19a9.6 9.6 0 0 0 3.7-.7"/>',
    eye:
      '<path d="M2.5 12S6 5 12 5s9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7Z"/><circle cx="12" cy="12" r="2.6"/>',
    clock:
      '<circle cx="12" cy="12" r="9"/><path d="M12 7v5.2l3.5 2"/>',
    sparkles:
      '<path d="m12 3 1.7 4.8L18.5 9.5l-4.8 1.7L12 16l-1.7-4.8L5.5 9.5l4.8-1.7L12 3Z"/><path d="M19 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2Z"/>',
    slidersHorizontal:
      '<path d="M4 7h16M4 17h16M9 4.5v5M15 14.5v5"/>',
    stats:
      '<path d="M4 19.5h16"/><rect x="5.5" y="12" width="3" height="5.5" rx="1"/><rect x="10.5" y="7" width="3" height="10.5" rx="1"/><rect x="15.5" y="9.5" width="3" height="8" rx="1"/>',
    close:
      '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    reply:
      '<path d="M9 10 4.5 14.5 9 19"/><path d="M20 7v4.5a3 3 0 0 1-3 3H5"/>',
    paperclip:
      '<path d="m15.5 7.5-6.8 6.8a2.3 2.3 0 0 1-3.2-3.2l7.8-7.8a3.8 3.8 0 0 1 5.4 5.4l-7.9 7.9a5.2 5.2 0 0 1-7.4-7.4l6.8-6.8"/>',
    crown:
      '<path d="M4 17.5h16l1-9-4.6 3.6L12 6l-4.4 6.1L3 8.5l1 9Z"/>',
    laptop:
      '<rect x="4" y="5" width="16" height="11" rx="2"/><path d="M2 18.5h20"/>',
    play:
      '<polygon points="7.5,5.5 18.5,12 7.5,18.5" fill="currentColor" stroke="none"/>',
    upload:
      '<path d="M12 15.5V4.5M7.5 9 12 4.5 16.5 9"/><path d="M4 15.5v2A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5v-2"/>',
    copy:
      '<rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2.4"/><path d="M15.5 8.5V6.5A2.5 2.5 0 0 0 13 4H6.5A2.5 2.5 0 0 0 4 6.5V13a2.5 2.5 0 0 0 2.5 2.5h2"/>',
    stop:
      '<rect x="6" y="6" width="12" height="12" rx="2.2" fill="currentColor" stroke="none"/>',
    'file-doc':
      '<path d="M6.5 3.5h7.2L18 7.8v12.7A1.5 1.5 0 0 1 16.5 22h-10A1.5 1.5 0 0 1 5 20.5V5A1.5 1.5 0 0 1 6.5 3.5Z"/><path d="M13.5 3.5V8H18"/><path d="M8.5 12.5h7M8.5 16h5"/>',
    download:
      '<path d="M12 4.5v11M7.5 11.5 12 16l4.5-4.5"/><path d="M4.5 17.5v1.5A2 2 0 0 0 6.5 21h11a2 2 0 0 0 2-2v-1.5"/>',
    pin:
      '<path d="m14.5 4.5 5 5-2 2-1.5-.5-3.2 3.2.8 3.3-1.4 1.4-3.6-3.6L5 19l-1 1 1-1 3.7-3.6-3.6-3.6 1.4-1.4 3.3.8L13 8l-.5-1.5 2-2Z"/>',
    user:
      '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 19.5a7 7 0 0 1 14 0"/>',
    camera:
      '<path d="M4.5 8.5A2.5 2.5 0 0 1 7 6h1.6l1.4-2h4l1.4 2H17a2.5 2.5 0 0 1 2.5 2.5v9A2.5 2.5 0 0 1 17 20H7a2.5 2.5 0 0 1-2.5-2.5v-9Z"/><circle cx="12" cy="12.5" r="3.2"/>',
    check:
      '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    desktop:
      '<rect x="3" y="4" width="18" height="12.5" rx="2.5"/><path d="M7.5 20h9M12 16.5V20"/>',
    headphones:
      '<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3.5" y="13.5" width="4" height="6.5" rx="2"/><rect x="16.5" y="13.5" width="4" height="6.5" rx="2"/>',
    activity:
      '<path d="M3 12h4l2.5-6 4 12 2.5-6H21"/>',
    gauge:
      '<path d="M12 13l4-4"/><path d="M4.5 16.5a8.5 8.5 0 1 1 15 0"/>',
    help:
      '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.3a2.6 2.6 0 0 1 5 .8c0 1.7-2.5 2.2-2.5 3.6"/><circle cx="12" cy="16.8" r="0.8" fill="currentColor" stroke="none"/>',
    pause:
      '<rect x="6.5" y="5" width="4" height="14" rx="1.2" fill="currentColor" stroke="none"/><rect x="13.5" y="5" width="4" height="14" rx="1.2" fill="currentColor" stroke="none"/>',
    mute:
      '<path d="M11 5.5 6.5 9.5H3.5v5h3L11 18.5v-13Z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>',
    rewind:
      '<polygon points="11.5,6.5 4.5,12 11.5,17.5" fill="currentColor" stroke="none"/><polygon points="19.5,6.5 12.5,12 19.5,17.5" fill="currentColor" stroke="none"/>',
    forward:
      '<polygon points="4.5,6.5 11.5,12 4.5,17.5" fill="currentColor" stroke="none"/><polygon points="12.5,6.5 19.5,12 12.5,17.5" fill="currentColor" stroke="none"/>',
    shield:
      '<path d="M12 3.2 4.8 6.2v5.4c0 4.8 3.1 8.1 7.2 9.4 4.1-1.3 7.2-4.6 7.2-9.4V6.2L12 3.2Z"/>',
    'shield-off':
      '<path d="M12 3.2 4.8 6.2v5.4c0 4.8 3.1 8.1 7.2 9.4 4.1-1.3 7.2-4.6 7.2-9.4V6.2L12 3.2Z"/><path d="M4.5 4.5 19.5 19.5"/>',
    heart:
      '<path d="M12 20s-7.5-4.7-7.5-10.2A4.3 4.3 0 0 1 12 7a4.3 4.3 0 0 1 7.5 2.8C19.5 15.3 12 20 12 20Z" fill="currentColor" stroke="currentColor"/>',
  };

  const REACTION_DEFS = {
    laugh: {
      label: 'Laugh',
      color: '#ffd60a',
      svg: '<circle cx="12" cy="12" r="9" fill="currentColor" opacity="0.16"/><circle cx="12" cy="12" r="9"/><path d="M8.5 9.5h2M13.5 9.5h2"/><path d="M8.5 13.8a3.8 3.8 0 0 0 7 0h-7Z" fill="currentColor" opacity="0.75"/>',
    },
    love: {
      label: 'Love',
      color: '#ff375f',
      svg: '<path d="M12 20s-7.5-4.7-7.5-10.2A4.3 4.3 0 0 1 12 7a4.3 4.3 0 0 1 7.5 2.8C19.5 15.3 12 20 12 20Z" fill="currentColor" stroke="currentColor"/>',
    },
    wow: {
      label: 'Mind Blown',
      color: '#64d2ff',
      svg: '<path d="m12 2.8 2.1 5.6 5.9.5-4.5 3.9 1.4 5.9L12 15.6 7.1 18.7l1.4-5.9L4 8.9l5.9-.5L12 2.8Z" fill="currentColor" opacity="0.22"/><path d="m12 2.8 2.1 5.6 5.9.5-4.5 3.9 1.4 5.9L12 15.6 7.1 18.7l1.4-5.9L4 8.9l5.9-.5L12 2.8Z"/>',
    },
    sad: {
      label: 'Emotional',
      color: '#5ac8fa',
      svg: '<circle cx="12" cy="12" r="9" fill="currentColor" opacity="0.14"/><circle cx="12" cy="12" r="9"/><circle cx="9.2" cy="10" r="1" fill="currentColor" stroke="none"/><circle cx="14.8" cy="10" r="1" fill="currentColor" stroke="none"/><path d="M9 15.5a3.8 3.8 0 0 1 6 0"/>',
    },
    fire: {
      label: 'Fire',
      color: '#ff9f0a',
      svg: '<path d="M12.6 3c.4 3.2-2.1 4.8-2.1 7.2 0 1.4 1 2.4 2.2 2.4 1.4 0 2.3-1.2 2.1-2.8 2 1.4 3.2 3.6 3.2 5.9A6 6 0 0 1 6 15.7C6 11.4 9.2 7.5 12.6 3Z" fill="currentColor" opacity="0.24"/><path d="M12.6 3c.4 3.2-2.1 4.8-2.1 7.2 0 1.4 1 2.4 2.2 2.4 1.4 0 2.3-1.2 2.1-2.8 2 1.4 3.2 3.6 3.2 5.9A6 6 0 0 1 6 15.7C6 11.4 9.2 7.5 12.6 3Z"/>',
    },
    clap: {
      label: 'Bravo',
      color: '#30d158',
      svg: '<path d="M8.5 13.5V7.8a1.5 1.5 0 0 1 3 0V12m0-4.8a1.5 1.5 0 0 1 3 0V13m0-3.8a1.5 1.5 0 0 1 3 0v5.5a5 5 0 0 1-5 5h-1.2a5 5 0 0 1-4.5-2.8l-2-4a1.4 1.4 0 0 1 2.4-1.4l1.3 2"/><path d="M5 5l1.5 1.5M18 4l-1 2M20 9l-2 .5"/>',
    },
    popcorn: {
      label: 'Cinema',
      color: '#ffd60a',
      svg: '<path d="M6.5 9.5h11l-1.3 10.5H7.8L6.5 9.5Z" fill="currentColor" opacity="0.2"/><path d="M6.5 9.5h11l-1.3 10.5H7.8L6.5 9.5Z"/><path d="M10 9.5 10.6 20M14 9.5 13.4 20"/><path d="M7 9.5a2.4 2.4 0 0 1 2.5-3.2 2.7 2.7 0 0 1 5 0A2.4 2.4 0 0 1 17 9.5"/>',
    },
    thumbsUp: {
      label: 'Nice',
      color: '#0a84ff',
      svg: '<path d="M7 11v9H4.5A1.5 1.5 0 0 1 3 18.5v-6A1.5 1.5 0 0 1 4.5 11H7Zm0 0 3.4-6.4A1.6 1.6 0 0 1 13.2 5.4V9h5.3a2 2 0 0 1 2 2.4l-1.2 6.8a2 2 0 0 1-2 1.8H7Z" fill="currentColor" opacity="0.2"/><path d="M7 11v9H4.5A1.5 1.5 0 0 1 3 18.5v-6A1.5 1.5 0 0 1 4.5 11H7Zm0 0 3.4-6.4A1.6 1.6 0 0 1 13.2 5.4V9h5.3a2 2 0 0 1 2 2.4l-1.2 6.8a2 2 0 0 1-2 1.8H7Z"/>',
    },
    sparkles: {
      label: 'Magic',
      color: '#bf5af2',
      svg: '<path d="m12 3 1.7 4.8L18.5 9.5l-4.8 1.7L12 16l-1.7-4.8L5.5 9.5l4.8-1.7L12 3Z" fill="currentColor" opacity="0.24"/><path d="m12 3 1.7 4.8L18.5 9.5l-4.8 1.7L12 16l-1.7-4.8L5.5 9.5l4.8-1.7L12 3ZM19 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2Z"/>',
    },
    music: {
      label: 'Vibe',
      color: '#32ade6',
      svg: UI_PATHS.music,
    },
    bolt: {
      label: 'Hype',
      color: '#ffd60a',
      svg: '<path d="M13 2.5 5 13h6l-1 8.5L19 11h-6l0-8.5Z" fill="currentColor" opacity="0.28"/><path d="M13 2.5 5 13h6l-1 8.5L19 11h-6l0-8.5Z"/>',
    },
    crown: {
      label: 'Legend',
      color: '#ff9f0a',
      svg: '<path d="M4 17.5h16l1-9-4.6 3.6L12 6l-4.4 6.1L3 8.5l1 9Z" fill="currentColor" opacity="0.25"/><path d="M4 17.5h16l1-9-4.6 3.6L12 6l-4.4 6.1L3 8.5l1 9Z"/>',
    },
  };

  const LEGACY_MAP = {
    '\u{1F602}': 'laugh',
    '\u{1F923}': 'laugh',
    '\u{1F60D}': 'love',
    '\u{2764}\u{FE0F}': 'love',
    '\u{2764}': 'love',
    '\u{1FAF6}': 'love',
    '\u{1F631}': 'wow',
    '\u{1F92F}': 'wow',
    '\u{1F62D}': 'sad',
    '\u{1F525}': 'fire',
    '\u{1F44F}': 'clap',
    '\u{1F64C}': 'clap',
    '\u{1F37F}': 'popcorn',
    '\u{1F3AC}': 'popcorn',
    '\u{1F44D}': 'thumbsUp',
    '\u{2728}': 'sparkles',
    '\u{1F3B5}': 'music',
    '\u{26A1}': 'bolt',
    '\u{1F451}': 'crown',
  };

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function icon(name, opts = {}) {
    const size = opts.size || 16;
    const cls = opts.className ? ` ${opts.className}` : '';
    const inner = UI_PATHS[name] || UI_PATHS.sparkles;
    return `<svg class="wt-icon${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  }

  function resolveReactionKey(idOrLegacy) {
    if (!idOrLegacy) return 'popcorn';
    const clean = String(idOrLegacy).trim();
    if (REACTION_DEFS[clean]) return clean;
    if (LEGACY_MAP[clean]) return LEGACY_MAP[clean];
    const token = /^:([a-zA-Z]+):$/.exec(clean);
    if (token && REACTION_DEFS[token[1]]) return token[1];
    return 'popcorn';
  }

  function reaction(idOrLegacy, opts = {}) {
    const key = resolveReactionKey(idOrLegacy);
    const def = REACTION_DEFS[key];
    const size = opts.size || 18;
    const cls = opts.className ? ` ${opts.className}` : '';
    return `<svg class="wt-icon wt-reaction-svg${cls}" style="color:${def.color}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-label="${escapeHtml(def.label)}">${def.svg}</svg>`;
  }

  function label(iconName, text, opts = {}) {
    return `${icon(iconName, opts)}<span>${escapeHtml(text)}</span>`;
  }

  function hydrate(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    root.querySelectorAll('[data-icon]').forEach((el) => {
      const size = Number(el.dataset.iconSize) || 16;
      el.innerHTML = icon(el.dataset.icon, { size });
    });
    root.querySelectorAll('[data-reaction-icon]').forEach((el) => {
      const size = Number(el.dataset.iconSize) || 18;
      el.innerHTML = reaction(el.dataset.reactionIcon, { size });
    });
  }

  function appendFormattedChatText(container, text) {
    const str = String(text || '');
    const regex = /:([a-zA-Z]+):/g;
    let lastIdx = 0;
    let match;
    while ((match = regex.exec(str)) !== null) {
      if (match.index > lastIdx) {
        container.appendChild(document.createTextNode(str.slice(lastIdx, match.index)));
      }
      const key = match[1];
      if (REACTION_DEFS[key]) {
        const span = document.createElement('span');
        span.className = 'inline-sticker';
        span.title = REACTION_DEFS[key].label;
        span.innerHTML = reaction(key, { size: 17 });
        container.appendChild(span);
      } else {
        container.appendChild(document.createTextNode(match[0]));
      }
      lastIdx = regex.lastIndex;
    }
    if (lastIdx < str.length) {
      container.appendChild(document.createTextNode(str.slice(lastIdx)));
    }
  }

  return {
    UI_PATHS,
    REACTION_DEFS,
    STICKER_KEYS: Object.keys(REACTION_DEFS),
    icon,
    reaction,
    resolveReactionKey,
    label,
    hydrate,
    appendFormattedChatText,
  };
});
