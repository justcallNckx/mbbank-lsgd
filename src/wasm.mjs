import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ASSET_DIR = resolve(__dirname, '..', 'assets');
const MB_ORIGIN = 'https://online.mbbank.com.vn';
const MB_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

function createWasmSandbox(wasmBuf) {
  const sandbox = {
    globalThis: null,
    window: null,
    self: null,
    document: { querySelector: () => null },
    location: {
      href: `${MB_ORIGIN}/pl/login?returnUrl=%2F`,
      origin: MB_ORIGIN,
      hostname: 'online.mbbank.com.vn',
      host: 'online.mbbank.com.vn',
      pathname: '/pl/login',
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
    },
    console: { log: () => {}, warn: () => {}, error: () => {}, debug: () => {}, info: () => {} },
    crypto: globalThis.crypto,
    performance: globalThis.performance,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    UintClampedArray: globalThis.UintClampedArray,
    DataView,
    ArrayBuffer,
    Object,
    Array,
    Map,
    Set,
    Promise,
    Error,
    Reflect,
    Proxy,
    Math,
    Date,
    Number,
    String,
    Boolean,
    JSON,
    parseInt,
    parseFloat,
    isNaN,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    process: globalThis.process,
    fs: undefined,
    WebAssembly,
    fetch: async () => ({ arrayBuffer: async () => wasmBuf }),
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  return sandbox;
}

export function createMbWasmEncryptor({ assetDir = DEFAULT_ASSET_DIR, fetchFn = fetch } = {}) {
  let active = null;
  let initPromise = null;

  async function bootFromBuffers(scriptsCode, wasmBuf) {
    const sandbox = createWasmSandbox(wasmBuf);
    vm.runInNewContext(scriptsCode, sandbox);
    if (!sandbox.globalObject || typeof sandbox.globalObject.init !== 'function') {
      throw new Error('MB scripts bundle did not expose globalObject.init');
    }
    sandbox.globalObject.init();
    const deadline = Date.now() + 5000;
    while (typeof sandbox.bder !== 'function') {
      if (Date.now() > deadline) throw new Error('Timed out waiting for MB main.wasm bder export');
      await new Promise((r) => setTimeout(r, 25));
    }
    active = { bder: sandbox.bder, wasmBytes: wasmBuf.length, bootedAt: Date.now() };
    return active;
  }

  async function refreshAssets() {
    const uaHeaders = { 'user-agent': MB_USER_AGENT };
    const htmlRes = await fetchFn(`${MB_ORIGIN}/pl/login?returnUrl=%2F`, {
      headers: {
        accept: 'text/html',
        ...uaHeaders,
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!htmlRes.ok) throw new Error(`Failed to fetch MB login page (${htmlRes.status})`);
    const html = await htmlRes.text();
    const scrMatch = html.match(/src=["']([^"']*scripts\.[a-f0-9]+\.js)["']/i);
    if (!scrMatch) throw new Error('Could not locate scripts.<hash>.js in MB login HTML');
    const scrUrl = scrMatch[1].startsWith('http') ? scrMatch[1] : `${MB_ORIGIN}/${scrMatch[1].replace(/^\/+/, '')}`;
    const [scrRes, wasmRes] = await Promise.all([
      fetchFn(scrUrl, { headers: uaHeaders, signal: AbortSignal.timeout(12000) }),
      fetchFn(`${MB_ORIGIN}/assets/wasm/main.wasm`, { headers: uaHeaders, signal: AbortSignal.timeout(20000) }),
    ]);
    if (!scrRes.ok || !wasmRes.ok) {
      throw new Error(`Failed to download MB WASM assets (scripts=${scrRes.status}, wasm=${wasmRes.status})`);
    }
    const scriptsCode = await scrRes.text();
    const wasmBuf = Buffer.from(await wasmRes.arrayBuffer());
    const booted = await bootFromBuffers(scriptsCode, wasmBuf);
    mkdirSync(assetDir, { recursive: true });
    writeFileSync(resolve(assetDir, 'scripts.js'), scriptsCode, 'utf8');
    writeFileSync(resolve(assetDir, 'main.wasm'), wasmBuf);
    return booted;
  }

  async function ensureReady() {
    if (active) return active;
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const scriptsPath = resolve(assetDir, 'scripts.js');
      const wasmPath = resolve(assetDir, 'main.wasm');
      if (existsSync(scriptsPath) && existsSync(wasmPath)) {
        try {
          return await bootFromBuffers(readFileSync(scriptsPath, 'utf8'), readFileSync(wasmPath));
        } catch {
          return refreshAssets();
        }
      }
      return refreshAssets();
    })().finally(() => {
      initPromise = null;
    });
    return initPromise;
  }

  async function encryptPayload(payloadObj, dftDriftSec = '0') {
    const rt = await ensureReady();
    const jsonText = typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj);
    const enc = rt.bder(jsonText, String(dftDriftSec ?? '0'));
    if (typeof enc !== 'string' || !enc.length) {
      throw new Error('MB WASM bder returned empty cipher text');
    }
    return { dataEnc: enc };
  }

  return {
    ensureReady,
    refreshAssets,
    encryptPayload,
    status: () => ({
      ready: Boolean(active),
      wasmBytes: active?.wasmBytes || 0,
      bootedAt: active?.bootedAt || null,
      hasLocalAssets: existsSync(resolve(assetDir, 'main.wasm')) && existsSync(resolve(assetDir, 'scripts.js')),
    }),
  };
}
