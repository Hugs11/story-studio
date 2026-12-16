import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const tapSymbol = /^_AudioHardware(?:Create|Destroy)ProcessTap$/;
const coreAudioPath = /\/CoreAudio\.framework\/(?:Versions\/[^/]+\/)?CoreAudio$/;

export function checkWeakImports(output) {
  let section;
  let hasLibraries = false;
  let hasImports = false;
  let hasCoreAudio = false;
  let hasTapImport = false;

  for (const line of output.split(/\r?\n/)) {
    const entry = line.trim();
    if (entry === '') continue;
    if (/^\s+[-\w]+:$/.test(line) || /^\S.* \[[^\]]+\]:$/.test(line)) {
      section = entry;
      continue;
    }

    if (section === '-linked_dylibs:') {
      if (/^attributes\s+load path$/.test(entry)) continue;
      const library = entry.match(/^(?:(?:upward|delay-init|weak-link|re-export|lazy-load)\s+)*([/@].+)$/);
      if (!library) throw new Error('Unrecognized dyld_info library row: ' + entry);
      hasLibraries = true;
      hasCoreAudio ||= coreAudioPath.test(library[1]);
    }

    if (section === '-imports:') {
      const imported = entry.match(/^(?:0x[\da-fA-F]+\s+)?(\S+?)(?:\+0x[\da-fA-F]+)?\s+(\[weak-import\]\s+)?\(from .+\)$/);
      if (!imported) throw new Error('Unrecognized dyld_info import row: ' + entry);
      hasImports = true;
      const [, symbol, weak] = imported;
      if (tapSymbol.test(symbol)) {
        if (!weak) throw new Error('Strong CoreAudio import: ' + symbol);
        hasTapImport = true;
      }
    }
  }

  if (!hasLibraries || !hasImports) throw new Error('Unreadable dyld_info output: missing libraries or imports');
  if (hasCoreAudio && !hasTapImport) throw new Error('CoreAudio is linked but neither process tap import was found (check whether cpal dropped its macOS loopback; if so, remove the weak link in src-tauri/build.rs and this check)');
}

function main(args) {
  if (args.length !== 1) {
    throw new Error('Usage: node scripts/check-macos-weak-imports.mjs <binary or .app>');
  }
  let binary = resolve(args[0]);
  if (binary.endsWith('.app')) {
    const contents = join(binary, 'Contents');
    const executable = execFileSync('/usr/libexec/PlistBuddy', [
      '-c', 'Print :CFBundleExecutable', join(contents, 'Info.plist'),
    ], { encoding: 'utf8' }).trim();
    binary = join(contents, 'MacOS', executable);
  }
  const output = execFileSync('xcrun', ['dyld_info', '-imports', '-linked_dylibs', binary], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  checkWeakImports(output);
  console.log('macOS CoreAudio import check passed for ' + binary);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
