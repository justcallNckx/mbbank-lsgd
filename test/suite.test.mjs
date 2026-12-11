import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MbBankClient,
  createMbVisionSolver,
  extractReferences,
  formatMbDate,
  md5Hex,
  parseMbTxTime,
} from '../src/index.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function synthesizeCaptchaBase64(text) {
  const py = `
import base64, io, cv2, numpy as np
from PIL import Image, ImageDraw, ImageFont
import importlib.util
spec = importlib.util.spec_from_file_location('mb', r'${resolve(ROOT, 'vision/mb-captcha.py').replace(/\\/g, '\\\\')}')
mb = importlib.util.module_from_spec(spec); spec.loader.exec_module(mb)
font = ImageFont.truetype(str(mb._find_exact_font()), 26)
canvas = np.full((50, 160, 3), 255, dtype=np.uint8)
cv2.rectangle(canvas, (0, 0), (159, 49), (0, 0, 0), 1)
for (x1, y1, x2, y2, col) in [(12, 4, 68, 42, (205, 224, 245)), (44, 10, 128, 45, (145, 152, 162)), (88, 2, 152, 39, (190, 206, 232))]:
    cv2.rectangle(canvas, (x1, y1), (x2, y2), col, 1)
x = 12
for idx, ch in enumerate('${text}'):
    im = Image.new('L', (44, 44), 0)
    ImageDraw.Draw(im).text((9, 7), ch, fill=255, font=font)
    arr = np.array(im)
    ang = (-8, 6, -5, 9, -6, 4)[idx % 6]
    rot = cv2.warpAffine(arr, cv2.getRotationMatrix2D((22, 22), ang, 1.0), (44, 44), borderValue=0)
    ys, xs = np.where(rot > 110)
    crop = rot[ys.min():ys.max()+1, xs.min():xs.max()+1] > 110
    h, w = crop.shape
    y0 = max(3, min(46 - h, 14 + (idx % 3)))
    x0 = min(156 - w, x)
    canvas[y0:y0+h, x0:x0+w][crop] = (0, 0, 0)
    x += w + 4
_, buf = cv2.imencode('.png', canvas)
print(base64.b64encode(buf.tobytes()).decode('ascii'))
`;
  return execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', py], { encoding: 'utf8' }).trim();
}

test('helpers parse MB timestamps, MD5 hashes, and transfer references', () => {
  assert.equal(md5Hex('hello'), '5d41402abc4b2a76b9719d911017c592');
  assert.deepEqual(extractReferences('MBVCB.NS-A1B2C3D4E5.CT'), ['NSA1B2C3D4E5']);
  assert.equal(parseMbTxTime('10/12/2026 19:30:00'), Date.UTC(2026, 11, 10, 12, 30, 0));
});

test('OpenCV + NumPy vision solver decodes synthetic MB-style captchas cleanly', async () => {
  const vision = createMbVisionSolver();
  try {
    for (const sample of ['9yvd7G', 'g7DDuh', 'EUHKnK', 'kECD78', '8Vc5n7']) {
      const b64 = synthesizeCaptchaBase64(sample);
      const out = await vision.solveBase64(b64);
      assert.equal(out.ok, true);
      assert.equal(out.text, sample);
    }
  } finally {
    vision.stop();
  }
});

test('MbBankClient handles DFT drift, GW283 retry, transaction history, and GW21 circuit breaker', async () => {
  const capB64 = synthesizeCaptchaBase64('9yvd7G');
  let loginCalls = 0;
  let forceWrongPass = false;
  let expireBalanceOnce = true;

  const mockWasm = {
    async encryptPayload(payloadObj, dft) {
      assert.equal(typeof dft, 'string');
      return { dataEnc: Buffer.from(JSON.stringify(payloadObj)).toString('base64') };
    },
  };

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/pl/login')) {
      return new Response('<html><script src="/akam/13/366ccc60"></script></html>', {
        status: 200,
        headers: { 'set-cookie': 'mbbank=1; Path=/' },
      });
    }
    if (u.includes('/akam/13/366ccc60')) {
      return new Response('', { status: 200, headers: { 'set-cookie': 'ak_bmsc=1; Path=/' } });
    }
    if (u.includes('/getServerTime')) {
      return new Response(JSON.stringify({ code: '00', timeStamp: String(Math.floor(Date.now() / 1000)) }), { status: 200 });
    }
    if (u.includes('/getCaptchaImage')) {
      return new Response(JSON.stringify({ result: { ok: true, responseCode: '00' }, imageString: capB64 }), { status: 200 });
    }
    if (u.includes('/doLogin')) {
      loginCalls++;
      const wrapped = JSON.parse(String(init.body || '{}'));
      const plain = JSON.parse(Buffer.from(wrapped.dataEnc, 'base64').toString('utf8'));
      assert.equal(plain.captcha, '9yvd7G');
      assert.equal(plain.password, md5Hex(forceWrongPass ? 'bad' : 'pass123'));
      if (forceWrongPass) {
        return new Response(JSON.stringify({ result: { ok: false, responseCode: 'GW21', message: 'Customer is invalid' } }), { status: 200 });
      }
      if (loginCalls === 1) {
        return new Response(JSON.stringify({ result: { ok: false, responseCode: 'GW283', message: 'Capcha code is invalid' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: { ok: true, responseCode: '00' }, sessionId: `sid-${loginCalls}` }), { status: 200 });
    }
    if (u.includes('/get-account-transaction-history')) {
      return new Response(JSON.stringify({
        result: { ok: true, responseCode: '00' },
        transactionHistoryList: [
          { refNo: 'FT001', creditAmount: '50000', debitAmount: '0', transactionDate: '10/12/2026 20:00:00', description: 'TOPUP NSA1B2C3D4E5' },
        ],
      }), { status: 200 });
    }
    if (u.includes('/accountms/getBalance')) {
      if (expireBalanceOnce) {
        expireBalanceOnce = false;
        return new Response(JSON.stringify({ result: { ok: false, responseCode: 'GW100', message: 'Invalid session' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: { ok: true, responseCode: '00' }, acct_list: [{ acctNo: '0123456789' }] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const client = new MbBankClient({ fetchFn: mockFetch, wasm: mockWasm });
  try {
    const today = formatMbDate();
    const list = await client.getTransactionHistory({
      username: '0987654321',
      password: 'pass123',
      accountNo: '0123456789',
      fromDate: today,
      toDate: today,
    });
    assert.equal(loginCalls, 2);
    assert.equal(list.length, 1);
    assert.equal(list[0].refNo, 'FT001');

    const bal = await client.getBalance({ username: '0987654321', password: 'pass123' });
    assert.equal(bal.result.ok, true);
    assert.equal(loginCalls, 3);

    client.sessionId = '';
    forceWrongPass = true;
    await assert.rejects(
      () => client.login({ username: '0987654321', password: 'bad' }),
      (err) => err.authFatal === true && err.mbCode === 'GW21',
    );
  } finally {
    client.close();
  }
});
