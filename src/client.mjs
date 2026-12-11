import { createHash, randomBytes } from 'node:crypto';
import { createMbWasmEncryptor } from './wasm.mjs';
import { createMbVisionSolver } from './vision.mjs';

const MB_ORIGIN = 'https://online.mbbank.com.vn';
const MB_BASIC_AUTH = 'Basic RU1CUkVUQUlMV0VCOlNEMjM0ZGZnMzQlI0BGR0AzNHNmc2RmNDU4NDNm';
const MB_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const ICT_OFFSET_MS = 7 * 3600 * 1000;
const DEFAULT_IDLE_REFRESH_MS = 8 * 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;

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

export function formatMbDate(input = Date.now()) {
  if (typeof input === 'string') return input;
  const ms = input instanceof Date ? input.getTime() : Number(input);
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

export function normalizeMbTransaction(tx, fallbackMs = Date.now()) {
  const creditAmount = parseMbAmount(tx?.creditAmount);
  const debitAmount = parseMbAmount(tx?.debitAmount);
  const isCredit = creditAmount > 0;
  const amount = isCredit ? creditAmount : debitAmount;
  const description = `${tx?.description || ''} ${tx?.addDescription || ''}`.trim();
  const refNo = String(tx?.refNo || tx?.docId || '').trim();
  const transactionDate = String(tx?.transactionDate || tx?.postingDate || '').trim();
  const id = refNo
    ? `mb:${refNo}`
    : `mb:${transactionDate}:${amount}:${createHash('sha256').update(description).digest('hex').slice(0, 12)}`;
  return {
    id,
    refNo,
    type: isCredit ? 'credit' : 'debit',
    amount,
    creditAmount,
    debitAmount,
    availableBalance: parseMbAmount(tx?.availableBalance),
    currency: String(tx?.currency || 'VND'),
    description,
    transactionDate,
    timestampMs: parseMbTxTime(transactionDate, fallbackMs),
    benAccountNo: String(tx?.benAccountNo || '').trim(),
    benAccountName: String(tx?.benAccountName || '').trim(),
    bankName: String(tx?.bankName || '').trim(),
    raw: tx,
  };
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
  constructor({
    username = '',
    password = '',
    deviceId = '',
    fpr = '',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    idleRefreshMs = DEFAULT_IDLE_REFRESH_MS,
    maxCaptchaAttempts = 4,
    fetchFn = fetch,
    wasm,
    vision,
  } = {}) {
    this.username = username;
    this.password = password;
    this.deviceId = deviceId || generateMbDeviceId();
    this.fpr = fpr;
    this.timeoutMs = Math.max(3000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this.idleRefreshMs = Number(idleRefreshMs) >= 0 ? Number(idleRefreshMs) : DEFAULT_IDLE_REFRESH_MS;
    this.maxCaptchaAttempts = Math.max(1, Number(maxCaptchaAttempts) || 4);
    this.fetchFn = fetchFn;
    this.wasm = wasm || createMbWasmEncryptor({ fetchFn });
    this.vision = vision || createMbVisionSolver();
    this._ownVision = !vision;
    this.cookies = new Map();
    this.dftKey = '0';
    this.dftAt = 0;
    this.sessionId = '';
    this.sessionAt = 0;
    this.lastActivityAt = 0;
    this.warmedAt = 0;
    this.cust = null;
    this.defaultAccount = '';
    this._serverIdleMs = 0;
    this._bankListCache = null;
    this.loginPromise = null;
    this._recoverPromise = null;
    this._wasmRefreshedAt = 0;
    this._sessionFingerprint = '';
  }

  _resolveCreds(opts = {}) {
    return {
      username: opts.username ?? this.username,
      password: opts.password ?? this.password,
      deviceId: opts.deviceId || this.deviceId,
      fpr: opts.fpr ?? this.fpr,
      maxCaptchaAttempts: opts.maxCaptchaAttempts || this.maxCaptchaAttempts,
    };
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

  clearSession(clearCookies = true) {
    this.sessionId = '';
    this.sessionAt = 0;
    this.lastActivityAt = 0;
    this.cust = null;
    this.defaultAccount = '';
    this._serverIdleMs = 0;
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
      signal: AbortSignal.timeout(this.timeoutMs),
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
        signal: AbortSignal.timeout(this.timeoutMs),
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
          signal: AbortSignal.timeout(this.timeoutMs),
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
          signal: AbortSignal.timeout(this.timeoutMs),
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

  async solveCaptcha(imageBase64) {
    return this.vision.solveBase64(imageBase64);
  }

  async login(opts = {}) {
    const { username, password, deviceId, fpr, maxCaptchaAttempts } = this._resolveCreds(opts);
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
        const cap = await this.solveCaptcha(imgB64);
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
            signal: AbortSignal.timeout(this.timeoutMs),
          }),
        );
        const data = out.data;
        const code = String(data?.result?.responseCode || '');
        const msg = String(data?.result?.message || `HTTP ${out.status}`);

        if (data?.result?.ok && data?.sessionId) {
          this.sessionId = data.sessionId;
          this.sessionAt = Date.now();
          this.lastActivityAt = this.sessionAt;
          this.cust = data.cust || null;
          this.defaultAccount = String(data.cust?.defaultAccount?.acctNo || data.cust?.chrgAcctCd || '').trim();
          const maxSec = Number(data.cust?.maxInactiveInterval || 0);
          this._serverIdleMs = maxSec > 120 ? (maxSec - 90) * 1000 : 0;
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
      this.clearSession(true);
      await this.warmup(true);
      const res = await this.login(creds);
      return res.sessionId;
    })().finally(() => {
      this._recoverPromise = null;
    });
    return this._recoverPromise;
  }

  async request(path, payload = {}, opts = {}) {
    const creds = this._resolveCreds(opts);
    const fp = this._credFingerprint(creds);
    if (this.sessionId && this._sessionFingerprint && this._sessionFingerprint !== fp) {
      this.clearSession(true);
    }
    const idleMs = this.lastActivityAt ? Date.now() - this.lastActivityAt : 0;
    const effectiveIdleLimit = this.idleRefreshMs > 0
      ? (this._serverIdleMs > 0 ? Math.min(this.idleRefreshMs, this._serverIdleMs) : this.idleRefreshMs)
      : 0;
    if (this.sessionId && effectiveIdleLimit > 0 && idleMs > effectiveIdleLimit) {
      await this._recoverSession(this.sessionId, creds);
    }

    const execOnce = async () => {
      if (!this.sessionId) {
        await this.login(creds);
      }
      const usedSession = this.sessionId;
      const refNo = makeMbRefNo(creds.username);
      const body = {
        ...payload,
        sessionId: usedSession,
        refNo,
        deviceIdCommon: creds.deviceId,
      };
      const out = await this._fetchJsonWithRetry(
        `${MB_ORIGIN}${path}`,
        () => ({
          method: 'POST',
          headers: this._headers(refNo, creds.deviceId, { RefNo: refNo, Deviceid: creds.deviceId }),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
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
    if (!out.data?.result?.ok) {
      const c = String(out.data?.result?.responseCode || out.status);
      const m = out.data?.result?.message || `MB API error (${path})`;
      throw Object.assign(new Error(`MB API error (${c}): ${m}`), {
        mbCode: c,
        status: out.status,
        data: out.data,
        authFatal: AUTH_FATAL_CODES.has(c),
        retryable: TRANSIENT_CODES.has(c) || isNetworkOrTransientHttp(out.status),
      });
    }
    return out.data;
  }

  async getTransactionHistory({ accountNo, fromDate = formatMbDate(), toDate = formatMbDate(), ...opts } = {}) {
    if (!accountNo) throw new Error('accountNo is required');
    const data = await this.request(
      '/api/retail-transactionms/transactionms/get-account-transaction-history',
      {
        accountNo: String(accountNo).trim(),
        fromDate: formatMbDate(fromDate),
        toDate: formatMbDate(toDate),
      },
      opts,
    );
    return Array.isArray(data.transactionHistoryList) ? data.transactionHistoryList : [];
  }

  async getTransactions({ accountNo, fromDate = formatMbDate(), toDate = formatMbDate(), type = 'all', ...opts } = {}) {
    const rawList = await this.getTransactionHistory({ accountNo, fromDate, toDate, ...opts });
    const nowMs = Date.now();
    const list = rawList.map((tx) => normalizeMbTransaction(tx, nowMs));
    if (type === 'credit') return list.filter((tx) => tx.type === 'credit');
    if (type === 'debit') return list.filter((tx) => tx.type === 'debit');
    return list;
  }

  async getCardTransactionHistory({ accountNo, fromDate = formatMbDate(), toDate = formatMbDate(), ...opts } = {}) {
    if (!accountNo) throw new Error('accountNo is required');
    const data = await this.request(
      '/api/retail_web/common/getTransactionHistory',
      {
        accountNo: String(accountNo).trim(),
        fromDate: formatMbDate(fromDate),
        toDate: formatMbDate(toDate),
        historyNumber: '',
        historyType: 'DATE_RANGE',
        type: 'CARD',
      },
      opts,
    );
    return Array.isArray(data.transactionHistoryList) ? data.transactionHistoryList : [];
  }

  async getBalance(opts = {}) {
    return this.request('/api/retail-accountms/accountms/getBalance', {}, opts);
  }

  async getAccountBalance(accountNo, opts = {}) {
    const data = await this.getBalance(opts);
    const target = String(accountNo || '').trim();
    const list = Array.isArray(data.acct_list) ? data.acct_list : [];
    const hit = target ? list.find((a) => String(a.acctNo || '').trim() === target) : list[0];
    if (!hit) return null;
    return {
      accountNo: String(hit.acctNo || ''),
      accountName: String(hit.acctNm || ''),
      currency: String(hit.ccyCd || 'VND'),
      currentBalance: parseMbAmount(hit.currentBalance),
      availableBalance: parseMbAmount(hit.availableBalance ?? hit.currentBalance),
      raw: hit,
    };
  }

  async getSourceAccounts({ serviceCode = 'TRANSFER', ...opts } = {}) {
    return this.request('/api/retail-accountms/accountms/getSourceAccount', { serviceCode }, opts);
  }

  async inquiryAccountName({
    creditAccount,
    bankCode = 'MB',
    creditAccountType = 'ACCOUNT',
    debitAccount = '',
    remark = '',
    ...opts
  } = {}) {
    if (!creditAccount) throw new Error('creditAccount is required');
    if (!this.sessionId) {
      await this.login(this._resolveCreds(opts));
    }
    const debit = String(debitAccount || this.defaultAccount || '').trim();
    return this.request(
      '/api/retail_web/transfer/v1.0/inquiry-account-name',
      {
        creditAccount: String(creditAccount).trim(),
        creditAccountType,
        bankCode: String(bankCode).trim(),
        debitAccount: debit,
        remark: String(remark || ''),
      },
      opts,
    );
  }

  async getUserInfo(opts = {}) {
    return this.request('/api/retail_web/internetbanking/getUserInfo', {}, opts);
  }

  async getCustomerInfo(opts = {}) {
    return this.request('/api/retail_web/common/getCustInfo', {}, opts);
  }

  async getCardList(opts = {}) {
    return this.request('/api/retail_web/card/getList', {}, opts);
  }

  async getSavingList(opts = {}) {
    return this.request('/api/retail-savingms/saving/v3.0/getList', {}, opts);
  }

  async getInterestRate({ fn = 'MO_SO', currency = 'VND', product = 'BASE10', ...opts } = {}) {
    return this.request(
      '/api/retail-savingms/saving/v2/getInterestRate',
      { function: fn, currency, product },
      opts,
    );
  }

  async getLoanList(opts = {}) {
    return this.request('/api/retail-onlineloanms/loan/getList', {}, opts);
  }

  async getBalanceLoyalty(opts = {}) {
    return this.request('/api/retail_web/loyalty/getBalanceLoyalty', {}, opts);
  }

  async getBankList(opts = {}) {
    const data = await this.request('/api/retail_web/common/v1.0/get-bank-list', {}, opts);
    if (Array.isArray(data?.listBank)) this._bankListCache = data.listBank;
    return data;
  }

  async findBank(query, opts = {}) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return null;
    if (!this._bankListCache) {
      await this.getBankList(opts);
    }
    const list = this._bankListCache || [];
    return (
      list.find((b) =>
        String(b.smlCode || '').toLowerCase() === q ||
        String(b.bankCode || '').toLowerCase() === q ||
        String(b.bankId || '').toLowerCase() === q,
      ) ||
      list.find((b) =>
        String(b.shortbankName || '').toLowerCase().includes(q) ||
        String(b.bankName || '').toLowerCase().includes(q) ||
        String(b.bankNameEN || '').toLowerCase().includes(q),
      ) ||
      null
    );
  }

  async getDomesticBankList(opts = {}) {
    return this.request('/api/retail_web/common/getDomesticBankList', {}, opts);
  }

  async getBeneficiaries({ type = 'TRANSFER', ...opts } = {}) {
    return this.request('/api/retail_web/common/getBeneficiary', { type }, opts);
  }

  async getFavorBeneficiaryList({ transactionType = 'TRANSFER', searchType = 'MOST', ...opts } = {}) {
    return this.request(
      '/api/retail-beneficiaryms/beneficiary/v1.1/getFavorBeneficiaryList',
      { transactionType, searchType },
      opts,
    );
  }

  async getBeneficiaryList(opts = {}) {
    return this.getFavorBeneficiaryList(opts);
  }

  async getBulkPaymentStatus(opts = {}) {
    return this.request('/api/retail-bulkpaymentms/getBulkPaymentStatus', {}, opts);
  }

  async getBiometricStatus(opts = {}) {
    return this.request('/api/retail-go-ekycms/v1.0/verify-biometric-nfc-transaction', {}, opts);
  }

  async getExchangeRate({ date = formatMbDate(), ...opts } = {}) {
    return this.request('/api/retail_web/common/exchangeRate', { date: formatMbDate(date) }, opts);
  }

  async checkConnection(opts = {}) {
    return this.request('/api/retail_web/common/doCheckConnection', {}, opts);
  }

  async logout(opts = {}) {
    if (!this.sessionId) {
      this.clearSession(true);
      return { ok: true };
    }
    try {
      return await this.request('/api/retail_web/common/doLogout', {}, opts);
    } finally {
      this.clearSession(true);
    }
  }

  close() {
    if (this._ownVision) this.vision.stop();
  }
}
