# Agent Go

A Chrome side-panel agent that uses a model provider you configure to read and act on web pages.

## Install

1. Download and extract the repository ZIP from [GitHub](https://github.com/rj-shetty/agent-go), or run `git clone https://github.com/rj-shetty/agent-go.git`.
2. Open `chrome://extensions` in Chrome and turn on **Developer mode**.
3. Select **Load unpacked** and choose the extracted project folder containing `manifest.json`.

No build step is required. Chrome 116 or newer is required.

## Set up and use

1. Open Agent Go from the Chrome toolbar. Pin it from the Extensions menu if needed.
2. Open **Settings** (gear) → **Providers**, choose a provider, and add it. Enter its API key and model when required; local providers can use their configured server address.
3. Return to the side panel, choose **Plan**, **Ask**, or **Auto**, enter a task, and send it. Review and approve actions when prompted.

Provider settings are stored in this browser. Requests go to the provider you configure. Some browser pages, such as `chrome://` pages, do not allow extensions to interact with them.

## Updating

Download the latest source, then open `chrome://extensions` and select **Reload** on Agent Go.
