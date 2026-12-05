importScripts('agent.js');

// Disable global shared side panel ONLY on install/startup (never on SW wakeup!)
function disableGlobalSidePanel() {
  if (!chrome.sidePanel) return;
  if (chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(console.error);
  }
  if (chrome.sidePanel.setOptions) {
    chrome.sidePanel.setOptions({ enabled: false }).catch(console.error);
  }
}

chrome.runtime.onInstalled.addListener(disableGlobalSidePanel);
chrome.runtime.onStartup.addListener(disableGlobalSidePanel);

// Open a dedicated side panel bound ONLY to the clicked tab
chrome.action.onClicked.addListener((tab) => {
  if (!tab?.id) return;
  chrome.sidePanel.setOptions({
    tabId: tab.id,
    path: `sidepanel.html?tabId=${tab.id}`,
    enabled: true
  }).catch(console.error);
  chrome.sidePanel.open({ tabId: tab.id }).catch((err) => {
    console.error('Failed to open per-tab side panel:', err);
  });
});

// Per-tab isolated agent sessions (in-memory + persisted in chrome.storage.local)
const sessions = new Map();
const sessionLoadPromises = new Map();
let keepAliveTimer = null;

function sessionStorageKey(tabId) {
  return `tabSession_${tabId}`;
}

async function persistSession(session) {
  try {
    await chrome.storage.local.set({
      [sessionStorageKey(session.tabId)]: {
        logs: session.logs,
        history: session.history,
        status: session.status === 'running' ? 'idle' : session.status,
        statusText: session.status === 'running' ? 'Idle' : session.statusText
      }
    });
  } catch (err) {
    console.error('Failed to persist session:', err);
  }
}

async function getOrCreateSession(tabId) {
  const existing = sessions.get(tabId);
  if (existing) return existing;

  if (sessionLoadPromises.has(tabId)) {
    return sessionLoadPromises.get(tabId);
  }

  const loadPromise = (async () => {
    const key = sessionStorageKey(tabId);
    let saved = null;
    try {
      const data = await chrome.storage.local.get(key);
      saved = data?.[key] || null;
    } catch {
      saved = null;
    }

    const s = {
      tabId,
      status: saved?.status || 'idle',
      statusText: saved?.statusText || 'Idle',
      logs: Array.isArray(saved?.logs) ? saved.logs : [],
      history: Array.isArray(saved?.history) ? saved.history : [],
      abortController: null,
      pendingApproval: null,
      port: null
    };
    sessions.set(tabId, s);
    sessionLoadPromises.delete(tabId);
    return s;
  })();

  sessionLoadPromises.set(tabId, loadPromise);
  return loadPromise;
}

function updateKeepAlive() {
  const anyRunning = Array.from(sessions.values()).some(s => s.status === 'running');
  if (anyRunning && !keepAliveTimer) {
    keepAliveTimer = setInterval(() => {
      chrome.runtime.getPlatformInfo(() => {});
    }, 20000);
  } else if (!anyRunning && keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

function serializeSession(s) {
  return {
    tabId: s.tabId,
    status: s.status,
    statusText: s.statusText,
    logs: s.logs,
    pendingApproval: s.pendingApproval ? { text: s.pendingApproval.text } : null
  };
}

function pushToPanel(session, payload) {
  if (session.port) {
    try {
      session.port.postMessage(payload);
    } catch {
      session.port = null;
    }
  }
}

function appendLog(session, entry) {
  session.logs.push(entry);
  if (session.logs.length > 200) {
    session.logs = session.logs.slice(-200);
  }
  pushToPanel(session, { type: 'log', entry });
  persistSession(session);
}

function setSessionStatus(session, status, statusText) {
  session.status = status;
  session.statusText = statusText;
  updateKeepAlive();
  pushToPanel(session, { type: 'status', status, statusText });
  if (status !== 'running') {
    persistSession(session);
  }
}

async function startTabTask(tabId, task, settings) {
  const session = await getOrCreateSession(tabId);
  if (session.status === 'running') return;

  appendLog(session, { kind: 'user', text: task });
  session.abortController = new AbortController();
  setSessionStatus(session, 'running', 'Running');

  let finalSummary = '';

  try {
    await globalThis.AIAgentRunner.runTask({
      tabId,
      task,
      history: session.history,
      settings,
      signal: session.abortController.signal,
      onConfirmAction: (fnName, fnArgs) => {
        return new Promise((resolve) => {
          const text = `Allow ${fnName}(${JSON.stringify(fnArgs)})?`;
          session.pendingApproval = { text, resolve };
          pushToPanel(session, { type: 'approval_request', text });
        });
      },
      onEvent: (ev) => {
        if (ev.type === 'status') {
          setSessionStatus(session, 'running', ev.text);
        } else if (ev.type === 'thought') {
          appendLog(session, { kind: 'thought', text: ev.text });
        } else if (ev.type === 'action') {
          const argPreview = Object.keys(ev.args || {}).length ? JSON.stringify(ev.args) : '';
          const shortArgs = argPreview.length > 70 ? argPreview.slice(0, 70) + '...' : argPreview;
          appendLog(session, {
            kind: 'action',
            name: ev.name,
            label: `▶ ${ev.name}(${shortArgs})`,
            state: 'pending'
          });
        } else if (ev.type === 'action_result') {
          for (let i = session.logs.length - 1; i >= 0; i--) {
            if (session.logs[i].kind === 'action' && session.logs[i].state === 'pending') {
              session.logs[i].state = ev.ok ? 'ok' : 'fail';
              session.logs[i].label += ` → ${ev.ok ? '✓' : '✗'} ${ev.detail}`;
              pushToPanel(session, { type: 'update_last_action', entry: session.logs[i] });
              persistSession(session);
              break;
            }
          }
        } else if (ev.type === 'done') {
          finalSummary = ev.summary;
          appendLog(session, { kind: 'done', text: ev.summary });
        }
      }
    });

    if (finalSummary) {
      session.history.push({ role: 'user', content: task });
      session.history.push({ role: 'assistant', content: finalSummary });
      if (session.history.length > 12) {
        session.history = session.history.slice(-12);
      }
    }
    setSessionStatus(session, 'idle', 'Idle');
    await persistSession(session);
  } catch (err) {
    if (err.name === 'AbortError') {
      appendLog(session, { kind: 'error', text: 'Stopped by user.' });
      setSessionStatus(session, 'idle', 'Stopped');
    } else {
      appendLog(session, { kind: 'error', text: `Error: ${err?.message || String(err)}` });
      setSessionStatus(session, 'error', 'Error');
    }
    await persistSession(session);
  } finally {
    session.abortController = null;
    if (session.pendingApproval) {
      session.pendingApproval.resolve(false);
      session.pendingApproval = null;
      pushToPanel(session, { type: 'approval_clear' });
    }
    updateKeepAlive();
  }
}

function stopTabTask(tabId) {
  const session = sessions.get(tabId);
  if (!session) return;
  if (session.pendingApproval) {
    session.pendingApproval.resolve(false);
    session.pendingApproval = null;
    pushToPanel(session, { type: 'approval_clear' });
  }
  if (session.abortController) {
    session.abortController.abort();
  }
}

async function clearTabSession(tabId) {
  stopTabTask(tabId);
  const session = await getOrCreateSession(tabId);
  session.logs = [];
  session.history = [];
  session.status = 'idle';
  session.statusText = 'Idle';
  updateKeepAlive();
  await chrome.storage.local.remove(sessionStorageKey(tabId)).catch(() => {});
  pushToPanel(session, { type: 'sync', state: serializeSession(session) });
}

chrome.runtime.onConnect.addListener((port) => {
  if (!port.name.startsWith('sidepanel:')) return;
  const tabId = Number(port.name.split(':')[1]);
  if (!Number.isFinite(tabId)) return;

  const readyPromise = getOrCreateSession(tabId).then((session) => {
    session.port = port;
    pushToPanel(session, { type: 'sync', state: serializeSession(session) });
    return session;
  });

  port.onMessage.addListener(async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const session = await readyPromise;
    if (msg.type === 'start_task') {
      startTabTask(tabId, msg.task, msg.settings);
    } else if (msg.type === 'stop_task') {
      stopTabTask(tabId);
    } else if (msg.type === 'clear_session') {
      clearTabSession(tabId);
    } else if (msg.type === 'approval_response') {
      if (session.pendingApproval) {
        const resolve = session.pendingApproval.resolve;
        session.pendingApproval = null;
        pushToPanel(session, { type: 'approval_clear' });
        resolve(Boolean(msg.approved));
      }
    }
  });

  port.onDisconnect.addListener(async () => {
    const session = await readyPromise;
    if (session.port === port) {
      session.port = null;
    }
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'fetch_models') {
    globalThis.AIAgentRunner.fetchModels({
      endpoint: msg.endpoint,
      apiKey: msg.apiKey
    })
      .then(res => sendResponse(res))
      .catch(err => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const session = sessions.get(tabId);
  if (session) {
    if (session.abortController) session.abortController.abort();
    if (session.pendingApproval) session.pendingApproval.resolve(false);
    sessions.delete(tabId);
    updateKeepAlive();
  }
  chrome.storage.local.remove(sessionStorageKey(tabId)).catch(() => {});
});
