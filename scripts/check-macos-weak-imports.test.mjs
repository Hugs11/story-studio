import assert from 'node:assert/strict';
import test from 'node:test';
import { checkWeakImports } from './check-macos-weak-imports.mjs';

// Apple dyld 1231.3, printLinkedDylibs and printImports (chained fixups and symbol table).
// https://github.com/apple-oss-distributions/dyld/blob/dyld-1231.3/other-tools/dyld_info.cpp#L1148
// https://github.com/apple-oss-distributions/dyld/blob/dyld-1231.3/other-tools/dyld_info.cpp#L1307
function dyldOutput(imports, linkCoreAudio = true) {
  return [
    '/tmp/Story Studio.app/Contents/MacOS/story-studio [arm64]:',
    '    -linked_dylibs:',
    '        attributes     load path',
    '                       /usr/lib/libSystem.B.dylib',
    ...(linkCoreAudio ? [
      '        weak-link      /System/Library/Frameworks/CoreAudio.framework/Versions/A/CoreAudio',
    ] : []),
    '    -imports:',
    '      0x0000  _malloc  (from libSystem)',
    ...imports,
  ].join('\n');
}

test('accepts weak process tap imports', () => {
  checkWeakImports(dyldOutput([
    '      0x0001  _AudioHardwareCreateProcessTap [weak-import] (from CoreAudio)',
    '      0x0002  _AudioHardwareDestroyProcessTap [weak-import] (from CoreAudio)',
  ]));
});

test('rejects a strong create import even when destroy is weak', () => {
  assert.throws(() => checkWeakImports(dyldOutput([
    '      0x0001  _AudioHardwareCreateProcessTap  (from CoreAudio)',
    '      0x0002  _AudioHardwareDestroyProcessTap [weak-import] (from CoreAudio)',
  ])), /Strong CoreAudio import: _AudioHardwareCreateProcessTap/);
});

test('rejects a strong destroy import from the symbol table', () => {
  assert.throws(() => checkWeakImports(dyldOutput([
    '      _AudioHardwareDestroyProcessTap  (from CoreAudio)',
  ])), /Strong CoreAudio import: _AudioHardwareDestroyProcessTap/);
});

test('rejects missing tap imports even when CoreAudio has no symbol rows', () => {
  assert.throws(() => checkWeakImports(dyldOutput([])), /neither process tap import/);
});

test('accepts a binary without CoreAudio or tap imports', () => {
  checkWeakImports(dyldOutput([], false));
});

test('rejects unreadable output and malformed import rows', () => {
  assert.throws(() => checkWeakImports('unexpected output'), /Unreadable dyld_info output/);
  assert.throws(() => checkWeakImports(dyldOutput([
    '      _AudioHardwareCreateProcessTap [weak-import]',
  ])), /Unrecognized dyld_info import row/);
});
