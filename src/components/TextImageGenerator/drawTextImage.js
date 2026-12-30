import { translateAi as t } from '../../i18n/aiPresentation.js';
export const TEXT_IMG_W = 320;
export const TEXT_IMG_H = 240;

export function drawTextImage(ctx, text) {
  const label = (text || t("ai:textImage.title.fallback")).trim() || t("ai:textImage.title.fallback");
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, TEXT_IMG_W, TEXT_IMG_H);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  drawAutoText(ctx, label, TEXT_IMG_W / 2, TEXT_IMG_H / 2, 280, TEXT_IMG_H - 32);
}

function drawAutoText(ctx, text, cx, cy, maxW, maxH) {
  const words = text.split(' ');
  const visibleWidth = TEXT_IMG_W - 2 * 4;
  let reflow = false;
  for (let size = 36; size >= 12; size -= 2) {
    ctx.font = `600 ${size}px sans-serif`;
    let lines = buildLines(ctx, words, maxW);
    const lineH = size * 1.3;
    if (lines.length * lineH > maxH && size > 12) continue;
    reflow ||= lines.some(line => ctx.measureText(line).width > visibleWidth);
    if (reflow) {
      lines = buildLines(ctx, words, maxW, true);
      if (size > 12 && (lines.length * lineH > maxH || lines.some(line => ctx.measureText(line).width > maxW))) continue;
    }
    const startY = cy - lines.length * lineH / 2 + lineH / 2;
    lines.forEach((line, i) => {
      const y = startY + i * lineH;
      if (reflow && ctx.measureText(line).width > maxW) ctx.fillText(line, cx, y, maxW);
      else ctx.fillText(line, cx, y);
    });
    return;
  }
}

function buildLines(ctx, words, maxW, wrapHyphens = false) {
  const lines = [];
  let current = '';
  for (const word of words) {
    const parts = wrapHyphens && ctx.measureText(word).width > maxW ? word.match(/[^-]+-?|-/g) : [word];
    for (const [index, part] of parts.entries()) {
      const test = current && index === 0 ? `${current} ${part}` : current + part;
      if (current && ctx.measureText(test).width > maxW) {
        lines.push(current);
        current = part;
      } else {
        current = test;
      }
    }
  }
  if (current) lines.push(current);
  return lines;
}
