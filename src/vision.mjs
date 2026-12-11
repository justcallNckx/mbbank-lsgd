import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCRIPT = resolve(__dirname, '..', 'vision', 'mb-captcha.py');

function resolvePythonBin(explicitBin) {
  if (explicitBin && existsSync(explicitBin)) return explicitBin;
  const envBin = process.env.MB_PYTHON_BIN || process.env.PYTHON_BIN || '';
  if (envBin && existsSync(envBin)) return envBin;
  const localVenv = resolve(__dirname, '..', '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  if (existsSync(localVenv)) return localVenv;
  return process.platform === 'win32' ? 'python' : 'python3';
}

export function createMbVisionSolver({ scriptPath = DEFAULT_SCRIPT, pythonBin = '' } = {}) {
  let child = null;
  let readyPromise = null;
  let reqSeq = 0;
  const pending = new Map();
  let lastMeta = { ready: false, templates: 0, error: '' };

  function rejectAll(err) {
    for (const [, waiter] of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    pending.clear();
  }

  function startProcess() {
    if (readyPromise) return readyPromise;
    readyPromise = new Promise((resolveReady, rejectReady) => {
      const bin = resolvePythonBin(pythonBin);
      const proc = spawn(bin, ['-u', scriptPath, '--stdio'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      child = proc;
      let settled = false;
      let errTail = '';

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          lastMeta = { ready: false, templates: 0, error: 'Python vision worker startup timeout' };
          try { proc.kill(); } catch {}
          rejectReady(new Error(lastMeta.error));
        }
      }, 15000);

      proc.stderr.on('data', (chunk) => {
        errTail = (errTail + String(chunk)).slice(-500);
      });

      const rl = createInterface({ input: proc.stdout });
      rl.on('line', (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (!settled && msg.ready) {
          settled = true;
          clearTimeout(timer);
          lastMeta = { ready: true, templates: Number(msg.templates || 0), error: '' };
          resolveReady(lastMeta);
          return;
        }
        const id = msg.id;
        if (id && pending.has(id)) {
          const waiter = pending.get(id);
          pending.delete(id);
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        }
      });

      proc.once('exit', (code) => {
        clearTimeout(timer);
        if (child === proc) child = null;
        readyPromise = null;
        const msg = errTail.trim() || `Python vision worker exited (${code ?? 'signal'})`;
        lastMeta = { ready: false, templates: 0, error: msg };
        if (!settled) {
          settled = true;
          rejectReady(new Error(msg));
        }
        rejectAll(new Error(msg));
      });

      proc.once('error', (err) => {
        clearTimeout(timer);
        if (child === proc) child = null;
        readyPromise = null;
        lastMeta = { ready: false, templates: 0, error: err.message };
        if (!settled) {
          settled = true;
          rejectReady(err);
        }
        rejectAll(err);
      });
    });
    return readyPromise;
  }

  async function solveOnce(imageBase64, timeoutMs) {
    await startProcess();
    if (!child || !child.stdin?.writable) {
      throw new Error('Vision worker stdin unavailable');
    }
    const id = ++reqSeq;
    return new Promise((resolveSolve, rejectSolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectSolve(new Error('Vision solve timeout'));
      }, timeoutMs);
      pending.set(id, { resolve: resolveSolve, reject: rejectSolve, timer });
      child.stdin.write(`${JSON.stringify({ id, imageBase64 })}\n`);
    });
  }

  async function solveBase64(imageBase64, timeoutMs = 8000) {
    if (!imageBase64 || typeof imageBase64 !== 'string') {
      throw new Error('imageBase64 is required');
    }
    try {
      return await solveOnce(imageBase64, timeoutMs);
    } catch (err) {
      if (child) {
        try { child.kill(); } catch {}
        child = null;
      }
      readyPromise = null;
      return solveOnce(imageBase64, timeoutMs);
    }
  }

  function stop() {
    rejectAll(new Error('Vision worker stopped'));
    if (child) {
      try { child.kill(); } catch {}
      child = null;
    }
    readyPromise = null;
  }

  return {
    solveBase64,
    stop,
    status: () => ({ ...lastMeta, alive: Boolean(child) }),
  };
}
