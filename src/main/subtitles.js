/**
 * Converts SubRip (.srt) subtitle content into standard WebVTT (.vtt)
 * so HTML5 <video> <track> elements can display local subtitle files natively.
 */
function srtToVtt(rawContent) {
  const cleaned = String(rawContent || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  if (!cleaned) {
    return 'WEBVTT\n\n';
  }

  if (/^WEBVTT\b/i.test(cleaned)) {
    return cleaned.endsWith('\n') ? cleaned : `${cleaned}\n`;
  }

  const blocks = cleaned.split(/\n{2,}/);
  const vttBlocks = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd());
    if (lines.length === 0) continue;

    let timeLineIndex = 0;
    if (/^\d+$/.test(lines[0].trim()) && lines.length > 1) {
      timeLineIndex = 1;
    }

    const timeLine = lines[timeLineIndex];
    if (!timeLine || !timeLine.includes('-->')) {
      continue;
    }

    const convertedTimeLine = timeLine.replace(
      /(\d{1,2}:\d{2}:\d{2}),(\d{3})/g,
      '$1.$2'
    );

    const captionLines = lines.slice(timeLineIndex + 1);
    if (captionLines.length === 0) continue;

    vttBlocks.push(`${convertedTimeLine}\n${captionLines.join('\n')}`);
  }

  return `WEBVTT\n\n${vttBlocks.join('\n\n')}\n`;
}

module.exports = {
  srtToVtt,
};
