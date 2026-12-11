import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MbBankClient,
  buildVietQrImageUrl,
  buildVietQrPayload,
  crc16CcittFalse,
  createMbVisionSolver,
  createMbWasmEncryptor,
  createTransferMonitor,
  formatMbDate,
  formatPaymentAnnouncement,
  md5Hex,
  parseMbAmount,
  parseMbTxTime,
  vndToVietnameseWords,
} from '../src/index.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadEnvFile() {
  const envPath = resolve(ROOT, '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (k && !(k in process.env)) process.env[k] = v;
  }
}

loadEnvFile();

test('helpers parse MB dates, amounts, Vietnamese TTS speech, and EMVCo VietQR', () => {
  assert.equal(md5Hex('hello'), '5d41402abc4b2a76b9719d911017c592');
  assert.equal(parseMbAmount('104,000'), 104000);
  assert.equal(formatMbDate('11/12/2026'), '11/12/2026');
  assert.equal(formatMbDate(new Date(Date.UTC(2026, 11, 10, 12, 30, 0))), '10/12/2026');
  assert.equal(parseMbTxTime('10/12/2026 19:30:00'), Date.UTC(2026, 11, 10, 12, 30, 0));

  assert.equal(vndToVietnameseWords(50000), 'năm mươi nghìn');
  assert.equal(vndToVietnameseWords(105000), 'một trăm lẻ năm nghìn');
  assert.equal(vndToVietnameseWords(125500), 'một trăm hai mươi lăm nghìn năm trăm');
  assert.equal(vndToVietnameseWords(2500000), 'hai triệu năm trăm nghìn');
  assert.equal(vndToVietnameseWords(1000050), 'một triệu không trăm năm mươi');
  assert.equal(vndToVietnameseWords(1000000000), 'một tỷ');

  assert.equal(
    formatPaymentAnnouncement({ amount: 150000 }),
    'Thanh toán thành công. Đã nhận một trăm năm mươi nghìn đồng.',
  );

  const qr = buildVietQrPayload({ accountNo: '105262', amount: 150000, description: 'DONHANG01' });
  assert.ok(qr.startsWith('00020101021238'));
  assert.ok(qr.includes('970422'));
  assert.ok(qr.includes('5303704'));
  assert.ok(qr.includes('5406150000'));
  assert.equal(qr.slice(-4), crc16CcittFalse(qr.slice(0, -4)));

  const qrUrl = buildVietQrImageUrl({ accountNo: '105262', amount: 150000, description: 'DONHANG01' });
  assert.ok(qrUrl.startsWith('https://img.vietqr.io/image/MB-105262-compact2.png?'));
});

test('real MB Bank Go WASM main.wasm downloads, boots, and encrypts payload', async () => {
  const wasm = createMbWasmEncryptor();
  await wasm.ensureReady();
  assert.equal(wasm.status().ready, true);
  assert.ok(wasm.status().wasmBytes > 1_000_000);
  const enc = await wasm.encryptPayload({ ping: 'ok', ts: Date.now() }, '0');
  assert.equal(typeof enc.dataEnc, 'string');
  assert.ok(enc.dataEnc.length > 40);
});

test('real MB Bank warmup, getServerTime DFT, getCaptchaImage, and OpenCV+NumPy vision', async () => {
  const vision = createMbVisionSolver();
  const client = new MbBankClient({ vision });
  try {
    await client.warmup(true);
    assert.ok(client.cookies.size > 0);

    const dft = await client.getServerTime();
    assert.match(dft, /^-?\d+$/);

    for (let i = 0; i < 3; i++) {
      const b64 = await client.getCaptchaImage();
      assert.ok(b64.length > 500);
      const solved = await client.solveCaptcha(b64);
      assert.equal(solved.ok, true);
      assert.equal(solved.segments, 6);
      assert.match(solved.text, /^[0-9A-Za-z]{6}$/);
    }
  } finally {
    vision.stop();
  }
});

test('real MB Bank login, balance, LSGD, expired-session recovery, and monitor checkNow', {
  skip: !(process.env.MB_USERNAME && process.env.MB_PASSWORD && process.env.MB_ACCOUNT_NO),
}, async () => {
  const client = new MbBankClient({
    username: process.env.MB_USERNAME,
    password: process.env.MB_PASSWORD,
    deviceId: process.env.MB_DEVICE_ID || '',
    fpr: process.env.MB_FPR || '',
  });
  try {
    const today = formatMbDate();
    const list = await client.getTransactions({
      accountNo: process.env.MB_ACCOUNT_NO,
      fromDate: today,
      toDate: today,
    });
    assert.ok(Array.isArray(list));
    assert.ok(client.sessionId.length > 10);

    const bal1 = await client.getAccountBalance(process.env.MB_ACCOUNT_NO);
    assert.ok(bal1 && bal1.accountNo === String(process.env.MB_ACCOUNT_NO));

    client.sessionId = 'expired-invalid-session-token';
    const bal2 = await client.getBalance();
    assert.equal(bal2.result?.ok, true);
    assert.notEqual(client.sessionId, 'expired-invalid-session-token');

    const monitor = createTransferMonitor(client, {
      accountNo: process.env.MB_ACCOUNT_NO,
      mode: 'balance-delta',
      skipInitial: true,
    });
    const init = await monitor.checkNow();
    assert.equal(init.skipped, false);
    assert.equal(typeof init.balance, 'number');
  } finally {
    client.close();
  }
});
