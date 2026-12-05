const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const pngToIcoModule = require('png-to-ico');
const pngToIco = typeof pngToIcoModule === 'function' ? pngToIcoModule : pngToIcoModule.default;

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="15%" y1="0%" x2="85%" y2="100%">
      <stop offset="0%" stop-color="#1A1D28"/>
      <stop offset="52%" stop-color="#0D1018"/>
      <stop offset="100%" stop-color="#050609"/>
    </linearGradient>
    <radialGradient id="ambient" cx="50%" cy="22%" r="68%">
      <stop offset="0%" stop-color="#0A84FF" stop-opacity="0.34"/>
      <stop offset="55%" stop-color="#5E5CE6" stop-opacity="0.16"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="prismBack" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#5E5CE6"/>
      <stop offset="100%" stop-color="#3634A3"/>
    </linearGradient>
    <linearGradient id="prismFront" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#64D2FF"/>
      <stop offset="48%" stop-color="#0A84FF"/>
      <stop offset="100%" stop-color="#3B5BDB"/>
    </linearGradient>
    <linearGradient id="corePlay" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#FFFFFF"/>
      <stop offset="100%" stop-color="#DCEBFF"/>
    </linearGradient>
    <linearGradient id="rimStroke" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.32"/>
      <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.06"/>
    </linearGradient>
    <clipPath id="squircle">
      <rect width="512" height="512" rx="116"/>
    </clipPath>
  </defs>

  <g clip-path="url(#squircle)">
    <rect width="512" height="512" fill="url(#bg)"/>
    <rect width="512" height="512" fill="url(#ambient)"/>

    <!-- Subtle orbital sync rings -->
    <circle cx="256" cy="256" r="174" fill="none" stroke="rgba(255,255,255,0.06)" stroke-width="2"/>
    <circle cx="256" cy="256" r="134" fill="none" stroke="rgba(10,132,255,0.16)" stroke-width="1.5"/>

    <!-- Back Twin Aperture Crest (Sync Partner) -->
    <path d="M126 170 C126 144, 154 128, 177 141 L322 223 C345 236, 345 268, 322 281 L177 363 C154 376, 126 360, 126 334 Z"
          fill="url(#prismBack)" opacity="0.72"/>

    <!-- Front Luminous Prism (Primary Viewer) -->
    <path d="M188 158 C188 131, 218 115, 241 129 L392 220 C414 233, 414 265, 392 278 L241 369 C218 383, 188 367, 188 340 Z"
          fill="url(#prismFront)" opacity="0.94" stroke="rgba(255,255,255,0.34)" stroke-width="3"/>

    <!-- Pure Luminous Core Play Triangle -->
    <path d="M236 206 C236 196, 247 190, 256 195 L322 234 C330 239, 330 251, 322 256 L256 295 C247 300, 236 294, 236 284 Z"
          fill="url(#corePlay)"/>

    <!-- Sync Wave Accent Dots -->
    <circle cx="144" cy="406" r="6" fill="#64D2FF" opacity="0.9"/>
    <rect x="164" y="401" width="184" height="10" rx="5" fill="rgba(255,255,255,0.12)"/>
    <rect x="164" y="401" width="98" height="10" rx="5" fill="url(#prismFront)"/>
    <circle cx="368" cy="406" r="6" fill="#5E5CE6" opacity="0.9"/>

    <!-- Top Apple Glass Specular Gleam -->
    <ellipse cx="256" cy="48" rx="220" ry="74" fill="#FFFFFF" opacity="0.065"/>
  </g>

  <!-- Crisp Inner Rim Highlight -->
  <rect x="3" y="3" width="506" height="506" rx="113" fill="none" stroke="url(#rimStroke)" stroke-width="4"/>
</svg>`;

async function generate() {
  const assetsDir = path.resolve(__dirname, '../assets');
  fs.mkdirSync(assetsDir, { recursive: true });

  const svgPath = path.join(assetsDir, 'icon.svg');
  fs.writeFileSync(svgPath, ICON_SVG, 'utf8');

  const png512 = path.join(assetsDir, 'icon.png');
  const png256 = path.join(assetsDir, 'icon-256.png');
  const icoPath = path.join(assetsDir, 'icon.ico');

  await sharp(Buffer.from(ICON_SVG)).resize(512, 512).png().toFile(png512);
  await sharp(Buffer.from(ICON_SVG)).resize(256, 256).png().toFile(png256);

  const icoBuffer = await pngToIco([png256, png512]);
  fs.writeFileSync(icoPath, icoBuffer);

  // Web PWA icons
  const webDir = path.resolve(__dirname, '../src/web');
  fs.mkdirSync(webDir, { recursive: true });
  await sharp(Buffer.from(ICON_SVG)).resize(192, 192).png().toFile(path.join(webDir, 'icon-192.png'));
  await sharp(Buffer.from(ICON_SVG)).resize(512, 512).png().toFile(path.join(webDir, 'icon-512.png'));

  // Android mipmap launcher icons
  const androidResDir = path.resolve(__dirname, '../android/app/src/main/res');
  const mipmaps = [
    ['mipmap-mdpi', 48],
    ['mipmap-hdpi', 72],
    ['mipmap-xhdpi', 96],
    ['mipmap-xxhdpi', 144],
    ['mipmap-xxxhdpi', 192],
  ];
  for (const [folder, size] of mipmaps) {
    const dir = path.join(androidResDir, folder);
    fs.mkdirSync(dir, { recursive: true });
    await sharp(Buffer.from(ICON_SVG)).resize(size, size).png().toFile(path.join(dir, 'ic_launcher.png'));
  }

  console.log('Generated premium desktop, PWA, and Android icons in:', assetsDir);
}

generate().catch((err) => {
  console.error('Icon generation failed:', err);
  process.exit(1);
});
