import {
  copyFileSync,
  existsSync,
  statSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(__dirname, '..');
export const VENDOR_DIR = join(ROOT, 'editor', 'vendor', 'rhwp');
export const RHWP_VERSION = '0.9.1';
export const PART_MAX_BYTES = 14 * 1000 * 1000;

const FORBIDDEN_JS_RE = /(?<![\w$.])(?:eval|Function)\s*\(|\bnew\s+Function\b/;

export function copyVendorFiles(files, { sizeUnit }) {
  for (const { src, dest, missingMessage } of files) {
    if (!existsSync(src)) throw new Error(missingMessage);
    const target = join(VENDOR_DIR, dest);
    copyFileSync(src, target);
    const size = (statSync(target).size / (1024 * 1024)).toFixed(2);
    console.log(`Copied ${dest} (${size} ${sizeUnit})`);
  }
}

export function cleanStaleWasmArtifacts(vendorDir = VENDOR_DIR) {
  for (const singleName of ['rhwp_bg.wasm', 'rhwp_bg.wasm.gz.bin']) {
    const candidate = join(vendorDir, singleName);
    if (existsSync(candidate)) {
      unlinkSync(candidate);
    }
  }
  for (const name of readdirSync(vendorDir)) {
    if (/^rhwp_bg\.part\d+\.bin$/i.test(name)) {
      unlinkSync(join(vendorDir, name));
    }
  }
}

export function assertNoForbiddenJs(jsPath, label = 'rhwp.js') {
  const jsContent = readFileSync(jsPath, 'utf8');
  if (FORBIDDEN_JS_RE.test(jsContent)) {
    throw new Error(`Forbidden eval/Function construct detected in ${label}`);
  }
}

export function writeGzippedWasmAndManifest({
  vendorDir = VENDOR_DIR,
  wasmBytes,
  manifestFields = {},
  partMaxBytes = PART_MAX_BYTES
}) {
  const compressed = gzipSync(wasmBytes, { level: 9 });
  cleanStaleWasmArtifacts(vendorDir);

  const parts = [];
  if (compressed.length <= partMaxBytes) {
    const singleName = 'rhwp_bg.wasm.gz.bin';
    writeFileSync(join(vendorDir, singleName), compressed);
    parts.push(singleName);
  } else {
    for (let offset = 0, idx = 0; offset < compressed.length; offset += partMaxBytes, idx++) {
      const partName = `rhwp_bg.part${idx}.bin`;
      const slice = compressed.subarray(offset, Math.min(offset + partMaxBytes, compressed.length));
      writeFileSync(join(vendorDir, partName), slice);
      parts.push(partName);
    }
  }

  const manifest = {
    version: RHWP_VERSION,
    ...manifestFields,
    encoding: 'gzip',
    rawBytes: wasmBytes.length,
    compressedBytes: compressed.length,
    parts
  };
  writeFileSync(join(vendorDir, 'wasm-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { compressed, parts, manifest };
}
