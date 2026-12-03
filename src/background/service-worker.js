// Agent Go background service worker (ES module).
// Owns conversation state, routes messages between the side panel and the agent
// loop, and mediates permission prompts.

import {
  MSG,
  STORAGE_KEY,
  SESSION_CONVO_KEY,
  SESSION_CONVO_META_KEY,
  SESSION_BODY_PREFIX,
  HISTORY_NOTICE_KEY,
  SENSITIVE_NOTE,
  HISTORY_NOTICE,
} from "../common/constants.js";
import {
  loadConfig,
  getActiveProvider,
  setSitePermission,
  loadSessionIndex,
  loadSessionBody,
  writeSession,
  writeSessionIndex,
  removeSessionBodies,
  listLocalKeys,
  clearAllHistory,
} from "./storage.js";
import {
  stripImages,
  visibleTurns,
  planSave,
  removeSession,
  reconcileIndex,
  normalizeTitle,
  touchesSensitiveSite,
  emptyIndex,
} from "./sessions.js";
import { runAgent } from "./agent.js";
import { groupTab } from "./tools.js";
import { applyMigrations } from "./migrations.js";
import { openPanel, togglePanel, setPanelBehaviorOnActionClick } from "../common/browser.js";

// -------------------------------------------------------------------------
// State
// -------------------------------------------------------------------------
let conversation = []; // normalized message history for the current chat
let session = null; // { id, sensitive, trimmed? } for the live chat; null = nothing sent yet
let liveLoad = null; // memoized restore of the live chat, once per worker life
let currentRun = null; // { controller: AbortController, chat: boolean } (chat = started from the panel)
let historyQueue = Promise.resolve(); // serializes every chat-history read-modify-write
let storageFullWarned = false;
const pendingPermissions = new Map(); // id -> resolve fn
const pendingPlans = new Map(); // id -> resolve fn
// Random start: a card left open across a worker restart can't answer a new
// prompt that would otherwise reuse its id.
let permissionSeq = Math.floor(Math.random() * 1e9);
let pendingSeed = null; // task text queued by a context-menu action
let keepAliveTimer = null;

// MV3 terminates an idle service worker after ~30s. While a task is running —
// especially while we're parked awaiting the user's answer to a permission or
// plan prompt — ping a chrome API every 20s to reset that idle timer, so the run
// (and its in-memory pending prompts) survive until the user responds. Without
// this, a slow "Allow" click lands on a fresh worker that has lost the run: the
// click resolves nothing and Stop has no run to abort, leaving a stuck panel.
function startKeepAlive() {
  if (keepAliveTimer != null) return;
  keepAliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo(() => {});
  }, 20000);
}
function stopKeepAlive() {
  if (keepAliveTimer != null) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

// -------------------------------------------------------------------------
// Conversation persistence. MV3 kills the idle worker BETWEEN user prompts
// (the keepalive only runs during a task), so the live chat is kept in two
// places: a full-fidelity hot copy in chrome.storage.session (survives worker
// restarts, clears when Chrome closes), and, while chat history is on, a
// text-only saved copy in chrome.storage.local (see sessions.js) that also
// survives a browser restart.
// -------------------------------------------------------------------------
const STORAGE_FULL_WARNING =
  "Couldn't save this chat to History: Agent Go's browser storage is full. Delete some saved chats, or turn off chat history in Settings.";

// One shared promise rather than a flag: a second handler must not run ahead
// of the restore and then have the late restore overwrite what it set.
function loadLive() {
  liveLoad ||= (async () => {
    try {
      const raw = await chrome.storage.session.get([SESSION_CONVO_KEY, SESSION_CONVO_META_KEY]);
      const messages = raw[SESSION_CONVO_KEY];
      if (Array.isArray(messages) && messages.length) {
        const meta = raw[SESSION_CONVO_META_KEY];
        conversation = messages;
        // A hot copy without meta (a reload mid-session) is adopted as a new chat.
        session =
          meta && typeof meta.id === "string" && meta.id
            ? {
                id: meta.id,
                sensitive: !!meta.sensitive,
                ...(meta.trimmed ? { trimmed: true } : {}),
                ...(Number.isInteger(meta.groupId) ? { groupId: meta.groupId } : {}),
              }
            : { id: crypto.randomUUID(), sensitive: false };
        return;
      }
    } catch {
      /* session storage unavailable — try the saved copy */
    }
    try {
      const config = await loadConfig();
      if (config.settings.keepHistory === false) return;
      const index = await loadSessionIndex();
      if (!index.currentId) return;
      const body = await loadSessionBody(index.currentId);
      if (body && body.messages.length) {
        conversation = body.messages;
        session = { id: body.id, sensitive: false, ...(body.trimmed ? { trimmed: true } : {}) };
      }
    } catch {
      /* continue with an empty chat */
    }
  })();
  return liveLoad;
}

async function writeHot() {
  // Captured now: a New chat during the first set() must not get this chat's meta.
  const convo = conversation;
  const meta = {
    id: session.id,
    sensitive: session.sensitive,
    ...(session.trimmed ? { trimmed: true } : {}),
    ...(session.groupId != null ? { groupId: session.groupId } : {}),
  };
  try {
    await chrome.storage.session.set({ [SESSION_CONVO_KEY]: stripImages(convo), [SESSION_CONVO_META_KEY]: meta });
  } catch {
    if (session?.id !== meta.id) return;
    // Likely over quota (very long chat). Keep whole visible turns: a raw tail
    // could start with an orphaned tool result, which providers reject.
    try {
      await chrome.storage.session.set({ [SESSION_CONVO_KEY]: visibleTurns(convo), [SESSION_CONVO_META_KEY]: meta });
    } catch {
      /* give up quietly; worst case the next worker starts from the saved copy */
    }
  }
}

// Start a fresh chat. The previous one was saved at its last run end.
async function resetLive() {
  conversation = [];
  session = null;
  try {
    await chrome.storage.session.remove([SESSION_CONVO_KEY, SESSION_CONVO_META_KEY]);
  } catch {
    /* ignore */
  }
  await withHistory(async () => {
    const index = await loadSessionIndex();
    if (index.currentId) await writeSessionIndex({ ...index, currentId: null });
  }).catch(() => {});
}

// This worker is the only writer of chat-history keys; every write goes
// through this one chain so a rename can't race the end-of-run save.
function withHistory(fn) {
  const run = historyQueue.then(fn);
  historyQueue = run.catch(() => {});
  return run;
}

// End of a chat run: `s` and `convo` are the chat the run started in, which may
// no longer be the live one (New chat mid-run).
async function saveRun(s, convo, meta) {
  const newlySensitive = !s.sensitive && touchesSensitiveSite(convo);
  if (newlySensitive) s.sensitive = true;
  if (s === session) await writeHot();
  let saved = { enabled: false, wrote: false };
  try {
    saved = await withHistory(() => saveCold(s, convo, meta));
  } catch {
    /* the hot copy still holds the chat */
  }
  if (newlySensitive && saved.enabled) emit({ kind: "note", icon: "shield", text: SENSITIVE_NOTE });
  if (saved.wrote && s === session) await showHistoryNoticeOnce();
}

async function saveCold(s, convo, meta) {
  const config = await loadConfig();
  if (config.settings.keepHistory === false) return { enabled: false, wrote: false };
  const plan = planSave({
    index: await loadSessionIndex(),
    sessionId: s.id,
    sensitive: s.sensitive,
    conversation: convo,
    isCurrent: s === session,
    keepHistory: true,
    now: Date.now(),
    model: meta.model,
    provider: meta.provider,
    trimmed: !!s.trimmed,
  });
  if (!plan.index) return { enabled: true, wrote: false };
  if (plan.body) {
    if (!(await writeWithRoom(plan.index, plan.body))) return { enabled: true, wrote: false };
  } else {
    await writeSessionIndex(plan.index);
  }
  await removeSessionBodies(plan.removeIds).catch(() => {}); // orphans are swept at browser start
  return { enabled: true, wrote: !!plan.body };
}

// On a quota error, make room by dropping the 5 oldest other chats and retry
// once; after that, say so once per worker life rather than on every turn.
async function writeWithRoom(index, body) {
  try {
    await writeSession(index, body);
    return true;
  } catch (e) {
    // Only a full store is worth deleting other chats over (Chrome: "Resource::kQuotaBytes quota exceeded").
    if (!/quota/i.test(String((e && e.message) || e))) return false;
  }
  const victims = index.items.filter((i) => i.id !== body.id).slice(-5).map((i) => i.id);
  let smaller = index;
  for (const id of victims) smaller = removeSession(smaller, id);
  try {
    // Unlist the victims before deleting their bodies, so a failed retry can't
    // leave the stored index pointing at chats that are gone.
    let stored = await loadSessionIndex();
    for (const id of victims) stored = removeSession(stored, id);
    await writeSessionIndex(stored);
    await removeSessionBodies(victims);
    await writeSession(smaller, body);
    return true;
  } catch {
    if (!storageFullWarned) {
      storageFullWarned = true;
      emit({ kind: "warning", text: STORAGE_FULL_WARNING });
    }
    return false;
  }
}

// History is on by default, upgrades included, so say so once per install,
// right after the first chat saved while the panel is open.
async function showHistoryNoticeOnce() {
  try {
    const raw = await chrome.storage.local.get(HISTORY_NOTICE_KEY);
    if (raw[HISTORY_NOTICE_KEY]) return;
    // Only the side panel listens, so this rejects while it is closed, and the
    // note waits for a saved chat the user can see it in.
    await chrome.runtime.sendMessage({ type: MSG.AGENT_EVENT, kind: "note", icon: "dot", text: HISTORY_NOTICE });
    await chrome.storage.local.set({ [HISTORY_NOTICE_KEY]: true });
  } catch {
    /* not worth failing a run over */
  }
}

// At browser start: drop index items whose body is missing and bodies no item
// points at (a worker killed mid-save), or everything if history is off.
async function reconcileHistory() {
  const config = await loadConfig();
  if (config.settings.keepHistory === false) return clearAllHistory();
  const bodyIds = (await listLocalKeys())
    .filter((k) => k.startsWith(SESSION_BODY_PREFIX))
    .map((k) => k.slice(SESSION_BODY_PREFIX.length));
  const { index, orphans, changed } = reconcileIndex(await loadSessionIndex(), bodyIds);
  if (changed) await writeSessionIndex(index);
  await removeSessionBodies(orphans);
}

// -------------------------------------------------------------------------
// Lifecycle
// -------------------------------------------------------------------------
chrome.runtime.onInstalled.addListener(() => {
  setPanelBehaviorOnActionClick(chrome);
  chrome.contextMenus.create({
    id: "ask-agentgo",
    title: 'Ask Agent Go about "%s"',
    contexts: ["selection"],
  });
  chrome.contextMenus.create({
    id: "summarize-page",
    title: "Summarize this page with Agent Go",
    contexts: ["page"],
  });
  runMigrations();
  withHistory(reconcileHistory).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  runMigrations();
  withHistory(reconcileHistory).catch(() => {});
});

// Firefox has no sidePanel, so the icon click needs its own listener: setPanelBehavior
// above is Chrome-only. Guarded by sidebarAction.toggle so Chrome gets no second listener.
function bindIconClickToPanel() {
  if (typeof chrome.sidebarAction?.toggle !== "function") return;
  chrome.action.onClicked.addListener(() => togglePanel(chrome));
}
bindIconClickToPanel();

// Apply one-time config migrations to an existing stored config. Does nothing on
// a fresh install (no stored config yet), so it can't clobber a config that's
// being written concurrently at first run.
async function runMigrations() {
  const cleanupKey = "agentgo.retiredOptions.v1";
  const raw = await chrome.storage.local.get([STORAGE_KEY, cleanupKey]);
  const stored = raw[STORAGE_KEY];
  if (stored) {
    const { config, changed } = applyMigrations(stored);
    if (changed) await chrome.storage.local.set({ [STORAGE_KEY]: config });
  }
  if (!raw[cleanupKey]) {
    await chrome.storage.local.remove("agentgo." + "task" + "Runs.v1");
    await chrome.storage.local.set({ [cleanupKey]: true });
  }
  try {
    const session = await chrome.storage.session.get(null);
    const staleKeys = Object.keys(session).filter((key) => key.startsWith("agentgo.pending"));
    if (staleKeys.length) await chrome.storage.session.remove(staleKeys);
  } catch {
    // Session storage may be unavailable in restricted browser contexts.
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[STORAGE_KEY]) return;
  // Turning chat history off deletes it, whichever page wrote the setting. The
  // live chat carries on in the hot copy only, as before chat history existed.
  const { oldValue, newValue } = changes[STORAGE_KEY];
  if (oldValue?.settings?.keepHistory !== false && newValue?.settings?.keepHistory === false) {
    withHistory(clearAllHistory).catch(() => {});
  }
});
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  let task = null;
  if (info.menuItemId === "ask-agentgo" && info.selectionText) {
    task = `Regarding this selected text from the page:\n\n"""${String(info.selectionText).replace(/"""/g, '"')}"""\n\nPlease help me with it.`;
  } else if (info.menuItemId === "summarize-page") {
    task = "Summarize the current page for me.";
  }
  if (!task) return;
  pendingSeed = task;
  if (tab && tab.id != null) {
    // The try/catch stays: openPanel resolves neutral on a refusal, so this guards a namespace that throws outright.
    try {
      await openPanel(chrome, tab.id);
    } catch {
      /* user may need to click the icon */
    }
  }
  // Nudge an already-open panel to pick up the seed.
  chrome.runtime.sendMessage({ type: MSG.AGENT_EVENT, kind: "seed", task }).catch(() => {});
});

// -------------------------------------------------------------------------
// Messaging
// -------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg.type) {
    case MSG.GET_STATE: {
      handleGetState().then(sendResponse);
      return true;
    }
    case MSG.RUN_TASK: {
      handleRunTask(msg).then(sendResponse);
      return true;
    }
    case MSG.NEW_CHAT: {
      loadLive()
        .then(resetLive)
        .then(() => sendResponse({ ok: true }));
      return true;
    }
    case MSG.LIST_SESSIONS: {
      listSessions().catch(failed).then(sendResponse);
      return true;
    }
    case MSG.OPEN_SESSION: {
      openSession(msg.id).catch(failed).then(sendResponse);
      return true;
    }
    case MSG.RENAME_SESSION: {
      renameSession(msg.id, msg.title).catch(failed).then(sendResponse);
      return true;
    }
    case MSG.DELETE_SESSION: {
      deleteSession(msg.id).catch(failed).then(sendResponse);
      return true;
    }
    case MSG.CLEAR_SESSIONS: {
      clearSessions().catch(failed).then(sendResponse);
      return true;
    }
    case MSG.STOP_TASK: {
      if (currentRun) currentRun.controller.abort();
      // Also cancel any pending permission or plan prompt.
      for (const [id, resolve] of pendingPermissions) {
        pendingPermissions.delete(id);
        resolve("decline");
      }
      for (const [, resolve] of pendingPlans) resolve(false);
      pendingPlans.clear();
      // Always un-stick the panel: if the run is live its finally also emits idle
      // (harmless), and if the worker restarted there's no run to end otherwise.
      if (!currentRun) stopKeepAlive();
      emit({ kind: "idle" });
      sendResponse({ ok: true });
      return false;
    }
    case MSG.PERMISSION_RESPONSE: {
      const pending = pendingPermissions.get(msg.id);
      if (pending) {
        pendingPermissions.delete(msg.id);
        pending(msg.choice);
      } else if (!currentRun) {
        // The run was lost (e.g. the worker restarted before this answer landed).
        // Nothing to resolve — reset the panel instead of leaving it "Working".
        emit({ kind: "idle" });
      }
      sendResponse({ ok: true });
      return false;
    }
    case MSG.PLAN_RESPONSE: {
      const resolve = pendingPlans.get(msg.id);
      if (resolve) {
        pendingPlans.delete(msg.id);
        resolve(!!msg.approved);
      } else if (!currentRun) {
        emit({ kind: "idle" });
      }
      sendResponse({ ok: true });
      return false;
    }
    default:
      return false;
  }
});

async function handleGetState() {
  const { config, provider } = await getActiveProvider();
  await loadLive();
  const seed = pendingSeed;
  pendingSeed = null;
  return {
    ok: true,
    configured: !!(provider && config.activeModel),
    providerName: provider ? provider.name : null,
    model: config.activeModel || null,
    autonomy: config.settings.autonomy,
    running: !!currentRun,
    seed,
    history: conversationHistory(),
    // The sensitive-site note only makes sense while there is a History to keep out of.
    sensitive: !!(session && session.sensitive) && config.settings.keepHistory !== false,
    trimmed: !!(session && session.trimmed),
  };
}

// A compact, renderable projection of the conversation for the side panel —
// exactly what a saved chat keeps, so History keeps what you see.
function conversationHistory() {
  return visibleTurns(conversation).map((m) => ({ role: m.role, text: m.content }));
}

// -------------------------------------------------------------------------
// Chat history messages (side panel History menu, Settings → Chat history)
// -------------------------------------------------------------------------
const failed = () => ({ ok: false, error: "failed" });
const chatRunning = () => !!(currentRun && currentRun.chat);

async function listSessions() {
  await loadLive();
  const config = await loadConfig();
  const enabled = config.settings.keepHistory !== false;
  const index = enabled ? await withHistory(loadSessionIndex) : emptyIndex();
  return { ok: true, enabled, currentId: session ? session.id : null, running: chatRunning(), items: index.items };
}

async function openSession(id) {
  await loadLive();
  // Switching mid-run would either kill the task or leave it writing into a
  // chat that is no longer on screen.
  if (chatRunning()) return { ok: false, error: "busy" };
  if (session && session.id === id) {
    return { ok: true, id, history: conversationHistory(), trimmed: !!session.trimmed };
  }
  const config = await loadConfig();
  if (config.settings.keepHistory === false) return { ok: false, error: "disabled" };
  const body = typeof id === "string" && id ? await loadSessionBody(id) : null;
  if (!body || !body.messages.length) {
    await withHistory(async () => {
      const index = await loadSessionIndex();
      if (index.items.some((i) => i.id === id)) await writeSessionIndex(removeSession(index, id));
      if (body) await removeSessionBodies([id]); // a body with no messages
    }).catch(() => {});
    return { ok: false, error: "not-found" };
  }
  if (chatRunning()) return { ok: false, error: "busy" }; // a run may have started while we read
  conversation = body.messages;
  session = { id, sensitive: false, ...(body.trimmed ? { trimmed: true } : {}) };
  await writeHot();
  // Opening doesn't touch updatedAt, so a glance at an old chat doesn't reorder the list.
  await withHistory(async () => {
    const index = await loadSessionIndex();
    if (index.currentId !== id && index.items.some((i) => i.id === id)) {
      await writeSessionIndex({ ...index, currentId: id });
    }
  }).catch(() => {});
  return { ok: true, id, history: conversationHistory(), trimmed: !!body.trimmed };
}

async function renameSession(id, title) {
  const name = normalizeTitle(title);
  if (!name) return { ok: false, error: "invalid" };
  return withHistory(async () => {
    const index = await loadSessionIndex();
    if (!index.items.some((i) => i.id === id)) return { ok: false, error: "not-found" };
    await writeSessionIndex({ ...index, items: index.items.map((i) => (i.id === id ? { ...i, title: name } : i)) });
    return { ok: true, title: name };
  });
}

async function deleteSession(id) {
  if (typeof id !== "string" || !id) return { ok: true, wasCurrent: false };
  await loadLive();
  const wasCurrent = !!session && session.id === id;
  if (wasCurrent) {
    if (chatRunning()) return { ok: false, error: "busy" };
    // Reset before deleting, so the chat's next turn can't quietly re-create it.
    await resetLive();
  }
  await withHistory(async () => {
    const index = await loadSessionIndex();
    if (index.items.some((i) => i.id === id)) await writeSessionIndex(removeSession(index, id));
    await removeSessionBodies([id]);
  });
  if (wasCurrent) emit({ kind: "chat_reset" });
  return { ok: true, wasCurrent };
}

async function clearSessions() {
  await loadLive();
  if (chatRunning()) return { ok: false, error: "busy" };
  await resetLive();
  await withHistory(clearAllHistory);
  emit({ kind: "chat_reset" });
  return { ok: true };
}

async function handleRunTask(msg) {
  if (currentRun) return { ok: false, error: "A task is already running." };

  const { config, provider } = await getActiveProvider();
  if (!provider) {
    emit({ kind: "error", error: "No provider configured. Open Settings to add one." });
    emit({ kind: "idle" });
    return { ok: false, error: "not-configured" };
  }
  if (!config.activeModel) {
    emit({ kind: "error", error: "No model selected. Open Settings to choose a model." });
    emit({ kind: "idle" });
    return { ok: false, error: "no-model" };
  }

  await loadLive();
  if (msg.newChat) await resetLive();
  if (!session) session = { id: crypto.randomUUID(), sensitive: false };
  conversation.push({ role: "user", content: msg.task });
  emit({ kind: "user_echo", text: msg.task });
  // Captured now: New chat mid-run must not redirect this run's save.
  const runSession = session;
  const runConversation = conversation;
  const saveMeta = { model: config.activeModel, provider: provider.name };

  const controller = new AbortController();
  currentRun = { controller, chat: true };

  const initialTabId = await getActiveContentTabId();
  if (initialTabId == null) {
    emit({ kind: "error", error: "Could not find an active tab to work on." });
    emit({ kind: "idle" });
    currentRun = null;
    return { ok: false, error: "no-tab" };
  }

  // One tab group per chat, like Claude in Chrome. A chat started on a tab
  // that's already in a group works in that group (the user's own, kept as
  // named); otherwise the tab joins the chat's Agent Go group.
  const groupRunTab = async (tabId) => {
    const id = await groupTab(tabId, runSession.groupId);
    if (id == null || id === runSession.groupId) return;
    runSession.groupId = id;
    if (runSession === session) await writeHot();
  };
  const initialTab = await chrome.tabs.get(initialTabId).catch(() => null);
  if (initialTab && Number.isInteger(initialTab.groupId) && initialTab.groupId !== -1) {
    if (runSession.groupId !== initialTab.groupId) {
      runSession.groupId = initialTab.groupId;
      if (runSession === session) await writeHot();
    }
  } else if (initialTab) {
    await groupRunTab(initialTabId);
  }

  // Keep the worker alive for the whole run (incl. while awaiting prompts).
  startKeepAlive();

  // Run the loop (do not await the sendResponse on it — events stream async).
  runAgent({
    conversation,
    config,
    provider,
    initialTabId,
    startHere: true,
    signal: controller.signal,
    emit,
    requestPermission,
    requestPlanApproval,
    requestContinue,
    saveSitePermission: (origin, value) => setSitePermission(origin, value),
    groupTab: groupRunTab,
    getGroupId: () => runSession.groupId,
  })
    .catch((e) => emit({ kind: "error", error: String(e.message || e) }))
    .finally(async () => {
      // Before idle, so whoever waits for idle sees the saved chat.
      await saveRun(runSession, runConversation, saveMeta).catch(() => {});
      currentRun = null;
      stopKeepAlive();
      emit({ kind: "idle" });
    });

  return { ok: true };
}

// Ask the side panel to approve an action. Resolves to "once" | "always" | "decline".
function requestPermission(details) {
  const id = ++permissionSeq;
  const { timeoutMs, ...card } = details;
  return new Promise((resolve) => {
    pendingPermissions.set(id, resolve);
    // A card nobody answers in time is retired, so a late click can't approve
    // something its caller already gave up on.
    if (timeoutMs) {
      setTimeout(() => {
        if (!pendingPermissions.has(id)) return;
        pendingPermissions.delete(id);
        chrome.runtime.sendMessage({ type: MSG.PERMISSION_CANCEL, id }).catch(() => {});
        resolve("timeout");
      }, timeoutMs);
    }
    chrome.runtime
      .sendMessage({ type: MSG.PERMISSION_REQUEST, id, ...card })
      .catch(() => {
        // Side panel not reachable — fail safe by declining. A caller that
        // wants to tell this apart from the user's "no" names its own value.
        pendingPermissions.delete(id);
        resolve(card.unreachable || "decline");
      });
  });
}

// Ask the side panel to approve the agent's plan. Resolves to true/false.
function requestPlanApproval(plan) {
  const id = ++permissionSeq;
  return new Promise((resolve) => {
    pendingPlans.set(id, resolve);
    chrome.runtime.sendMessage({ type: MSG.PLAN_REQUEST, id, plan }).catch(() => {
      pendingPlans.delete(id);
      resolve(false);
    });
  });
}

// The run used its step budget: ask the side panel whether to keep going.
// Resolves to true/false; answered through PLAN_RESPONSE.
function requestContinue(steps) {
  const id = ++permissionSeq;
  return new Promise((resolve) => {
    pendingPlans.set(id, resolve);
    chrome.runtime.sendMessage({ type: MSG.CONTINUE_REQUEST, id, steps }).catch(() => {
      pendingPlans.delete(id);
      resolve(false);
    });
  });
}

function emit(event) {
  chrome.runtime.sendMessage({ type: MSG.AGENT_EVENT, ...event }).catch(() => {});
}

async function getActiveContentTabId() {
  let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tabs.length) tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs.find((t) => t.url && /^https?:/i.test(t.url)) || tabs[0];
  return tab ? tab.id : null;
}
