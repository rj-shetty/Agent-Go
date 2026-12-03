// Thin wrapper over chrome.storage.local for the Agent Go config object.
// All secrets (API keys) live here, in the extension's local storage only —
// they are never sent anywhere except directly to the provider endpoint the
// user configured.

import {
  STORAGE_KEY,
  DEFAULT_CONFIG,
  DEFAULT_SETTINGS,
  SESSIONS_INDEX_KEY,
  SESSION_BODY_PREFIX,
  PROMPT_HISTORY_KEY,
} from "../common/constants.js";
import { readIndex, emptyIndex } from "./sessions.js";

export async function loadConfig() {
  const raw = await chrome.storage.local.get(STORAGE_KEY);
  const stored = raw[STORAGE_KEY];
  if (!stored) return structuredClone(DEFAULT_CONFIG);
  // Merge to tolerate configs written by older versions.
  const supported = Object.fromEntries(
    Object.entries(stored).filter(([key]) => Object.hasOwn(DEFAULT_CONFIG, key) || key === "migrations"),
  );
  const settings = Object.fromEntries(
    Object.entries(stored.settings || {}).filter(([key]) => Object.hasOwn(DEFAULT_SETTINGS, key)),
  );
  const sitePermissions = Object.fromEntries(
    Object.entries(stored.sitePermissions || {}).filter(([origin, rule]) => {
      if (rule !== "allow" && rule !== "block") return false;
      try {
        const url = new URL(origin);
        return (url.protocol === "http:" || url.protocol === "https:") && url.origin === origin;
      } catch {
        return false;
      }
    }),
  );
  const config = {
    ...structuredClone(DEFAULT_CONFIG),
    ...supported,
    settings: { ...DEFAULT_SETTINGS, ...settings },
    sitePermissions,
    providers: Array.isArray(stored.providers) ? stored.providers : [],
  };
  // Persist the current config schema so removed or unknown fields do not linger.
  const droppedConfigFields = Object.keys(supported).length !== Object.keys(stored).length;
  const droppedSettings = Object.keys(settings).length !== Object.keys(stored.settings || {}).length;
  const droppedSiteRules = Object.keys(sitePermissions).length !== Object.keys(stored.sitePermissions || {}).length;
  if (droppedConfigFields || droppedSettings || droppedSiteRules) {
    await chrome.storage.local.set({ [STORAGE_KEY]: config });
  }
  return config;
}

export async function saveConfig(config) {
  await chrome.storage.local.set({ [STORAGE_KEY]: config });
  return config;
}

export async function getActiveProvider() {
  const config = await loadConfig();
  const provider = config.providers.find((p) => p.id === config.activeProviderId) || null;
  return { config, provider };
}

export async function setSitePermission(origin, value) {
  const config = await loadConfig();
  if (value === null) {
    delete config.sitePermissions[origin];
  } else {
    config.sitePermissions[origin] = value;
  }
  await saveConfig(config);
  return config;
}

// Chat history: an index key plus one key per chat body (see SESSIONS_INDEX_KEY).
// The service worker is the only writer; it serializes these calls itself.
export async function loadSessionIndex() {
  try {
    const raw = await chrome.storage.local.get(SESSIONS_INDEX_KEY);
    return readIndex(raw[SESSIONS_INDEX_KEY]);
  } catch {
    return emptyIndex();
  }
}

export async function loadSessionBody(id) {
  try {
    const raw = await chrome.storage.local.get(SESSION_BODY_PREFIX + id);
    const body = raw[SESSION_BODY_PREFIX + id];
    if (!body || !Array.isArray(body.messages)) return null;
    return body.trimmed ? { id, messages: body.messages, trimmed: true } : { id, messages: body.messages };
  } catch {
    return null;
  }
}

// One set() for the index and the body, so a worker killed mid-save can't
// leave one updated without the other. Rejects on quota errors, which the
// caller handles.
export async function writeSession(index, body) {
  const items = { [SESSIONS_INDEX_KEY]: index };
  if (body) items[SESSION_BODY_PREFIX + body.id] = body;
  await chrome.storage.local.set(items);
}

export async function writeSessionIndex(index) {
  await chrome.storage.local.set({ [SESSIONS_INDEX_KEY]: index });
}

export async function removeSessionBodies(ids) {
  if (!ids || !ids.length) return;
  await chrome.storage.local.remove(ids.map((id) => SESSION_BODY_PREFIX + id));
}

// getKeys() only exists in newer Chrome; reading everything once is the fallback.
export async function listLocalKeys() {
  if (typeof chrome.storage.local.getKeys === "function") return await chrome.storage.local.getKeys();
  return Object.keys(await chrome.storage.local.get(null));
}

// Every saved chat and the prompt history, as the "keep history" switch promises.
export async function clearAllHistory() {
  const bodies = (await listLocalKeys()).filter((k) => k.startsWith(SESSION_BODY_PREFIX));
  await chrome.storage.local.remove([SESSIONS_INDEX_KEY, PROMPT_HISTORY_KEY, ...bodies]);
}
