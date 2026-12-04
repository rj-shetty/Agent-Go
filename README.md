# Agent Go

Agent Go is a Chrome side-panel assistant that uses a model provider you configure to understand web pages and carry out browser tasks.

## Install

Requirements: Chrome 116 or newer. No build step is needed.

1. Download and extract the [repository ZIP](https://github.com/rj-shetty/agent-go), or clone it:
   ```sh
   git clone https://github.com/rj-shetty/agent-go.git
   ```
2. In Chrome, open `chrome://extensions` and enable **Developer mode**.
3. Select **Load unpacked** and choose the project folder containing `manifest.json`.
4. Open Agent Go from the toolbar. Pin it from the Extensions menu if you want quick access. The shortcut is **Ctrl+E** (Windows/Linux) or **Command+E** (Mac).

## Configure and use

1. Open **Settings** (gear) → **Providers**. Choose and add a provider, then configure its model and any required API key or endpoint. Use **Test** to check the connection. Local providers need their server running.
2. Select the provider you want to use, then return to the side panel.
3. Enter a task or choose a starter suggestion and send it. **Plan** outlines a proposed approach first; **Ask** requests approval before acting on a new site; **Auto** can act on allowed sites. Sensitive and high-impact actions can still require confirmation. Limit usable sites in **Settings → Site permissions**.

In **Settings → Behavior**, set **Requests per minute** to 5–60 calls per rolling minute, or **∞ Unlimited**. Calls wait only when the selected cap is reached.

## How it works

- `manifest.json` declares the extension pages, permissions, icons, and background service worker.
- `src/sidepanel/` collects tasks and displays replies and approval prompts.
- `src/background/service-worker.js` coordinates the agent, provider requests, safety checks, browser actions, and saved chats.
- `src/content/content-script.js` reads page content and performs supported page interactions when asked by the worker.
- `src/options/` configures providers and behavior; `src/common/` contains shared settings, provider definitions, and UI helpers. `icons/` contains the extension icons.

A task flows from the side panel to the service worker. The worker gathers page context, sends the request to your configured model endpoint, checks requested actions against permissions and safety rules, and returns progress and results to the panel.

## Data and safety

Provider settings, including API keys, are stored in this browser's extension storage. They are not encrypted by Agent Go itself. Task requests can include your prompt, relevant page text, action results, and screenshots when vision is used; requests go to the provider or local endpoint you configured. Agent Go does not relay them through its own server.

When chat history is enabled, up to 20 recent chats are kept in this browser. Turn off **Keep chat history** in Settings to clear saved chats. Chats on recognized banking, payment, or crypto sites are excluded from saved history; detection is heuristic. Page content is treated as untrusted, and browser-protected pages such as `chrome://` pages cannot be accessed by extensions.

## Project layout

```text
manifest.json
README.md
icons/
src/
  background/
  common/
  content/
  options/
  sidepanel/
```

## Update

Replace the unpacked project files with the latest version, then open `chrome://extensions` and select **Reload** for Agent Go.
