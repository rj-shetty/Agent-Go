import { MODEL_REQUEST_TIMESTAMPS_KEY } from "../common/constants.js";

const WINDOW_MS = 60_000;
const LOCK_NAME = "agentgo.model-request-window.v1";
let fallbackLock = Promise.resolve();

/**
 * Reserve one model-call slot in a shared rolling 60-second window. The
 * session key survives service-worker suspension and the Web Lock coordinates
 * the worker with provider tests running in the Options page. Unlimited skips
 * storage and locking so it adds no rate-limit wait.
 */
export async function waitForModelRequestSlot(value, signal) {
  const limit = normalizeLimit(value);
  if (limit === null) return;

  while (true) {
    throwIfAborted(signal);
    const waitMs = await withWindowLock(signal, async () => {
      throwIfAborted(signal);
      const now = Date.now();
      const stored = await chrome.storage.session.get(MODEL_REQUEST_TIMESTAMPS_KEY);
      const previous = Array.isArray(stored[MODEL_REQUEST_TIMESTAMPS_KEY])
        ? stored[MODEL_REQUEST_TIMESTAMPS_KEY]
        : [];
      const active = previous
        .map(Number)
        .filter((timestamp) => Number.isFinite(timestamp) && timestamp > now - WINDOW_MS && timestamp <= now)
        .sort((a, b) => a - b);

      if (active.length >= limit) {
        if (active.length !== previous.length) {
          await chrome.storage.session.set({ [MODEL_REQUEST_TIMESTAMPS_KEY]: active });
        }
        return Math.max(1, active[0] + WINDOW_MS - now);
      }

      active.push(now);
      await chrome.storage.session.set({ [MODEL_REQUEST_TIMESTAMPS_KEY]: active });
      return 0;
    });

    if (waitMs === 0) return;
    await delay(waitMs, signal);
  }
}

function normalizeLimit(value) {
  if (value === "unlimited" || value === null || value === undefined) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(5, Math.min(60, Math.floor(parsed)));
}

function withWindowLock(signal, callback) {
  const locks = globalThis.navigator?.locks;
  if (locks?.request) {
    const options = { mode: "exclusive" };
    if (signal) options.signal = signal;
    return locks.request(LOCK_NAME, options, callback);
  }

  const current = fallbackLock.then(() => {
    throwIfAborted(signal);
    return callback();
  });
  fallbackLock = current.then(() => undefined, () => undefined);
  return current;
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal);
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(abortError());
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function abortError() {
  const error = new Error("The request was stopped while waiting for a model-call slot.");
  error.name = "AbortError";
  return error;
}
