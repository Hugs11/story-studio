import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from './viteTestServer.mjs';
import { computeLuminanceHistogram } from '../src/components/ImageEditorModal/imageHistogram.js';

const server = await createServer({
  configFile: false,
  ssr: { noExternal: ['@tauri-apps/plugin-fs'] },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  plugins: [{
    name: 'image-files-in-memory',
    enforce: 'pre',
    resolveId(id) { if (id === '@tauri-apps/plugin-fs') return '\0image-files'; },
    load(id) {
      if (id === '\0image-files') return `
        const files = new Map();
        export const mkdir = async () => {};
        export const exists = async path => files.has(path);
        export const readFile = async path => files.get(path);
        export const writeFile = async (path, data) => files.set(path, data);
        export const remove = async path => files.delete(path);
      `;
    },
  }],
});
after(() => server.close());
const load = name => server.ssrLoadModule('/src/components/ImageEditorModal/' + name + '.js');
const { coverFit, containFit, rotateRight, resetRotation, drawFilteredImage, renderFrame } = await load('useImageEditor');
const { useImageCanvasInteractions } = await load('useImageCanvasInteractions');
const { exportEditedImage } = await load('imageEditorExport');
const { readImageEditMetadata, writeImageEditMetadata, withImageEditSourcePath } =
  await server.ssrLoadModule('/src/store/imageEditMetadata.js');
const photo = { naturalWidth: 480, naturalHeight: 240 };

test('wheel zoom respects full image scale and ordinary limits', () => {
  function wheel(image, start, deltaY = 1) {
    let transform = start;
    function Probe() {
      const { handleWheel } = useImageCanvasInteractions({
        imgRef: { current: image },
        transform, setTransform: update => { transform = update(transform); },
        canvasRef: { current: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 320 }) } },
      });
      handleWheel({ preventDefault() {}, clientX: 160, clientY: 120, deltaY });
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    return transform.scale;
  }
  const large = { naturalWidth: 8000, naturalHeight: 6000 };
  for (const rotation of [0, 90]) {
    const fit = containFit(large, { rotation });
    assert.equal(wheel(large, fit), fit.scale);
    assert.equal(wheel(large, { ...fit, scale: 0.02 }), 0.02);
    assert.equal(wheel(large, { ...fit, scale: fit.scale * 1.01 }), fit.scale);
    assert.equal(wheel(large, { ...fit, scale: 0.05 }), 0.05 * 0.92);
  }
  assert.equal(wheel(photo, { ...containFit(photo), scale: 0.051 }), 0.05);
  assert.equal(wheel(photo, { ...containFit(photo), scale: 19 }, -1), 20);
});

test('quatre clics à droite, image entière puis retour au cadrage initial', () => {
  const start = containFit(photo);
  let t = rotateRight(photo, { ...start, scale: 4, offsetX: 123 });
  assert.deepEqual(t, { rotation: 90, fitMode: 'contain', scale: 0.5, offsetX: 100, offsetY: 0 });
  for (const angle of [180, 270, 0]) {
    t = rotateRight(photo, t);
    assert.equal(t.rotation, angle);
  }
  assert.deepEqual(t, start);
});

test('Ajuster et Centrer gardent le sens, le quart de tour reprend le dernier mode', () => {
  const cover = rotateRight(photo, coverFit(photo));
  assert.deepEqual(cover, { rotation: 90, fitMode: 'cover', scale: 4 / 3, offsetX: 0, offsetY: -200 });
  const centered = containFit(photo, cover);
  assert.equal(centered.offsetX, 100);
  assert.deepEqual(coverFit(photo, centered), cover);
  assert.deepEqual(rotateRight(photo, centered), { ...containFit(photo), rotation: 180 });
});

test('réinitialiser remet l’angle à zéro et préserve le cadrage historique sans rotation', () => {
  const original = coverFit(photo);
  assert.deepEqual(resetRotation(photo, rotateRight(photo, original)), original);
  const old = { scale: 2, offsetX: -11, offsetY: 3 };
  assert.equal(resetRotation(photo, old), old);
});

test('glisser dans les axes de l’écran et zoomer sous le pointeur après rotation', () => {
  let transform = coverFit(photo, { rotation: 270 });
  let gestures;
  function Probe() {
    gestures = useImageCanvasInteractions({
      imgRef: { current: photo },
      transform, setTransform: update => { transform = update(transform); },
      canvasRef: { current: { getBoundingClientRect: () => ({ left: 10, top: 20, width: 640 }) } },
    });
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  gestures.handleMouseDown({ preventDefault() {}, clientX: 10, clientY: 40 });
  gestures.handleMouseMove({ clientX: 25, clientY: 30 });
  gestures.handleMouseUp();
  assert.equal(transform.offsetX, 15);
  assert.equal(transform.offsetY, -210);
  gestures.handleWheel({ preventDefault() {}, clientX: 210, clientY: 120, deltaY: -1 });
  assert.deepEqual(transform, {
    rotation: 270, fitMode: 'cover', scale: 4 / 3 * 1.08,
    offsetX: 100 - 85 * 1.08, offsetY: 50 - 260 * 1.08,
  });
});

function canvas() {
  const calls = [];
  const pixels = { data: new Uint8ClampedArray(320 * 240 * 4) };
  pixels.data.set([155, 155, 155, 255]);
  const ctx = {
    clearRect() {},
    save() { calls.push('save'); },
    restore() { calls.push('restore'); },
    translate(x, y) { calls.push([x, y]); },
    rotate(rad) { calls.push(rad); },
    drawImage(img, ...args) { assert.equal(img, photo); calls.push(args); },
    getImageData() { return pixels; },
    putImageData(data) { calls.push(data.data[0]); },
    createRadialGradient(...args) { calls.push(args); return { addColorStop() {} }; },
    fillRect(...args) { calls.push(args); },
  };
  return { calls, ctx, pixels, getContext: () => ctx };
}

test('dessin historique inchangé sans angle ou avec un angle non reconnu', () => {
  for (const rotation of [undefined, 0, 37, '90', null]) {
    const c = canvas();
    renderFrame(c, photo, { offsetX: 7, offsetY: -5, scale: 2, rotation }, {});
    assert.deepEqual(c.calls, [[7, -5, 960, 480]]);
  }
});

test('un fichier v1 sans angle reste intact et le premier quart de tour montre toute la photo', async () => {
  const legacy = {
    version: 1, sourcePath: '/images/old.jpg',
    transform: { scale: 0.75, offsetX: -5, offsetY: 3 }, filters: { brightness: 12 },
  };
  await writeImageEditMetadata('/images/old.png', legacy, { strict: true });
  const read = await readImageEditMetadata('/images/old.png', { strict: true });
  assert.deepEqual(read, legacy);
  assert.deepEqual(rotateRight(photo, read.transform), {
    rotation: 90, fitMode: 'contain', scale: 0.5, offsetX: 100, offsetY: 0,
  });
});

test('le coin source tourne autour du cadre déplacé, sans laisser le contexte tourné', () => {
  for (const [rotation, origin] of [[90, [127, -5]], [180, [247, 115]], [270, [7, 235]]]) {
    const c = canvas();
    renderFrame(c, photo, { offsetX: 7, offsetY: -5, scale: 0.5, rotation }, {});
    assert.deepEqual(c.calls, ['save', origin, rotation * Math.PI / 180, [0, 0, 240, 120], 'restore']);
  }
});

const filters = { invert: true, levelsBlack: 50, levelsWhite: 150, vignette: 40 };
const edited = { ...containFit(photo, { rotation: 90 }), offsetX: 97 };

test('histogramme après rotation et filtre, niveaux puis vignette dans le repère du cadre', () => {
  const histogram = canvas();
  drawFilteredImage(histogram.ctx, photo, edited, filters);
  assert.equal(computeLuminanceHistogram(histogram.pixels)[100], 1);
  const preview = canvas();
  renderFrame(preview, photo, edited, filters);
  assert.deepEqual(preview.calls, [...histogram.calls, 128, [160, 120, 84, 160, 120, 126], 'save', [0, 0, 320, 240], 'restore']);
});

test('export PNG identique à l’aperçu sur fond noir, relecture v1 et copie avec nouvelle source', async t => {
  const preview = canvas();
  renderFrame(preview, photo, edited, filters);
  const output = canvas();
  globalThis.document = { createElement: () => output };
  t.after(() => { delete globalThis.document; });
  output.toBlob = (done, mime) => {
    assert.equal(mime, 'image/png');
    assert.deepEqual([output.width, output.height], [320, 240]);
    done(new Blob(['png']));
  };
  const path = await exportEditedImage({
    image: photo, transform: edited, filters, sourcePath: '/images/page.jpg', workspaceDir: '/work',
  });
  // Le fond noir est peint en dernier, sous l'image : sans lui, les bandes sont blanches sur la Lunii.
  assert.deepEqual(output.calls, [...preview.calls, [0, 0, 320, 240]]);
  assert.equal(output.ctx.globalCompositeOperation, 'destination-over');
  assert.equal(output.ctx.fillStyle, '#000');
  const saved = await readImageEditMetadata(path, { strict: true });
  assert.deepEqual(saved, { version: 1, sourcePath: '/images/page.jpg', transform: edited, filters });
  const copy = withImageEditSourcePath(saved, '/copy/page.jpg');
  assert.deepEqual(copy, { ...saved, sourcePath: '/copy/page.jpg' });
  const reopened = canvas();
  renderFrame(reopened, photo, copy.transform, copy.filters);
  assert.deepEqual(reopened.calls, preview.calls);
});
