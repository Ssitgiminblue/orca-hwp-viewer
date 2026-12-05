import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertNoForbiddenJs,
  RHWP_VERSION,
  VENDOR_DIR,
  writeGzippedWasmAndManifest
} from './vendor-utils.mjs';

const TARBALL_URL = `https://registry.npmjs.org/@rhwp/core/-/core-${RHWP_VERSION}.tgz`;

const FILES_TO_COPY = [
  { src: 'package/rhwp.js', dest: 'rhwp.js' },
  { src: 'package/rhwp.d.ts', dest: 'rhwp.d.ts' },
  { src: 'package/LICENSE', dest: 'LICENSE' },
  { src: 'package/notices/THIRD_PARTY_LICENSES.md', dest: 'THIRD_PARTY_LICENSES.md' }
];

function main() {
  mkdirSync(VENDOR_DIR, { recursive: true });
  const stage = mkdtempSync(join(tmpdir(), 'rhwp-vendor-'));
  const tgzPath = join(stage, `core-${RHWP_VERSION}.tgz`);

  try {
    console.log(`Downloading @rhwp/core@${RHWP_VERSION}...`);
    execFileSync('curl', ['-fsSL', TARBALL_URL, '-o', tgzPath], { stdio: 'inherit' });

    const wasmTarEntry = 'package/rhwp_bg.wasm';
    const extractArgs = [
      '-xzf',
      tgzPath,
      '-C',
      stage,
      wasmTarEntry,
      ...FILES_TO_COPY.map((item) => item.src)
    ];
    execFileSync('tar', extractArgs, { stdio: 'inherit' });

    for (const item of FILES_TO_COPY) {
      const from = join(stage, item.src);
      const to = join(VENDOR_DIR, item.dest);
      if (!existsSync(from)) {
        throw new Error(`Expected file missing from tarball: ${item.src}`);
      }
      copyFileSync(from, to);
      const sizeMb = (statSync(to).size / (1024 * 1024)).toFixed(2);
      console.log(`Copied ${item.dest} (${sizeMb} MB)`);
    }

    const wasmBytes = readFileSync(join(stage, wasmTarEntry));
    const { compressed, parts } = writeGzippedWasmAndManifest({ wasmBytes });
    console.log(
      `Wrote wasm-manifest.json (gzip ${(compressed.length / (1024 * 1024)).toFixed(2)} MB / raw ${(wasmBytes.length / (1024 * 1024)).toFixed(2)} MB in ${parts.length} part(s))`
    );

    assertNoForbiddenJs(join(VENDOR_DIR, 'rhwp.js'), 'rhwp.js');
    console.log('Verified rhwp.js has no eval/Function constructs.');
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

main();
