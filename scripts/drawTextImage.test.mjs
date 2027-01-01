import test from 'node:test';
import assert from 'node:assert/strict';
import { drawTextImage } from '../src/components/TextImageGenerator/drawTextImage.js';

function render(text) {
  const lines = [];
  drawTextImage({
    fillRect() {},
    measureText(line) { return { width: line.length * parseFloat(this.font.split(' ')[1]) * 0.6 }; },
    fillText(line, x, y, limit = Infinity) {
      lines.push({ line, x, y, font: this.font, width: Math.min(limit, this.measureText(line).width) });
    },
  }, text);
  return lines;
}

test('wrap wide names after hyphens', () => {
  const lines = render('le-petit-chaperon-rouge');
  assert.equal(lines.map(({ line }) => line).join(''), 'le-petit-chaperon-rouge');
  assert.ok(lines[0].line.endsWith('-'));
  assert.ok(lines.every(({ width }) => width <= 280));
});

test('fit long words within the image', () => {
  for (const length of [30, 80]) {
    const lines = render('a'.repeat(length));
    assert.ok(lines.every(({ width }) => width <= 280));
    assert.notEqual(lines[0].font, '600 36px sans-serif');
  }
});

test('keep ordinary titles unchanged', () => {
  assert.deepEqual(render('Le renard'), [
    { line: 'Le renard', x: 160, y: 120, font: '600 36px sans-serif', width: 194.4 },
  ]);
});

test('keep a four-pixel margin before reflowing to the title area', () => {
  for (const width of [311, 312, 313]) {
    const lines = [];
    drawTextImage({
      fillRect() {},
      measureText(line) { return { width: line.length * width / 8 * parseFloat(this.font.split(' ')[1]) / 36 }; },
      fillText(line, x, y, limit) { lines.push([line, this.font, x, y, limit]); },
    }, 'arc-bleu');
    if (width <= 312) assert.deepEqual(lines, [['arc-bleu', '600 36px sans-serif', 160, 120, undefined]]);
    else assert.deepEqual(lines.map(([line]) => line), ['arc-', 'bleu']);
  }
});
