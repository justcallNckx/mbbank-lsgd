import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { formatMbDate } from './client.mjs';
import { formatPaymentAnnouncement } from './speech.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class TransferMonitor extends EventEmitter {
  constructor(client, {
    accountNo,
    username,
    password,
    deviceId,
    fpr,
    mode = 'balance-delta',
    intervalMs = 5000,
    jitterMs = 500,
    historySyncEvery = 12,
    lookbackDays = 2,
    skipInitial = true,
    maxSeen = 10000,
    maxBackoffMs = 120_000,
    speechOptions = {},
    dedupStore = null,
    filter = null,
  } = {}) {
    super();
    if (!client) throw new Error('MbBankClient instance is required');
    if (!accountNo) throw new Error('accountNo is required');
    this.client = client;
    this.accountNo = String(accountNo).trim();
    this.creds = {
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      ...(deviceId !== undefined ? { deviceId } : {}),
      ...(fpr !== undefined ? { fpr } : {}),
    };
    this.mode = mode === 'history' ? 'history' : 'balance-delta';
    this.intervalMs = Math.max(1000, Number(intervalMs) || 5000);
    this.jitterMs = Math.max(0, Number(jitterMs) || 0);
    this.historySyncEvery = Math.max(1, Number(historySyncEvery) || 12);
    this.lookbackDays = Math.min(90, Math.max(1, Number(lookbackDays) || 2));
    this.skipInitial = Boolean(skipInitial);
    this.maxSeen = Math.max(100, Number(maxSeen) || 10000);
    this.maxBackoffMs = Math.max(this.intervalMs, Number(maxBackoffMs) || 120_000);
    this.speechOptions = speechOptions;
    this.dedupStore = dedupStore;
    this.filter = typeof filter === 'function' ? filter : null;

    this._seen = new Set();
    this._timer = null;
    this._busy = false;
    this._running = false;
    this._paused = false;
    this._initialized = false;
    this._failStreak = 0;
    this._tickCount = 0;
    this._lastBalance = null;
    this._lastBalanceSig = null;
  }

  get isRunning() {
    return this._running;
  }

  get isPaused() {
    return this._paused;
  }

  get lastBalance() {
    return this._lastBalance;
  }

  async _hasSeen(txId) {
    if (this._seen.has(txId)) return true;
    if (this.dedupStore && typeof this.dedupStore.has === 'function') {
      return Boolean(await this.dedupStore.has(txId));
    }
    return false;
  }

  async _markSeen(txId, tx) {
    this._seen.add(txId);
    while (this._seen.size > this.maxSeen) {
      const oldest = this._seen.values().next().value;
      this._seen.delete(oldest);
    }
    if (this.dedupStore && typeof this.dedupStore.add === 'function') {
      await this.dedupStore.add(txId, tx);
    }
  }

  async _syncHistory({ emitEvents = true } = {}) {
    const nowMs = Date.now();
    const toDate = formatMbDate(nowMs);
    const fromDate = formatMbDate(nowMs - (this.lookbackDays - 1) * 86400_000);
    const txs = await this.client.getTransactions({
      ...this.creds,
      accountNo: this.accountNo,
      fromDate,
      toDate,
      type: 'credit',
    });

    const fresh = [];
    for (let i = txs.length - 1; i >= 0; i--) {
      const tx = txs[i];
      if (await this._hasSeen(tx.id)) continue;
      await this._markSeen(tx.id, tx);
      if (!emitEvents) continue;
      if (this.filter && !this.filter(tx)) continue;
      const event = {
        ...tx,
        detectedAt: Date.now(),
        announcement: formatPaymentAnnouncement(tx, this.speechOptions),
      };
      fresh.push(event);
      this.emit('credit', event);
    }
    return fresh;
  }

  async checkNow({ forceHistory = true } = {}) {
    if (this._busy) return { skipped: true, reason: 'busy', credits: [] };
    this._busy = true;
    try {
      this._tickCount++;
      let credits = [];

      if (!this._initialized) {
        if (this.mode === 'balance-delta') {
          const bal = await this.client.getAccountBalance(this.accountNo, this.creds);
          if (bal) {
            this._lastBalance = bal.currentBalance;
            this._lastBalanceSig = `${bal.currentBalance}:${bal.availableBalance}`;
          }
        }
        credits = await this._syncHistory({ emitEvents: !this.skipInitial });
        this._initialized = true;
        this._failStreak = 0;
        this.emit('ready', { accountNo: this.accountNo, balance: this._lastBalance, seeded: this._seen.size });
        return { skipped: false, credits, balance: this._lastBalance };
      }

      if (this.mode === 'balance-delta' && !forceHistory) {
        const bal = await this.client.getAccountBalance(this.accountNo, this.creds);
        const sig = bal ? `${bal.currentBalance}:${bal.availableBalance}` : null;
        const changed = sig !== null && this._lastBalanceSig !== null && sig !== this._lastBalanceSig;
        if (bal) {
          if (changed) {
            this.emit('balance', {
              accountNo: this.accountNo,
              previous: this._lastBalance,
              current: bal.currentBalance,
              available: bal.availableBalance,
              delta: bal.currentBalance - (this._lastBalance ?? bal.currentBalance),
            });
          }
          this._lastBalance = bal.currentBalance;
          this._lastBalanceSig = sig;
        }
        const needSweep = changed || (this._tickCount % this.historySyncEvery === 0);
        if (needSweep) {
          credits = await this._syncHistory({ emitEvents: true });
        }
      } else {
        credits = await this._syncHistory({ emitEvents: true });
      }

      this._failStreak = 0;
      this.emit('tick', { accountNo: this.accountNo, balance: this._lastBalance, count: credits.length });
      return { skipped: false, credits, balance: this._lastBalance };
    } catch (err) {
      this._failStreak++;
      if (err?.authFatal) {
        this._paused = true;
        this._running = false;
        clearTimeout(this._timer);
        this.emit('paused', err);
      }
      this.emit('error', err, { failStreak: this._failStreak, paused: this._paused });
      return { skipped: false, error: err, credits: [] };
    } finally {
      this._busy = false;
    }
  }

  _scheduleNext() {
    if (!this._running || this._paused) return;
    clearTimeout(this._timer);
    const jitter = this.jitterMs ? Math.floor(Math.random() * this.jitterMs) : 0;
    const delay = this._failStreak > 0
      ? Math.min(this.maxBackoffMs, this.intervalMs * (2 ** Math.min(this._failStreak, 5))) + jitter
      : this.intervalMs + jitter;
    this._timer = setTimeout(async () => {
      await this.checkNow({ forceHistory: this.mode === 'history' });
      this._scheduleNext();
    }, delay);
    this._timer.unref?.();
  }

  start() {
    if (this._running) return this;
    this._running = true;
    this._paused = false;
    void (async () => {
      await this.checkNow({ forceHistory: true });
      this._scheduleNext();
    })();
    return this;
  }

  stop() {
    this._running = false;
    clearTimeout(this._timer);
    this._timer = null;
    return this;
  }
}

export function createTransferMonitor(client, options) {
  return new TransferMonitor(client, options);
}

export function createWebhookForwarder({
  url,
  secret = '',
  headers = {},
  timeoutMs = 8000,
  retries = 3,
  fetchFn = fetch,
} = {}) {
  if (!url) throw new Error('webhook url is required');
  return async function sendWebhook(event) {
    const body = JSON.stringify(event);
    const reqHeaders = {
      'content-type': 'application/json; charset=UTF-8',
      ...headers,
    };
    if (secret) {
      reqHeaders['x-mb-signature'] = createHmac('sha256', secret).update(body).digest('hex');
    }
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetchFn(url, {
          method: 'POST',
          headers: reqHeaders,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) return { ok: true, status: res.status };
        lastErr = new Error(`Webhook HTTP ${res.status}`);
      } catch (err) {
        lastErr = err;
      }
      if (attempt < retries) await sleep(500 * (2 ** attempt));
    }
    throw lastErr;
  };
}
