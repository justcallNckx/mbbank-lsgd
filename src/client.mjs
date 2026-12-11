import { createHash, randomBytes } from 'node:crypto';
import { createMbWasmEncryptor } from './wasm.mjs';
import { createMbVisionSolver } from './vision.mjs';

const MB_ORIGIN = 'https://online.mbbank.com.vn';
const MB_BASIC_AUTH = 'Basic RU1CUkVUQUlMV0VCOlNEMjM0ZGZnMzQlI0BGR0AzNHNmc2RmNDU4NDNm';
const MB_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const ICT_OFFSET_MS = 7 * 3600 * 1000;

export function md5Hex(text) {
  return createHash('md5').update(String(text || ''), 'utf8').digest('hex');
}

export function formatMbTimestamp(ms = Date.now()) {
  const d = new Date(ms + ICT_OFFSET_MS);
  const p = (n, len = 2) => String(n).padStart(len, '0');
  const cs = String(Math.floor(d.getUTCMilliseconds() / 10)).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}${cs}`;
}

export function formatMbDate(ms = Date.now()) {
  const d = new Date(ms + ICT_OFFSET_MS);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
}

export function generateMbDeviceId(ms = Date.now()) {
  const prefix = randomBytes(4).toString('hex');
  return `${prefix}-mbib-0000-0000-${formatMbTimestamp(ms)}`;
}

export function makeMbRefNo(userId = '', ms = Date.now()) {
  const rand5 = String(Math.floor(10000 + Math.random() * 89999));
  const ts = formatMbTimestamp(ms);
  return userId ? `${userId}-${ts}-${rand5}` : `${ts}-${rand5}`;
}

export function parseMbTxTime(str, fallbackMs = Date.now()) {
  const raw = String(str || '').trim();
  const m = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return fallbackMs;
  const day = Number(m[1]), month = Number(m[2]) - 1, year = Number(m[3]);
  const hour = Number(m[4] || 0), min = Number(m[5] || 0), sec = Number(m[6] || 0);
  const utcMs = Date.UTC(year, month, day, hour, min, sec) - ICT_OFFSET_MS;
  return m[4] !== undefined ? utcMs : utcMs + 23 * 3600 * 1000 + 59 * 60 * 1000;
}

export function extractReferences(description, pattern = /NS[A-F0-9]{10}/gi) {
  const raw = String(description || '').toUpperCase();
  const found = new Set();
  for (const m of raw.matchAll(pattern)) found.add(m[0].toUpperCase());
  const collapsed = raw.replace(/[^A-Z0-9]/g, '');
  for (const m of collapsed.matchAll(pattern)) found.add(m[0].toUpperCase());
  return [...found];
}

function extractSetCookies(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const single = headers.get?.('set-cookie');
  return single ? [single] : [];
}

export class MbBankClient {
  constructor({ fetchFn = fetch, wasm, vision, deviceId = '' } = {}) {
    this.fetchFn = fetchFn;
    this.wasm = wasm || createMbWasmEncryptor({ fetchFn });
    this.vision = vision || createMbVisionSolver();
    this._ownVision = !vision;
    this.deviceId = deviceId || generateMbDeviceId();
    this.cookies = new Map();
    this.dftKey = '0';
    this.dftAt = 0;
    this.sessionId = '';
    this.sessionAt = 0;
    this.lastActivityAt = 0;
    this.warmedAt = 0;
    this.loginPromise = null;
  }

  _isSessionExpired(status, data) {
    const code = String(data?.result?.responseCode || '');
    const msg = String(data?.result?.message || '');
    if (status === 401 || status === 403) return true;
    if (['GW100', 'GW200', 'GW201', 'GW401', 'SESSION_EXPIRED', 'SESSION_INVALID'].includes(code)) return true;
    if (status === 400 && /session|phiên|refno/i.test(msg)) return true;
    return /invalid session|session.*expir|phiên.*không hợp lệ|hết hạn phiên/i.test(msg);
  }

  _invalidateSession() {
    this.sessionId = '';
    this.sessionAt = 0;
    this.lastActivityAt = 0;
    this.dftKey = '0';
    this.dftAt = 0;
    this.warmedAt = 0;
  }

  _cookieHeader() {
    if (!this.cookies.size) return '';
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  _absorbCookies(res) {
    for (const raw of extractSetCookies(res?.headers)) {
      const pair = String(raw).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) {
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (v) this.cookies.set(k, v);
      }
    }
  }

  _headers(refNo, deviceId, extra = {}) {
    const headers = {
      accept: 'application/json, text/plain, */*',
      'accept-language': 'en-US,en;q=0.9,vi;q=0.8',
      app: 'MB_WEB',
      authorization: MB_BASIC_AUTH,
      'content-type': 'application/json; charset=UTF-8',
      deviceid: deviceId,
      origin: MB_ORIGIN,
      referer: `${MB_ORIGIN}/pl/login?returnUrl=%2F`,
      refno: refNo,
      'user-agent': MB_USER_AGENT,
      'x-request-id': refNo,
      ...extra,
    };
    const ck = this._cookieHeader();
    if (ck) headers.cookie = ck;
    return headers;
  }

  async warmup(force = false) {
    if (!force && this.warmedAt && Date.now() - this.warmedAt < 10 * 60_000 && this.cookies.size > 0) return;
    const res = await this.fetchFn(`${MB_ORIGIN}/pl/login?returnUrl=%2F`, {
      method: 'GET',
      headers: {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'user-agent': MB_USER_AGENT,
        ...(this._cookieHeader() ? { cookie: this._cookieHeader() } : {}),
      },
      signal: AbortSignal.timeout(10000),
    });
    this._absorbCookies(res);
    const html = await res.text().catch(() => '');
    const akamMatch = html.match(/src=["'](\/akam\/\d+\/[a-z0-9]+)["']/i);
    if (akamMatch) {
      const akRes = await this.fetchFn(`${MB_ORIGIN}${akamMatch[1]}`, {
        method: 'GET',
        headers: {
          accept: '*/*',
          referer: `${MB_ORIGIN}/pl/login?returnUrl=%2F`,
          'user-agent': MB_USER_AGENT,
          ...(this._cookieHeader() ? { cookie: this._cookieHeader() } : {}),
        },
        signal: AbortSignal.timeout(8000),
      }).catch(() => null);
      this._absorbCookies(akRes);
    }
    this.warmedAt = Date.now();
  }

  async getServerTime(deviceId = this.deviceId) {
    if (this.dftAt && Date.now() - this.dftAt < 5 * 60_000) return this.dftKey;
    const baseRef = formatMbTimestamp();
    const refNo = `${baseRef}-${String(Math.floor(10000 + Math.random() * 89999))}`;
    const res = await this.fetchFn(`${MB_ORIGIN}/api/ap-content-protectorms/v1.0/getServerTime`, {
      method: 'POST',
      headers: this._headers(refNo, deviceId, { 'content-type': 'application/json' }),
      body: JSON.stringify({ refNo: baseRef }),
      signal: AbortSignal.timeout(8000),
    });
    this._absorbCookies(res);
    const data = await res.json().catch(() => null);
    if (data?.timeStamp) {
      const localSec = Math.floor(Date.now() / 1000);
      this.dftKey = String(Number(data.timeStamp) - localSec);
      this.dftAt = Date.now();
    }
    return this.dftKey;
  }

  async getCaptchaImage(deviceId = this.deviceId) {
    const refNo = formatMbTimestamp();
    const res = await this.fetchFn(`${MB_ORIGIN}/api/retail-internetbankingms/getCaptchaImage`, {
      method: 'POST',
      headers: this._headers(refNo, deviceId),
      body: JSON.stringify({ refNo, deviceIdCommon: deviceId, sessionId: '' }),
      signal: AbortSignal.timeout(10000),
    });
    this._absorbCookies(res);
    const data = await res.json().catch(() => null);
    if (!data?.imageString) {
      throw new Error(`getCaptchaImage failed (${res.status} / ${data?.result?.responseCode || 'NO_IMAGE'})`);
    }
    return data.imageString;
  }

  async login({ username, password, deviceId = this.deviceId, fpr = '', maxCaptchaAttempts = 4 } = {}) {
    if (!username || !password) throw new Error('username and password are required');
    if (this.loginPromise) return this.loginPromise;
    this.loginPromise = (async () => {
      await this.warmup();
      const dft = await this.getServerTime(deviceId).catch(() => this.dftKey || '0');
      const passHash = /^[a-f0-9]{32}$/i.test(password) ? password.toLowerCase() : md5Hex(password);
      let lastErr = null;

      for (let attempt = 1; attempt <= maxCaptchaAttempts; attempt++) {
        const imgB64 = await this.getCaptchaImage(deviceId);
        const cap = await this.vision.solveBase64(imgB64);
        if (!cap?.ok || !cap.text) {
          lastErr = new Error(cap?.error || 'OpenCV captcha vision failed');
          continue;
        }
        const refNo = makeMbRefNo('', Date.now());
        const plainPayload = {
          userId: username,
          password: passHash,
          captcha: cap.text,
          ibAuthen2faString: fpr || null,
          sessionId: '',
          refNo,
          deviceIdCommon: deviceId,
        };
        const encBody = await this.wasm.encryptPayload(plainPayload, dft);
        const res = await this.fetchFn(`${MB_ORIGIN}/api/retail_web/internetbanking/v2.0/doLogin`, {
          method: 'POST',
          headers: this._headers(refNo, deviceId),
          body: JSON.stringify(encBody),
          signal: AbortSignal.timeout(12000),
        });
        this._absorbCookies(res);
        const data = await res.json().catch(() => null);
        const code = data?.result?.responseCode || '';
        const msg = data?.result?.message || `HTTP ${res.status}`;
        if (data?.result?.ok && data?.sessionId) {
          this.sessionId = data.sessionId;
          this.sessionAt = Date.now();
          this.lastActivityAt = this.sessionAt;
          return { sessionId: data.sessionId, cust: data.cust || null, captchaMs: cap.ms, attempt };
        }
        if (code === 'GW283' || /captcha|capcha/i.test(msg)) {
          lastErr = Object.assign(new Error(`Captcha rejected (${code}: ${msg})`), { retryableCaptcha: true, mbCode: code });
          continue;
        }
        throw Object.assign(new Error(`MB login refused (${code || res.status}): ${msg}`), {
          mbCode: code || String(res.status),
          authFatal: true,
        });
      }
      throw lastErr || new Error('Captcha attempts exhausted');
    })().finally(() => {
      this.loginPromise = null;
    });
    return this.loginPromise;
  }

  async _authedPost(path, buildBody, { username, password, deviceId = this.deviceId, fpr = '' }) {
    const idleMs = this.lastActivityAt ? Date.now() - this.lastActivityAt : 0;
    if (this.sessionId && idleMs > 14 * 60_000) {
      this._invalidateSession();
    }
    const execOnce = async () => {
      if (!this.sessionId) {
        await this.login({ username, password, deviceId, fpr });
      }
      const refNo = makeMbRefNo(username);
      const body = buildBody(refNo, this.sessionId, deviceId);
      const res = await this.fetchFn(`${MB_ORIGIN}${path}`, {
        method: 'POST',
        headers: this._headers(refNo, deviceId, { RefNo: refNo, Deviceid: deviceId }),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(12000),
      });
      this._absorbCookies(res);
      const data = await res.json().catch(() => null);
      return { status: res.status, data };
    };

    let out = await execOnce();
    if (!out.data?.result?.ok && this._isSessionExpired(out.status, out.data)) {
      this._invalidateSession();
      await this.warmup(true);
      await this.login({ username, password, deviceId, fpr });
      out = await execOnce();
    }
    if (out.data?.result?.ok) {
      this.lastActivityAt = Date.now();
    }
    return out;
  }

  async getTransactionHistory({ username, password, accountNo, fromDate, toDate, deviceId = this.deviceId, fpr = '' }) {
    const out = await this._authedPost(
      '/api/retail-transactionms/transactionms/get-account-transaction-history',
      (refNo, sessionId, devId) => ({ accountNo, fromDate, toDate, sessionId, refNo, deviceIdCommon: devId }),
      { username, password, deviceId, fpr },
    );
    if (!out.data?.result?.ok) {
      const c = out.data?.result?.responseCode || out.status;
      const m = out.data?.result?.message || 'Transaction history request failed';
      throw Object.assign(new Error(`MB LSGD error (${c}): ${m}`), { mbCode: String(c) });
    }
    return Array.isArray(out.data.transactionHistoryList) ? out.data.transactionHistoryList : [];
  }

  async getBalance({ username, password, deviceId = this.deviceId, fpr = '' }) {
    const out = await this._authedPost(
      '/api/retail-accountms/accountms/getBalance',
      (refNo, sessionId, devId) => ({ sessionId, refNo, deviceIdCommon: devId }),
      { username, password, deviceId, fpr },
    );
    if (!out.data?.result?.ok) {
      const c = out.data?.result?.responseCode || out.status;
      const m = out.data?.result?.message || 'Balance request failed';
      throw Object.assign(new Error(`MB balance error (${c}): ${m}`), { mbCode: String(c) });
    }
    return out.data;
  }

  watchTransfers({ username, password, accountNo, fpr = '', lookbackDays = 2, intervalMs = 15000, matchPattern = /NS[A-F0-9]{10}/gi, onCredit, onError }) {
    const seen = new Set();
    let busy = false;
    let paused = false;

    const tick = async () => {
      if (busy || paused) return;
      busy = true;
      try {
        const nowMs = Date.now();
        const toDate = formatMbDate(nowMs);
        const fromDate = formatMbDate(nowMs - Math.max(0, lookbackDays - 1) * 86400_000);
        const list = await this.getTransactionHistory({ username, password, accountNo, fpr, fromDate, toDate });
        for (const tx of list) {
          const credit = Math.round(Number(tx.creditAmount || 0));
          if (!(credit > 0)) continue;
          const desc = `${tx.description || ''} ${tx.addDescription || ''}`.trim();
          const txKey = tx.refNo ? `mb:${tx.refNo}` : `mb:${tx.transactionDate}:${credit}:${createHash('sha256').update(desc).digest('hex').slice(0, 12)}`;
          if (seen.has(txKey)) continue;
          seen.add(txKey);
          const refs = extractReferences(desc, matchPattern);
          await onCredit?.({
            txKey,
            refNo: tx.refNo || '',
            amountVnd: credit,
            description: desc,
            references: refs,
            transactionDate: tx.transactionDate || tx.postingDate || '',
            timestampMs: parseMbTxTime(tx.transactionDate || tx.postingDate, nowMs),
            raw: tx,
          });
        }
      } catch (err) {
        if (err?.authFatal) paused = true;
        onError?.(err, { paused });
      } finally {
        busy = false;
      }
    };

    const timer = setInterval(() => { void tick(); }, Math.max(10000, intervalMs));
    timer.unref?.();
    void tick();
    return {
      stop: () => clearInterval(timer),
      pollNow: tick,
      isPaused: () => paused,
    };
  }

  close() {
    if (this._ownVision) this.vision.stop();
  }
}
