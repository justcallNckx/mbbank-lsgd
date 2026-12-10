import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMbWasmEncryptor } from '../src/wasm.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const assetDir = resolve(ROOT, 'assets');
const args = process.argv.slice(2);
const harIdx = args.indexOf('--from-har');

if (harIdx !== -1) {
  const harPath = args[harIdx + 1];
  if (!harPath) {
    console.error('Usage: node scripts/sync-wasm.mjs --from-har <path/to/mb.har>');
    process.exit(1);
  }
  const har = JSON.parse(readFileSync(harPath, 'utf8').replace(/^\uFEFF/, ''));
  const wasmE = har.log.entries.find((e) => e.request.url.includes('assets/wasm/main.wasm'));
  const scrE = har.log.entries.find((e) => /scripts\.[a-f0-9]+\.js/i.test(e.request.url));
  if (!wasmE || !scrE) {
    console.error('Could not find assets/wasm/main.wasm and scripts.<hash>.js inside HAR.');
    process.exit(1);
  }
  mkdirSync(assetDir, { recursive: true });
  const wasmBuf = Buffer.from(wasmE.response.content.text, wasmE.response.content.encoding === 'base64' ? 'base64' : 'latin1');
  writeFileSync(resolve(assetDir, 'main.wasm'), wasmBuf);
  writeFileSync(resolve(assetDir, 'scripts.js'), scrE.response.content.text, 'utf8');
  console.log(`Extracted main.wasm (${wasmBuf.length} bytes) and scripts.js (${scrE.response.content.text.length} chars) into ${assetDir}`);
} else {
  const wasm = createMbWasmEncryptor({ assetDir });
  const rt = await wasm.refreshAssets();
  console.log(`Downloaded live main.wasm (${rt.wasmBytes} bytes) and scripts.js into ${assetDir}`);
}
