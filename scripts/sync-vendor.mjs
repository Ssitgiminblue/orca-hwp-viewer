import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const VENDOR_DIR = join(ROOT, 'editor', 'vendor', 'rhwp');
const VERSION = '0.9.1';
const TARBALL_URL = `https://registry.npmjs.org/@rhwp/core/-/core-${VERSION}.tgz`;
const PART_MAX_BYTES = 14 * 1000 * 1000;

const FILES_TO_COPY = [
  { src: 'package/rhwp.js', dest: 'rhwp.js' },
  { src: 'package/rhwp.d.ts', dest: 'rhwp.d.ts' },
  { src: 'package/LICENSE', dest: 'LICENSE' },
  { src: 'package/notices/THIRD_PARTY_LICENSES.md', dest: 'THIRD_PARTY_LICENSES.md' }
];

function cleanStaleWasmArtifacts() {
  for (const singleName of ['rhwp_bg.wasm', 'rhwp_bg.wasm.gz.bin']) {
    const candidate = join(VENDOR_DIR, singleName);
    if (existsSync(candidate)) {
      unlinkSync(candidate);
    }
  }
  for (const name of readdirSync(VENDOR_DIR)) {
    if (/^rhwp_bg\.part\d+\.bin$/i.test(name)) {
      unlinkSync(join(VENDOR_DIR, name));
    }
  }
}

function main() {
  mkdirSync(VENDOR_DIR, { recursive: true });
  const stage = mkdtempSync(join(tmpdir(), 'rhwp-vendor-'));
  const tgzPath = join(stage, `core-${VERSION}.tgz`);

  try {
    console.log(`Downloading @rhwp/core@${VERSION}...`);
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
    const compressed = gzipSync(wasmBytes, { level: 9 });
    cleanStaleWasmArtifacts();

    const parts = [];
    if (compressed.length <= PART_MAX_BYTES) {
      const singleName = 'rhwp_bg.wasm.gz.bin';
      writeFileSync(join(VENDOR_DIR, singleName), compressed);
      parts.push(singleName);
      console.log(
        `Wrote ${singleName} (${(compressed.length / (1024 * 1024)).toFixed(2)} MB gzipped from ${(wasmBytes.length / (1024 * 1024)).toFixed(2)} MB raw)`
      );
    } else {
      for (let offset = 0, idx = 0; offset < compressed.length; offset += PART_MAX_BYTES, idx++) {
        const partName = `rhwp_bg.part${idx}.bin`;
        const slice = compressed.subarray(
          offset,
          Math.min(offset + PART_MAX_BYTES, compressed.length)
        );
        writeFileSync(join(VENDOR_DIR, partName), slice);
        parts.push(partName);
        console.log(`Wrote ${partName} (${(slice.length / (1024 * 1024)).toFixed(2)} MB)`);
      }
    }

    const manifest = {
      version: VERSION,
      encoding: 'gzip',
      rawBytes: wasmBytes.length,
      compressedBytes: compressed.length,
      parts
    };
    writeFileSync(join(VENDOR_DIR, 'wasm-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    console.log(
      `Wrote wasm-manifest.json (gzip ${(compressed.length / (1024 * 1024)).toFixed(2)} MB / raw ${(wasmBytes.length / (1024 * 1024)).toFixed(2)} MB in ${parts.length} part(s))`
    );

    const jsContent = readFileSync(join(VENDOR_DIR, 'rhwp.js'), 'utf8');
    const forbidden = /(?<![\w$.])(?:eval|Function)\s*\(|\bnew\s+Function\b/;
    if (forbidden.test(jsContent)) {
      throw new Error('Forbidden eval/Function construct detected in rhwp.js');
    }
    console.log('Verified rhwp.js has no eval/Function constructs.');
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

main();
