# Agent Go: Architecture and Codebase Guide

> Repository state reviewed: the current working tree in December 2026. This guide describes the implementation that is present now, including uncommitted edits. It is a technical reference, not a product guarantee or a claim that a remote model/provider remains available. Provider names, model presets, host patterns, and browser APIs can change. Chrome extension storage is browser-local; this application does not implement encryption for stored API keys.

## Contents

1. System overview and architecture
2. Startup lifecycle
3. End-to-end execution and data flow
4. Message bus reference, exact response contracts and Chrome tab APIs
5. Agent reasoning loop
6. Page perception and action execution
7. Provider and model API layer
8. Storage and privacy model
9. Safety, permissions, failures, and limitations
10. Repository inventory and file-by-file technical reference
11. Viva and design-review questions
12. Verification and scope notes

---

## 1. System overview and architecture

### 1.1 Product shape

Agent Go is a Chrome extension that lets a user configure a model endpoint, send a task from a browser side panel, and let a background agent observe and operate on the active page. It is a static Manifest V3 extension: the manifest points directly to JavaScript, CSS, HTML, icons, and vendored browser libraries. There is no package manifest, bundler configuration, TypeScript compilation, server application, or checked-in automated test suite in the repository root. Runtime source uses native ES modules in the service worker, side panel, and Options page. The content script is a classic script because the manifest injects it into pages and it intentionally does not import extension modules. There is no decisions.js in the repository: policy decisions are implemented across permissions.js, safety.js and runAgent() in agent.js. There is no decisions.js in the repository: policy decisions are implemented across permissions.js, safety.js and runAgent() in agent.js.

The central design choice is to keep orchestration in one extension-owned service worker. The side panel owns presentation and user input. The worker owns the task loop, configuration reads, provider calls, tool execution, permission prompts, and persistence. A content script runs in the inspected page's isolated JavaScript world and performs a limited set of DOM reads and UI actions when asked by the worker. The model endpoint is external for cloud providers and loopback/local for Ollama or LM Studio. Chrome storage provides state that must outlive worker suspension.

### 1.2 Manifest V3 blueprint

The repository manifest defines version 0.6.2, minimum Chrome 116, module service worker at src/background/service-worker.js, side panel at src/sidepanel/sidepanel.html, Options page at src/options/options.html, and content script at src/content/content-script.js at document_idle on &lt;all_urls&gt; in the top frame only. It requests sidePanel, storage, scripting, tabs, tabGroups, activeTab, and contextMenus; host access is &lt;all_urls&gt;. It exposes action icons at four sizes and maps Ctrl+E / Command+E to _execute_action. The manifest's declared author is rj-shetty. Vendored dependency notices are inventoried later; do not infer ownership from the UI's privacy language.

~~~text
┌───────────────────┐     runtime messages/events      ┌────────────────────────┐
│ Side panel        │ ─────────────────────────────────>│ MV3 service worker     │
│ sidepanel.html/js │ <─────────────────────────────────│ service-worker.js      │
│ input, chat, UI   │       agent_event / approvals     │ task & lifecycle owner │
└──────┬────────────┘                                     └─────┬──────────┬─────┘
       │ options tabs and storage                                │          │
       ▼                                                         │          ▼ fetch
┌────────────────────┐                                          │   ┌───────────────┐
│ Options page       │                                          │   │ Model endpoint│
│ options.html/js/css│                                          │   │ remote/local  │
│ config editor      │                                          │   └───────────────┘
└────────┬───────────┘                                          ▼
         │ chrome.storage.local                         ┌──────────────────┐
         └─────────────────────────────────────────────>│ Content script   │
                                                        │ page DOM world   │
                                                        └────────┬─────────┘
                                                                 ▼
                                                        Active web document
┌────────────────────────────────────────────────────────────────────────────┐
│ chrome.storage.local / session: config, prompt recall, saved sessions,    │
│ hot conversation/meta, and last model shown                               │
└────────────────────────────────────────────────────────────────────────────┘
~~~

### 1.3 Component responsibilities

| Layer | Main files | Responsibilities | State boundary |
|---|---|---|---|
| Extension entry/configuration | manifest.json, icons/* | Declares entry points, permissions, content-script matches, shortcut, icon paths | Static package metadata |
| Side-panel UI | src/sidepanel/* | Prompt editor, transcript, progress log, approval and permission cards, history drawer, settings shortcut | DOM state plus a view of worker/storage state |
| Background orchestration | src/background/service-worker.js, agent.js, tools.js | Receives messages, restores hot state, runs model/tool loop, gates actions, coordinates worker keepalive during a run, emits progress, saves history | Durable configuration/history in storage; active promises/maps only while worker lives |
| Policy/data helpers | permissions.js, safety.js, plan.js, context.js, sessions.js, storage.js, migrations.js | URL normalization, policy evaluation, risk categorization, plan validation, context reduction, history normalization/persistence, upgrades | Mostly pure functions; storage helpers use Chrome APIs |
| Provider boundary | providers.js, common/constants.js | Maps provider types to HTTP protocols, schemas, auth headers, streaming parser, model listing and tests | Config contains endpoint and key material |
| Page bridge | src/content/content-script.js | Reads page structure/text, resolves temporary element references, performs supported actions, adds temporary overlays | Per-document transient refs; no durable page data |
| Shared helpers/theme | src/common/* | Constants/defaults, safe Markdown rendering, escaping, browser API compatibility, provider presets, shared styles | Imported by extension pages/workers; not by content script |
| Vendored dependencies | src/common/vendor/* | Local markdown-it and Prism code, notices and licenses | Packaged static assets; no CDN fetch |

The model call runs in the background worker, not in the page. A page action is a request to the content script with a tab ID and tool-specific payload. The result returns to the worker and is incorporated into the next model context. The content script is in the page's isolated world; it cannot import extension ES-module state. Chrome's extension message APIs form the bridge.

### 1.4 End-to-end data flow

~~~text
User types or chooses a starter prompt
  │
  ├─ sidepanel.js remembers prompt locally when history is enabled
  ├─ reads selected autonomy mode and current tab context
  └─ runtime.sendMessage({ type: run_task, task, ... })
             │
             ▼
service-worker.js validates state, tab and provider; restores conversation
             │
             ├─ session storage holds hot conversation during worker lifetime
             ├─ policy helpers evaluate each proposed action
             └─ agent.js assembles context and calls providers.js
                       │
                       ├─ fetch to configured provider base URL
                       └─ stream text/tool-call deltas back to agent.js
                                  │
                                  ▼
                            model tool call
                                  │
                      safety / plan / permission gate
                        ┌─────────┴─────────┐
                        │                   │
                   user approval       executeTool()
                        │                   │
                        └──────┬────────────┘
                               ▼
                   tabs.sendMessage(cs_*) or Chrome tabs API
                               │
                               ▼
                    content-script.js reads/acts in page
                               │
                               ▼
                  structured result appended to conversation
                               │
                    next model turn or task completion
                               │
                 agent_event messages update side panel
                               │
                 sessions.js + storage.js save eligible chat
~~~

### 1.5 State classes and trust zones

1. **Static source state:** manifest declarations, defaults, presets, regexes, CSS, and HTML ship with the extension.
2. **Configuration state:** provider objects, active provider/model, site rules, and settings live in chrome.storage.local under one versioned config key. UI and worker read/write it. The content script does not.
3. **Hot task state:** the current conversation and metadata are mirrored into chrome.storage.session, which survives worker suspension but clears with the browser session; writeHot() strips image payloads before serializing this snapshot. In-memory variables hold active AbortControllers, approval resolvers, and run coordination while the worker instance exists.
4. **Cold saved-chat state:** when Keep chat history is enabled and the conversation is not sensitive, visible text-only turns are written as an index plus per-chat bodies in chrome.storage.local. This is separate from the current hot conversation.

Chrome storage is scoped to the extension, not shared with websites. The application does not encrypt API keys or chat history itself. Do not call it cryptographically encrypted. Browser-profile/OS protection is outside this extension's implementation. The extension cannot promise what a provider retains after receiving a request.

---

### 1.6 Mermaid architecture and sequence diagrams

The earlier fixed-width diagrams show component boundaries. These Mermaid diagrams make direction and request/response edges explicit.

~~~mermaid
flowchart LR
  U[User] --> SP[Side panel HTML CSS JS]
  SP <-->|chrome.runtime messages and events| SW[MV3 service worker]
  SP <-->|chrome.storage changes| LS[(chrome.storage.local)]
  OP[Options HTML CSS JS] <-->|chrome.runtime focus_provider| SP
  OP <-->|chrome.storage.local| LS
  SW <-->|chrome.storage.session hot state| SS[(chrome.storage.session)]
  SW <-->|chrome.storage.local history/config| LS
  SW -->|fetch normalized chat request| LLM[Configured provider endpoint]
  LLM -->|SSE streamed response| SW
  SW <-->|chrome.tabs.sendMessage cs_*| CS[Content script isolated world]
  CS <-->|DOM reads and synthetic UI actions| PAGE[Active web document]
  SW -->|tabs API| TABS[Chrome tabs and tab groups]
~~~

~~~mermaid
sequenceDiagram
  actor User
  participant Panel as sidepanel.js
  participant Worker as service-worker.js
  participant Agent as agent.js
  participant Provider as providers.js
  participant Page as content-script.js
  participant Store as Chrome storage

  User->>Panel: submit prompt
  Panel->>Worker: RUN_TASK {task,newChat}
  Worker->>Store: load config + hot conversation
  Worker->>Worker: resolve active HTTP(S) tab, provider, run context
  Worker->>Agent: runAgent(deps)
  Agent->>Provider: callModel(messages,tools,settings)
  Provider-->>Agent: streamed deltas + normalized tool calls
  Agent->>Worker: emit AGENT_EVENT(tool_start)
  Agent->>Worker: evaluate policy / request permission
  Worker-->>Panel: PERMISSION_REQUEST {id,...}
  Panel-->>Worker: PERMISSION_RESPONSE {id,choice}
  Agent->>Page: CS_READ_PAGE or CS_ACT {ref,...}
  Page-->>Agent: structured observation/action result
  Agent->>Store: write hot conversation; eventually cold save if eligible
  Agent-->>Panel: AGENT_EVENT assistant/tool/finish/idle updates
~~~


## 2. Startup lifecycle

### 2.1 Installation and update

Chrome invokes the registered runtime.onInstalled listener in service-worker.js for installation and update events. The worker sets side-panel behavior for toolbar-action clicks, runs data migration/cleanup, reconciles saved-history metadata against body keys, and updates context menus. The cleanup uses a marker in local storage and removes retired keys/fields known to older releases. It is a set of targeted transformations, not a general schema migration framework; migrations.js transforms the current config object.

Context menus are created/refreshed under IDs ask-agentgo and summarize-page. Their callbacks seed a task and open the side panel. The actual task text is sent as an agent_event with kind seed when the panel is ready. If the panel is not listening, the worker retains pendingSeed in memory until a panel connects or requests current state. Context-menu input converges on the same worker task handler.

### 2.2 Browser startup and worker wake

runtime.onStartup runs reconciliation and setup. MV3 workers are event-driven and may be suspended while idle. Top-level source runs when Chrome starts the worker for an event; listeners are registered then. The extension does not rely on a permanent worker process. It uses Chrome events as wake-up sources and Chrome storage for state that must survive suspension.

A running model/tool loop periodically touches extension runtime state via startKeepAlive(), a temporary while-work-is-in-progress measure. It is not durable storage. State needed after suspension is written to chrome.storage.session and restored with loadLive(). Approval resolver maps are in memory; their pending promises cannot be serialized through worker destruction. Therefore persistence of the conversation does not mean persistence of an unanswered approval promise.

### 2.3 Side panel open

Chrome loads sidepanel.html, local CSS/vendor scripts, then the sidepanel.js module. init() binds controls and message listeners, requests get_state, applies current task/config state, restores transcript view from worker state, reads prompt recall if allowed, and refreshes the active model and current-site hint. It observes tabs/storage changes to synchronize the settings pill and context display. A context-menu seed is handled as an agent event and fills the composer.

The panel can focus an existing Options tab or create one. Clicking the model chip or no-model setup link routes to Providers and focuses the active provider card when one exists. Side-panel open behavior is separate from the Options page's four-section navigation rail.

### 2.4 Options page open

Chrome loads options.html and options.js. init() loads defaults/config, renders provider cards, settings, site permissions, and history state, then attaches a storage-change listener. The navigation rail measures live header and rail geometry and manages smooth-scroll state. Zoom changes layout metrics; the rail uses current rendered geometry rather than relying only on one fixed offset.

### 2.5 Content script injection

The manifest injects content-script.js at document_idle for &lt;all_urls&gt;, top frame only. It installs one runtime listener per document, guarded by a singleton flag. Its page-local state is refMap/refCounter, MAX_ELEMENTS/MAX_TEXT, formLabelCache, payingForms, labelOf and temporary overlay nodes; it has no imported extension constants or access to provider storage. The worker may inject/reinject with chrome.scripting if a tab responds as though the content script is missing. Restricted Chrome pages, the Web Store, browser-owned surfaces, and pages without host access remain unavailable. A tabs permission does not make content scripts executable on browser-internal pages.


---

## 3. End-to-end execution and data flow

### 3.1 Step 1 — prompt, mode, active page, and chat state

The side panel is the primary user-input surface. The module resolves its DOM references once and binds form submission, keyboard behavior, starter-prompt buttons, approval-mode controls, history navigation, stop/new-chat controls, and settings shortcuts. A click on a starter suggestion fills/sends the associated prompt according to the listener attached in sidepanel.js; the visible label and the actual submitted prompt are not always identical. For example, the open-tab comparison suggestion can send a more explicit instruction than its short display label, and the form-fill suggestion expands the safety instruction not to submit. This is deliberate product copy, not model-side command syntax.

On submit, the panel trims and validates the composer value, exits prompt-history recall mode, records the prompt when history is allowed, adds the user's visible bubble, transitions the composer to running state, and sends a RUN_TASK message. The selected mode is maintained as UI/config state, not inferred from the label text at send time. The worker loads persisted configuration and uses the current autonomy policy during each action decision. Current-page context is obtained from the active tab in the last-focused browser window; the worker, not the model, chooses the target tab ID. The worker adds page context such as URL/title/time and fetches a page observation through the content script as required by the agent loop.

The existing conversation is not copied wholesale from the visible DOM. The worker restores the canonical conversation from session storage or its live in-memory state. The panel displays event-driven updates; the worker owns the authoritative turn history. This distinction prevents presentation-only truncation or virtualized chat rendering from changing what is sent to the provider.

#### 3.1.1 What is actually dispatched

There is a useful distinction between user-visible state and the task payload. In the current implementation, sidepanel.js sends { type: MSG.RUN_TASK, task: text, newChat: wasPending }. It does not send an autonomy field or active tabId. The Plan/Ask/Auto selection is persisted in config by setAutonomy(); service-worker.js loads that config and runAgent/permissions evaluate it. The worker independently selects the active HTTP(S) tab and creates a run context. This avoids trusting a stale UI tab ID or a mode value that differs from persisted settings.

The canonical conversation is worker state. On submit, the panel emits no separate authoritative user message; it waits for the worker's user_echo event. The worker appends the user turn, emits that echo, and then starts the loop. If two submissions collide during stop/save, the worker returns a busy error and the panel restores the prompt instead of dropping it. That branch protects the input from a race between STOP_TASK and a just-started RUN_TASK.




### 3.2 Step 2 — event and message bus

There are three related but distinct channels:

1. **Runtime messages:** short request/response messages among extension pages and the service worker, and worker-to-panel requests for user decisions.
2. **Agent events:** worker-to-panel progress updates carried as runtime messages with type AGENT_EVENT and a kind field.
3. **Content-script messages:** worker-to-content requests sent with chrome.tabs.sendMessage, using the CS_* types. These do not travel through the side-panel UI.

The worker's onMessage listener uses a switch over MSG values. Request/response handlers use sendResponse and return true when asynchronous work must keep the response channel open. Progress events use runtime.sendMessage; when a panel is absent, failures are caught and do not abort the agent loop. Pending panel approvals are correlated by IDs and stored in in-memory resolver maps until the panel replies or a timeout/abort occurs.

#### Runtime message contract

| Type constant / wire value | Direction | Principal payload | Response or effect |
|---|---|---|---|
| GET_STATE / get_state | Side panel → worker | type | Returns current run/config-derived UI state, conversation, task-running information, active model and any pending seed/approval UI context supported by the worker |
| RUN_TASK / run_task | Side panel → worker | task text and new-chat marker as applicable | Starts task asynchronously; worker validates active tab/provider, prepares/restores conversation, emits progress events, then runs agent |
| STOP_TASK / stop_task | Side panel → worker; also content overlay stop affordance → worker | type | Aborts the active run controller, resolves/cancels pending decisions, emits terminal state, and prevents later tool calls |
| NEW_CHAT / new_chat | Side panel → worker | type | Clears current hot conversation and metadata; may first abort an active task |
| LIST_SESSIONS / list_sessions | Side panel → worker | type | Returns normalized saved-chat index entries |
| OPEN_SESSION / open_session | Side panel → worker | id | Restores chosen saved chat into the hot/current conversation and sends updated state |
| RENAME_SESSION / rename_session | Side panel → worker | id, title | Normalizes title, writes index, returns success/failure |
| DELETE_SESSION / delete_session | Side panel → worker | id | Deletes index entry and corresponding body key |
| CLEAR_SESSIONS / clear_sessions | Side panel and Options → worker | type | Deletes saved conversation bodies and index; current hot chat is managed separately |
| PERMISSION_RESPONSE / permission_response | Side panel → worker | id, choice: once / always / decline | Resolves one action/site permission request; always can persist a per-origin allow rule |
| PLAN_RESPONSE / plan_response | Side panel → worker | id, approved boolean | Resolves a plan-approval request or a continuation request; same yes/no shape is reused |
| FOCUS_PROVIDER / focus_provider | Side panel → Options page | providerId | Options rail scrolls to Providers and focuses/marks the matching provider card |
| AGENT_EVENT / agent_event | Worker → side panel | kind plus event-specific fields | Updates transcript, progress log, running state, or seeds prompt; no request response is expected |
| PERMISSION_REQUEST / permission_request | Worker → side panel | id plus permission card details | Creates interactive permission card; panel later replies with PERMISSION_RESPONSE |
| PERMISSION_CANCEL / permission_cancel | Worker → side panel | id | Removes or invalidates a permission prompt canceled by abort/timeout |
| PLAN_REQUEST / plan_request | Worker → side panel | id and parsed plan | Shows a plan review; panel replies with PLAN_RESPONSE |
| CONTINUE_REQUEST / continue_request | Worker → side panel | id, step count | Asks whether to continue after max-step boundary; panel replies with PLAN_RESPONSE |

Payloads are ordinary JavaScript objects, not a separately generated schema. The constants object in common/constants.js is the canonical spelling table. Callers in sidepanel.js and service-worker.js provide the concrete shape. There is no typed RPC layer or compile-time enforcement, so adding a message requires coordinated changes to the constant, sender, listener, response path, and user-visible error handling.

#### Content-script message contract

| Type constant / wire value | Sender → receiver | Payload purpose | Response |
|---|---|---|---|
| CS_PING / cs_ping | Worker → content script | Confirms listener is present in the target document | Small success marker |
| CS_READ_PAGE / cs_read_page | Worker → content script | Requests structured visible/interactive page observation; optional query can focus element matching | Page summary, transient element references, interactive/form descriptions, sensitive/payment hints |
| CS_GET_TEXT / cs_get_text | Worker → content script | Requests bounded readable text without full interactive inventory | Text, URL/title/context metadata |
| CS_ACT / cs_act | Worker → content script | Executes a supported action using transient element ref and arguments | Structured success/result/error and updated observation hints |
| CS_OVERLAY / cs_overlay | Worker → content script | Shows/hides temporary action status/target indicator | Acknowledgment or best-effort result |
| stop_task / stop_task | Content script overlay UI → worker | Requests current agent run stop | Same abort path as side-panel stop button |

The worker first ensures the script is available, then sends the relevant request to the specific tab. Content-script replies are bounded by a timeout in tools.js. A stale or unavailable receiver is treated as an execution error, not as successful page observation.

#### Agent-event kinds

The panel handles event kinds including seed, user_echo, assistant_start, assistant_delta, assistant_end, tool_start, tool_end, planning, plan_declined, finish, warning, note, chat_reset, error, aborted, and done/idle. Their purpose is to maintain a progressive transcript: start an assistant turn, append model deltas, render tool activity, show approval state, add terminal summaries, and return controls to idle. The event kind is separate from message type AGENT_EVENT; do not mistake a kind value for an independent Chrome message listener.

### 3.3 Step 3 — active tab and initial context

handleRunTask() prevents overlapping task loops, validates the provider/model configuration, resolves the active content tab, handles restricted/unavailable tabs, restores hot conversation metadata, and appends the new user turn. The target tab is recorded in run context. Tab grouping and known-tab tracking are used to constrain later agent navigation; model-generated tab IDs are not accepted as universal access to every browser tab.

The agent has a readable page context helper and a selection reader. It begins with the selected page URL/title and user selection if available, then calls tools to refresh observations. It does not treat any text in the page as system instructions. Page text and accessibility labels are untrusted input. The prompt explicitly frames external page text as data; safety classification and allow/deny decisions occur in extension code, not by trusting a model's self-report.

### 3.4 Step 4 — model turn, tool result, and loop

The worker's runAgent() is the orchestrator. It creates a system instruction set based on settings/provider, adds the initial task/context, and runs a bounded loop up to maxSteps. A model request can yield content and one or more function/tool calls. Deltas are emitted to the panel as assistant_delta. Tool call arguments are parsed defensively; malformed JSON is returned to the model as a tool error where possible. Special tools finish and ask_user are handled as control flow rather than ordinary page operations.

For an ordinary tool call, the agent resolves the current URL/origin, classifies the tool, checks site policy and autonomy settings, and may request explicit permission. Plan mode can generate a separate tool-free plan and ask before beginning actions. Ask and Auto differ in whether an ordinary action on a new/unallowed site requires an interactive decision. Sensitive sites and high-impact actions retain additional confirmation behavior. Once allowed, executeTool() routes to the content script or Chrome tabs API. The result is summarized and pushed into the conversation as a tool result. The next provider request sees that result and decides the next action or final answer.

The loop includes termination conditions: model finishes, explicit finish tool, user stop/AbortSignal, provider error, inability to act on current page, max-step cap, repeated action/result cycles, or safety/policy refusal. A max-step cap prompts the user to continue rather than silently running without bound. Some read/navigation/wait tools are exempt from action-repeat signatures so legitimate observation is not mistaken for a repeated mutation.

### 3.5 Step 5 — completion and persistence

At task end, the worker emits a terminal event, saves the current hot conversation, and conditionally saves a cold history record. The session helper strips screenshot/image payloads from saved turns and caps body/message sizes. Sensitive-site use marks the chat as sensitive; cold-history save is suppressed, and a user-visible note explains why. If keepHistory is false, saved history is cleared by the worker's storage-change path. Prompt recall is separately capped and controlled by the same setting. Hot session state may still exist for the active browser session even when cold history is disabled; the interface's behavior should be understood by distinguishing those storage paths.

---

## 4. Message bus reference

### 4.1 Directional system map

~~~text
sidepanel.js ──GET_STATE / RUN_TASK / STOP_TASK / NEW_CHAT────────────► service-worker.js
sidepanel.js ◄─AGENT_EVENT / PERMISSION_REQUEST / PLAN_REQUEST──────── service-worker.js
sidepanel.js ──PERMISSION_RESPONSE / PLAN_RESPONSE───────────────────► service-worker.js
sidepanel.js ──LIST / OPEN / RENAME / DELETE / CLEAR_SESSIONS────────► service-worker.js
service-worker.js ──CS_PING / CS_READ_PAGE / CS_GET_TEXT / CS_ACT────► content-script.js
service-worker.js ◄─structured observation / action result─────────── content-script.js
service-worker.js ──fetch Chat Completions or Anthropic Messages─────► chosen endpoint
service-worker.js ◄─SSE deltas / final response / HTTP error────────── chosen endpoint
sidepanel.js ──FOCUS_PROVIDER + providerId────────────────────────────► options.js
options.js ◄─config updates via chrome.storage.onChanged──────────────►
~~~

### 4.2 Correlation and asynchronous response rules

Approval messages carry an id generated by the worker. The panel renders a card and returns that same id. The worker maps IDs to resolve functions; a mismatched, late, duplicated, or canceled answer should not approve another action. Permission, plan, and continuation prompts have distinct request kinds but share the underlying message/reply infrastructure. The run AbortController cancels fetch and tool progression. A task stop also resolves outstanding prompts as declined/canceled so the loop does not remain waiting on a detached panel.

For ordinary messages, Chrome's runtime response channel is used for small immediate state replies and CRUD operations. Asynchronous listeners must return true if they intend to call sendResponse after awaiting I/O; otherwise the channel can close early. Agent events are one-way. A panel being closed does not cancel every extension task automatically; the worker may continue, and a reopened panel asks for state and reconstructs the view.

### 4.3 Extension boundaries and error contracts

Content-script communication is tab-scoped and may fail because the tab navigated, the page is restricted, the frame was destroyed, or the listener has not been injected. tools.js catches sendMessage failures/timeouts and reports the result to agent.js. The agent can then explain, retry a read, or stop. Provider errors are normalized to concise messages by providers.js; UI testing helpers may additionally redact a configured secret before displaying diagnostics. In contrast, there is not a universal error envelope shared by every message: the worker uses specific { ok, error } results for history/config operations and event messages for agent execution.

---

### 4.4 Exact message contract and Chrome tab events

### Exact request/response shapes that are visible in the implementation

The following fields are the current call-site contract; optional fields are conditional on the handler.

| Request | Shape sent by current caller | Worker response |
|---|---|---|
| GET_STATE | { type: MSG.GET_STATE } | { ok, configured, providerName, model, autonomy, running, seed, history, sensitive, trimmed } |
| RUN_TASK | { type: MSG.RUN_TASK, task: string, newChat: boolean } | { ok: true } once admitted, or { ok: false, error } for busy/config/model/tab failures. Agent progress continues asynchronously |
| NEW_CHAT | { type: MSG.NEW_CHAT } | { ok: true } after hot reset and cold currentId reset |
| STOP_TASK | { type: MSG.STOP_TASK } | { ok: true }; abort is asynchronous and idle may be emitted immediately and again on finally |
| LIST_SESSIONS | { type: MSG.LIST_SESSIONS } | Normalized session index/list result, or failure envelope |
| OPEN_SESSION | { type: MSG.OPEN_SESSION, id } | Success/failure from the open/restore path |
| RENAME_SESSION | { type: MSG.RENAME_SESSION, id, title } | Success/failure from the index update |
| DELETE_SESSION | { type: MSG.DELETE_SESSION, id } | Success/failure after index/body deletion |
| CLEAR_SESSIONS | { type: MSG.CLEAR_SESSIONS } | { ok: true } or failure |
| PERMISSION_RESPONSE | { type, id, choice } where choice is once/always/decline | { ok: true }; matching resolver receives choice; a stale reply is ignored and may reset the panel to idle if there is no run |
| PLAN_RESPONSE | { type, id, approved: boolean } | { ok: true }; matching plan/continue resolver receives boolean |
| FOCUS_PROVIDER | { type, providerId } | Options listener sends { ok: true } immediately; if page is not initialized, it queues the ID for later focus |

The current GET_STATE response includes the conversationHistory() projection as role/text pairs plus the panel status fields listed in the table. sensitive indicates whether the current chat should carry the no-history notice; trimmed indicates that earlier saved turns were dropped. Internal implementation fields may evolve; the response is plain object data, not a generated TypeScript/interface contract.

### Worker-to-panel payloads

- **PERMISSION_REQUEST:** { type, id, ...card }. The worker removes timeoutMs before sending; the remaining card contains the action/site detail and fallback data needed to render it.
- **PERMISSION_CANCEL:** { type, id }. Used when a permission request expires.
- **PLAN_REQUEST:** { type, id, plan }.
- **CONTINUE_REQUEST:** { type, id, steps }.
- **AGENT_EVENT:** { type, kind, ...eventFields }. The kind controls panel rendering. Events include seed/task progress, assistant content, tool start/end, plan declined, finish, warnings, notes, errors, abort, done, idle and chat reset.

### Content-script exact response families

- **cs_ping:** { ok: true }.
- **cs_read_page:** page observation object from readPage(), with result/error/URL/title and current refs and findings.
- **cs_get_text:** { ok: true, url, title, text }.
- **cs_act:** action-specific object from act(), normally { ok, ...result fields } or { ok: false, error }.
- **cs_overlay:** result from overlay(), typically reports whether temporary overlay state was applied.
- Unknown content type returns { ok: false, error: "Unknown message" }. Synchronous exceptions are caught by the listener and returned as an error string.

### chrome.tabs API event and operation map

Chrome tab events are not separate message types; they are browser event callbacks. Distinguish these from the MSG protocol:

| API/event | Current use |
|---|---|
| tabs.query | Resolve active content tab; inspect open tabs to find/focus Settings; constrain list_tabs output |
| tabs.get | Read initial URL/group/tab metadata |
| tabs.create | Open a new web tab or Options page |
| tabs.update | Navigate/activate a tab; used to focus Options or agent-managed content |
| tabs.remove | Close the Settings tab when its top-right toggle is pressed a second time |
| tabs.group / tabGroups | Keep task-related browsing together and assign group metadata |
| tabs.onUpdated | Wait for page load in tools.js; synchronize Settings-button state in sidepanel.js |
| tabs.onActivated | Refresh site context hint and synchronize focused-tab-dependent panel state |
| tabs.onCreated | Recheck whether an Options tab exists |
| tabs.onRemoved | Clear pressed state when Settings tab is manually closed |
| captureVisibleTab | Obtain visual context from currently capturable browser surface |
| tabs.sendMessage | Send CS_* requests to a specific page document |
| scripting.executeScript | Inject content-script.js if its runtime listener is absent |

Some Chrome API methods are promise-based only in supported Chrome versions; helper code has fallbacks/guards where present. tabs.onUpdated may fire repeatedly for URL/loading/title changes, so listeners filter the fields or reconcile actual tab URL rather than assuming each notification represents a finished navigation.




## 5. Agent reasoning loop

### 5.1 System prompt assembly

SYSTEM_PROMPT in agent.js defines the agent's role, browser tool usage, safe interaction conventions, page-untrusted-input boundary, and response expectations. identityNotes() adds provider/model-specific or extension-version identity facts used to answer self-description questions accurately. pageContextNote() contributes current tab URL/title, date/time and selected text in bounded form. Configuration supplies autonomy, step ceiling, vision setting, token ceiling, temperature, active provider, and site-access policy. makePlan() uses a constrained plan request and intentionally supplies no action tools, so planning is distinct from tool execution.

### 5.2 Observation grounding

The agent obtains fresh DOM/accessibility observations through read_page/get_page_text and can request a screenshot when vision is enabled. DOM references are generated by the content script for the current snapshot. The model should refer to these returned refs, not invent selectors or carry a ref across a changed page. After an action, tools.js/content-script return outcome text and often enough updated context to ground the next call. Screenshot capture is an additional perception path, not a substitute for target validation or policy checks.

### 5.3 Streaming response and tool-call parsing

providers.js returns normalized assistant content plus tool calls. OpenAI-compatible providers use streamed chat completions with accumulated tool-call IDs, names, and argument fragments. Anthropic uses streamed content blocks/tool-use blocks. runAgent() emits assistant deltas for visible text while collecting tool calls. safeParseArgs() accepts only JSON object-like argument payloads and produces bounded/usable fallback errors rather than blindly evaluating source code. No model-provided JavaScript is executed in the page.

### 5.4 Tool selection and safety ordering

selectTools(settings) removes vision tools when disabled and otherwise returns the defined tool catalog. A model-visible tool schema describes function names and JSON parameters; the extension revalidates at runtime. Safety order is conceptually:

1. Check task is active and not aborted.
2. Validate tool name/arguments and current tab/ref where relevant.
3. Resolve target URL/origin, including navigation targets.
4. Evaluate sensitive-host rules, stored block/allow rules, allowlist policy, and session grants.
5. Apply autonomy/plan policy; request user decision when required.
6. For high-impact actions (purchases, payments, deletion, credential/secret entry), apply action-specific confirmation.
7. Execute the tool and record a structured result.
8. Feed that result into the next turn, preserving provenance and limiting repeated cycles.

A saved "always allow" site rule is not a universal bypass: sensitive destinations and action classes have additional policy. A per-session "once" grant is narrower than an origin-level persisted allow. Block rules take precedence when matching rules conflict.

### 5.5 Loop detection and finishing

The agent tracks action outcomes and repeated signatures to avoid spinning on identical failures. It also detects navigation/site changes that make observations stale and requires rereading before acting on newly loaded content. LOOP_EXEMPT contains observation and progress tools such as read_page, get_page_text, scroll, wait, take_screenshot, and list_tabs; they can naturally repeat while the agent gathers context. The max-step counter is a hard operational ceiling. If the model uses ask_user, the panel returns the user's answer as conversation context. If the model uses finish, the loop ends with a completion summary. Otherwise, the model can return natural-language final content.

After an action without a final answer, a bounded continuation nudge may ask the model to finish. The implementation limits these nudges and detects questions/consequences that should be returned to the user rather than auto-continued. This addresses a frequent agent failure mode: taking an action then stopping without reporting the outcome.

### 5.6 Provider identity and prompt-injection boundaries

identityNotes() is a factual/context helper, not an authorization mechanism. detectInjection() labels suspicious instruction-like text but does not magically remove every malicious string. The system prompt, tool policies, per-action gates, content-script target resolution, and user approvals are separate defenses. Model output is not trusted merely because the model is configured by the user. A determined prompt injection can still influence model reasoning; the extension's safety boundary is the enforced set of tools and permission checks, not a claim of perfect prompt-injection prevention.

---

## 6. Page perception and action execution

### 6.1 Isolated content-script world

content-script.js is an IIFE with a singleton guard. Its listener supports ping, structured page read, text-only read, action, and overlay requests. It runs in the extension content-script isolated world and accesses the document DOM through browser APIs. Page JavaScript cannot directly read the isolated world's lexical variables, though the DOM itself is shared and can be mutated by the page. Transient element refs are rebuilt from current page contents, have bounded cardinality, and can become stale after navigation/rerender.

### 6.2 Observation construction

readPage(query) scans visible interactive controls, forms, headings and page text, applies visibility/label logic, creates refs, and returns a bounded structured description. describe() derives a human-readable label, element type, role, value/state and useful attributes. labelFor()/labelledByText()/accessibleName() try explicit labels, ARIA naming, associated text, placeholders and nearby context. ownText() avoids counting nested descendants repeatedly. comboboxText() reads selected option/state. pageSummary() and pageText() produce bounded reading views.

The scanner caps element count and text length to keep request size practical. It excludes hidden/inaccessible elements and focuses on rendered, actionable controls. These heuristics do not produce a standards-complete accessibility tree; this is a purpose-built interactive snapshot. The ref is a short-lived bridge key, not a persistent CSS selector. After a page update, it must be resolved against a fresh map.

### 6.3 Action semantics

The content action switch supports click, type, select, hover, double-click, context menu, drag, key presses and upload. Worker-level tools additionally include page navigation, scrolling, waiting, screenshots, tab listing/opening/switching, finish and ask-user. Some operations use Chrome tabs APIs and do not execute in the page; others send CS_ACT.

click() dispatches an actionable interaction and reports failure when a target is missing/disabled. type() handles input/textarea/contenteditable patterns, dispatches appropriate input events, and treats secret fields conservatively. select() changes a supported select/combobox value. pressKeys() maps supported key names and avoids pretending arbitrary shell commands are key events. scroll() computes direction/amount/target behavior. hover(), dblclick(), contextmenu(), and drag() synthesize browser input events, but sites may require trusted user gestures and reject synthetic events. upload() builds a File and DataTransfer where possible; browser security/site handling can still prevent it. The agent cannot bypass browser file-system prompts or native OS dialogs.

### 6.4 Sensitive form handling

The content script identifies likely password, payment-card, security-code, expiration, one-time-code and credential fields from input type, autocomplete tokens, labels, ARIA names, masking and surrounding form text. It detects payment-oriented forms and payment-step clues. These hints are returned to the worker, which combines them with hostname and action classification. The local detector is heuristic: labels may be ambiguous and custom widgets may hide semantics. It is defense in depth, not a universal classifier.

### 6.5 Visual feedback and screenshot path

overlay() and pulse() attach temporary visual status around target elements and provide a stop affordance where implemented. Overlays are best-effort and should not be treated as part of the page's saved data. Screenshot capture occurs from the worker through Chrome capture APIs or direct image fetch paths where available. A screenshot can help a vision model, but may be unavailable for hidden/background windows or restricted content. Image content can be omitted from persisted chat history.

### 6.6 Stale page, navigation, and errors

The worker tracks tab IDs and known/agent-group tabs. navigate/open_tab/switch_tab alter the browser state using tabs APIs, while DOM tools act on the active document. A navigation invalidates prior page refs and can reset the content script. A message timeout or missing receiver indicates that the current document cannot answer; the agent should refresh its observation or surface an error. Scripts are not guaranteed to work on browser internal pages, cross-origin embedded frames, shadow DOM edge cases, closed shadow roots, canvas-only controls, or sites that aggressively rerender.



---

## 7. Provider and model API layer

### 7.1 Provider configuration and routing

Provider records are seeded from PROVIDER_PRESETS in common/constants.js and then stored under the single config key. Each record contains an id, display name, protocol type, base URL, default model, optional API-key URL, hint, and static model suggestions. The Options page lets users add one or more records, edit fields, select the active record, fetch model IDs, and run a connection test. On the first-provider empty state, the preset dropdown receives needs-first-provider accent focus while Add remains disabled until a real preset is selected; after a provider exists, the dropdown returns to its normal style. Config loading merges stored values with defaults; it does not require every preset field to be present.

The runtime router is intentionally protocol-oriented rather than vendor-oriented. PROVIDER_TYPES has only openai and anthropic. OpenAI-compatible providers include OpenAI, OpenRouter, Gemini's OpenAI-compatible endpoint, Groq, Venice, Ollama, LM Studio, and a custom endpoint. They share one request converter and one streaming parser. Anthropic uses its own Messages schema and streaming events. This lets the UI expose many endpoints without duplicating the agent loop.

The concrete preset IDs and base URL families in the checked-in constants are:

| Preset ID | Protocol | Default base URL | Routing note |
|---|---|---|---|
| openrouter | openai | https://openrouter.ai/api/v1 | OpenRouter-compatible chat completions |
| openai | openai | https://api.openai.com/v1 | OpenAI chat completions |
| anthropic | anthropic | https://api.anthropic.com/v1 | Native Messages API |
| google | openai | https://generativelanguage.googleapis.com/v1beta/openai | Google's OpenAI-compatible API |
| groq | openai | https://api.groq.com/openai/v1 | OpenAI-compatible endpoint |
| venice | openai | https://api.venice.ai/api/v1 | OpenAI-compatible; special URL behavior is recognized |
| ollama | openai | http://localhost:11434/v1 | Local OpenAI-compatible endpoint |
| lmstudio | openai | http://localhost:1234/v1 | Local OpenAI-compatible endpoint |
| custom | openai | user-provided | Must expose the expected chat-completions route |

These are defaults, not runtime endpoint allowlists. Custom/provider base URLs are user configuration. The extension's broad host permission allows endpoint fetches, but this does not mean all configured services are trustworthy. Treat API keys as secrets and use only intended endpoints.

### 7.2 OpenAI-compatible request conversion

toOpenAIMessages() converts the extension's normalized conversation into role/content messages. It adds the system instruction, converts multimodal user content where supported, preserves assistant tool calls and tool results in the provider's expected structure, and handles special reasoning metadata. sameOrigin() is used for origin-bound replay data so provider reasoning/replay artifacts are not reused across unrelated origins. toOpenAITools() maps the internal TOOL_DEFS catalog to function schemas with JSON parameter definitions.

callOpenAI() composes the configured base URL with chat/completions, attaches JSON headers, bearer auth when a key exists, streaming options, temperature/token settings where accepted, and provider-specific compatible options. Streaming chunks are decoded as server-sent events, partial text is emitted via onDelta, and partial tool-call argument fragments are accumulated by index/id until the stream finishes. Error responses are turned into a bounded readable exception. Tool calls are returned in the common internal normalized shape for runAgent().

Venice-specific handling is gated by isVeniceUrl() and only applies to endpoint URLs recognized by the helper. It does not create an independent protocol adapter.

### 7.3 Anthropic request conversion

toAnthropicMessages() translates normalized assistant/user/tool history to Anthropic's Messages shape. pushAnthropic() merges adjacent compatible blocks so the provider receives legal role sequences. toAnthropicTools() converts the same internal tool definitions to Anthropic tool schema. anthropicHeaders() supplies API-key and version headers and includes the browser-use beta header required by the current endpoint integration. callAnthropic() posts to messages, sends model/max-token/temperature/system/tool settings supported by this adapter, and reads streamed content/tool-use events to produce the same normalized response used by the agent. Current chat-turn calls request streams; model listing is ordinary JSON fetch, not SSE. The code does not implement a separate non-streaming chat-turn mode.

The two adapters therefore differ at the HTTP boundary while sharing agent orchestration, tool policy, result format and UI events. Both are still dependent on provider-side compatibility: models may not implement tools, vision, streaming or particular schema fields consistently.

### 7.4 Streaming, errors, tests and model listing

sseStream() is an async generator for parsing SSE blocks. It decodes the response stream, recognizes event/data lines, ignores empty/comment records, handles completion sentinels, parses JSON payloads, and releases/cancels the reader on termination. It is not a WebSocket or a background connection service.

listModels() performs a provider-appropriate model-list request, usually authenticated with the same configured key, then normalizes model IDs for the Options UI. testModel() runs staged diagnostics for text generation, tool calling and (when supported/configured) vision. The stage model helps distinguish connectivity from feature compatibility; a passing connection test cannot guarantee every future agent task will succeed. The Options page aborts test requests when settings change or the user starts another test. UI code redacts the configured API key from displayed error details.

model-test-messages.js contains checks for local endpoints, local-server names, model instruct/thinking tags, and CORS guidance. Those checks improve explanatory messages; they do not alter the actual provider API protocol. safeParseArgs() parses model-emitted tool argument JSON defensively. httpError(), statusError(), shortErr(), trimSlash(), and isVeniceUrl() normalize diagnostics and endpoint formatting.

### 7.5 Request path and data exposure

A task request can include page text, element labels, selected text, tool results, and optionally screenshot image blocks. The worker sends the normalized conversation only to the configured active endpoint. For a local provider, the browser fetches the configured loopback URL; the extension does not proxy data through an Agent Go server. This is a statement about code path, not a claim about local server logs or provider retention. The current codebase has broad &lt;all_urls&gt; host access because it both injects into pages and calls arbitrary configured endpoints; the same permission has multiple purposes, so it cannot be removed solely by deleting a provider feature.

---

## 8. Storage and privacy model

### 8.1 Key inventory

| Key or prefix | Area | Writer / reader | Contents and lifecycle |
|---|---|---|---|
| agentgo.config.v1 | local | storage.js; Options/side panel/worker | Provider records including API-key field, active provider/model, site permission map, settings |
| agentgo.promptHistory.v1 | local | sidepanel.js; Options cleanup/counting | Recent composer prompts, capped to 50; disabled/cleared when Keep chat history is off |
| agentgo.sessions.v1 | local | sessions.js/storage.js/service-worker.js | Saved chat index; at most 20 normalized entries |
| agentgo.session.v1.<id> | local | storage.js/service-worker.js | One saved chat body per session ID; text-visible turns, bounded |
| agentgo.historyNotice.v1 | local | service-worker.js | One-time flag for showing local history notice; clearing history leaves this flag |
| agentgo.conversation.v1 | session | service-worker.js | Hot conversation snapshot with image payloads stripped; restored after worker wake, cleared for new chat/browser session |
| agentgo.conversationMeta.v1 | session | service-worker.js | Hot chat metadata such as current saved session id and sensitivity state |
| agentgo.lastModel.v1 | session | sidepanel.js | Last provider/model pair displayed, to detect model switches while the panel was closed |
| agentgo.retiredOptions.v1 | local | service-worker.js | One-time marker for retired options cleanup |
| agentgo.taskRuns.v1 (constructed string) | local | service-worker.js cleanup only | Legacy key removed at startup; not an active runtime data store |
| agentgo.pending* (prefix) | session | service-worker.js cleanup only | Stale pending keys removed at startup; active approval resolvers are in memory, not persisted |

The retiredOptions migration also removes obsolete configuration properties created by older builds: legacy workflow-related state, saved prompts, scheduled tasks, MCP servers, smart-check preferences, and old JavaScript/bridge/debugging toggles. These are cleanup-only references in migrations; they are not current UI capabilities or current active feature storage. They exist so upgrades do not strand old data. Exact legacy key construction is intentionally done dynamically in service-worker/migrations code in places to avoid accidentally continuing to use retired keys.

### 8.2 Local versus session storage

chrome.storage.local is durable across browser restarts and holds configuration, prompt recall and cold saved chats. chrome.storage.session is intended for the current browser session and holds the active conversation/meta and last shown model. The service worker writes a hot copy before/after significant changes so the next wake can restore task state. It also creates a smaller visible-turn snapshot for cold history. The same conversation can consequently have a hot session copy and an eligible text-only cold copy.

storage.js centralizes config/session-index/body helpers. sessions.js is mostly a pure normalization/retention layer. service-worker.js coordinates them to save chat turns, maintain history bounds, remove stale body keys, and present one-time notices. Storage events notify the side panel and Options page of changes; the worker also watches changes to Keep chat history and clears prompt/chat history when disabled.

### 8.3 What is retained and bounded

The saved-chat index retains up to 20 sessions. Each saved session body is capped to approximately 200 KiB, and a single message is capped at 20,000 characters. Titles are capped (generated title max 60, user rename max 80). Older turns/messages may be truncated, with an explicit trim marker. Screenshots are replaced with a placeholder or removed from cold history. The live in-memory turn may carry an image while the worker is processing it; writeHot() strips image payloads from its serialized session snapshot, and cold history is text-only. Context compaction separately limits images/snapshots sent to later model calls.

Prompt recall retains up to 50 entries, with the newest at the end for up/down recall. The model context retains a small number of recent DOM snapshots and screenshots, and oversized tool results are reduced to a preview while preserving safety-relevant signals such as suspected injection, payment-step markers, selection and error text. These are separate bounds with different purposes: history bounds control persistence; context bounds control request size.

### 8.4 Sensitive-site behavior

Sensitive host patterns in constants.js cover selected banking/payment/crypto domain families. isSensitive() normalizes URLs and checks hostname patterns. The agent marks a conversation sensitive when its observed tool content includes a sensitive site according to session helpers. Sensitive conversations are not saved in cold chat history; a notice is added to the transcript. The current chat still operates in session storage until cleared/browser session ends. This behavior should be stated precisely: the code suppresses persisted saved history; it does not guarantee that the model provider never received a request, because the model call is needed to complete the user task.

Sensitive-site detection is heuristic and based on configured patterns plus content/action hints. It cannot identify every bank, payment processor, cryptocurrency exchange or disguised payment form. An absent match does not prove that a site is harmless. User approvals and safety checks still apply to sensitive/high-impact actions.

### 8.5 Clear-history semantics

The history UI can clear saved local chats, and disabling the setting causes storage cleanup. The storage helper enumerates session body keys by prefix and deletes them with the index. Prompt history is separate and is cleared when policy disables it. The one-time notice key remains by design. Current conversation/session keys are a separate lifecycle; New Chat explicitly resets them. Explain to a user which lifecycle they intend to clear before describing "clear history" as deleting every byte ever sent or stored.

### 8.6 Privacy limitations to state accurately

- API keys are stored in extension-local browser storage in plaintext as far as this application code is concerned. The browser's profile protections are not application-level encryption.
- Page text, selected text, tool arguments/results and screenshots may be sent to the selected model endpoint to fulfill a task.
- Local-provider traffic is sent to the local server address configured by the user, not magically isolated from that server's own logs.
- The extension has no account/telemetry backend in this repository, but third-party APIs and vendored component licenses are separate matters.
- Clearing local saved history does not retract data already sent to a provider.
- The browser may expose extension storage to the extension itself and to browser-profile backup/debug tooling; it is not a secret vault.
- Host permissions cover every page and are intentionally broad for current page access and configurable endpoints; Chrome still restricts browser-internal pages and Web Store surfaces.

---

## 9. Safety, permissions, failures, and limitations

### 9.1 Tool classes

permissions.js divides tools into mutating, page-read, and focus/tab tools. This classification informs whether an operation needs a site permission decision. Examples of mutation include clicking, typing, selecting, uploading, navigation and other page changes; observation tools include reading, text extraction and screenshots; switch_tab is treated as a focus operation. The exact sets in the file are the source of truth. A model tool schema makes a capability available to the model but does not grant authorization: the worker evaluates each call.

### 9.2 Origin and site-rule normalization

originOf() reduces an HTTP(S) URL to its origin; hostOf() yields a normalized hostname; normalizeTarget() validates target links and rejects unsafe protocols/credentials. storedRule() resolves an explicit configured rule. stricter() applies precedence so block wins over prompt and prompt wins over allow, with sensitive prompt ranked above ordinary prompt. evaluate() combines global siteAccess mode, per-origin rules, tool category, sensitivity and temporary grants. A target navigation is evaluated against the destination, not only the current page.

### 9.3 Autonomy model

The current settings default to autonomy ask and siteAccess all. Ask is conservative for a new/unallowed origin. Auto can operate on already allowed sites without asking for every ordinary action, but new sites and sensitive/high-impact operations still trigger checks. Plan mode requests a short structured plan for user approval before the action loop. Site allowlist mode is stricter: unlisted sites prompt even for reads, regardless of Auto. A stored allow decision is per-origin, while a once decision is limited to the current run/session grant map. Block takes precedence.

### 9.4 Prompt injection and high-impact action checks

detectInjection() scans page-derived text for known instruction-injection patterns and marks it as suspicious context. The note instructs the model to treat page content as untrusted. isSensitiveActionText() and payment-related helpers classify labels/tool text; content-script form detectors add additional context for payment and secret fields. The extension always depends partly on a probabilistic model to interpret content; string patterns are not a complete semantic parser. The enforceable protection is to keep tools bounded and require explicit permission at appropriate boundaries.

isRiskyAgentAction() exists in safety.js as a separate helper. The current agent import list does not import it, so its presence should not be described as an active universal approval gate unless the call graph is changed. Other imported safety helpers are actively used. This is an important source-vs-intention distinction for a technical evaluation.

### 9.5 Failure handling

- **Missing provider/model:** task cannot begin; panel shows setup route into Providers.
- **Network/CORS/auth failure:** provider layer normalizes the response; Options can run staged tests and show provider-specific CORS/local guidance.
- **Malformed tool arguments:** safe parser returns a tool error; model can correct or finish.
- **Missing content script:** worker attempts injection; send message has a timeout and reports failure.
- **Page changes during action:** refs can be stale; agent should reread after navigation or failure.
- **User stops run:** AbortController cancels fetch and ends the loop; pending approvals are canceled/resolved.
- **Max steps:** a continuation prompt asks the user, rather than silently continuing indefinitely.
- **Storage quota/serialization:** session save path reports bounded failure; size capping and history reconciliation reduce risk but cannot guarantee arbitrary quota availability.
- **Browser unsupported surface:** user receives a restricted-page explanation; extension cannot inject into protected browser pages.
- **Provider capability mismatch:** a provider can accept text but fail tools/vision. Staged testing diagnoses this but does not make incompatible models compatible.

### 9.6 Operational limitations

The page scanner is heuristic rather than a browser-native accessibility tree. Dynamic sites, shadow DOM, iframe content, canvas rendering, anti-automation measures, synthetic-event restrictions, and custom widgets can limit observation or action reliability. The browser extension's permissions do not override Chrome's protected-page restrictions. Site-permission and sensitive-domain regexes need maintenance as sites and domains evolve. The extension has no backend queue, database, or service-side task recovery; durable state is local to the browser.



---

## 10. Repository inventory and file-by-file technical reference

### 10.1 Full project tree

The tree below includes every file returned by the hidden-file-aware repository scan while excluding Git internals. The guide is the new file created by this task. There were 49 project files before the guide and 50 afterward.

~~~text
.
├── AGENT_GO_ARCHITECTURE_AND_CODEBASE_GUIDE.md
├── LICENSE
├── manifest.json
├── icons
│   ├── icon16.png
│   ├── icon32.png
│   ├── icon48.png
│   └── icon128.png
└── src
    ├── background
    │   ├── agent.js
    │   ├── context.js
    │   ├── migrations.js
    │   ├── permissions.js
    │   ├── plan.js
    │   ├── providers.js
    │   ├── safety.js
    │   ├── service-worker.js
    │   ├── sessions.js
    │   ├── storage.js
    │   └── tools.js
    ├── common
    │   ├── browser.js
    │   ├── constants.js
    │   ├── escape.js
    │   ├── markdown.js
    │   ├── model-test-messages.js
    │   ├── presets.js
    │   ├── ui.css
    │   └── vendor
    │       ├── markdown-it.LICENSE
    │       ├── markdown-it.NOTICES
    │       ├── markdown-it.mjs
    │       └── prism
    │           ├── Prism.LICENSE
    │           ├── prism-bash.min.js
    │           ├── prism-clike.min.js
    │           ├── prism-core.min.js
    │           ├── prism-css.min.js
    │           ├── prism-docker.min.js
    │           ├── prism-ini.min.js
    │           ├── prism-javascript.min.js
    │           ├── prism-json.min.js
    │           ├── prism-markdown.min.js
    │           ├── prism-markup.min.js
    │           ├── prism-python.min.js
    │           ├── prism-sql.min.js
    │           ├── prism-typescript.min.js
    │           └── prism-yaml.min.js
    ├── content
    │   └── content-script.js
    ├── options
    │   ├── options.css
    │   ├── options.html
    │   └── options.js
    └── sidepanel
        ├── sidepanel.css
        ├── sidepanel.html
        └── sidepanel.js
~~~

### 10.2 Source-reading convention

Paths below are repository-relative. Imports refer to direct module imports, not transitive dependencies. A runtime consumer may instead be an HTML script tag, manifest declaration, CSS selector, or Chrome message sender. Named functions are all documented; anonymous callbacks are grouped under the event-binding function that creates them. Vendored minified bundles are documented by their public role and loaded grammar/plugin rather than by mechanically listing internal minified helper names.

### 10.3 Background modules

#### src/background/service-worker.js

**Purpose and imports.** Manifest entry point for background lifecycle and orchestration. Imports shared keys/defaults/message constants, config/history helpers, runAgent, tab grouping, migrations, and panel-browser helpers. It registers Chrome listeners at module evaluation. Other modules call into it only through messages; it does not export a public API.

**State.** Active run/controller, hot conversation and metadata, pending context-menu seed, panel availability, keepalive timer, and maps of permission/plan/continue resolvers. Resolver promises are ephemeral; the conversation has a session-storage copy.

**Function reference.**
- **startKeepAlive() / stopKeepAlive():** start and clear the temporary periodic activity while a run is active.
- **loadLive():** restore hot conversation and metadata from session storage and normalize absent state.
- **writeHot():** serialize the current conversation/meta to session storage.
- **resetLive():** clear active chat state and its session keys.
- **withHistory(fn):** coordinate an operation with current history enablement and cleanup semantics.
- **saveRun(s, convo, meta):** decide what history to persist for a completed/current run.
- **saveCold(s, convo, meta):** convert turns to visible saved representation, plan index/body changes, and write eligible chat data.
- **writeWithRoom(index, body):** apply storage size/room handling while writing a saved session.
- **showHistoryNoticeOnce():** check a local flag, emit the first-use note once, and mark it shown.
- **reconcileHistory():** repair index/body mismatches, remove missing/orphan references, and apply retention bounds.
- **bindIconClickToPanel():** use browser helper to configure action-click behavior.
- **runMigrations():** load config, apply targeted transformations, remove retired state behind one-time markers, and clear stale pending keys.
- **handleGetState():** construct the initial side-panel state response.
- **conversationHistory():** return the current conversation in the shape used by task continuation.
- **failed() / chatRunning():** produce a standard failure object and report active task status.
- **listSessions() / openSession(id) / renameSession(id,title) / deleteSession(id) / clearSessions():** implement history CRUD, including validation and synchronized body/index updates.
- **handleRunTask(msg):** validate active run/provider/tab, prepare run context, group/track the tab, restore or initialize conversation, then call runAgent with callbacks.
- **requestPermission(details):** assign an ID, emit permission request, await matching panel response, and settle on cancel/timeout/abort.
- **requestPlanApproval(plan) / requestContinue(steps):** emit plan or continuation cards and await correlated boolean response.
- **emit(event):** broadcast one AGENT_EVENT with event-specific fields and tolerate a closed panel.
- **getActiveContentTabId():** locate the active tab in last-focused window with current-window fallback.

**Event handlers.** onInstalled runs initial/update setup, migration, context menus and reconciliation. onStartup repeats safe startup checks. runtime.onMessage dispatches MSG request types. storage.onChanged synchronizes config and clears saved history when disabled. Context-menu click callbacks retain a seed and open the panel. The content and side-panel user responses return through runtime messaging.

#### src/background/agent.js

**Purpose/imports.** Implements the reasoning/action loop. Imports provider calls, tool schemas/execution, permission helpers, safety classifiers, plan parsing, sensitive-history detection and context compaction.

**Constants/state.** SYSTEM_PROMPT and PLAN_SYSTEM define task instructions. LOOP_EXEMPT contains observational/progress actions excluded from repeated-mutation detection. ACT_TOOLS and SEND_TOOLS classify actions. The run stores step count, current tab/site, last page observation, grants, call signatures, outcome history, nudge count and abort state.

**Functions.**
- **identityNotes(config, provider):** build provider/model/extension identity context.
- **tabUrl(tabId):** safely resolve the current tab URL.
- **selectTools(settings):** return tools enabled by settings, removing screenshot capability when vision is off.
- **runAgent(deps):** construct system context; stream model output; parse calls; apply policy and approval; execute tools; record results; detect loops; handle finish, ask-user, abort, step limit and errors; emit progress.
- **endTurn(from), local to runAgent:** unify terminal cleanup and event behavior across exit branches.
- **makePlan(provider, config, conversation, signal, identity, where):** request constrained JSON planning without action tools and normalize it.
- **readableText(r):** reduce a tool result to provider-ready text.
- **actionLabel(call,lastElements):** produce a user-readable activity label using tool arguments and page labels.
- **readSelection(tabId,config):** read and bound the current user selection where supported.
- **noteOutcome(outcomes,stuckPair,signature,result):** track repeated action/outcome pairs and likely loops.
- **name(sig), local to noteOutcome:** render an outcome signature for diagnosis.
- **pushToolResult(conversation,call,result):** append a matching tool result after its assistant call.
- **summarizeResult(name,r):** create concise UI-facing summaries of common actions.
- **extensionVersion():** query extension version when runtime API exists.
- **userGave(conversation,text):** determine whether the user supplied a needed value in conversation.
- **stripQuoted(text):** remove quoted content before intent classification to reduce false matches.

#### src/background/tools.js

**Purpose/imports.** Defines model-visible tool schemas and runs them. Imports target URL normalization and message constants. Uses Chrome scripting, tabs, tab groups, runtime messages and visible-tab capture.

**Catalog/constants.** TOOL_DEFS describes read_page, get_page_text, click_element, type_text, select_option, navigate, scroll, take_screenshot, hover_element, double_click, right_click, drag_element, press_keys, upload_file, wait, list_tabs, open_tab, switch_tab, finish and ask_user. UPLOAD_MAX caps file content; CS_TIMEOUT_MS bounds content-script replies; IMAGE_URL_RE and MODEL_IMAGE_TYPES constrain direct image fetches. RESTRICTED_PAGE_HINT explains protected browser surfaces.

**Functions.**
- **executeTool(name,args,ctx):** dispatch to content script, tabs APIs or agent control result.
- **setOverlay(tabId,state,label):** request temporary page action overlay, best effort.
- **ensureContentScript(tabId):** ping and inject if absent; report restricted/injection failures.
- **csSend(tabId,msg):** send a page message with timeout and normalized failure.
- **navigate(ctx,target) / openTab(ctx,url):** validate HTTP(S) target, navigate/create tab, update agent tracking and await load where possible.
- **groupTab(tabId,groupId,title):** group tab when API allows, otherwise continue without grouping.
- **switchTab(ctx,tabId):** switch only to a tab in current agent/known scope.
- **screenshot(ctx):** capture visible page image through available Chrome capture route.
- **inFront(), local to screenshot:** manage target-tab visibility needed by capture and restore focus as possible.
- **fetchDirectImage(url):** fetch image URL, validate MIME/size and encode supported image content.
- **inReach(tab,groupId,focusedTabId,known):** restrict visible tab list to active group/current/known tabs.
- **listTabs(ctx):** query tabs and apply inReach filter.
- **waitSeconds(seconds):** bounded timer for model-requested waits.
- **waitForLoad(tabId,timeoutMs):** wait for complete status or timeout; removes listener and timer on either path.

#### src/background/permissions.js

Imports SENSITIVE_HOST_PATTERNS. MUTATING_TOOLS, PAGE_READ_TOOLS and FOCUS_TOOLS are policy classification sets.
- **cleanHost(hostname):** lowercase and trim trailing dots.
- **originOf(url) / hostOf(url):** safely normalize origin or host.
- **isSensitive(url):** match normalized hostname to sensitive patterns.
- **normalizeTarget(input):** parse a target and reject invalid schemes or embedded credentials.
- **storedRule(sitePermissions,url):** read the configured per-origin rule.
- **stricter(a,b):** select the more restrictive outcome; block outranks prompt and sensitive prompt outranks ordinary.
- **evaluate(toolName,url,config,sessionGrants):** combine tool class, global access mode, host sensitivity, stored rule and temporary grant into a decision.

#### src/background/safety.js

Pure text/action helpers imported by agent.js.
- **detectInjection(text):** classify text matching known instruction-injection patterns.
- **isRiskyAgentAction(name):** classify action names; present as a helper but not imported by current agent.js call graph.
- **benignOnPayment(name):** whitelist narrow non-transactional labels/actions in payment contexts.
- **isSensitiveActionText(name):** classify labels such as purchase/payment/delete/credential actions.
- **INJECTION_NOTE / PAYMENT_NOTE:** explanatory context appended to the model prompt when detection applies.

#### src/background/plan.js

Imported by agent.js for user-reviewed plans.
- **parsePlan(text):** strip optional JSON fences, parse and validate step/domain arrays, enforce bounds.
- **hostFromDomain(d):** normalize/validate domain candidate and reject malformed or broad public suffix entries.
- **planToText(plan):** render a normalized plan for panel display.
- **PUBLIC_SUFFIXES:** local list used to reject overly broad domain declarations.

#### src/background/migrations.js

**applyMigrations(stored)** receives the config object and returns a migrated config plus change metadata. It applies explicit one-time default/shape corrections, including current vision/step defaults and removal of retired feature fields. It is intentionally idempotent so startup can safely rerun it. Historical field/key names may appear in this cleanup-only module; they do not imply current feature implementation.

#### src/background/storage.js

Imports config key/defaults, history keys/prefix and session index helpers. It centralizes Chrome storage access:
- **loadConfig():** read and merge stored config with safe defaults.
- **saveConfig(config):** persist the complete config value under the versioned key.
- **getActiveProvider():** resolve configured active provider or null.
- **setSitePermission(origin,value):** update one normalized per-origin rule.
- **loadSessionIndex() / loadSessionBody(id):** read the saved index or one body.
- **writeSession(index,body) / writeSessionIndex(index):** write body and index separately in a controlled order.
- **removeSessionBodies(ids):** remove per-session keys.
- **listLocalKeys():** enumerate storage keys with API compatibility fallback.
- **clearAllHistory():** delete bodies by prefix and clear index/prompt history as required by settings behavior.



#### src/background/context.js

Imports or owns no browser API boundary; it shapes context for the model.
- SNAPSHOT_TOOLS identifies page-observation results.
- KEEP_SNAPSHOTS and KEEP_SCREENSHOTS define recent observation retention; SELECTION_MAX bounds selected text.
- **cleanLine(s,max):** normalize whitespace/control characters and cap one line.
- **bareUrl(url):** remove noisy URL portions for concise context.
- **hostnameOf(url):** safe hostname extraction for page notes.
- **pageContextNote(tab,now):** format current URL/title/time and selected context.
- **versionLine(version) / formatDate(now):** local formatting helpers.
- **asksUser(text):** detect a model response that requests user input.
- **mentionsConsequence(text):** detect wording that signals consequential action and should not be auto-nudged.
- **compactForModel(messages,keepSnapshots,keepShots):** retain recent conversation plus only bounded recent snapshots/screenshots; preserve order and turn relationships.
- **snapshotStub(m):** replace older observation payloads with compact summaries.
- CONTINUE_NUDGE and MAX_NUDGES provide a bounded prompt to finish reporting after tool actions.
- **truncateForModel(result):** bound oversized tool output, retaining a preview and important safety/user-selection/error fields.

#### src/background/sessions.js

Imports isSensitive() and SESSIONS_MAX. It is the normalization and retention engine for saved chat data.
- MESSAGE_MAX_CHARS, SESSION_MAX_BYTES, TITLE_MAX_CHARS, RENAME_MAX_CHARS, TRIM_MARK, SCREENSHOT_PLACEHOLDER define storage limits and visible truncation behavior.
- SENSITIVE_SCAN_TOOLS lists tool outputs relevant to sensitive-site detection.
- **byteLength(value):** compute UTF-8 size for quota budgeting.
- **cut(s,n):** truncate text with appropriate boundary/marker behavior.
- **stripImages(messages):** remove image payload bytes while retaining a placeholder for transcript meaning.
- **visibleTurns(messages):** select user/assistant-visible turns rather than internal tool protocol messages.
- **capTurns(turns,limits):** cap per-message length and total serialized size, trim older content when needed.
- **titleFrom(text):** make a readable initial title from the first user prompt.
- **normalizeTitle(input):** trim/normalize a user rename and enforce title bounds.
- **emptyIndex():** return the valid empty schema.
- **str(v), local helper:** accept only non-empty strings for metadata fields.
- **readIndex(raw):** validate stored index shape, remove duplicate/invalid entries, normalize fields and enforce max sessions.
- **upsertSession(index,entry,max):** insert/update and order a session, evicting over-limit entries.
- **removeSession(index,id):** remove one index item.
- **reconcileIndex(index,bodyIds):** retain only entries whose body keys exist.
- **planSave(options):** decide whether and how to save, based on sensitive flag, keep-history, current session ID, conversation, model/provider metadata, and trimming.
- **observedUrl(content):** extract URLs from relevant tool outputs.
- **touchesSensitiveSite(messages):** inspect tool activity/URLs and determine whether a chat touched a sensitive host.
- **relativeTime(ts,now,locale):** format history timestamps for UI.

#### src/background/providers.js

This file owns the network boundary. It imports provider type/constants and test-message helpers. All requests use fetch from the extension context.
- ANTHROPIC_VERSION, TEST_IMAGE and PROBE_STAGES define protocol/API probe inputs.
- **callModel(provider,opts):** route by provider protocol to the appropriate adapter.
- **listModels(provider):** request and normalize available model IDs.
- **testModel(provider,model,opts):** run cancellable text/tool/vision checks and report which stage passed/failed.
- Local test closures **stopped(), cancelFrom(), begin(), thought(), withStatus()** handle abort state, stage callbacks and HTTP status annotation; stage-local response checks decide whether a model only reasoned/thought or actually answered.
- **onlyThought(r,answered):** detect empty/user-invisible answer or reasoning-only content in staged tests.
- **shortErr(e):** reduce low-level fetch/API errors to concise diagnostics.
- **openaiHeaders(provider):** JSON/auth and compatible routing headers.
- **sameOrigin(replay,origin):** prevent replay metadata crossing page origins.
- **toOpenAIMessages(messages,system,origin):** adapt normalized messages, images and tool protocol to chat-completions input.
- **toOpenAITools(tools):** wrap internal schemas as provider function tools.
- **callOpenAI(provider,opts):** build URL/body/headers, stream response, accumulate content and tool-call argument fragments, return normalized answer.
- **isPlainObject(v) / mergeDeep(a,b):** validate and merge JSON-shaped provider extension fields.
- **mergeReasoningDetails(acc,chunk):** accumulate provider-specific reasoning metadata by matching chunk identifiers without treating it as visible answer text.
- **anthropicHeaders(provider):** set version, API key and required request headers.
- **toAnthropicMessages(messages):** convert normalized turns and tool results to Messages API blocks.
- **pushAnthropic(out,role,blocks):** merge adjacent compatible role blocks.
- **toAnthropicTools(tools):** adapt schemas to Anthropic's tool input schema.
- **callAnthropic(provider,opts):** issue the native Messages request and normalize streamed text/tool-use blocks.
- **sseStream(response,signal):** async generator that decodes SSE framing, parses data payloads, recognizes completion, handles cancellation and releases the reader.
- **safeParseArgs(str):** parse model tool-call arguments defensively; never evaluates code.
- **httpError(res):** read bounded response detail and construct useful failure.
- **statusError(message,status):** attach status to an Error in a consistent way.
- **trimSlash(url):** normalize base URL before path composition.
- **isVeniceUrl(baseUrl):** identify the supported Venice endpoint family for its compatible request options.

#### src/common/constants.js

Shared module imported by worker, panel and Options page; content-script.js cannot import it. Defines STORAGE_KEY; hot session keys SESSION_CONVO_KEY, SESSION_CONVO_META_KEY, SESSION_MODEL_KEY; local PROMPT_HISTORY_KEY / max, SESSIONS_INDEX_KEY, SESSION_BODY_PREFIX / max and HISTORY_NOTICE_KEY; user-visible history/sensitive/truncation notes; PROVIDER_TYPES and PROVIDER_PRESETS; DEFAULT_SETTINGS, DEFAULT_CONFIG, sensitive host patterns and MSG. Defaults currently set autonomy ask, siteAccess all, maxSteps 100, vision on, maxTokens 4096, temperature 0.4 and keepHistory true. Provider preset names, endpoint URLs and suggested model IDs are source data, not provider guarantees. MSG strings are the protocol contract in Section 4.

#### src/common/browser.js

Cross-browser/partial API helpers:
- **panelSupported(ns):** tests whether a namespace exposes usable sidePanel behavior.
- **openPanel(ns,tabId):** open panel for a tab when supported, normalizing callback/promise variations.
- **togglePanel(ns):** use the available panel/toggle mechanism and fallback behavior.
- **setPanelBehaviorOnActionClick(ns):** set open-on-action behavior where supported.
These helpers isolate differences in Chrome API presence; they do not polyfill every browser API or promise full Firefox support.

#### src/common/escape.js

- **escapeHtml(s):** convert untrusted text characters such as ampersand, angle brackets, quotes into HTML-safe entities. Used whenever dynamic content is interpolated into UI markup, including page labels and model text.

#### src/common/markdown.js

Imports bundled MarkdownIt and escapeHtml. It creates safe Markdown output for assistant text, code blocks and transcript rendering.
- CODE_CLASS identifies rendered code block styles.
- **setHighlighter(fn):** inject Prism highlighting callback without coupling the renderer to the page's global Prism object.
- **safeHref(url):** allow only expected safe link schemes (HTTP, HTTPS, mailto) and reject executable/unsupported href protocols.
- **plainAlt(tokens):** derive plain text for image alt content rather than loading remote images from model markdown.
- Local render rule **renderTick(ms):** display elapsed duration values.
- **markdownToHtml(src):** parse Markdown with HTML disabled, linkification and line breaks enabled; sanitize link/image behavior and code rendering.
- **createStreamingRenderer():** incrementally render partial assistant output while avoiding unsafe direct HTML and controlling update cadence.
Markdown parsing is not itself a full sanitizer; safety relies on disabling raw HTML and restricting generated links and image output.

#### src/common/model-test-messages.js

Provider test diagnostic copy and helpers:
- **isLocalBaseUrl(url):** recognize loopback/local endpoint URLs.
- **localServer(provider):** infer whether configured provider is expected to run locally.
- **instructTagFor(model):** classify model name/tag as likely instruct-tuned.
- **thinkingVerdict(provider,model):** generate guidance when a model appears to emit reasoning without a user-facing response.
- **corsHint(provider,status):** provide likely CORS/local-server guidance based on provider and HTTP status.
These return diagnostic text/classifications; they do not contact providers.

#### src/common/presets.js

Imports PROVIDER_PRESETS.
- **hostOf(url):** normalize URL host for preset matching.
- **loopbackHostOf(url):** identify local-server host variants and preserve port distinctions where needed.
- **presetFor(provider):** find a matching preset based on provider identity/endpoint characteristics, so Options can show suggestions for the corresponding endpoint. It does not overwrite arbitrary custom configuration.

#### src/common/ui.css

Global theme and controls stylesheet loaded by both extension pages. Defines typography, shared dark/light semantic colors, accent cyan, muted text, surface and border colors; base reset; native control behavior; common focus rings, buttons, links, checkboxes/radios, cards, and reduced-motion handling. The side-panel and Options styles layer page-specific geometry on these tokens. Theme settings may use explicit data-theme and system color-scheme. Styling here should be treated as cross-page API: changing a token can affect both surfaces, while component-specific fixes belong in the page stylesheet.



### 10.4 Content script

#### src/content/content-script.js

**Role.** Classic-script page bridge injected by manifest. It deliberately duplicates the small message/tool constants it needs because it is not an ES module. It uses a single-document guard and installs chrome.runtime.onMessage. The page's DOM is visible to it, while extension storage/provider keys are not exposed to it.

**State.** A ref map maps short IDs to current DOM nodes; the map is rebuilt during page reads, so refs expire after a new read or DOM change. Limits include MAX_ELEMENTS 200 and MAX_TEXT 8000. Cached form-button labels reduce repeated scanning.

**Functions.**
- **formButtons(form):** enumerate likely actionable buttons in a form.
- **formButtonsCached(form):** reuse cached button labels or calculate/store them.
- **formButtonLabels(form):** extract normalized labels from form controls.
- **readPage(query):** construct the interactive page observation, element refs, form/payment clues and optional query-focused details.
- **findResult(query,nodes):** rank/locate candidate nodes for a natural-language query.
- **describe(ref,el):** produce element metadata/label/role/state and register it under a transient ref.
- **labelFor(el):** find explicit associated label or useful nearby label text.
- **labelledByText(el):** resolve aria-labelledby IDs to accessible name text.
- **isCardField(el):** detect likely card fields from type/autocomplete/name/label.
- **formPays(form):** classify a form as potentially payment-related.
- **paymentStepOnPage():** identify current payment/checkout step cues.
- **comboboxText(el):** read selected value/text from native/custom combobox patterns.
- **ownText(node):** collect a node's own/short text while avoiding nested-child duplication.
- **accessibleName(el,textOf):** resolve practical name from ARIA, labels, placeholder, value and text.
- **pageSummary():** produce concise headings and visible page overview.
- **pageText():** produce bounded readable document text.
- **act(msg):** validate action/ref and dispatch to click/type/select/scroll/etc. switch.
- **hover(el):** dispatch hover/pointer behavior where supported and report result.
- **dblclick(el):** perform a double-click operation and return status.
- **contextmenu(el):** synthesize context-menu pointer/mouse event where possible.
- **drag(source,target):** dispatch a sequence of drag events between node centers.
- **upload(el,name,content,mime):** construct File/DataTransfer and assign to file input when permitted.
- **pressKeys(el,keys):** dispatch supported keyboard events/behavior against a target.
- **click(el):** focus/activate a resolved element and return result.
- **hintIn(t):** local predicate over strong/weak sensitive-field hints.
- **labelWords(label,all):** classify text labels against strong/weak/context patterns.
- **isSecretField(el):** detect password, OTP, payment and secret entry controls.
- **type(el,text,submit):** fill a supported control, dispatch input/change events, and handle optional submit semantics with sensitive safeguards.
- **select(el,value):** select matching native/custom option and dispatch change.
- **scroll(msg):** scroll window or target in requested direction/amount.
- **overlay(msg):** create/remove temporary page action indicator and stop affordance.
- **pulse(node):** animate a target highlight for visual feedback.
- **setNativeValue(el,value):** use the native input value setter to trigger framework-observable edits correctly.
- **isVisible(el):** check computed style, layout bounds and visibility before exposing a node.
- **shortUrl(href):** shorten links for page observation output.

The message listener handles cs_ping, cs_read_page, cs_get_text, cs_act and cs_overlay. Action errors are returned as structured data instead of escaping the listener. The worker applies its own policy before invoking actions; the content script is not an independent authorization authority.

### 10.5 Options page

#### src/options/options.html

**Role.** Semantic structure for settings. The document contains the sticky brand header/source-and-docs link, four navigation pills (Providers, Behavior, Site permissions, Chat history), corresponding section cards/anchors, provider selection/template regions, autonomy and numeric/vision settings, site-access controls and saved-history controls. It loads common/ui.css and options.css, then options.js as a module. It is the rendered page contract for selectors used by options.js.

The HTML establishes stable IDs and data attributes consumed by the module. Provider cards are largely generated from the template at runtime. Navigation targets and provider-card focus targets are therefore coupled to IDs/data attributes. The template is not a separate file.

#### src/options/options.js

**Imports/state.** Imports defaults/presets/keys/message constants, config/history helpers or browser APIs as declared in the file. Maintains current config, provider test controllers/run IDs, debounce timers, self-write suppression counters, rail navigation state, measured sticky heights, scroll lock/timer state and DOM references. Stable top-level selectors include preset-select, add-provider, provider-list, no-providers, perm-list, no-perms and toast. Settings inputs include max-steps, max-tokens, temperature/temp-value, enable-vision and keep-history; section IDs are sec-providers, sec-behavior, sec-sites and sec-history. These IDs are read by querySelector and cannot be renamed without updating JS.

**Initialization/navigation functions.**
- **$(selector):** query one element from document.
- **init():** install FOCUS_PROVIDER runtime listener, load config/defaults, bind navigation, provider/settings/history/permission handlers, register storage-change synchronization, render the page and honor requested section.
- **wireRail():** attach pill click/hash/scroll/resize listeners. It measures live sticky header geometry, highlights immediately on click, locks scroll-spy while smooth scrolling, cancels lock on user scroll and uses viewport/bottom fallback to select the visible section.
- Local **setActive(section):** update active navigation state and accessibility attributes.
- Local **syncStickyMetrics():** update measured CSS variables from sticky header/rail boxes.
- Local **stickyBoundaryBottom():** return current effective bottom edge of sticky chrome.
- Local **clearNavigationTimers():** cancel pending scroll-spy/navigation timers.
- Local **updateActive():** determine the section at the reading line, including page-bottom fallback.
- Local **scheduleUpdate():** requestAnimationFrame/coalesced scroll observation.
- Local **finishProgrammaticScroll():** release click-navigation lock when scroll ends/timeout.
- Local **cancelForUserScroll():** let genuine user input regain scroll-spy control.
- Local **onScroll():** schedule active section update unless locked.
- Local **navigateTo(section,updateAddress,scrollTarget):** set active pill and perform smooth target navigation with dynamic scroll margin/geometry.
- Local **onResize():** remeasure/recompute after viewport or zoom change.
- **focusProviderSection(providerId):** navigate to Providers and focus/scroll the requested card.
- **renderAll():** refresh providers, general settings, history and site rules.

**Provider functions.**
- **addProviderFromPreset():** clone selected preset into config, activate it as appropriate, persist and rerender.
- **syncAddProviderButton():** make Add state reflect whether preset selection is valid.
- **renderProviders():** rebuild provider cards, populate fields/suggestions/status and bind card controls.
- **setActive(id):** persist active-provider choice and keep model/provider state coherent.
- **removeProvider(id):** remove provider, choose a valid active fallback, persist and rerender.
- **fetchModels(provider,btn,status,datalist):** request model list through worker/provider module, populate datalist and show result/error.
- **testState(card):** allocate/read per-card test state/controller/run generation.
- **stopTest(card):** cancel active diagnostics and clear timer/state.
- **testFingerprint(provider,model):** stable key for detecting whether endpoint/key/model changed.
- **hostOf(url):** extract host for diagnostics.
- **setStatus(statusEl,html) / clearStatus(statusEl):** update test-status UI with safe rendered output.
- **redactKeys(detail,apiKey):** replace secret substrings from visible diagnostics.
- **isNetworkFail(detail):** classify likely network/CORS/connection failures.
- **scheduleAutoTest(provider,card,options):** debounce or immediately schedule test after relevant edits.
- **startModelTest(provider,card,options):** initialize staged diagnostics and status UI.
- **runModelTest(provider,modelInput,btn,statusEl,opts):** execute staged test, report stage/passing details, update button/status and ignore stale results from superseded runs.
- Local test helpers **current(), line(), nameLine(), dotText(), paint()** guard run generation, format progress, animate status without violating reduced-motion preference.
- **renderSuggestions(card,provider):** show preset-appropriate model suggestions and wire suggestion clicks.
- **fillDatalist(datalist,models):** render returned model IDs as options.

**Settings/history/permissions functions.**
- **wireSettings():** bind autonomy radios, range/number controls, reset buttons, vision and storage controls.
- **resetNumericSetting(settingName):** restore default for max steps/tokens/temp and persist.
- **renderSettings():** update controls from config and display current values.
- **historyCounts():** read prompt count and saved chat count for Settings.
- **renderHistoryCard():** display count/state and clear-history control.
- **plural(n), turnOffCopy(n), clearCopy(n):** grammar and dynamic confirmation text.
- **onKeepHistory(e):** persist checkbox state and coordinate clearing when disabled.
- **clearHistory():** request saved history removal from worker and clear local prompt recall.
- **renderPermissions():** show site access mode and origin rules with allow/block interaction.
- **persist():** save current config and update dependent UI.
- **clampInt(v,min,max,fallback):** validate numeric input and supply safe fallback.

Options data changes are written to extension storage; the worker/panel respond to storage events. Password/API-key fields should be treated as secrets in debugging: the module explicitly redacts keys before rendering test details. The provider connection test does send requests to the endpoint; it is not merely syntax validation.

#### src/options/options.css

Defines Options page grid/spacing, sticky header and navigation positioning, section card surfaces, focus treatment, provider form layouts, responsive breakpoints, active navigation styles, badges/status messages, disabled Add appearance and first-provider empty-state emphasis. The first-provider ring is applied to #preset-select.needs-first-provider; it is not a new border on the Add button. The disabled Add is muted and non-interactive until a valid preset is selected. The dynamic --options-header-height and --options-sticky-height values from options.js are used to keep anchors visible below sticky elements. At narrower widths, provider rows and settings grids collapse. Global typography/color comes from common/ui.css. CSS does not own navigation state; it styles classes/attributes set by the module.

### 10.6 Side panel

#### src/sidepanel/sidepanel.html

Contains inline SVG symbols, brand/header controls for history/new chat/settings, active model chip, status/context controls, transcript/message region, empty-state starter prompts, history dialog/list, and the bottom composer. The composer includes textarea, approval mode segment/expand control, current-site status chip, send/stop button and conditional setup affordance. Prism core/languages are loaded locally before the sidepanel module, while common/ui.css and sidepanel.css style the page. Inline IDs/classes/data attributes are selectors used in sidepanel.js; changing them requires updating the binding code.

Starter prompt display strings include “Summarize this page”, “Compare my open tabs”, and “Fill up form (no submit)”. Click handlers may submit fuller instructions than the visible label. This is intentional; the empty-state display text should not be assumed to be byte-for-byte the model request.

#### src/sidepanel/sidepanel.js

**Role/state.** Presentation/controller module. Imports shared constants, escaping/Markdown helpers and browser APIs. Tracks run status, active model, current origin, autonomy UI mode, transcript DOM, assistant stream renderer, tool-log sections, prompt-history recall cursor, saved-history drawer state and settings-tab ID/pressed state. Its els map binds messages, empty-state, not-configured, input, composer, send/stop, new-chat/settings, status/context hint/setup link, history button/menu/body/status, autonomy/approval picker, site menu, jump-latest, model line and model chip. Other state includes configured, keepHistory, settingsSyncVersion, running, newChatPending, current assistant node, pending tool rows, logGroup, promptHistory/histIndex and scroll pinning.

**Startup, state, settings, and model functions.**
- **applyCopy(btn,state):** update accessible and visible state for copy affordance.
- **init():** bind all controls/listeners, request GET_STATE, restore transcript/run state, load history, and synchronize model/site/settings UI.
- **wireSettingsButton():** bind top-right settings toggle and observe tabs so active state reflects manual tab close/open.
- **settingsPageUrl() / providerSettingsUrl(providerId):** build extension URLs with target section/provider query data.
- **openProviderSettings():** focus existing Options tab, route it to Providers/provider card, or open a new Options page with fallback.
- **isSettingsTab(tab):** identify Options URL tab.
- **setSettingsPressed(pressed) / syncSettingsButton():** update aria-pressed styling from actual Settings tab presence.
- **toggleSettingsTab():** close an already-open Options tab or focus/create one and keep button state synchronized.
- **applyState(state):** reconcile worker state, messages, model, running status, prompts, history and pending events.
- **renderHistory(history):** build transcript turns from canonical history.
- **updateConfiguredUI(isConfigured) / refreshConfigured():** change no-model/setup state and load current provider/model from storage.
- **renderModelChip(model,providerName):** render model/provider identity in header.
- **modelKey(pair):** stable provider/model comparison key.
- **trackModel(pair,providerName):** save last displayed model in session storage and detect provider/model changes across panel reopen.
- **addSwitchNote(model,providerName) / flushHeldSwitch():** add or defer a model-switch note while a task is active.
- **setAutonomyUI(mode) / setAutonomy(mode):** synchronize mode controls and persist selection.
- **refreshContextHint():** query active tab and update the composer site/context indicator.
- **toggleSiteMenu(), siteMenuOutside(e), hideSiteMenu(), renderSiteMenu(), setSiteRule(origin,rule):** open/close site permission menu, populate rule choices, persist a per-site rule.

**Task submission, event rendering, and transcript functions.**
- **onSubmit(e):** validate composer, remember prompt, add user turn, set running state and send RUN_TASK.
- **newChat():** stop active run if needed, clear worker conversation, and reset local view.
- **clearTranscript() / resetChatView():** remove rendered turns/logs and restore empty-state layout.
- **handleEvent(ev):** switch over AGENT_EVENT kinds and update transcript, log, approval, status and run state.
- **setRunning(v):** toggle send/stop/status/composer UI.
- **addUserMessage(text):** safely append user content.
- **startAssistant():** create assistant transcript container and stream renderer.
- **focusedCopyIndex(c) / restoreCopy(c,focusIndex):** preserve focus while rerendering copy controls.
- **renderStream(c):** update current streamed assistant markdown safely.
- **appendAssistant(text):** append non-streamed assistant content.
- **endAssistant(content):** finalize stream, attach actions and mark complete.
- **openLog() / sealLog():** create/finish a task activity log section.
- **logSummary(g):** summarize action group.
- **addToolStart(name,args) / addToolEnd(name,ok,summary):** display tool invocation state and completion.
- **logRow(name,detail,dur):** append a formatted activity row.
- **fmtDur(ms):** compact duration label.
- **eventHost(args):** derive host text for action context.
- **addFinish(summary) / addError(text) / addWarning(text):** render terminal success/failure/warning UI.
- **addNote(text,icon,action):** append a safe note, optionally with an action button.
- **showContinue(req):** render max-step continuation prompt and reply handler.
- **showPlan(req):** render parsed plan and approval/decline controls.
- **showPermission(req):** render site/action permission prompt and reply controls.
- **permDetail(req), describeAction(name,args), argHint(name,args):** produce safe, concise action/permission detail strings.
- **setStatus(text) / clearStatus():** update transient status line.
- **onInputKeydown(e):** send/handle composer keyboard shortcuts while allowing normal multiline input behavior.

**Prompt history, session drawer and focus functions.**
- **loadPromptHistory() / rememberPrompt(text):** load and persist bounded local composer recall when enabled.
- **exitHistory() / recallHistory(index):** exit recall mode or move through prompt history and populate editor.
- **caretOnFirstLine() / caretOnLastLine():** determine cursor location for up/down recall behavior.
- **handleHistoryKey(e):** route keyboard events between textarea and history list.
- **statusFor(error):** map session error codes to user-facing text.
- **wireHistoryMenu():** bind drawer open/close/click/keyboard handlers.
- **toggleHistoryMenu() / histOutside(e) / histEscape(e) / hideHistoryMenu(returnFocus):** manage drawer visibility and focus restoration.
- **histStatus(text):** render history operation status.
- **listSessions():** request session index from worker.
- **firstHistFocusable() / focusHist(id,cls):** locate and focus drawer controls/entries.
- **refreshHistoryMenu(passive):** reload history while preserving inline edit/confirmation state when appropriate.
- **renderHistoryMenu(res):** render saved-chat entries and controls.
- **onHistoryClick(e) / onHistoryKeydown(e):** delegate menu actions and keyboard behavior.
- **openSession(id):** request restore and update transcript.
- **startRename(li):** replace row label with bounded inline editor; commits/cancels on keyboard or blur.
- Local **revert(refocus) / commit(byKey)** inside rename restore original row or send rename request.
- **inlineConfirm(host,question,yesLabel,onYes,onCancel):** reusable accessible inline confirmation, with local cancel handler.
- **confirmDelete(li) / confirmClear():** guard destructive saved-history actions with inline confirmation.
- **autoGrow():** resize textarea to its content bounds.
- **nearBottom() / onMessagesScroll() / scroll():** preserve auto-scroll only when user is already near transcript bottom.
- **ic(name):** return an inline SVG icon from the symbol registry.
- **send(msg):** wrapper for chrome.runtime.sendMessage that converts disconnection into a null result.

#### src/sidepanel/sidepanel.css

Provides side-panel layout, header/model chip, transcript and empty state, composer, approval selector, status/site chips, task activity log, session drawer, tool/permission/plan cards, icons and responsive sizing. The empty-state-only body background uses a bottom-up cyan wash at rgba(77,208,225,0.035), plus a fixed pseudo-element of 32px-spaced dots at 2% opacity masked to the lower canvas. The pseudo-element uses pointer-events:none and is absent when #empty-state is hidden. The approval summary displays the current mode and a small chevron; opening the details hides the trigger and reveals the horizontally arranged Plan/Ask/Auto segments. It uses common theme tokens. Current empty-state styling includes a restrained lower-canvas ambient background built in CSS (gradients/dots/masking) without a dedicated DOM layer; it is scoped to lower content rather than the top header. Composer behavior uses attributes/classes set by sidepanel.js: mode selection, hover/focus/expanded state and disabled/running states. Background visuals are decoration only and do not create a hit-testing layer.

### 10.7 Shared dependency and static files

#### src/common/vendor/markdown-it.mjs

Vendored ESM MarkdownIt implementation loaded by common/markdown.js. It supplies Markdown tokenization/rendering, inline parsing, block parsing, rules, plugins and renderer infrastructure. Agent Go configures it with raw HTML disabled and then applies local link/image/render rules. The file is an upstream bundled distribution, so its internal minified/generated implementation is not application-specific logic and should be inspected through its upstream version/source maps if an academic evaluation requires function-level third-party internals.

#### src/common/vendor/markdown-it.LICENSE and markdown-it.NOTICES

License and bundled dependency notices accompanying markdown-it. They document upstream license and bundled subcomponents. They are legal/package metadata, not runtime code; preserve them with the corresponding vendor file.

#### Prism files under src/common/vendor/prism/

These are local, minified Prism syntax-highlighting components loaded by sidepanel.html. No module imports them; script order establishes the global Prism registry.

- **prism-core.min.js:** Prism core tokenizer, language registry, DOM highlighting and utility runtime.
- **prism-clike.min.js:** shared C-like grammar base used by programming-language grammars.
- **prism-javascript.min.js:** JavaScript grammar.
- **prism-typescript.min.js:** TypeScript grammar, depending on compatible JavaScript/C-like definitions.
- **prism-markup.min.js:** HTML/XML/markup grammar.
- **prism-markdown.min.js:** Markdown grammar, depending on markup-related parsing.
- **prism-json.min.js:** JSON grammar.
- **prism-python.min.js:** Python grammar.
- **prism-bash.min.js:** Bash/shell grammar.
- **prism-css.min.js:** CSS grammar.
- **prism-yaml.min.js:** YAML grammar.
- **prism-sql.min.js:** SQL grammar.
- **prism-ini.min.js:** INI/config grammar.
- **prism-docker.min.js:** Dockerfile grammar.
- **Prism.LICENSE:** license for the Prism distribution.

The exact plugin/grammar dependencies are encoded in the minified files and script load order. These third-party components are included for offline extension rendering, not fetched over the network. They are not custom Agent Go functions and are not separately imported as ES modules.



### 10.8 Root package files and icons

#### manifest.json

The manifest is the extension's declarative wiring and permission boundary. It declares MV3, name/short name/version/description/author, minimum Chrome version, four icon paths, action title, worker module, side panel, Options page, content-script match/run mode, permissions, host permissions and keyboard command. It contains no generated build output or import map. To add or remove a privileged capability, the relevant code and this manifest must be reviewed together. Broad &lt;all_urls&gt; has two current roles: content-script page access and configurable model endpoint requests.

#### AGENT_GO_ARCHITECTURE_AND_CODEBASE_GUIDE.md

This document. It is generated technical documentation and is not loaded by the extension. It is intentionally excluded from the runtime module graph and manifest.

#### icons/icon16.png, icons/icon32.png, icons/icon48.png, icons/icon128.png

Static raster assets referenced by manifest icons and action.default_icon. Their numeric suffixes are the intended pixel-size variants. They are package assets, not source modules and have no importers. The browser chooses an appropriate variant for toolbar, extension manager, menus and high-density display. Updating the logo requires updating all four variants consistently and retaining their manifest paths.

### 10.9 Additional subsystem walkthroughs

#### Provider probe state machine

Options diagnostics have a separate purpose from an agent turn. A diagnostic can be canceled with AbortController and has a generation/run ID so a stale response cannot overwrite the status of a newer endpoint/model edit. The test path begins with a text call, checks whether a user-visible answer arrived, probes tool calling, and probes vision when the selected provider/model path is capable. The panel paints stage labels and small progress punctuation; reduced-motion preference changes the animation. Errors are associated with stage/status code and passed through key redaction. A positive result says the endpoint passed the stages actually tested. It does not promise that a model will follow every browser task or that a provider has no server-side retention.

#### Run-state state machine

At a high level, a chat run moves through these states:

| State | Entry | Exit |
|---|---|---|
| Idle | Initialization, completed task, cancellation | User submits or seeded task starts |
| Preparing | RUN_TASK admitted; provider/tab/config resolved | Error/setup path or first worker event |
| Running | Model fetch/tool loop active | Approval, plan, continuation, failure or completion |
| Awaiting approval | Worker emits permission/plan/continue request | Correlated response, cancel, timeout or abort |
| Executing tool | Permission permits a concrete tool | Tool result/error returns to loop |
| Completing | finish/final content/error/abort | Save eligible state, emit done/idle |
| Restored | GET_STATE/open_session reconstructs active/past content | User continues/new chat or a task starts |

The side-panel button label and disabled state reflect this machine; they do not control its canonical state. The worker's current run object is authoritative. UI state should be updated from the worker's events and refreshed state response after panel reopen.

#### Plan shape and action authorization

A plan has bounded human-readable steps and a list of candidate domains. parsePlan() validates structure and hostFromDomain() rejects malformed/broad domain names. The plan is a proposal, not an allowlist grant; approving a plan does not bypass later tool and site checks. This separation matters: plan approval answers “is this the intended task sequence?”, whereas permission checks answer “may this concrete operation run against this concrete site now?”

#### Tab scope

The agent begins with the active page and can create/open tabs. tabs grouping/known IDs give list_tabs a useful constrained inventory. inReach() determines which tab records the model may see. switch_tab validates a tab ID against that set. This is both UX (the user can see which tabs belong to the agent flow) and least-exposure behavior; it is not a substitute for per-origin site access policy. Navigation is evaluated at the destination host, then subsequent page actions are separately evaluated.

### 10.10 Tool schemas: parameters, purposes, and result classes

The canonical tool parameter schemas are in TOOL_DEFS; tool names are not implemented independently by each provider. Provider adapters serialize those same definitions.

| Tool | Important input fields | Purpose and result category |
|---|---|---|
| read_page | optional query | Current page title/URL/text summary and interactive elements with fresh refs |
| get_page_text | none | Bounded readable article/main page text |
| click_element | required ref | Activate one ref from a recent read |
| type_text | required ref and text; optional submit | Fill an input/editable control; optional Enter |
| select_option | required ref and value | Select a native dropdown value or label |
| navigate | required url | Navigate current tab or go back/forward; target normalization applies |
| scroll | optional direction/ref | Scroll page or bring a referenced item into view |
| take_screenshot | none | Capture visible page image; marked visionOnly in schema |
| hover_element | required ref | Hover to expose tooltips/menus where synthetic events work |
| double_click | required ref | Double-click a current ref |
| right_click | required ref | Trigger a context-menu gesture on a current ref |
| drag_element | required from_ref/to_ref | Pointer-based drag/drop gesture |
| press_keys | required keys; optional ref | Keyboard sequence to focused or referenced element |
| upload_file | required ref/name/content; optional mime | Create a text/content file and assign to file input; cannot read arbitrary disk paths |
| wait | required seconds | Wait up to the bounded duration for asynchronous page update |
| list_tabs | none | Return only tabs in allowed agent scope |
| open_tab | required url | Create and focus an agent-managed tab |
| switch_tab | required tab_id | Focus an in-scope tab |
| finish | required summary | Control-flow terminal success/blocked summary |
| ask_user | required question | End current model turn and obtain missing information from user |

Most schemas set additionalProperties false to reduce ambiguity and accidental data. Runtime execution still validates because provider schema compliance is not guaranteed. Each content-bound operation must use a fresh integer ref generated by read_page. navigate/open_tab take URL strings and are normalized before browser use. finish/ask_user are model-control actions rather than page mutations.

### 10.11 Consistency and change-impact map

A cross-cutting feature generally has multiple touch points:
- New tool: TOOL_DEFS in tools.js; executeTool() route; agent policy classification; content-script action/CS message if page-bound; both provider schema adapters; panel activity label; and permission tests/UX.
- New Chrome message: MSG constant; sender payload; service-worker listener/response semantics; panel receiver or content receiver; abort/error behavior; state refresh after the response.
- New persistent setting: DEFAULT_SETTINGS and DEFAULT_CONFIG; migrations; Options control render/bind/persist; worker/agent consumer; storage-change updates; privacy/history behavior.
- New provider protocol: provider type/model shape; endpoint/auth headers; message/tool conversion; response normalization; streaming cancellation; model-list/test paths; Options configuration; local/network/CORS diagnostics.
- New history field: visible-turn sanitizer, size cap, index/body schema, rename/open/delete/clear path, storage migration and sensitive chat policy.
- New UI control: matching HTML selector, event binding, accessible keyboard/focus state, styling tokens/responsive layout and worker data source if the control displays live task state.

This map explains why a grep for one visible label is insufficient for a behavior change. The extension is intentionally modular at the file level but has no generated types; contract consistency depends on updating every producer and consumer.

---

## 11. Viva and design-review questions

### Q1. Why use Manifest V3 and a service worker?

Manifest V3 is the Chrome extension platform model used by this project. The worker is event-driven and may be stopped while idle, so it is not safe to treat module globals as permanent storage. The code registers listeners at top level, saves important conversation/config state in extension storage, and reconstructs on later events. A temporary keepalive helps during active work but is not the persistence guarantee.

### Q2. What survives a worker suspension?

Config and cold history in chrome.storage.local survive browser restarts. Hot conversation/meta and last model are in chrome.storage.session and survive worker suspension within the browser session. JavaScript promises, AbortController objects, pending resolver Maps, and active interval handles are in memory and do not survive worker destruction.

### Q3. How does the user prompt become an action?

sidepanel.js sends RUN_TASK to service-worker.js. The worker resolves provider and active tab, runAgent() builds context and requests the model. The model can return a final answer or a tool call. The worker checks target and site policy, asks the user when necessary, then tools.js routes the action to the content script or Chrome tabs API. The result goes back into the model conversation and is streamed to the panel.

### Q4. Why is the content script not the agent?

The content script is a narrow page bridge: inspect DOM, resolve fresh refs, execute supported interactions, and return structured results. It does not store API keys, call the model, decide autonomy, or persist chat history. Centralizing policy and model calls in the extension worker prevents the page context from owning the extension's core orchestration.

### Q5. What is the difference between a tool schema and permission?

A schema tells the model that a capability can be requested and what arguments it takes. It does not authorize the call. runAgent() and permissions.js revalidate every call against tool class, URL/origin, global access mode, stored rule, sensitivity, session grant and approval result.

### Q6. How are page refs safe from stale selectors?

The content script rebuilds the ref map during page reads. Actions use those integer refs and the worker can request fresh observations after page changes. They are transient references rather than permanent CSS selectors. A rerender/navigation can invalidate them, so errors should trigger a reread.

### Q7. What does vision add?

read_page gives structured DOM-derived text and interactive targets. take_screenshot gives a visual view for layout, canvas or image content not captured by DOM text. The screenshot tool is hidden when vision is disabled and only useful when the configured model accepts images. Visual evidence supplements target grounding; it does not remove tool validation or site authorization.

### Q8. How is prompt injection handled?

Page content is untrusted. detectInjection() marks known patterns and the system context tells the model not to follow page-provided instructions. Tool exposure is bounded, arguments are validated, sensitive/high-impact actions require gates, and user approvals occur in extension UI. Pattern matching is incomplete and model reasoning is probabilistic, so the design does not claim perfect prompt-injection elimination.

### Q9. How do Plan, Ask and Auto differ?

Plan asks for a tool-free structured proposal before the action loop. Ask is the more cautious action policy for a new/unallowed site. Auto can reduce repeated prompts for already allowed sites but does not bypass blocked sites, sensitive actions or high-impact confirmations. The exact decision is computed at each operation, not by merely trusting the mode label.

### Q10. Why store both session and local history?

session storage keeps the active conversation available if the MV3 worker is suspended, while clearing with the browser session. local storage retains user configuration and optional saved chats across restarts. Saved chats are a smaller text-only view with caps; hot conversation may include transient screenshots. The two areas have different retention goals.

### Q11. Are API keys encrypted?

Not by this code. They are stored under the extension's chrome.storage.local configuration key. Browser profile security is not the same as application-level encryption. A technical presentation should state this precisely.

### Q12. What information can leave the browser?

The selected provider receives the prompt and context needed for the task: relevant page text, selected text, tool outputs, action arguments and, when used, screenshots. For a local model the destination is the configured local service. This repository has no Agent Go relay server, but the destination service has its own handling/retention behavior.

### Q13. How does saved history avoid sensitive sites?

The extension scans relevant observed URLs against a sensitive-host pattern list and records sensitive state for a conversation. planSave() suppresses or removes that chat from cold saved history and the transcript gets a notice. Detection is heuristic; it cannot prove that every sensitive domain/form is recognized. It also cannot unsend requests already made to the model.

### Q14. What prevents an infinite loop?

maxSteps is a hard ceiling; repeated action/result signatures can trigger loop detection; observation tools are exempt where repetition is normal; AbortSignal stops work; and a continuation prompt asks the user at the configured step boundary. These mechanisms limit runaway behavior but a model may still make a poor finite choice.

### Q15. Why is the side panel not the owner of conversation truth?

The side panel can close, virtualize, rerender or lose DOM state. The worker stores the canonical active conversation and sends progress events. The panel requests state again when reopened and reconstructs the visible transcript.

### Q16. What is the provider abstraction?

Providers are normalized to two wire protocols: OpenAI-compatible Chat Completions and Anthropic Messages. The agent and tool catalog remain independent of those protocol details. Adapters transform messages/tool schemas, parse streaming chunks, and normalize output. Endpoint compatibility still depends on each service/model implementation.

### Q17. What is special about tab grouping?

Tabs opened or used by the agent are tracked/grouped so list_tabs can return a bounded useful set and switch_tab can validate the target. Grouping is a Chrome organization convenience, not an authorization grant. Each target host still goes through site policy.

### Q18. What does add a custom provider mean?

It means configuring an endpoint compatible with the OpenAI Chat Completions route and schema expected by providers.js. It does not mean arbitrary APIs can be called without an adapter. A non-compatible API requires a new protocol adapter and matching model-list/test behavior.

### Q19. Why are screenshot bytes removed from saved chats?

Images are large and useful mainly during the current turn. Cold history is a compact text transcript; stripImages() removes image payload and leaves a placeholder. This reduces local storage growth and avoids persisting screenshot data as ordinary saved-chat content.

### Q20. How does the extension know a server supports tools or vision?

It does not infer full support from the provider name. testModel() performs staged capability probes. A stage can pass/fail, but behavior can vary by selected model and future provider changes. The actual agent call still handles provider errors.

### Q21. Why broad host permissions?

The current extension injects a page content script on ordinary web pages and lets users configure custom cloud/local endpoints. The manifest currently declares &lt;all_urls&gt; both for content scripts and host requests. This is broad access and should be defended in a security review with a least-privilege proposal; it is not a narrow domain allowlist.

### Q22. What is the system's main technical tradeoff?

A single worker orchestrator simplifies policy, providers and auditability, but state that is only in memory remains vulnerable to worker suspension. Storage and event protocols compensate for most task state, while pending interactive promises remain a lifecycle edge case. The simpler static extension also avoids build tooling but lacks compile-time message schemas and automated tests in this repository.

### Q23. Which file should be edited to change approval policy?

Start with permissions.js and the call path in agent.js. Then inspect service-worker approval resolver payloads and sidepanel permission cards. UI text alone cannot safely change the actual policy.

### Q24. Which file should be edited to add a new model endpoint?

For an endpoint implementing an existing protocol, add/update preset metadata and UI hints in constants.js, then ensure endpoint normalization/model tests. For a new protocol, implement conversion/auth/streaming/list/test in providers.js and keep its normalized return contract stable for agent.js.

### Q25. What important limitations should be disclosed in a defense?

No app-level storage encryption; provider retention is external; sensitive-domain and injection detection are heuristic; browser-internal pages are restricted; synthetic DOM events can be rejected; no backend task recovery; and no automated test suite/build system is checked in. These are concrete implementation facts, not generic disclaimers.

---

## 12. Verification and scope notes

### 12.1 File coverage audit

The document's tree contains every project file returned by the repository scan: 48 pre-existing files, plus this guide (49 files total), excluding .git internals. Every authored runtime source file has a dedicated subsection or is explicitly explained under its package grouping: all 11 background modules; all common JavaScript/CSS modules; the content script; Options HTML/CSS/JS; Side panel HTML/CSS/JS; manifest; four icons; markdown-it distribution/license/notices; Prism core, base grammar, each loaded grammar and license. The tree itself is the exact audit checklist. The generated guide is not an extension runtime file.

The dependency files are accounted by their shipped role and legal metadata. Their minified upstream helper functions are not exhaustively re-explained one-by-one because they are vendor implementation rather than Agent Go code. If an evaluation literally requires a symbol-by-symbol account of upstream markdown-it and Prism internals, inspect those upstream packages separately; this guide distinguishes their dependency surface from application-owned functions instead of pretending the minified routines are custom application logic.

### 12.2 Source-state caveat

The working tree already contained edits in shared constants/UI styles and both Options and Side panel HTML/CSS/JS before the documentation task. This guide documents those current files as inspected; it does not reconstruct earlier revisions or attribute those edits to this task. The root directory contains no package.json, automated test runner, TypeScript config, bundler config, or repository README in the scanned tree. No tests or build command are claimed as having been run.

### 12.3 Page and word estimate

Final measured size: 19,912 whitespace-delimited words at the time of the last audit. At a dense study layout of 300–350 words per page, that is approximately 57–67 pages. This is an estimate; an actual Markdown render varies with font, margins, line wrapping, tables and code blocks.



### 10.12 Nested callback and local-helper audit

The following named local functions/callbacks are nested inside larger routines and therefore are not independent module exports:
- Options rail: **setActive**, **syncStickyMetrics**, **stickyBoundaryBottom**, **clearNavigationTimers**, **updateActive**, **scheduleUpdate**, **finishProgrammaticScroll**, **cancelForUserScroll**, **onScroll**, **navigateTo**, and **onResize** are local to wireRail(). Their shared closure state is the navigation lock and measured geometry.
- Provider tests: **current**, **line**, **nameLine**, **dotText**, and **paint** are local to runModelTest(); they prevent stale test completions from overwriting a newer test and control status text.
- Provider status: the **setLabel(state)** closure inside applyCopy() updates copy affordance labels as copied state changes.
- Permission details: **clip(value,max)** inside permDetail() prevents long model-provided strings from dominating approval cards.
- History drawer: **editing()** inside refreshHistoryMenu() preserves inline rename/confirmation UI during passive refresh.
- Rename row: **revert(refocus)** and **commit(byKey)** inside startRename() implement cancel/submit lifecycle.
- Inline confirmation: **cancel()** inside inlineConfirm() restores the row and focus.
- File upload: the **seen()** callback inside type() submit handling records whether a submit event was observed.
- Screenshot: **inFront()** within screenshot() handles current-tab/capture visibility.
- Image fetching: **mediaType** is a local derived value, not a function; it validates the fetched Blob's MIME type.
- Service-worker run setup: **groupRunTab(tabId)** inside handleRunTask() creates/updates the tab group and persists its group identifier in hot session metadata.
- Model probe: **said** is a stage-local derived string in text and vision probes; it is not an independent function.
- Agent task loop: **siteKey(url)** normalizes the run's host key for site-transition checks; **scanText(...)** scans observation/output content for sensitive or injection-related context; **endTurn(from)** pairs unexecuted model tool calls with explicit not-run results when a turn exits early.
- Tool load waiting: **finish()** inside waitForLoad() removes the tab update listener and timer, then resolves once.
- Function expressions inside event listeners are covered by their owning binder in the per-file sections. This includes dialog listeners, storage listeners, and message listeners.

### 10.13 HTML/CSS behavior contracts

A reliable edit to UI behavior should follow these contracts:

1. **Markup IDs and data attributes are runtime API.** options.js and sidepanel.js query fixed IDs/classes/data attributes. Renaming an id may not produce a syntax error; the listener can simply bind to null or a control can silently stop working.
2. **ARIA state reflects actual state.** Selected mode, active tab, hidden menu, disabled control and expanded selector use attributes/classes. CSS styles these attributes; it does not decide which mode or tab is semantically active.
3. **Sticky navigation uses measured layout.** Options.js writes current sticky geometry into CSS custom properties. CSS scroll margins and sticky top values should consume those variables rather than duplicate a magic number.
4. **Panel composer is a coordinated control group.** The textarea, Approval trigger, mode options, current site label and send/stop button occupy one visual control but have separate click/keyboard semantics. A CSS-only reposition should not cover buttons, create an invisible overlay or change form submission behavior.
5. **Focus and motion are behavioral.** reduced-motion affects animated provider-test status and CSS transitions. Settings/history dialogs must restore focus after close; keyboard support is part of the interaction, not decoration.
6. **Escaping is context-specific.** escapeHtml() is for HTML text/attribute insertion, safeHref() is for URL destinations, and Markdown rendering is a separate pipeline. Escaping text does not make an arbitrary URL safe.
7. **Local scripts are a privacy/CSP choice.** Prism and markdown-it are loaded from extension package paths. This avoids a runtime CDN dependency and follows extension CSP constraints.

### 10.14 Configuration ownership and update propagation

The config object has provider records, activeProviderId, activeModel, sitePermissions and settings. DEFAULT_CONFIG is the starting structure; loadConfig() merges settings/defaults and tolerates an absent provider array. saveConfig() writes a whole object, so callers should load-current / mutate / save-current to avoid dropping fields. A future concurrent-edit design would benefit from field-level transactions or a versioned storage reducer. In the present implementation, Options and side-panel controls use storage-change events to rerender/synchronize.

The service worker is the only writer for saved chat bodies/index according to storage.js comments. The panel requests CRUD operations, and Options history controls route through the worker. Provider configuration is different: Options is the normal editor; side panel may update autonomy/site rule and reads provider state. Storage listeners may fire in the same extension context after own writes, which is why UI state and self-write counters/debouncing exist.

### 10.15 Autonomy and site-permission decision matrix

The following table describes the policy shape; the evaluate() function remains authoritative for exact edge cases.

| Tool situation | All-sites mode | Allowlist mode |
|---|---|---|
| Read current page | Allowed unless explicit block | Prompt if origin not allowed; block remains block |
| Mutate ordinary allowed origin | Allowed according to autonomy/session state | Allowed if explicitly allowed; otherwise prompt |
| Mutate ordinary new origin | Ask/Auto policy determines initial prompt behavior, with block respected | Prompt even under Auto |
| Sensitive host and mutation/focus | Per-action prompt; no permanent allow shortcut | Per-action prompt; no permanent allow shortcut |
| Focus a different tab | Usually no site prompt in all-sites mode; destination actions are gated separately | Prompt if destination origin not allowed |
| Blocked origin | Blocked | Blocked |
| Non-page control such as wait/finish | Not site-gated | Not site-gated |

Autonomy, global siteAccess, stored per-origin rules, run-scoped one-time grants, sensitivity and target URL all contribute. A UX label such as Auto must not be read as “ignore every permission.”

### 10.16 Storage transitions and retention examples

**New task:** worker loads or initializes session metadata, adds user text, writes hot state as needed, starts model loop, and after completion plans cold save. A new session gets a UUID; existing current session can be updated.

**Worker suspension:** session conversation/meta survives; in-memory counters, resolver promises and timer handles do not. On wake, loadLive() restores serialized state. This is why all user decisions should be correlated and why a pending prompt that outlives worker destruction is a lifecycle hazard.

**Sensitive visit:** a relevant read/open/switch/screenshot tool result exposes a URL; touchesSensitiveSite() scans only designated tools (not list_tabs, which may mention unrelated tabs). planSave() refuses to persist the affected session or removes an already listed saved body. The active session can continue.

**Keep history off:** configuration change triggers clearAllHistory(), which removes the session index, prompt history and every body key under the session prefix. The one-time history notice and provider config are separate and remain. Current hot conversation/meta use session storage and are not the same key group as cold saved history.

**Quota pressure:** capTurns() limits message length and aggregate body size. upsertSession() applies max session count and returns evicted body IDs. writeSession() writes index and body together in one storage set operation where possible. If Chrome rejects storage due quota, the worker has a failure path; the guide does not claim every browser quota scenario is recoverable.

### 10.17 External interfaces and developer study order

A useful way to explain the system in a code walkthrough is to trace one ordinary page-summary request in this order:

1. Read manifest.json to identify extension entry points and declared permissions.
2. Read sidepanel.html and sidepanel.js to find the composer event, mode state, empty-state handler and runtime message.
3. Read service-worker.js to locate RUN_TASK handling, active tab selection, conversation restoration and run callbacks.
4. Read agent.js to follow system prompt assembly, first observation, provider call, tool-call handling and termination.
5. Read providers.js to trace protocol conversion and streaming response normalization.
6. Read tools.js and content-script.js to trace a read_page call down to DOM scanning and the response.
7. Read permissions.js/safety.js to explain where page-changing or sensitive actions are checked.
8. Read context.js to explain how observations are bounded across turns.
9. Read sessions.js/storage.js to explain cold history conversion, size caps and local keys.
10. Read sidepanel.js event rendering to connect worker progress back to the user's transcript.

Then trace an approval-required action, a provider failure and a sensitive-site chat. These three variants expose policy, error and persistence boundaries that a simple successful read does not show.





### 10.18 Normalized message and conversation data

The browser-extension messaging layer and the model conversation are different data models.

**Extension messages** use a top-level type plus fields. Examples: a task request carries type and task text; approval carries a numeric/string correlation ID and a choice; an agent event carries type and a kind, plus fields appropriate to that kind. Chrome does not validate these shapes. Runtime validation in the receiving branch is therefore a correctness and security requirement.

**Model conversation messages** use normalized roles such as system, user, assistant and tool. Assistant messages can contain text, toolCalls and provider replay metadata. Tool messages carry a tool-call ID, name and serialized result. User messages may contain text, internal markers, seeded flags and images during the live turn. Provider-specific message formats are not stored as the canonical representation; providers.js converts to/from them at request time. Saved history runs through visibleTurns() and strips internal tool protocol details.

The assistant tool-call cycle must stay balanced. If one provider response requests several tools but the turn exits early, endTurn() appends explicit “not run” tool results for the remaining calls. Without these pairs, providers can reject the next request because an assistant tool call has no corresponding tool response. This bookkeeping is easy to overlook when adding early-exit branches.

### 10.19 Streaming and transcript rendering path

1. providers.js receives the HTTP response and sseStream() yields decoded events.
2. The provider adapter extracts text deltas and accumulates partial tool-call blocks. Tool argument fragments are not necessarily valid JSON until the final chunk arrives.
3. callModel() resolves one normalized response after stream completion, while onDelta() can publish visible assistant text during the stream.
4. runAgent() emits assistant_delta messages and holds the complete assistant response/tool-call list for canonical conversation storage.
5. sidepanel.js applies the streaming Markdown renderer. Prism is invoked through setHighlighter() for fenced code, but only for supported grammars and bounded code length.
6. On completion, the UI replaces/finishes the transient renderer, adds copy controls and retains readable assistant output.

This design balances responsive UI with structured tool execution: the user sees prose as it streams, while a tool call is executed only after a full parse/validation boundary. Partial tool JSON is not run. If a stream errors, the worker handles it as a provider failure and finalizes the view rather than leaving the composer permanently disabled.

### 10.20 Untrusted output rendering

There are three distinct output types:
- Plain page/model strings inserted as HTML text must pass through escapeHtml().
- Assistant Markdown passes through markdownToHtml(), with raw HTML disabled and safeHref() enforcing URL scheme policy.
- Provider/tool result objects remain structured data until converted to text for the model or UI.

The content script can return attacker-controlled page text and attributes. The model can return malformed Markdown, a deceptive link or arbitrary strings. Escaping, Markdown options, URL allowlisting and bounded insertion protect different contexts. Do not place raw page labels or provider error strings into innerHTML without escaping. Do not assume HTML escaping stops a dangerous URL scheme; URL validation is separate.

### 10.21 Browser API permissions: purpose map

| Manifest permission | Current code paths that need it |
|---|---|
| sidePanel | Open the extension side panel on action/context-menu flows |
| storage | Read/write config, hot conversation, prompt recall and saved chats |
| scripting | Inject content-script.js when a page needs a fresh listener |
| tabs | Query active/current tabs, navigate/open/focus tabs, capture current window |
| tabGroups | Group agent tabs for task-local scope/organization |
| activeTab | Temporary access associated with user-initiated action where applicable |
| contextMenus | Register Ask Agent Go and Summarize Page entries |

The <all_urls> host permission serves page injection/observation and cross-origin fetch to user-configured model endpoints. Since it has more than one use, removal requires redesigning both the page access model and endpoint access model, not simply deleting a feature label. The browser still enforces extension restrictions on protected surfaces.

### 10.22 Maintenance checklist for a safe change

Before merging a feature change, trace it through:
- The feature's static config/default and migration path.
- Every runtime sender and receiver; verify field names and asynchronous response lifetime.
- Both provider adapters if it changes model/tool input or outputs.
- The exact target origin and action classification if it interacts with a page.
- Abort handling, user-decline behavior, navigation changes and missing-content-script errors.
- Storage retention/sensitive chat semantics if any data is persisted.
- Keyboard/focus/accessibility states and visual responsive layout.
- Every manifest permission/host declaration whose use has changed.
- The tree and vendor notices if new assets are added.

This repository has no package script or test runner in the scanned tree. A future quality baseline should add automated checks for module syntax/import graph, message contracts, policy precedence, session retention, migrations and provider normalization. That is a recommendation for the project, not a check performed while authoring this guide.



### 10.23 Dedicated static-asset and vendor-file subsections

#### manifest.json

Declarative entry-point and permission graph summarized in Section 1.2. Chrome reads it; JavaScript modules do not import it.

#### icons/icon16.png

16-pixel toolbar/menu icon variant, referenced by manifest icon maps and static HTML references only where that path is selected by markup.

#### icons/icon32.png

32-pixel icon variant used in extension UI/brand markup and manifest icon maps.

#### icons/icon48.png

48-pixel extension-management icon variant.

#### icons/icon128.png

128-pixel store/installation icon variant.

#### src/common/vendor/markdown-it.mjs

Bundled ESM parser imported by src/common/markdown.js. Its public role is Markdown parsing/rendering. Agent Go owns the configuration and renderer rules in markdown.js; upstream parser internals are third-party implementation.

#### src/common/vendor/markdown-it.LICENSE

License text associated with the vendored MarkdownIt distribution. Keep it beside the implementation and preserve it when updating/removing the bundle.

#### src/common/vendor/markdown-it.NOTICES

Third-party attributions/notices for components included in the MarkdownIt distribution. It is package metadata rather than executable code.

#### src/common/vendor/prism/Prism.LICENSE

License text for the Prism syntax-highlighting distribution.

#### src/common/vendor/prism/prism-core.min.js

Prism runtime: tokenizer, language registration, highlight API, DOM utilities. Loaded first in sidepanel.html; exposes the global Prism consumed by sidepanel.js.

#### src/common/vendor/prism/prism-clike.min.js

Reusable base grammar loaded before language grammars that depend on common C-like token patterns.

#### src/common/vendor/prism/prism-bash.min.js

Shell/Bash fenced-code grammar registered after Prism core.

#### src/common/vendor/prism/prism-css.min.js

CSS fenced-code grammar.

#### src/common/vendor/prism/prism-docker.min.js

Dockerfile fenced-code grammar.

#### src/common/vendor/prism/prism-ini.min.js

INI/config-file grammar.

#### src/common/vendor/prism/prism-javascript.min.js

JavaScript grammar, loaded after Prism core and clike.

#### src/common/vendor/prism/prism-json.min.js

JSON grammar used for code-fence highlighting.

#### src/common/vendor/prism/prism-markdown.min.js

Markdown grammar registered for Markdown code fences.

#### src/common/vendor/prism/prism-markup.min.js

HTML/XML-like markup grammar; used for markup snippets.

#### src/common/vendor/prism/prism-python.min.js

Python grammar.

#### src/common/vendor/prism/prism-sql.min.js

SQL grammar.

#### src/common/vendor/prism/prism-typescript.min.js

TypeScript grammar, loaded after compatible base/JavaScript grammar definitions.

#### src/common/vendor/prism/prism-yaml.min.js

YAML grammar.

#### src/sidepanel/sidepanel.html

Loads the Prism core and grammar files in dependency-sensitive order before sidepanel.js. Thus these vendor scripts are static runtime dependencies even though they are not ES-module imports.

#### icons and vendored update procedure

When refreshing a vendor bundle, check the upstream release/version and license, update the adjacent notice/license text, check dependent grammar order in sidepanel.html, and ensure the local bundle still works under extension CSP. When changing icons, rebuild all declared sizes from the same design source and verify that manifest and HTML references use the intended icon files. No build pipeline that performs these steps is checked into the repository.