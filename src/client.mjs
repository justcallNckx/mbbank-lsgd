import { createHash, randomBytes } from 'node:crypto';
import { createMbWasmEncryptor } from './wasm.mjs';
import { createMbVisionSolver } from './vision.mjs';

const MB_ORIGIN = 'https://online.mbbank.com.vn';
const MB_BASIC_AUTH = 'Basic RU1CUkVUQUlMV0VCOlNEMjM0ZGZnMzQlI0BGR0AzNHNmc2RmNDU4NDNm';
const MB_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const ICT_OFFSET_MS = 7 * 3600 * 1000;
const IDLE_REFRESH_MS = 13 * 60_000;

const AUTH_FATAL_CODES = new Set([
  'GW17', 'GW18', 'GW20', 'GW21', 'GW22', 'GW23', 'GW59',
  'GW266', 'GW267', 'GW268', 'GW269', 'GW564', 'GW654',
  'GW716', 'GW912', 'GW913', 'GW925', 'PL100',
]);

const SESSION_EXPIRED_CODES = new Set([
  'GW100', 'GW200', 'GW201', 'GW401', 'SESSION_EXPIRED', 'SESSION_INVALID',
]);

const TRANSIENT_CODES = new Set([
  'GW-0', 'GW-1', 'GW99', 'GW259', 'GW260', 'GW270', 'GW271', 'GW272',
  'GW634', 'GW652', 'GW999', 'GW1010', 'GW1014', 'GW1096',
]);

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

export function parseMbAmount(raw) {
  const num = Number(String(raw ?? '0').replace(/,/g, '').trim());
  return Number.isFinite(num) ? Math.round(num) : 0;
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

function isNetworkOrTransientHttp(status, err) {
  if (status >= 500 || status === 429 || status === 408) return true;
  if (!err) return false;
  const name = String(err.name || '');
  const code = String(err.code || err.cause?.code || '');
  const msg = String(err.message || '');
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code) ||
    /fetch failed|socket|timed out|network/i.test(msg)
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    this._recoverPromise = null;
    this._wasmRefreshedAt = 0;
    this._sessionFingerprint = '';
  }

  _credFingerprint({ username, password, deviceId }) {
    const passHash = /^[a-f0-9]{32}$/i.test(password || '') ? String(password).toLowerCase() : md5Hex(password || '');
    return createHash('sha256').update(`${username || ''}|${deviceId || ''}|${passHash}`).digest('hex').slice(0, 16);
  }

  _cookieHeader() {
    if (!this.cookies.size) return '';
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  _absorbCookies(res) {
    for (const raw of extractSetCookies(res?.headers)) {
      const str = String(raw);
      const pair = str.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) {
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (!v || /max-age\s*=\s*0/i.test(str)) this.cookies.delete(k);
        else this.cookies.set(k, v);
      }
    }
  }

  _isSessionExpired(status, data) {
    if (!data && status >= 200 && status < 500 && status !== 408 && status !== 429) return true;
    const code = String(data?.result?.responseCode || '');
    const msg = String(data?.result?.message || '');
    if (status === 401 || status === 403) return true;
    if (SESSION_EXPIRED_CODES.has(code)) return true;
    if (status === 400 && /session|phiên|refno/i.test(msg)) return true;
    return /invalid session|session.*expir|phiên.*không hợp lệ|hết hạn phiên/i.test(msg);
  }

  _isDecryptError(code, msg) {
    return /^ACTPROT/i.test(String(code || '')) || /can\s*not\s*decrypt|decrypt\s*data/i.test(String(msg || ''));
  }

  _invalidateSession(clearCookies = true) {
    this.sessionId = '';
    this.sessionAt = 0;
    this.lastActivityAt = 0;
    this._sessionFingerprint = '';
    this.dftKey = '0';
    this.dftAt = 0;
    this.warmedAt = 0;
    if (clearCookies) this.cookies.clear();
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

  async _fetchJsonWithRetry(url, buildInit, { retries = 1 } = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await this.fetchFn(url, buildInit());
        this._absorbCookies(res);
        const data = await res.json().catch(() => null);
        if (isNetworkOrTransientHttp(res.status) && attempt < retries) {
          await sleep(400 * (attempt + 1));
          continue;
        }
        return { status: res.status, data };
      } catch (err) {
        lastErr = err;
        if (isNetworkOrTransientHttp(0, err) && attempt < retries) {
          await sleep(400 * (attempt + 1));
          continue;
        }
        throw Object.assign(new Error(err?.message || 'MB network error'), { retryable: true, cause: err });
      }
    }
    throw Object.assign(new Error(lastErr?.message || 'MB request failed'), { retryable: true, cause: lastErr });
  }

  async warmup(force = false) {
    if (!force && this.warmedAt && Date.now() - this.warmedAt < 10 * 60_000 && this.cookies.size > 0) return;
    if (force) this.cookies.clear();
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

  async getServerTime(deviceId = this.deviceId, force = false) {
    if (!force && this.dftAt && Date.now() - this.dftAt < 5 * 60_000) return this.dftKey;
    const callOnce = () => {
      const baseRef = formatMbTimestamp();
      const refNo = `${baseRef}-${String(Math.floor(10000 + Math.random() * 89999))}`;
      return this._fetchJsonWithRetry(
        `${MB_ORIGIN}/api/ap-content-protectorms/v1.0/getServerTime`,
        () => ({
          method: 'POST',
          headers: this._headers(refNo, deviceId, { 'content-type': 'application/json' }),
          body: JSON.stringify({ refNo: baseRef }),
          signal: AbortSignal.timeout(8000),
        }),
      );
    };
    let out = await callOnce();
    if (out.status === 403 || !out.data) {
      await this.warmup(true);
      out = await callOnce();
    }
    if (out.data?.timeStamp) {
      const localSec = Math.floor(Date.now() / 1000);
      this.dftKey = String(Number(out.data.timeStamp) - localSec);
      this.dftAt = Date.now();
    }
    return this.dftKey;
  }

  async getCaptchaImage(deviceId = this.deviceId) {
    const callOnce = () => {
      const refNo = formatMbTimestamp();
      return this._fetchJsonWithRetry(
        `${MB_ORIGIN}/api/retail-internetbankingms/getCaptchaImage`,
        () => ({
          method: 'POST',
          headers: this._headers(refNo, deviceId),
          body: JSON.stringify({ refNo, deviceIdCommon: deviceId, sessionId: '' }),
          signal: AbortSignal.timeout(10000),
        }),
      );
    };
    let out = await callOnce();
    if (out.status === 403 || !out.data?.imageString) {
      await this.warmup(true);
      out = await callOnce();
    }
    if (!out.data?.imageString) {
      throw Object.assign(
        new Error(`getCaptchaImage failed (${out.status} / ${out.data?.result?.responseCode || 'NO_IMAGE'})`),
        { retryable: true },
      );
    }
    return out.data.imageString;
  }

  async login({ username, password, deviceId = this.deviceId, fpr = '', maxCaptchaAttempts = 4 } = {}) {
    if (!username || !password) throw new Error('username and password are required');
    if (this.loginPromise) return this.loginPromise;
    this.loginPromise = (async () => {
      await this.warmup();
      let dft = await this.getServerTime(deviceId).catch(() => this.dftKey || '0');
      const passHash = /^[a-f0-9]{32}$/i.test(password) ? password.toLowerCase() : md5Hex(password);
      let lastErr = null;
      let decryptRetried = false;

      for (let attempt = 1; attempt <= maxCaptchaAttempts; attempt++) {
        const imgB64 = await this.getCaptchaImage(deviceId);
        const cap = await this.vision.solveBase64(imgB64);
        if (!cap?.ok || !cap.text || cap.text.length !== 6) {
          lastErr = Object.assign(new Error(cap?.error || 'OpenCV captcha vision incomplete'), { retryableCaptcha: true });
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
        const out = await this._fetchJsonWithRetry(
          `${MB_ORIGIN}/api/retail_web/internetbanking/v2.0/doLogin`,
          () => ({
            method: 'POST',
            headers: this._headers(refNo, deviceId),
            body: JSON.stringify(encBody),
            signal: AbortSignal.timeout(12000),
          }),
        );
        const data = out.data;
        const code = String(data?.result?.responseCode || '');
        const msg = String(data?.result?.message || `HTTP ${out.status}`);

        if (data?.result?.ok && data?.sessionId) {
          this.sessionId = data.sessionId;
          this.sessionAt = Date.now();
          this.lastActivityAt = this.sessionAt;
          this._sessionFingerprint = this._credFingerprint({ username, password: passHash, deviceId });
          return { sessionId: data.sessionId, cust: data.cust || null, captchaMs: cap.ms, attempt };
        }

        if (out.status === 403 || !data) {
          await this.warmup(true);
          dft = await this.getServerTime(deviceId, true).catch(() => '0');
          lastErr = Object.assign(new Error(`MB login blocked (${out.status})`), { retryable: true, mbCode: String(out.status) });
          continue;
        }

        if (this._isDecryptError(code, msg) && !decryptRetried) {
          decryptRetried = true;
          dft = await this.getServerTime(deviceId, true).catch(() => '0');
          if (typeof this.wasm.refreshAssets === 'function' && Date.now() - this._wasmRefreshedAt > 60_000) {
            this._wasmRefreshedAt = Date.now();
            await this.wasm.refreshAssets().catch(() => {});
          }
          lastErr = Object.assign(new Error(`MB decrypt retry (${code}: ${msg})`), { retryable: true, mbCode: code });
          continue;
        }

        if (code === 'GW283' || /captcha|capcha/i.test(msg)) {
          lastErr = Object.assign(new Error(`Captcha rejected (${code}: ${msg})`), { retryableCaptcha: true, mbCode: code });
          continue;
        }

        if (TRANSIENT_CODES.has(code) || isNetworkOrTransientHttp(out.status)) {
          throw Object.assign(new Error(`MB temporary error (${code || out.status}): ${msg}`), {
            mbCode: code || String(out.status),
            retryable: true,
            authFatal: false,
          });
        }

        const isAuthFatal = AUTH_FATAL_CODES.has(code) || /customer is invalid|invalid.*password|locked|khoá|khóa|otp/i.test(msg);
        throw Object.assign(new Error(`MB login refused (${code || out.status}): ${msg}`), {
          mbCode: code || String(out.status),
          authFatal: isAuthFatal,
          retryable: !isAuthFatal,
        });
      }
      throw lastErr || Object.assign(new Error('Captcha attempts exhausted'), { retryable: true });
    })().finally(() => {
      this.loginPromise = null;
    });
    return this.loginPromise;
  }

  async _recoverSession(failedSessionId, creds) {
    if (this._recoverPromise) return this._recoverPromise;
    this._recoverPromise = (async () => {
      if (this.sessionId && failedSessionId && this.sessionId !== failedSessionId) {
        return this.sessionId;
      }
      this._invalidateSession(true);
      await this.warmup(true);
      const res = await this.login(creds);
      return res.sessionId;
    })().finally(() => {
      this._recoverPromise = null;
    });
    return this._recoverPromise;
  }

  async _authedPost(path, buildBody, { username, password, deviceId = this.deviceId, fpr = '' }) {
    const creds = { username, password, deviceId, fpr };
    const fp = this._credFingerprint(creds);
    if (this.sessionId && this._sessionFingerprint && this._sessionFingerprint !== fp) {
      this._invalidateSession(true);
    }
    const idleMs = this.lastActivityAt ? Date.now() - this.lastActivityAt : 0;
    if (this.sessionId && idleMs > IDLE_REFRESH_MS) {
      await this._recoverSession(this.sessionId, creds);
    }

    const execOnce = async () => {
      if (!this.sessionId) {
        await this.login(creds);
      }
      const usedSession = this.sessionId;
      const refNo = makeMbRefNo(username);
      const body = buildBody(refNo, usedSession, deviceId);
      const out = await this._fetchJsonWithRetry(
        `${MB_ORIGIN}${path}`,
        () => ({
          method: 'POST',
          headers: this._headers(refNo, deviceId, { RefNo: refNo, Deviceid: deviceId }),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(12000),
        }),
      );
      return { ...out, usedSession };
    };

    let out = await execOnce();
    if (!out.data?.result?.ok && this._isSessionExpired(out.status, out.data)) {
      await this._recoverSession(out.usedSession, creds);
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
      const c = String(out.data?.result?.responseCode || out.status);
      const m = out.data?.result?.message || 'Transaction history request failed';
      throw Object.assign(new Error(`MB LSGD error (${c}): ${m}`), {
        mbCode: c,
        authFatal: AUTH_FATAL_CODES.has(c),
        retryable: TRANSIENT_CODES.has(c) || isNetworkOrTransientHttp(out.status),
      });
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
      const c = String(out.data?.result?.responseCode || out.status);
      const m = out.data?.result?.message || 'Balance request failed';
      throw Object.assign(new Error(`MB balance error (${c}): ${m}`), {
        mbCode: c,
        authFatal: AUTH_FATAL_CODES.has(c),
        retryable: TRANSIENT_CODES.has(c) || isNetworkOrTransientHttp(out.status),
      });
    }
    return out.data;
  }

  startKeepAlive({ username, password, deviceId = this.deviceId, fpr = '', intervalMs = 8 * 60_000, onError } = {}) {
    const timer = setInterval(async () => {
      if (!this.sessionId) return;
      try {
        await this.getBalance({ username, password, deviceId, fpr });
      } catch (err) {
        onError?.(err);
      }
    }, Math.max(60_000, intervalMs));
    timer.unref?.();
    return () => clearInterval(timer);
  }

  watchTransfers({
    username,
    password,
    accountNo,
    fpr = '',
    lookbackDays = 2,
    intervalMs = 15000,
    matchPattern = /NS[A-F0-9]{10}/gi,
    skipInitial = false,
    maxSeen = 5000,
    onCredit,
    onError,
  }) {
    const seen = new Set();
    let busy = false;
    let paused = false;
    let firstPass = true;
    let failStreak = 0;
    let nextTimer = null;
    let stopped = false;

    const remember = (key) => {
      seen.add(key);
      while (seen.size > maxSeen) {
        const oldest = seen.values().next().value;
        seen.delete(oldest);
      }
    };

    const schedule = (delayMs) => {
      if (stopped || paused) return;
      clearTimeout(nextTimer);
      nextTimer = setTimeout(() => { void tick(); }, delayMs);
      nextTimer.unref?.();
    };

    const tick = async () => {
      if (busy || paused || stopped) return;
      busy = true;
      try {
        const nowMs = Date.now();
        const toDate = formatMbDate(nowMs);
        const fromDate = formatMbDate(nowMs - Math.min(89, Math.max(0, lookbackDays - 1)) * 86400_000);
        const list = await this.getTransactionHistory({ username, password, accountNo, fpr, fromDate, toDate });
        failStreak = 0;
        const emit = !(firstPass && skipInitial);
        firstPass = false;
        for (const tx of list) {
          const credit = parseMbAmount(tx.creditAmount);
          if (!(credit > 0)) continue;
          const desc = `${tx.description || ''} ${tx.addDescription || ''}`.trim();
          const txKey = tx.refNo ? `mb:${tx.refNo}` : `mb:${tx.transactionDate}:${credit}:${createHash('sha256').update(desc).digest('hex').slice(0, 12)}`;
          if (seen.has(txKey)) continue;
          remember(txKey);
          if (!emit) continue;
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
        schedule(Math.max(10000, intervalMs));
      } catch (err) {
        failStreak++;
        if (err?.authFatal) paused = true;
        onError?.(err, { paused, failStreak });
        if (!paused) {
          const backoff = Math.min(300_000, Math.max(10000, intervalMs) * (2 ** Math.min(failStreak, 4)));
          schedule(backoff);
        }
      } finally {
        busy = false;
      }
    };

    void tick();
    return {
      stop: () => {
        stopped = true;
        clearTimeout(nextTimer);
      },
      pollNow: tick,
      isPaused: () => paused,
    };
  }

  close() {
    if (this._ownVision) this.vision.stop();
  }
}
