// Pure functions taking the namespace so no `chrome.*` runs at import time. Chrome
// opens through `sidePanel`, which wants the tabId; Firefox through `sidebarAction`,
// whose open() takes no arguments and runs only inside a user gesture.

export function panelSupported(ns) {
  return typeof ns?.sidePanel?.open === "function" || typeof ns?.sidebarAction?.open === "function";
}

export async function openPanel(ns, tabId) {
  try {
    if (typeof ns?.sidePanel?.open === "function") {
      await ns.sidePanel.open({ tabId });
      return true;
    }
    // Firefox's sidebarAction.open() is the active tab: an extra argument is a runtime error.
    if (typeof ns?.sidebarAction?.open === "function") {
      await ns.sidebarAction.open();
      return true;
    }
    return undefined;
  } catch {
    return false;
  }
}

// Gesture-bound like open() and argument-free, so a refusal settles neutral. Chrome has
// no `sidebarAction` (measured 'undefined' on Chromium 149), so this is inert there.
export async function togglePanel(ns) {
  if (typeof ns?.sidebarAction?.toggle !== "function") return false;
  try {
    await ns.sidebarAction.toggle();
    return true;
  } catch {
    return false;
  }
}

// Chrome only: Firefox has no setPanelBehavior, and its icon click has its own listener.
export function setPanelBehaviorOnActionClick(ns) {
  if (typeof ns?.sidePanel?.setPanelBehavior !== "function") return false;
  try {
    const r = ns.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    // A rejected behavior call must not surface as an unhandled rejection at install.
    r?.catch?.(() => {});
    return true;
  } catch {
    return false;
  }
}
