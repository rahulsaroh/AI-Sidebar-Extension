# AI Browser Agent Sidebar (Chrome Extension)

An autonomous AI agent that lives in your Chrome Side Panel and performs browser tasks on your behalf (navigating, clicking, typing, scrolling, and extracting information) using your own OpenAI-compatible API key and endpoint.

## Features
- **Per-Tab Isolated Sidebars**: Clicking the extension icon opens a sidebar strictly for that tab. Switching to another tab hides it without stopping its background agent, and you can open separate sidebars on multiple tabs to run tasks simultaneously.
- **Bring Your Own Endpoint & Key**: Works with OpenAI, Gemini (OpenAI-compatible endpoint), OpenRouter, Groq, or local Ollama/LM Studio.
- **Autonomous Browser Actions**: `navigate`, `new_tab`, `go_back`, `click_element`, `type_text`, `select_option`, `scroll_page`, `extract_page_text`, and `wait`.
- **Visual Highlights**: Flashes an indigo highlight box on elements as the AI clicks or types into them.
- **Safety Controls**: Includes a **Stop** button to abort at any time, a **Max Steps** limit, and an optional **Ask confirmation before clicking or typing** toggle.

## How to Install in Chrome
1. Open Chrome and go to `chrome://extensions/`
2. Enable **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked**.
4. Select this folder: `c:\Organization\App Development\AI Sidebar Chrome`
5. Click the **AI Browser Agent Sidebar** icon in your Chrome toolbar (pin it from the puzzle-piece Extensions menu) to open the sidebar.
6. Click the **Settings** (gear) icon, enter your **API Endpoint**, **API Key**, and **Model**, then click **Save Settings**.

> **Note**: Chrome blocks extensions from scripting internal `chrome://*` pages and the Chrome Web Store. Start on any regular webpage (or let the agent use `navigate` to open one).

## Running Local Models (Ollama, LM Studio, llama.cpp, vLLM)
1. Open **Settings** (gear icon) and click a local preset (**Ollama**, **LM Studio**, or **llama.cpp**), or enter your local endpoint (e.g. `http://localhost:11434/v1/chat/completions`).
2. Leave **API Key** blank.
3. Click **Fetch** next to **Model** to verify the connection and auto-load your installed local models.
4. Keep **Tool Calling Mode** on **Auto** (or switch to **Prompt JSON Mode** for smaller models that don't support native OpenAI `tools`).
5. Keep **Compact context** enabled for 4K–8K context models.

### Ollama CORS Note (Windows / macOS / Linux)
If Ollama returns `403 Forbidden`, allow Chrome extension origins by setting `OLLAMA_ORIGINS=*` (or `OLLAMA_ORIGINS=chrome-extension://*`) in your environment and restarting Ollama. On Windows PowerShell:
```powershell
setx OLLAMA_ORIGINS "*"
```
Then restart the Ollama app/service.
