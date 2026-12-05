import { execFileSync } from 'node:child_process';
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
import { gzipSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const VENDOR_DIR = join(ROOT, 'editor', 'vendor', 'rhwp');
const VERSION = '0.9.1';
const TAG = `v${VERSION}`;
const REPO_URL = 'https://github.com/edwardkim/rhwp.git';
const WASM_BINDGEN_VERSION = '0.2.127';
const FEATURES = ['console_error_panic_hook', 'wasm-api'];
const PART_MAX_BYTES = 14 * 1000 * 1000;

function resolveRustupCargoEnv() {
  const pathParts = (process.env.PATH ?? '').split(':').filter(Boolean);
  const rustupBin = '/opt/homebrew/opt/rustup/bin';
  if (existsSync(rustupBin) && !pathParts.includes(rustupBin)) {
    pathParts.unshift(rustupBin);
  }
  return {
    ...process.env,
    PATH: pathParts.join(':'),
    RUSTUP_TOOLCHAIN: process.env.RUSTUP_TOOLCHAIN || 'stable'
  };
}

function resolveWasmBindgen(stageDir) {
  if (process.env.WASM_BINDGEN && existsSync(process.env.WASM_BINDGEN)) {
    return process.env.WASM_BINDGEN;
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error(
      `Set WASM_BINDGEN=/path/to/wasm-bindgen-${WASM_BINDGEN_VERSION} for ${process.platform}/${process.arch}`
    );
  }
  const toolsDir = join(stageDir, 'tools');
  mkdirSync(toolsDir, { recursive: true });
  const tgz = join(toolsDir, 'wasm-bindgen.tar.gz');
  const url =
    `https://github.com/wasm-bindgen/wasm-bindgen/releases/download/${WASM_BINDGEN_VERSION}/` +
    `wasm-bindgen-${WASM_BINDGEN_VERSION}-aarch64-apple-darwin.tar.gz`;
  execFileSync('curl', ['-fsSL', url, '-o', tgz], { stdio: 'inherit' });
  execFileSync('tar', ['-xz', '-C', toolsDir, '--strip-components=1', '-f', tgz], {
    stdio: 'inherit'
  });
  return join(toolsDir, 'wasm-bindgen');
}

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

function installSlimPackageFromDir(repoDir) {
  mkdirSync(VENDOR_DIR, { recursive: true });
  const pkgDir = join(repoDir, 'pkg');
  const optWasmPath = join(pkgDir, 'rhwp_bg.opt.wasm');
  const wasmPath = existsSync(optWasmPath) ? optWasmPath : join(pkgDir, 'rhwp_bg.wasm');

  const jsContent = readFileSync(join(pkgDir, 'rhwp.js'), 'utf8');
  const forbidden = /(?<![\w$.])(?:eval|Function)\s*\(|\bnew\s+Function\b/;
  if (forbidden.test(jsContent)) {
    throw new Error('Forbidden eval/Function construct detected in built rhwp.js');
  }

  for (const [src, dest] of [
    [join(pkgDir, 'rhwp.js'), join(VENDOR_DIR, 'rhwp.js')],
    [join(pkgDir, 'rhwp.d.ts'), join(VENDOR_DIR, 'rhwp.d.ts')],
    [join(repoDir, 'LICENSE'), join(VENDOR_DIR, 'LICENSE')]
  ]) {
    if (!existsSync(src)) {
      throw new Error(`Expected built artifact missing: ${src}`);
    }
    copyFileSync(src, dest);
    console.log(`Copied ${dest.split('/').pop()} (${(statSync(dest).size / (1024 * 1024)).toFixed(2)} MiB)`);
  }

  const rawWasm = readFileSync(wasmPath);
  const compressed = gzipSync(rawWasm, { level: 9 });
  cleanStaleWasmArtifacts();

  const parts = [];
  if (compressed.length <= PART_MAX_BYTES) {
    const singleName = 'rhwp_bg.wasm.gz.bin';
    writeFileSync(join(VENDOR_DIR, singleName), compressed);
    parts.push(singleName);
  } else {
    for (let offset = 0, idx = 0; offset < compressed.length; offset += PART_MAX_BYTES, idx++) {
      const partName = `rhwp_bg.part${idx}.bin`;
      writeFileSync(
        join(VENDOR_DIR, partName),
        compressed.subarray(offset, Math.min(offset + PART_MAX_BYTES, compressed.length))
      );
      parts.push(partName);
    }
  }

  const manifest = {
    version: VERSION,
    variant: 'slim-no-pdf-import',
    features: FEATURES,
    encoding: 'gzip',
    rawBytes: rawWasm.length,
    compressedBytes: compressed.length,
    parts
  };
  writeFileSync(join(VENDOR_DIR, 'wasm-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(
    `Installed slim rhwp v${VERSION}: ${(rawWasm.length / (1024 * 1024)).toFixed(2)} MiB raw -> ` +
      `${(compressed.length / (1024 * 1024)).toFixed(2)} MiB gzipped (${parts.join(', ')})`
  );
}

function main() {
  const existingRepo = process.env.RHWP_SOURCE_DIR;
  if (existingRepo && existsSync(join(existingRepo, 'pkg', 'rhwp.js'))) {
    installSlimPackageFromDir(existingRepo);
    return;
  }

  const stage = mkdtempSync(join(tmpdir(), 'rhwp-slim-build-'));
  const repoDir = join(stage, 'rhwp');
  const env = resolveRustupCargoEnv();

  try {
    execFileSync(
      'git',
      ['clone', '--depth', '1', '--filter=blob:none', '--no-checkout', '--branch', TAG, REPO_URL, repoDir],
      { stdio: 'inherit' }
    );
    execFileSync(
      'git',
      ['sparse-checkout', 'set', '--cone', 'src', 'crates', 'assets', 'data', 'saved', 'vendor', 'bindings', 'tools'],
      { cwd: repoDir, stdio: 'inherit' }
    );
    execFileSync('git', ['checkout', 'HEAD'], { cwd: repoDir, stdio: 'inherit' });

    execFileSync(
      'cargo',
      [
        'rustc',
        '--locked',
        '--release',
        '--target',
        'wasm32-unknown-unknown',
        '--lib',
        '--crate-type',
        'cdylib',
        '--no-default-features',
        '--features',
        FEATURES.join(','),
        '--config',
        'profile.release.opt-level="z"',
        '--config',
        'profile.release.lto=true',
        '--config',
        'profile.release.codegen-units=1',
        '--config',
        'profile.release.strip="symbols"'
      ],
      { cwd: repoDir, env, stdio: 'inherit' }
    );

    const wasmBindgen = resolveWasmBindgen(stage);
    execFileSync(
      wasmBindgen,
      [
        '--target',
        'web',
        '--out-dir',
        'pkg',
        '--out-name',
        'rhwp',
        'target/wasm32-unknown-unknown/release/rhwp.wasm'
      ],
      { cwd: repoDir, env, stdio: 'inherit' }
    );

    execFileSync(
      'wasm-opt',
      [
        '-Oz',
        '--enable-bulk-memory',
        '--enable-nontrapping-float-to-int',
        '--enable-sign-ext',
        '--enable-mutable-globals',
        '-o',
        'pkg/rhwp_bg.opt.wasm',
        'pkg/rhwp_bg.wasm'
      ],
      { cwd: repoDir, env, stdio: 'inherit' }
    );

    installSlimPackageFromDir(repoDir);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

main();
