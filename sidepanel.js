const statusBadge = document.getElementById('status-badge');
const settingsPanel = document.getElementById('settings-panel');
const settingsToggleBtn = document.getElementById('settings-toggle-btn');
const closeSettingsBtn = document.getElementById('close-settings-btn');
const clearBtn = document.getElementById('clear-btn');

const endpointInput = document.getElementById('endpoint-input');
const apikeyInput = document.getElementById('apikey-input');
const modelInput = document.getElementById('model-input');
const modelSuggestions = document.getElementById('model-suggestions');
const fetchModelsBtn = document.getElementById('fetch-models-btn');
const connStatus = document.getElementById('conn-status');
const maxstepsInput = document.getElementById('maxsteps-input');
const toolmodeSelect = document.getElementById('toolmode-select');
const compactCheckbox = document.getElementById('compact-checkbox');
const confirmCheckbox = document.getElementById('confirm-checkbox');
const toggleKeyBtn = document.getElementById('toggle-key-btn');
const saveSettingsBtn = document.getElementById('save-settings-btn');
const savedMsg = document.getElementById('settings-saved-msg');

const chatLog = document.getElementById('chat-log');
const promptInput = document.getElementById('prompt-input');
const sendBtn = document.getElementById('send-btn');
const stopBtn = document.getElementById('stop-btn');

const approvalBar = document.getElementById('approval-bar');
const approvalText = document.getElementById('approval-text');
const approveBtn = document.getElementById('approve-btn');
const denyBtn = document.getElementById('deny-btn');

const DEFAULT_SETTINGS = {
  endpoint: 'https://api.openai.com/v1/chat/completions',
  apiKey: '',
  model: 'gpt-4o-mini',
  maxSteps: 15,
  toolMode: 'auto',
  compactContext: false,
  confirmSensitive: false
};

const KNOWN_CLOUD_HOSTS = new Set([
  'api.openai.com',
  'openrouter.ai',
  'generativelanguage.googleapis.com',
  'api.groq.com',
  'api.anthropic.com',
  'api.together.xyz'
]);

let currentTabId = null;
let port = null;
let isRunning = false;
let lastActionChipEl = null;

function isKnownCloudEndpoint(urlStr) {
  try {
    return KNOWN_CLOUD_HOSTS.has(new URL(urlStr).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function getWelcomeHTML() {
  return `
    <div class="welcome-card">
      <h2>Ready to browse for you</h2>
      <p>This sidebar is dedicated to this tab only. Supports cloud APIs and local models (Ollama, LM Studio, llama.cpp).</p>
      <div class="examples">
        <button class="example-btn" data-prompt="Summarize the main points of this page.">Summarize this page</button>
        <button class="example-btn" data-prompt="Go to google.com and search for 'best ergonomic keyboards 2026', then list the top 3 results.">Search Google &amp; list top 3</button>
        <button class="example-btn" data-prompt="Find the pricing or contact link on this page and open it.">Find pricing/contact page</button>
      </div>
    </div>
  `;
}

async function resolveTabId() {
  const params = new URLSearchParams(window.location.search);
  const paramId = Number(params.get('tabId'));
  if (Number.isFinite(paramId) && paramId > 0) return paramId;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id || null;
}

async function loadSettings() {
  const stored = await chrome.storage.local.get('aiAgentSettings');
  const s = { ...DEFAULT_SETTINGS, ...(stored.aiAgentSettings || {}) };
  endpointInput.value = s.endpoint;
  apikeyInput.value = s.apiKey;
  modelInput.value = s.model;
  maxstepsInput.value = s.maxSteps;
  toolmodeSelect.value = s.toolMode || 'auto';
  compactCheckbox.checked = Boolean(s.compactContext);
  confirmCheckbox.checked = Boolean(s.confirmSensitive);
  return s;
}

async function saveSettings() {
  const s = {
    endpoint: endpointInput.value.trim() || DEFAULT_SETTINGS.endpoint,
    apiKey: apikeyInput.value.trim(),
    model: modelInput.value.trim() || DEFAULT_SETTINGS.model,
    maxSteps: Math.min(Math.max(Number(maxstepsInput.value) || 15, 1), 50),
    toolMode: toolmodeSelect.value || 'auto',
    compactContext: compactCheckbox.checked,
    confirmSensitive: confirmCheckbox.checked
  };
  await chrome.storage.local.set({ aiAgentSettings: s });
  savedMsg.classList.remove('hidden');
  setTimeout(() => savedMsg.classList.add('hidden'), 1800);
  return s;
}

function setStatus(status, statusText) {
  isRunning = status === 'running';
  statusBadge.textContent = statusText || 'Idle';
  statusBadge.className = `status-badge ${status || 'idle'}`;
  if (isRunning) {
    sendBtn.classList.add('hidden');
    stopBtn.classList.remove('hidden');
  } else {
    stopBtn.classList.add('hidden');
    sendBtn.classList.remove('hidden');
  }
}

function scrollToBottom() {
  chatLog.scrollTop = chatLog.scrollHeight;
}

function removeWelcome() {
  const welcome = chatLog.querySelector('.welcome-card');
  if (welcome) welcome.remove();
}

function renderEntry(entry) {
  if (!entry) return;
  removeWelcome();

  if (entry.kind === 'action') {
    const div = document.createElement('div');
    div.className = `action-chip ${entry.state === 'ok' ? 'ok' : entry.state === 'fail' ? 'fail' : ''}`;
    div.textContent = entry.label;
    chatLog.appendChild(div);
    lastActionChipEl = div;
  } else {
    const div = document.createElement('div');
    div.className = `msg ${entry.kind}`;
    div.textContent = entry.text;
    chatLog.appendChild(div);
  }
  scrollToBottom();
}

function renderFullState(state) {
  setStatus(state.status, state.statusText);
  chatLog.innerHTML = '';
  lastActionChipEl = null;

  if (!state.logs || state.logs.length === 0) {
    chatLog.innerHTML = getWelcomeHTML();
    bindExampleButtons();
  } else {
    state.logs.forEach(renderEntry);
  }

  if (state.pendingApproval) {
    approvalText.textContent = state.pendingApproval.text;
    approvalBar.classList.remove('hidden');
  } else {
    approvalBar.classList.add('hidden');
  }
}

function connectToBackground() {
  if (!currentTabId) return;
  port = chrome.runtime.connect({ name: `sidepanel:${currentTabId}` });

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'sync') {
      renderFullState(msg.state);
    } else if (msg.type === 'status') {
      setStatus(msg.status, msg.statusText);
    } else if (msg.type === 'log') {
      renderEntry(msg.entry);
    } else if (msg.type === 'update_last_action' && msg.entry) {
      if (lastActionChipEl) {
        lastActionChipEl.className = `action-chip ${msg.entry.state === 'ok' ? 'ok' : msg.entry.state === 'fail' ? 'fail' : ''}`;
        lastActionChipEl.textContent = msg.entry.label;
        scrollToBottom();
      }
    } else if (msg.type === 'approval_request') {
      approvalText.textContent = msg.text;
      approvalBar.classList.remove('hidden');
    } else if (msg.type === 'approval_clear') {
      approvalBar.classList.add('hidden');
    }
  });

  port.onDisconnect.addListener(() => {
    port = null;
    setTimeout(connectToBackground, 300);
  });
}

async function runPrompt(taskText) {
  const task = (taskText || '').trim();
  if (!task || isRunning) return;

  const settings = await loadSettings();
  if (!settings.apiKey && isKnownCloudEndpoint(settings.endpoint)) {
    settingsPanel.classList.remove('hidden');
    renderEntry({ kind: 'error', text: 'Please enter your API key in Settings for this cloud provider (or switch to a local endpoint like Ollama / LM Studio).' });
    return;
  }

  promptInput.value = '';
  promptInput.style.height = 'auto';

  if (!port) connectToBackground();
  port.postMessage({ type: 'start_task', task, settings });
}

function bindExampleButtons() {
  document.querySelectorAll('.example-btn').forEach(btn => {
    btn.addEventListener('click', () => runPrompt(btn.dataset.prompt));
  });
}

async function handleFetchModels() {
  fetchModelsBtn.disabled = true;
  fetchModelsBtn.textContent = '...';
  connStatus.className = 'conn-status';
  connStatus.textContent = 'Checking connection & fetching models...';
  connStatus.classList.remove('hidden');

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'fetch_models',
      endpoint: endpointInput.value.trim(),
      apiKey: apikeyInput.value.trim()
    });

    if (res && res.ok) {
      modelSuggestions.innerHTML = '';
      (res.models || []).forEach(id => {
        const opt = document.createElement('option');
        opt.value = id;
        modelSuggestions.appendChild(opt);
      });
      if (res.models && res.models.length > 0 && (!modelInput.value.trim() || modelInput.value === 'local-model' || modelInput.value === 'gpt-4o-mini')) {
        modelInput.value = res.models[0];
      }
      connStatus.className = 'conn-status ok';
      connStatus.textContent = res.models?.length
        ? `Connected! Found ${res.models.length} model(s): ${res.models.slice(0, 5).join(', ')}${res.models.length > 5 ? '...' : ''}`
        : 'Connected, but server returned 0 models.';
    } else {
      connStatus.className = 'conn-status fail';
      connStatus.textContent = res?.error || 'Could not fetch models.';
    }
  } catch (err) {
    connStatus.className = 'conn-status fail';
    connStatus.textContent = err?.message || 'Connection check failed.';
  } finally {
    fetchModelsBtn.disabled = false;
    fetchModelsBtn.textContent = 'Fetch';
  }
}

// UI event bindings
settingsToggleBtn.addEventListener('click', () => {
  settingsPanel.classList.toggle('hidden');
});

closeSettingsBtn.addEventListener('click', () => {
  settingsPanel.classList.add('hidden');
});

toggleKeyBtn.addEventListener('click', () => {
  const isPass = apikeyInput.type === 'password';
  apikeyInput.type = isPass ? 'text' : 'password';
  toggleKeyBtn.textContent = isPass ? 'Hide' : 'Show';
});

document.querySelectorAll('.preset-chip').forEach(btn => {
  btn.addEventListener('click', () => {
    endpointInput.value = btn.dataset.endpoint;
    modelInput.value = btn.dataset.model;
    const isLocal = btn.dataset.local === 'true';
    compactCheckbox.checked = isLocal;
    connStatus.classList.add('hidden');
  });
});

fetchModelsBtn.addEventListener('click', handleFetchModels);
saveSettingsBtn.addEventListener('click', saveSettings);

clearBtn.addEventListener('click', () => {
  if (!port) connectToBackground();
  if (port) port.postMessage({ type: 'clear_session' });
});

sendBtn.addEventListener('click', () => runPrompt(promptInput.value));

stopBtn.addEventListener('click', () => {
  if (port) port.postMessage({ type: 'stop_task' });
});

approveBtn.addEventListener('click', () => {
  approvalBar.classList.add('hidden');
  if (port) port.postMessage({ type: 'approval_response', approved: true });
});

denyBtn.addEventListener('click', () => {
  approvalBar.classList.add('hidden');
  if (port) port.postMessage({ type: 'approval_response', approved: false });
});

promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    runPrompt(promptInput.value);
  }
});

promptInput.addEventListener('input', () => {
  promptInput.style.height = 'auto';
  promptInput.style.height = Math.min(promptInput.scrollHeight, 120) + 'px';
});

(async () => {
  await loadSettings();
  currentTabId = await resolveTabId();
  connectToBackground();
  bindExampleButtons();
})();
