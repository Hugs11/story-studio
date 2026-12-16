import test from 'node:test';
import assert from 'node:assert/strict';

import { MIME } from '../src/utils/mimeTypes.js';

test('FLAC object URLs use an audio MIME type understood by WebKitGTK', () => {
  assert.equal(MIME.flac, 'audio/flac');
});
