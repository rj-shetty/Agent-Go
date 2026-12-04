# Agent Go

Agent Go is an agentic browser harness: it gives a compatible language model page perception, browser tools, and safety controls so it can operate the web on your behalf. It closes an **observe → reason → act** loop around the model you choose.

## What the harness provides

- **Observe:** Read relevant page content from the DOM and, when enabled, provide screenshots to vision-capable models.
- **Reason:** Send the task and page context to your selected cloud model or local model server. The model decides what browser tool to call next.
- **Act with guardrails:** Check proposed tool calls against approval mode, site permissions, and safety rules before carrying out browser actions.
- **Local BYOK gateway:** Keep provider settings and API keys in this browser. Requests go directly to the active cloud provider or the local server you configured; Agent Go does not relay them through its own service.

## Requirements

- Google Chrome 116 or newer on desktop.
- No Node.js, npm, build step, or separate account for Agent Go is required.
- For a cloud model: an account and API key from the provider, plus an internet connection. The provider may apply its own usage limits or charges.
- For a local model: Ollama or LM Studio installed on this computer, a downloaded model that supports tool/function calling, and its local server running. Model speed and quality depend on the model and your computer.

Vision is optional. If you want the model to interpret screenshots, choose a model that accepts images and leave **Enable vision (screenshots)** on. Turn it off for text-only models.

## Install the extension

1. Download the ready-to-load [Agent Go v1.0.0 extension ZIP](https://github.com/rj-shetty/Agent-Go/releases/latest/download/agent-go-v1.0.0.zip), download the [source archive for `main`](https://github.com/rj-shetty/Agent-Go/archive/refs/heads/main.zip), or clone the repository:
   ```sh
   git clone https://github.com/rj-shetty/Agent-Go.git
   ```
2. If you downloaded the release ZIP, extract it. If you downloaded the source archive or cloned the repository, open its extracted/cloned folder.
3. In Chrome, open `chrome://extensions` and turn on **Developer mode**.
4. Select **Load unpacked** and choose the folder containing `manifest.json`. In the release ZIP, `manifest.json` is at the ZIP root.
5. Open Agent Go from Chrome's Extensions menu. Pin it to the toolbar for quicker access. The shortcut is **Ctrl+E** on Windows/Linux or **Command+E** on Mac.

To install a newer version, update or replace the files in that same folder and select **Reload** on the Agent Go card at `chrome://extensions`.

## Choose a model: cloud or local

Open **Settings → Providers**. Agent Go lets you configure multiple providers, then select which one is active. Agent tasks go to the active provider. **Test** and **Fetch models** connect to the provider whose controls you use.

- **Cloud provider:** Choose one of the configured services in the provider list, enter its API key and model, and keep an internet connection available. Requests are sent directly from the browser to that provider.
- **Local provider:** Choose **Ollama (local)** or **LM Studio (local)**. Start its local server and select a model that supports tool/function calling. No cloud API key is needed; requests go to the local server address shown in the provider settings. Ollama may require `OLLAMA_ORIGINS=chrome-extension://*` to allow the extension to connect; restart Ollama after changing that setting.
- **Custom endpoint:** Use this for another server that supports the compatible chat-completions interface. Enter its base URL, model name, and key if it requires one.

For browser actions, **tool/function calling is required**. Vision support is needed only for tasks that rely on screenshots or visual content. In **Settings → Providers**, expand **Need help choosing a model that works well?** for model guidance. Use **Fetch models** where available, then **Test** to check text, tool-calling, and vision support before relying on a model.

Cloud models are usually easier to start with and may offer more capability, but their requests leave your device for the selected provider. Local models keep inference on your computer, but need enough memory and processing power and can vary in speed and capability. You can switch the active provider at any time in **Settings → Providers**.

## Settings and everyday use

After adding and testing a provider, select it as active and open the side panel. Type a task or choose a starter suggestion, then send it. The agent may ask for approval as it works.

- **Providers:** Add one or more provider configurations; set the model, API key, and endpoint as needed. Local providers normally need no key. The model-help section and **Test** controls help check compatibility.
- **Behavior:** Choose **Plan** to review a proposed plan before acting, **Ask** to request approval before acting on a new site, or **Auto** to act on sites already allowed. Sensitive sites and high-impact actions can still require confirmation. The remaining controls set the step limit, response-token limit, temperature, screenshot vision, and **Requests per minute**. The request cap applies across providers over a rolling 60-second window; **∞ Unlimited** disables the cap. Some models ignore temperature.
- **Site permissions:** Choose whether the agent can work on any site or only on sites you allow, and manage per-site rules. Chrome-protected pages such as `chrome://` pages are unavailable to extensions.
- **Chat history:** When enabled, up to 20 recent chats are saved in this browser. Turning it off removes saved chats and prompt history. Chats on recognized banking, payment, or crypto sites are excluded from saved history; this detection is heuristic.

## Data and privacy

Provider settings—including API keys—and site rules are stored in Chrome's local extension storage for this browser profile. Saved chats and prompt history are also kept locally when history is enabled. Agent Go does not encrypt these values itself; protect access to your Chrome profile and device. Agent Go does not provide an account or relay model requests through its own server.

When you run a task, the selected model endpoint may receive your prompt, relevant page text, action results, and—when vision is enabled and used—a screenshot. A cloud provider receives that information under its own service and privacy terms. With Ollama, LM Studio, or another local endpoint, requests go to the server address you configured. Review the endpoint and provider before sending sensitive information.

## Troubleshooting

- **The extension does not appear:** Confirm that Developer mode is enabled, the folder selected with **Load unpacked** contains `manifest.json`, and the extension is enabled. Select **Reload** after updating its files.
- **A cloud connection fails:** Check the API key, model name, provider account limits, internet connection, and the result shown by **Test**.
- **A local connection fails:** Start the local model server, confirm its model is downloaded and loaded, and verify the server address in **Settings → Providers**. For Ollama, allow the Chrome extension origin with `OLLAMA_ORIGINS=chrome-extension://*` and restart Ollama.
- **The model can read but not act:** Choose a model whose endpoint supports tool/function calling, then confirm it with **Test**. For screenshot tasks, also use a vision-capable model and keep vision enabled.
