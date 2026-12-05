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

const TAG = `v${RHWP_VERSION}`;
const REPO_URL = 'https://github.com/edwardkim/rhwp.git';
const WASM_BINDGEN_VERSION = '0.2.127';
const FEATURES = ['console_error_panic_hook', 'wasm-api'];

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

function installSlimPackageFromDir(repoDir) {
  mkdirSync(VENDOR_DIR, { recursive: true });
  const pkgDir = join(repoDir, 'pkg');
  const optWasmPath = join(pkgDir, 'rhwp_bg.opt.wasm');
  const wasmPath = existsSync(optWasmPath) ? optWasmPath : join(pkgDir, 'rhwp_bg.wasm');

  assertNoForbiddenJs(join(pkgDir, 'rhwp.js'), 'built rhwp.js');

  for (const [src, dest] of [
    [join(pkgDir, 'rhwp.js'), join(VENDOR_DIR, 'rhwp.js')],
    [join(pkgDir, 'rhwp.d.ts'), join(VENDOR_DIR, 'rhwp.d.ts')],
    [join(repoDir, 'LICENSE'), join(VENDOR_DIR, 'LICENSE')]
  ]) {
    if (!existsSync(src)) {
      throw new Error(`Expected built artifact missing: ${src}`);
    }
    copyFileSync(src, dest);
    console.log(
      `Copied ${dest.split('/').pop()} (${(statSync(dest).size / (1024 * 1024)).toFixed(2)} MiB)`
    );
  }

  const rawWasm = readFileSync(wasmPath);
  const { compressed, parts } = writeGzippedWasmAndManifest({
    wasmBytes: rawWasm,
    manifestFields: {
      variant: 'slim-no-pdf-import',
      features: FEATURES
    }
  });
  console.log(
    `Installed slim rhwp v${RHWP_VERSION}: ${(rawWasm.length / (1024 * 1024)).toFixed(2)} MiB raw -> ` +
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
