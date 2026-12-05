// AI Browser Agent Engine (runs in background service worker per-tab)
// Supports Cloud OpenAI-compatible APIs + Local LLM servers (Ollama, LM Studio, llama.cpp, vLLM, etc.)

const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'click_element',
      description: 'Click an interactive element on the current page by its numeric [id] from the page snapshot.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'The numeric [id] of the element to click.' }
        },
        required: ['id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'type_text',
      description: 'Type text into an input, textarea, or contenteditable element by its numeric [id].',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'The numeric [id] of the input element.' },
          text: { type: 'string', description: 'The text to type.' },
          press_enter: { type: 'boolean', description: 'Whether to press Enter / submit after typing.' },
          clear_first: { type: 'boolean', description: 'Whether to clear existing text first (default true).' }
        },
        required: ['id', 'text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'select_option',
      description: 'Select an option in a <select> dropdown element by its numeric [id].',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'The numeric [id] of the <select> element.' },
          value: { type: 'string', description: 'The option value or visible text to select.' }
        },
        required: ['id', 'value']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'scroll_page',
      description: 'Scroll the current webpage up, down, to top, or to bottom.',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['down', 'up', 'top', 'bottom'] }
        },
        required: ['direction']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'navigate',
      description: 'Navigate this tab to a full URL (must include https:// or http://).',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The destination URL.' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'new_tab',
      description: 'Open a new tab at the given URL and target it for subsequent actions in this session.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The URL to open in the new tab.' }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'go_back',
      description: 'Navigate back to the previous page in this tab history.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'wait',
      description: 'Wait for a few seconds for dynamic content or page transitions to load.',
      parameters: {
        type: 'object',
        properties: {
          seconds: { type: 'number', description: 'Seconds to wait (1 to 10).' }
        },
        required: ['seconds']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'extract_page_text',
      description: 'Extract a longer readable text dump (up to 12,000 chars) from the current page.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'done',
      description: 'Call this when the user task is completely finished or cannot be completed, providing a clear final summary.',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'Final answer or summary of actions taken and results found.' }
        },
        required: ['summary']
      }
    }
  }
];

const VALID_ACTION_NAMES = new Set(AGENT_TOOLS.map(t => t.function.name));

const PROMPT_JSON_INSTRUCTIONS = `
ACTION OUTPUT FORMAT (STRICT):
When you want to perform a browser action, reply with ONLY a single JSON object (no extra text before or after):
{"thought": "short reason", "action": "<action_name>", "args": { ... }}

Available actions & args:
- "click_element": {"id": <integer>}
- "type_text": {"id": <integer>, "text": "<string>", "press_enter": <boolean>, "clear_first": <boolean>}
- "select_option": {"id": <integer>, "value": "<string>"}
- "scroll_page": {"direction": "down" | "up" | "top" | "bottom"}
- "navigate": {"url": "<https://...>"}
- "new_tab": {"url": "<https://...>"}
- "go_back": {}
- "wait": {"seconds": <number>}
- "extract_page_text": {}
- "done": {"summary": "<final answer for the user>"}

Always output valid JSON with double quotes. When the task is finished, call "done".
`.trim();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isLocalUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const h = u.hostname.toLowerCase();
    return (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '0.0.0.0' ||
      h === '::1' ||
      h === '[::1]' ||
      h.endsWith('.local') ||
      /^192\.168\./.test(h) ||
      /^10\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    );
  } catch {
    return false;
  }
}

function normalizeEndpoint(raw) {
  const trimmed = (raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return 'https://api.openai.com/v1/chat/completions';
  if (
    trimmed.endsWith('/chat/completions') ||
    trimmed.endsWith('/completions') ||
    trimmed.endsWith('/api/chat')
  ) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

function deriveModelsUrls(rawEndpoint) {
  const normalized = normalizeEndpoint(rawEndpoint);
  const candidates = [];
  if (normalized.endsWith('/chat/completions')) {
    candidates.push(normalized.slice(0, -'/chat/completions'.length) + '/models');
  } else if (normalized.endsWith('/completions')) {
    candidates.push(normalized.slice(0, -'/completions'.length) + '/models');
  } else if (normalized.endsWith('/api/chat')) {
    candidates.push(normalized.slice(0, -'/api/chat'.length) + '/v1/models');
  }
  try {
    const u = new URL(normalized);
    candidates.push(`${u.origin}/v1/models`);
    candidates.push(`${u.origin}/api/tags`); // Ollama native endpoint
  } catch {
    // ignore
  }
  return Array.from(new Set(candidates));
}

function explainFetchError(err, url) {
  const local = isLocalUrl(url);
  if (err?.name === 'AbortError') throw err;
  const msg = err?.message || String(err);
  if (/failed to fetch|networkerror|err_connection/i.test(msg)) {
    if (local) {
      return new Error(`Cannot reach local server at ${url}. Ensure your local LLM server (Ollama, LM Studio, llama.cpp, etc.) is running.`);
    }
    return new Error(`Network error reaching ${url}: ${msg}`);
  }
  return err instanceof Error ? err : new Error(msg);
}

function explainHttpError(status, errText, url) {
  const local = isLocalUrl(url);
  if (status === 403 && local) {
    return new Error(
      `403 Forbidden from local server (${url}). If you are using Ollama, set OLLAMA_ORIGINS=* (or OLLAMA_ORIGINS=chrome-extension://*) and restart Ollama.`
    );
  }
  return new Error(`API ${status}: ${errText.slice(0, 400)}`);
}

function waitForTabLoad(tabId, timeoutMs = 12000) {
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve();
    };
    const listener = (updatedId, info) => {
      if (updatedId === tabId && info.status === 'complete') {
        setTimeout(finish, 400);
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(finish, timeoutMs);
  });
}

function isRestrictedUrl(url) {
  if (!url) return true;
  return (
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:') ||
    url.startsWith('devtools://') ||
    url.startsWith('view-source:') ||
    url.startsWith('https://chromewebstore.google.com')
  );
}

async function ensureInjected(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['dom-agent.js']
  });
}

async function getPageSnapshot(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { error: `Tab ${tabId} no longer exists.` };
  }

  if (!tab) return { error: 'Target tab not found.' };

  if (isRestrictedUrl(tab.url)) {
    return {
      restricted: true,
      url: tab.url || '',
      title: tab.title || 'Restricted Page',
      note: 'This is a browser internal/restricted page and cannot be inspected. Use navigate(url) to open a website first.'
    };
  }

  if (tab.status === 'loading') {
    await waitForTabLoad(tabId, 5000);
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return { error: `Tab ${tabId} was closed while loading.` };
    }
  }

  try {
    await ensureInjected(tabId);
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => (window.__aiAgent ? window.__aiAgent.getSnapshot() : { error: 'DOM agent not initialized.' })
    });
    const res = Array.isArray(results) && results[0] ? results[0].result : null;
    if (!res || typeof res !== 'object') {
      return {
        error: 'Page returned an empty snapshot (it may be a PDF, non-HTML file, or still navigating).',
        url: tab.url || '',
        title: tab.title || ''
      };
    }
    return res;
  } catch (err) {
    return {
      error: `Failed to inspect page: ${err?.message || String(err)}`,
      url: tab.url || '',
      title: tab.title || ''
    };
  }
}

async function executeBrowserTool(state, name, args) {
  const safeArgs = args && typeof args === 'object' ? args : {};
  let tab;
  try {
    tab = await chrome.tabs.get(state.targetTabId);
  } catch {
    return { ok: false, error: 'Target tab was closed.' };
  }

  if (name === 'navigate') {
    let url = String(safeArgs.url || '').trim();
    if (!url) return { ok: false, error: 'No URL provided.' };
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    await chrome.tabs.update(state.targetTabId, { url });
    await waitForTabLoad(state.targetTabId);
    return { ok: true, message: `Navigated to ${url}` };
  }

  if (name === 'new_tab') {
    let url = String(safeArgs.url || '').trim();
    if (!url) return { ok: false, error: 'No URL provided.' };
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    const created = await chrome.tabs.create({ url, active: false });
    state.targetTabId = created.id;
    await waitForTabLoad(created.id);
    return { ok: true, message: `Opened new background tab (${created.id}) at ${url}` };
  }

  if (name === 'go_back') {
    try {
      await chrome.tabs.goBack(state.targetTabId);
      await waitForTabLoad(state.targetTabId);
      return { ok: true, message: 'Navigated back' };
    } catch (err) {
      return { ok: false, error: err?.message || 'Cannot go back' };
    }
  }

  if (name === 'wait') {
    const secs = Math.min(Math.max(Number(safeArgs.seconds) || 2, 0.5), 10);
    await sleep(secs * 1000);
    return { ok: true, message: `Waited ${secs}s` };
  }

  if (isRestrictedUrl(tab.url)) {
    return { ok: false, error: 'Cannot interact with a restricted browser page. Use navigate(url) to open a website first.' };
  }

  try {
    await ensureInjected(state.targetTabId);
    const results = await chrome.scripting.executeScript({
      target: { tabId: state.targetTabId },
      func: (act, actArgs) => {
        if (!window.__aiAgent) return { ok: false, error: 'DOM agent not ready.' };
        return window.__aiAgent.performAction(act, actArgs);
      },
      args: [name, safeArgs]
    });

    const res = Array.isArray(results) && results[0] ? results[0].result : null;

    if (name === 'click_element' || (name === 'type_text' && safeArgs.press_enter)) {
      await sleep(900);
    } else {
      await sleep(350);
    }

    if (!res || typeof res !== 'object') {
      if (name === 'click_element' || name === 'type_text') {
        await waitForTabLoad(state.targetTabId, 6000);
        return { ok: true, message: `Executed ${name} (page navigated)` };
      }
      return { ok: false, error: 'Page script returned no response.' };
    }

    return res;
  } catch (err) {
    const msg = err?.message || String(err);
    if ((name === 'click_element' || name === 'type_text') && /frame.*removed|cannot access|no tab/i.test(msg)) {
      try {
        await chrome.tabs.get(state.targetTabId);
        await waitForTabLoad(state.targetTabId, 6000);
        return { ok: true, message: `Executed ${name} (page navigated)` };
      } catch {
        return { ok: false, error: 'Target tab was closed.' };
      }
    }
    return { ok: false, error: msg };
  }
}

function formatSnapshotForPrompt(snap, compact = false) {
  if (!snap || typeof snap !== 'object') {
    return 'Page Error: Could not read page snapshot.';
  }
  if (snap.error) {
    return `Page Error: ${snap.error} (URL: ${snap.url || 'unknown'})`;
  }
  if (snap.restricted) {
    return `Current Tab: ${snap.title || 'Untitled'} (${snap.url || 'unknown'})\nStatus: ${snap.note}`;
  }

  let elementsStr = snap.elements || '(none)';
  let pageText = snap.pageText || '(empty)';

  if (compact) {
    const elLines = elementsStr.split('\n');
    if (elLines.length > 120) {
      elementsStr = elLines.slice(0, 120).join('\n') + `\n... (${elLines.length - 120} more offscreen/lower elements)`;
    }
    if (pageText.length > 2200) {
      pageText = pageText.slice(0, 2200) + '\n... (truncated for compact context)';
    }
  }

  return [
    `URL: ${snap.url || ''}`,
    `Title: ${snap.title || ''}`,
    `Scroll: ${snap.scrollY ?? 0}px / ${snap.scrollHeight ?? 0}px (viewport ${snap.viewportHeight ?? 0}px)`,
    '',
    `Interactive Elements (${snap.elementsCount ?? 0} shown):`,
    elementsStr,
    '',
    'Visible Page Text (truncated):',
    pageText
  ].join('\n');
}

function parseTextAction(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  // Strip <think>...</think> reasoning blocks (DeepSeek-R1, QwQ, etc.)
  const cleaned = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (!cleaned) return null;

  const candidates = [];

  // 1. <tool_call>...</tool_call> tags
  const tcMatch = cleaned.match(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/i);
  if (tcMatch) candidates.push(tcMatch[1]);

  // 2. ```json ... ``` or ``` ... ``` fenced blocks
  const fenceMatches = cleaned.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi);
  for (const m of fenceMatches) {
    candidates.push(m[1]);
  }

  // 3. First {...} JSON block in text
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
  }

  for (const cand of candidates) {
    try {
      const obj = JSON.parse(cand.trim());
      if (!obj || typeof obj !== 'object') continue;
      const actionName = obj.action || obj.name || obj.tool;
      if (typeof actionName === 'string' && VALID_ACTION_NAMES.has(actionName)) {
        const args = obj.args || obj.arguments || obj.parameters || {};
        return {
          thought: typeof obj.thought === 'string' ? obj.thought : '',
          name: actionName,
          args: typeof args === 'string' ? JSON.parse(args) : (args || {})
        };
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function pruneMessages(messages, compact) {
  if (!compact || messages.length <= 4) return messages;
  const result = messages.map((m, idx) => {
    // Keep system prompt & last 3 messages intact
    if (idx === 0 || idx >= messages.length - 3) return m;
    // Strip old snapshots from earlier user/tool turns to save local model context window
    if (m.role === 'user' && typeof m.content === 'string' && m.content.includes('Current Browser State:\n')) {
      const marker = 'Current Browser State:\n';
      const pos = m.content.indexOf(marker);
      return {
        ...m,
        content: m.content.slice(0, pos) + marker + '[Earlier snapshot omitted to save context]'
      };
    }
    if ((m.role === 'tool' || (m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('Observation:'))) && typeof m.content === 'string') {
      try {
        const parsed = JSON.parse(m.content);
        if (parsed && parsed.currentPage) {
          return {
            ...m,
            content: JSON.stringify({
              actionResult: parsed.actionResult,
              currentPage: '[Earlier snapshot omitted to save context]'
            })
          };
        }
      } catch {
        if (m.content.length > 450) {
          return { ...m, content: m.content.slice(0, 350) + '\n[Earlier page snapshot omitted]' };
        }
      }
    }
    return m;
  });
  return result;
}

async function callLLM({ endpoint, apiKey, model, messages, useTools, signal }) {
  const url = normalizeEndpoint(endpoint);
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey && apiKey.trim()) {
    headers['Authorization'] = `Bearer ${apiKey.trim()}`;
  }

  const body = {
    model: model || 'gpt-4o-mini',
    messages,
    temperature: 0.2
  };
  if (useTools) {
    body.tools = AGENT_TOOLS;
    body.tool_choice = 'auto';
  }

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal
    });
  } catch (err) {
    throw explainFetchError(err, url);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = explainHttpError(res.status, errText, url);
    err.status = res.status;
    err.rawBody = errText;
    throw err;
  }

  const data = await res.json();
  // Support both OpenAI choices[0].message and Ollama native /api/chat { message: {...} }
  const msg = data?.choices?.[0]?.message || data?.message;
  if (!msg) {
    throw new Error('Unexpected API response format (missing choices[0].message or message).');
  }
  return msg;
}

function isToolsUnsupportedError(err) {
  if (!err) return false;
  const status = err.status;
  const text = `${err.message || ''} ${err.rawBody || ''}`.toLowerCase();
  if (status === 400 || status === 422 || status === 501) {
    if (/(tool|tools|tool_choice|function|does not support)/i.test(text)) {
      return true;
    }
  }
  return false;
}

function looksLikeActionTask(task) {
  return /\b(open|click|press|tap|go to|visit|navigate|search|type|enter|fill|submit|scroll|select|choose|download|buy|add to cart|sign in|log in|follow|star|fork|close)\b/i.test(task || '');
}

function claimsActionTaken(text) {
  return /\b(opened|clicked|navigated|typed|submitted|scrolled|selected|visited|displayed)\b/i.test(text || '');
}

globalThis.AIAgentRunner = {
  isLocalUrl,

  async fetchModels({ endpoint, apiKey }) {
    const urls = deriveModelsUrls(endpoint);
    const headers = {};
    if (apiKey && apiKey.trim()) {
      headers['Authorization'] = `Bearer ${apiKey.trim()}`;
    }

    let lastErr = null;
    for (const url of urls) {
      try {
        const res = await fetch(url, { method: 'GET', headers });
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          lastErr = explainHttpError(res.status, errText, url);
          // 403 on local server shouldn't be masked by next fallback
          if (res.status === 403 && isLocalUrl(url)) {
            return { ok: false, error: lastErr.message };
          }
          continue;
        }
        const data = await res.json();
        // OpenAI / LM Studio / vLLM / llama.cpp: { data: [{ id }] }
        if (Array.isArray(data?.data)) {
          const models = data.data.map(m => m.id).filter(Boolean);
          return { ok: true, models, source: url };
        }
        // Ollama native /api/tags: { models: [{ name }] }
        if (Array.isArray(data?.models)) {
          const models = data.models.map(m => m.name || m.model).filter(Boolean);
          return { ok: true, models, source: url };
        }
        if (Array.isArray(data)) {
          const models = data.map(m => m.id || m.name).filter(Boolean);
          return { ok: true, models, source: url };
        }
      } catch (err) {
        lastErr = explainFetchError(err, url);
      }
    }

    return {
      ok: false,
      error: lastErr ? lastErr.message : 'No models endpoint responded.'
    };
  },

  async runTask({ tabId, task, history = [], settings, signal, onEvent, onConfirmAction }) {
    const maxSteps = Number(settings.maxSteps) || 15;
    const state = { targetTabId: tabId };
    const localEndpoint = isLocalUrl(normalizeEndpoint(settings.endpoint));
    const compactContext = settings.compactContext !== undefined ? Boolean(settings.compactContext) : localEndpoint;

    let toolMode = settings.toolMode || 'auto'; // 'auto' | 'native' | 'prompt_json'
    let usingTools = toolMode !== 'prompt_json';
    let actionsExecuted = 0;
    let nudgedNoAction = false;

    const baseSystemPrompt = [
      'You are an autonomous AI Browser Agent operating inside a dedicated Chrome tab on behalf of the user.',
      'You can see the current page URL, title, interactive elements (marked with [id]), and visible text.',
      'CRITICAL RULES:',
      '- You have NOT performed any browser action unless you actually invoke a browser tool (click_element, type_text, navigate, scroll_page, etc.) and receive an Observation confirming it.',
      '- NEVER claim you opened, clicked, typed, or navigated if you have not executed a tool yet.',
      '- When the user asks you to open, click, search, fill, or navigate somewhere, ALWAYS call the corresponding browser tool first. Do NOT call `done` on step 1 without acting.',
      '- Always inspect the latest page snapshot before choosing an element [id].',
      '- If an element is [offscreen] or missing from the list, use scroll_page("down") to find it.',
      '- Only call `done` AFTER you have completed the actions and verified the result in the latest snapshot.'
    ].join('\n');

    const buildSystemMsg = () => ({
      role: 'system',
      content: usingTools ? baseSystemPrompt : `${baseSystemPrompt}\n\n${PROMPT_JSON_INSTRUCTIONS}`
    });

    let lastSnap = await getPageSnapshot(state.targetTabId);
    const messages = [
      buildSystemMsg(),
      ...history,
      {
        role: 'user',
        content: `Task: ${task}\n\nCurrent Browser State:\n${formatSnapshotForPrompt(lastSnap, compactContext)}`
      }
    ];

    async function runSingleToolAction(fnName, fnArgs) {
      if (settings.confirmSensitive && onConfirmAction) {
        const risky = fnName === 'click_element' || fnName === 'type_text' || fnName === 'select_option';
        if (risky) {
          const approved = await onConfirmAction(fnName, fnArgs);
          if (!approved) {
            onEvent({ type: 'action_result', name: fnName, ok: false, detail: 'Skipped by user' });
            return { ok: false, error: 'User declined this action. Ask or choose another approach.' };
          }
        }
      }

      onEvent({ type: 'action', name: fnName, args: fnArgs });
      const rawResult = await executeBrowserTool(state, fnName, fnArgs);
      const result = (rawResult && typeof rawResult === 'object')
        ? rawResult
        : { ok: false, error: 'Action returned no result.' };

      if (result.ok !== false) {
        actionsExecuted++;
      }

      onEvent({
        type: 'action_result',
        name: fnName,
        ok: result.ok !== false,
        detail: result.message || result.error || (result.text ? `Extracted ${result.text.length} chars` : 'OK')
      });

      lastSnap = await getPageSnapshot(state.targetTabId);
      return result;
    }

    function shouldRejectPrematureDone(summaryText) {
      if (actionsExecuted > 0 || nudgedNoAction) return false;
      return looksLikeActionTask(task) || claimsActionTaken(summaryText) || !usingTools;
    }

    function buildNoActionCorrection() {
      nudgedNoAction = true;
      return `ACTION REQUIRED: You have executed 0 browser actions so far, so nothing in the browser has changed (URL is still ${lastSnap?.url || 'the same page'}). Do NOT claim you opened, clicked, or displayed anything without calling a browser tool first. Look at the Interactive Elements in the snapshot (or scroll_page("down") if the target link is lower on the page) and execute the needed action now.`;
    }

    for (let step = 1; step <= maxSteps; step++) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      onEvent({ type: 'status', text: `Step ${step}/${maxSteps}: Thinking...` });
      messages[0] = buildSystemMsg();

      let assistantMsg;
      try {
        assistantMsg = await callLLM({
          endpoint: settings.endpoint,
          apiKey: settings.apiKey,
          model: settings.model,
          messages: pruneMessages(messages, compactContext),
          useTools: usingTools,
          signal
        });
      } catch (err) {
        if (toolMode === 'auto' && usingTools && isToolsUnsupportedError(err)) {
          usingTools = false;
          messages[0] = buildSystemMsg();
          onEvent({ type: 'thought', text: 'Model does not support native tool-calling; switching to Prompt JSON mode.' });
          assistantMsg = await callLLM({
            endpoint: settings.endpoint,
            apiKey: settings.apiKey,
            model: settings.model,
            messages: pruneMessages(messages, compactContext),
            useTools: false,
            signal
          });
        } else {
          throw err;
        }
      }

      messages.push(assistantMsg);

      // 1) Native OpenAI tool_calls
      const toolCalls = Array.isArray(assistantMsg.tool_calls) && assistantMsg.tool_calls.length > 0
        ? assistantMsg.tool_calls
        : null;

      if (toolCalls) {
        if (assistantMsg.content && assistantMsg.content.trim()) {
          onEvent({ type: 'thought', text: assistantMsg.content.trim() });
        }

        for (const tc of toolCalls) {
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

          const fnName = tc.function?.name;
          let fnArgs = {};
          try {
            fnArgs = typeof tc.function?.arguments === 'string'
              ? JSON.parse(tc.function.arguments)
              : (tc.function?.arguments || {});
          } catch {
            fnArgs = {};
          }

          if (fnName === 'done') {
            const summaryText = fnArgs.summary || 'Task completed.';
            if (shouldRejectPrematureDone(summaryText)) {
              onEvent({ type: 'thought', text: 'Agent tried to finish without acting — prompting it to execute the browser action.' });
              messages.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: JSON.stringify({ ok: false, error: buildNoActionCorrection() })
              });
              continue;
            }
            onEvent({ type: 'done', summary: summaryText });
            return;
          }

          const result = await runSingleToolAction(fnName, fnArgs);
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify({
              actionResult: result,
              currentPage: formatSnapshotForPrompt(lastSnap, compactContext)
            })
          });
        }
        continue;
      }

      // 2) Fallback / Prompt JSON Mode
      const parsedAction = parseTextAction(assistantMsg.content || '');
      if (parsedAction) {
        if (parsedAction.thought) {
          onEvent({ type: 'thought', text: parsedAction.thought });
        }

        const { name: fnName, args: fnArgs } = parsedAction;
        if (fnName === 'done') {
          const summaryText = fnArgs.summary || 'Task completed.';
          if (shouldRejectPrematureDone(summaryText)) {
            onEvent({ type: 'thought', text: 'Agent tried to finish without acting — prompting it to execute the browser action.' });
            messages.push({ role: 'user', content: buildNoActionCorrection() });
            continue;
          }
          onEvent({ type: 'done', summary: summaryText });
          return;
        }

        const result = await runSingleToolAction(fnName, fnArgs);
        messages.push({
          role: 'user',
          content: `Observation:\nAction Result: ${JSON.stringify(result)}\n\nCurrent Browser State:\n${formatSnapshotForPrompt(lastSnap, compactContext)}`
        });
        continue;
      }

      // 3) Plain text final response
      const finalText = (assistantMsg.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      if (shouldRejectPrematureDone(finalText)) {
        onEvent({ type: 'thought', text: 'Agent replied with text without acting — prompting it to execute a browser action.' });
        messages.push({
          role: 'user',
          content: usingTools
            ? buildNoActionCorrection()
            : `${buildNoActionCorrection()}\n\nRemember: output ONLY a valid JSON object like {"thought": "...", "action": "click_element", "args": {"id": 12}}.`
        });
        continue;
      }

      onEvent({ type: 'done', summary: finalText || 'Task finished.' });
      return;
    }

    onEvent({ type: 'done', summary: `Reached maximum step limit (${maxSteps}). You can send a follow-up message to continue.` });
  }
};
