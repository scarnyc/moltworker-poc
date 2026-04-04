/**
 * Kanban Board — Self-contained single-page web application.
 *
 * Returns a complete HTML document with inline CSS and JavaScript.
 * Communicates with REST API endpoints at /board/api/tasks.
 * Auth via Bearer token (extracted from URL param or manual entry).
 *
 * Security: All dynamic content is escaped via escapeHtml/escapeAttr
 * before DOM insertion. No raw user input reaches innerHTML.
 */

export function renderBoardHtml(): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Task Board</title>
<style>
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

:root {
  --bg: #0f172a;
  --col-bg: #1e293b;
  --card-bg: #334155;
  --card-hover: #3e4f6a;
  --text: #f1f5f9;
  --text-secondary: #94a3b8;
  --text-muted: #64748b;
  --border: #475569;
  --critical: #ef4444;
  --high: #f97316;
  --medium: #eab308;
  --low: #3b82f6;
  --someday: #64748b;
  --done: #22c55e;
  --radius: 8px;
  --transition: 200ms ease;
}

html, body {
  height: 100%;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
  background: var(--bg);
  color: var(--text);
  overflow: hidden;
}

/* Custom scrollbar */
::-webkit-scrollbar { width: 6px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--text-muted); border-radius: 3px; }
::-webkit-scrollbar-thumb:hover { background: var(--text-secondary); }

/* ---- Login Screen ---- */
.login-screen {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100vh;
  background: var(--bg);
}
.login-card {
  background: var(--col-bg);
  border-radius: 12px;
  padding: 40px;
  width: 360px;
  box-shadow: 0 20px 60px rgba(0,0,0,0.4);
  text-align: center;
}
.login-card h1 {
  font-size: 24px;
  margin-bottom: 8px;
  background: linear-gradient(135deg, #60a5fa, #a78bfa);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
}
.login-card p {
  color: var(--text-secondary);
  font-size: 14px;
  margin-bottom: 24px;
}
.login-card input {
  width: 100%;
  padding: 12px 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--text);
  font-size: 14px;
  outline: none;
  transition: border-color var(--transition);
  margin-bottom: 16px;
}
.login-card input:focus { border-color: #60a5fa; }
.login-card button {
  width: 100%;
  padding: 12px;
  background: linear-gradient(135deg, #3b82f6, #6366f1);
  color: white;
  border: none;
  border-radius: var(--radius);
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  transition: opacity var(--transition);
}
.login-card button:hover { opacity: 0.9; }

/* ---- Loading Spinner ---- */
.loading-overlay {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg);
  z-index: 1000;
}
.spinner {
  width: 40px;
  height: 40px;
  border: 3px solid var(--border);
  border-top-color: #60a5fa;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

/* ---- App Layout ---- */
.app {
  display: flex;
  flex-direction: column;
  height: 100vh;
}
.app-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 24px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.app-title {
  font-size: 22px;
  font-weight: 700;
  background: linear-gradient(135deg, #60a5fa, #a78bfa, #f472b6);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
}
.app-subtitle {
  color: var(--text-muted);
  font-size: 13px;
  margin-left: 12px;
}

/* ---- Board Grid ---- */
.board {
  display: grid;
  grid-template-columns: repeat(6, minmax(280px, 1fr));
  gap: 12px;
  padding: 16px 24px 24px;
  flex: 1;
  overflow-x: auto;
  overflow-y: hidden;
}

/* ---- Column ---- */
.column {
  display: flex;
  flex-direction: column;
  background: var(--col-bg);
  border-radius: var(--radius);
  min-height: 0;
  overflow: hidden;
}
.column-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 16px;
  border-bottom: 1px solid rgba(255,255,255,0.06);
  flex-shrink: 0;
}
.column-header-left {
  display: flex;
  align-items: center;
  gap: 8px;
}
.column-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  flex-shrink: 0;
}
.column-name {
  font-size: 13px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}
.column-count {
  font-size: 12px;
  color: var(--text-muted);
  background: rgba(255,255,255,0.06);
  padding: 2px 8px;
  border-radius: 10px;
  min-width: 24px;
  text-align: center;
}
.column-body {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
}
.column-body.drag-over {
  background: rgba(255,255,255,0.03);
}
.column-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 80px;
  color: var(--text-muted);
  font-size: 13px;
  font-style: italic;
}

/* ---- Drop Indicator ---- */
.drop-indicator {
  height: 3px;
  border-radius: 2px;
  margin: 2px 4px;
  transition: opacity 100ms ease;
  opacity: 0;
}
.drop-indicator.visible {
  opacity: 1;
}

/* ---- Card ---- */
.card {
  position: relative;
  background: var(--card-bg);
  border-radius: 6px;
  padding: 12px 14px;
  margin-bottom: 6px;
  border-left: 3px solid var(--border);
  cursor: grab;
  transition: box-shadow var(--transition), transform var(--transition), opacity var(--transition);
  user-select: none;
}
.card:hover {
  box-shadow: 0 4px 16px rgba(0,0,0,0.3);
  transform: translateY(-1px);
  background: var(--card-hover);
}
.card.dragging {
  opacity: 0.5;
  transform: scale(0.98);
}
.card.done-card {
  opacity: 0.6;
}
.card.done-card:hover {
  opacity: 0.8;
}
.card-title {
  font-size: 14px;
  font-weight: 500;
  line-height: 1.4;
  margin-bottom: 4px;
  word-break: break-word;
}
.card-body-preview {
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  margin-bottom: 6px;
}
.card-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.tag-pill {
  font-size: 10px;
  padding: 2px 8px;
  border-radius: 10px;
  background: rgba(96, 165, 250, 0.15);
  color: #93c5fd;
  font-weight: 500;
}
.card-delete {
  position: absolute;
  top: 8px;
  right: 8px;
  width: 24px;
  height: 24px;
  border: none;
  background: rgba(239, 68, 68, 0.15);
  color: #fca5a5;
  border-radius: 4px;
  cursor: pointer;
  font-size: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0;
  transition: opacity var(--transition), background var(--transition);
}
.card:hover .card-delete { opacity: 1; }
.card-delete:hover { background: rgba(239, 68, 68, 0.3); }

/* Card Actions Menu */
.card-actions {
  position: absolute;
  top: 8px;
  right: 36px;
  width: 24px;
  height: 24px;
  border: none;
  background: rgba(148, 163, 184, 0.15);
  color: var(--text-secondary);
  border-radius: 4px;
  cursor: pointer;
  font-size: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0;
  transition: opacity var(--transition), background var(--transition);
}
.card:hover .card-actions { opacity: 1; }
.card-actions:hover { background: rgba(148, 163, 184, 0.3); }

.actions-menu {
  position: fixed;
  background: var(--col-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 8px 32px rgba(0,0,0,0.4);
  z-index: 100;
  min-width: 180px;
  padding: 4px 0;
  animation: fadeIn 100ms ease;
}
.actions-menu button, .actions-sheet button {
  display: flex;
  align-items: center;
  width: 100%;
  background: none;
  border: none;
  color: var(--text);
  cursor: pointer;
  text-align: left;
  font-family: inherit;
}
.actions-menu button {
  gap: 8px;
  padding: 8px 14px;
  font-size: 13px;
  transition: background 100ms ease;
}
.actions-menu button:hover { background: rgba(255,255,255,0.06); }
.actions-menu button:disabled, .actions-sheet button:disabled {
  color: var(--text-muted);
  cursor: default;
}
.actions-menu button:disabled:hover { background: none; }
.actions-menu .menu-dot, .actions-sheet .menu-dot {
  border-radius: 50%;
  flex-shrink: 0;
}
.actions-menu .menu-dot { width: 8px; height: 8px; }
.actions-sheet .menu-dot { width: 10px; height: 10px; }
.actions-menu .menu-separator, .actions-sheet .menu-separator {
  height: 1px;
  background: var(--border);
  margin: 4px 0;
}

/* Bottom sheet on mobile */
.actions-sheet-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0,0,0,0.5);
  z-index: 99;
  animation: fadeIn 100ms ease;
}
.actions-sheet {
  position: fixed;
  bottom: 0;
  left: 0;
  right: 0;
  background: var(--col-bg);
  border-top-left-radius: 16px;
  border-top-right-radius: 16px;
  padding: 8px 0 env(safe-area-inset-bottom, 16px);
  z-index: 100;
  animation: sheetUp 200ms ease;
  max-height: 70vh;
  overflow-y: auto;
}
@keyframes sheetUp { from { transform: translateY(100%); } to { transform: translateY(0); } }
.actions-sheet .sheet-handle {
  width: 36px;
  height: 4px;
  background: var(--text-muted);
  border-radius: 2px;
  margin: 8px auto 12px;
}
.actions-sheet .sheet-title {
  font-size: 13px;
  color: var(--text-muted);
  padding: 0 16px 8px;
  font-weight: 600;
}
.actions-sheet button {
  gap: 10px;
  padding: 14px 16px;
  font-size: 15px;
}
.actions-sheet button:active { background: rgba(255,255,255,0.06); }

/* ---- Inline Edit ---- */
.card-title-input {
  width: 100%;
  background: var(--bg);
  border: 1px solid #60a5fa;
  border-radius: 4px;
  color: var(--text);
  font-size: 14px;
  font-weight: 500;
  padding: 4px 8px;
  outline: none;
  font-family: inherit;
}

/* ---- Card Detail Modal ---- */
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0,0,0,0.6);
  z-index: 500;
  display: flex;
  align-items: center;
  justify-content: center;
  animation: fadeIn 150ms ease;
}
@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
.modal-card {
  background: var(--col-bg);
  border-radius: 12px;
  width: 520px;
  max-width: 90vw;
  max-height: 80vh;
  overflow-y: auto;
  padding: 28px;
  box-shadow: 0 24px 80px rgba(0,0,0,0.5);
  animation: slideUp 200ms ease;
}
@keyframes slideUp { from { transform: translateY(16px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
.modal-label {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  color: var(--text-muted);
  margin-bottom: 6px;
  margin-top: 16px;
}
.modal-label:first-child { margin-top: 0; }
.modal-input {
  width: 100%;
  padding: 10px 12px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  color: var(--text);
  font-size: 14px;
  font-family: inherit;
  outline: none;
  transition: border-color var(--transition);
}
.modal-input:focus { border-color: #60a5fa; }
textarea.modal-input {
  min-height: 100px;
  resize: vertical;
}
.modal-actions {
  display: flex;
  gap: 8px;
  margin-top: 20px;
  justify-content: flex-end;
}
.btn {
  padding: 8px 18px;
  border-radius: 6px;
  border: none;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: opacity var(--transition);
}
.btn:hover { opacity: 0.85; }
.btn-primary {
  background: linear-gradient(135deg, #3b82f6, #6366f1);
  color: white;
}
.btn-ghost {
  background: transparent;
  color: var(--text-secondary);
  border: 1px solid var(--border);
}

/* ---- Add Card ---- */
.add-card-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  padding: 10px;
  margin-top: 4px;
  background: transparent;
  border: 1px dashed rgba(255,255,255,0.1);
  border-radius: 6px;
  color: var(--text-muted);
  font-size: 13px;
  cursor: pointer;
  transition: background var(--transition), color var(--transition), border-color var(--transition);
  flex-shrink: 0;
}
.add-card-btn:hover {
  background: rgba(255,255,255,0.04);
  color: var(--text-secondary);
  border-color: rgba(255,255,255,0.2);
}
.add-card-form {
  padding: 8px;
  flex-shrink: 0;
}
.add-card-input {
  width: 100%;
  padding: 10px 12px;
  background: var(--bg);
  border: 1px solid #60a5fa;
  border-radius: 6px;
  color: var(--text);
  font-size: 13px;
  outline: none;
  font-family: inherit;
}

/* ---- Toast ---- */
.toast-container {
  position: fixed;
  bottom: 20px;
  right: 20px;
  z-index: 2000;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.toast {
  padding: 12px 20px;
  border-radius: var(--radius);
  font-size: 13px;
  color: white;
  box-shadow: 0 8px 24px rgba(0,0,0,0.3);
  animation: toastIn 200ms ease;
  max-width: 360px;
}
.toast.error { background: #dc2626; }
.toast.success { background: #16a34a; }
@keyframes toastIn { from { transform: translateX(20px); opacity: 0; } to { transform: translateX(0); opacity: 1; } }
.toast.removing { animation: toastOut 200ms ease forwards; }
@keyframes toastOut { to { transform: translateX(20px); opacity: 0; } }

/* ---- Focus / A11y ---- */
.card:focus-visible {
  outline: 2px solid #60a5fa;
  outline-offset: 2px;
}

/* ---- Column Tabs (mobile) ---- */
.column-tabs {
  display: none;
  overflow-x: auto;
  gap: 6px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
  -webkit-overflow-scrolling: touch;
}
.column-tabs::-webkit-scrollbar { display: none; }
.column-tab {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 20px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  font-family: inherit;
  transition: background var(--transition), color var(--transition), border-color var(--transition);
}
.column-tab:hover { background: rgba(255,255,255,0.04); }
.column-tab.active {
  background: rgba(255,255,255,0.08);
  color: var(--text);
  border-color: var(--text-muted);
}
.column-tab .tab-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}
.column-tab .tab-count {
  font-size: 11px;
  color: var(--text-muted);
}

/* ---- Responsive: Phone ---- */
@media (max-width: 640px) {
  .column-tabs { display: flex; }
  .board {
    display: block;
    padding: 8px 12px 16px;
    overflow-x: hidden;
    overflow-y: auto;
  }
  .column { display: none; }
  .column.active-column { display: flex; }
  .app-header { padding: 12px 16px; }
  .app-title { font-size: 18px; }
  .card {
    padding: 14px 16px;
    padding-right: 68px;
    cursor: default;
  }
  .card-actions, .card-delete { opacity: 1; }
  .add-card-btn { padding: 14px; font-size: 14px; }
  .add-card-input { padding: 14px; font-size: 15px; }
  .modal-card {
    width: 100%;
    max-width: 100vw;
    border-radius: 16px 16px 0 0;
    max-height: 90vh;
    margin-top: auto;
  }
  .modal-backdrop {
    align-items: flex-end;
  }
}

/* ---- Responsive: Tablet ---- */
@media (min-width: 641px) and (max-width: 1023px) {
  .board {
    grid-template-columns: repeat(3, minmax(260px, 1fr));
  }
}

/* ---- Touch devices ---- */
@media (hover: none) {
  .card-actions, .card-delete { opacity: 1; }
}
</style>
</head>
<body>
<div id="app"></div>
<div class="toast-container" id="toasts"></div>
<script>
(function() {
  'use strict';

  // ---- Column config ----
  var COLUMNS = [
    { key: 'critical', label: 'Critical', color: '#ef4444' },
    { key: 'high',     label: 'High',     color: '#f97316' },
    { key: 'medium',   label: 'Medium',   color: '#eab308' },
    { key: 'low',      label: 'Low',      color: '#3b82f6' },
    { key: 'someday',  label: 'Someday',  color: '#64748b' },
    { key: 'done',     label: 'Done',     color: '#22c55e' }
  ];
  var COLUMN_COLORS = {};
  COLUMNS.forEach(function(c) { COLUMN_COLORS[c.key] = c.color; });

  // ---- Escape helpers (XSS prevention) ----
  function escapeHtml(str) {
    if (!str) return '';
    var d = document.createElement('div');
    d.textContent = str;
    return d.innerHTML;
  }

  function escapeAttr(str) {
    if (!str) return '';
    return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
              .replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // ---- State ----
  var tasks = new Map();
  var hasSession = false;
  var dragState = null;
  var activeColumnKey = 'critical';
  var mobileQuery = window.matchMedia('(max-width: 640px)');
  function isMobile() { return mobileQuery.matches; }

  // ---- Auth ----
  function initAuth() {
    var params = new URLSearchParams(window.location.search);
    var urlToken = params.get('token');
    if (urlToken) {
      // Token in URL means the server set an HttpOnly cookie on this response.
      // Strip from URL bar — the cookie handles auth from here.
      history.replaceState(null, '', window.location.pathname);
      hasSession = true;
    } else {
      // Check if we have a session by making a lightweight API call
      hasSession = false;
    }
  }

  // ---- API ----
  function apiFetch(url, options) {
    options = options || {};
    var headers = { 'Content-Type': 'application/json' };
    if (options.headers) {
      var oh = options.headers;
      for (var k in oh) { if (oh.hasOwnProperty(k)) headers[k] = oh[k]; }
    }
    options.headers = headers;
    options.credentials = 'same-origin';
    return fetch(url, options).then(function(res) {
      if (!res.ok) {
        return res.text().then(function(t) {
          throw new Error(res.status + ': ' + (t || res.statusText));
        });
      }
      return res.json();
    });
  }

  function fetchTasks() {
    return apiFetch('/board/api/tasks').then(function(data) {
      tasks.clear();
      (data.tasks || []).forEach(function(t) { tasks.set(t.id, t); });
      return tasks;
    });
  }

  function createTask(column, title) {
    return apiFetch('/board/api/tasks', {
      method: 'POST',
      body: JSON.stringify({ title: title, column: column })
    });
  }

  function updateTask(id, fields) {
    return apiFetch('/board/api/tasks/' + encodeURIComponent(id), {
      method: 'PUT',
      body: JSON.stringify(fields)
    });
  }

  function moveTask(id, column, afterId, positionHint) {
    var body = { column: column };
    if (afterId) body.afterId = afterId;
    if (positionHint) body.position = positionHint;
    return apiFetch('/board/api/tasks/' + encodeURIComponent(id) + '/move', {
      method: 'PATCH',
      body: JSON.stringify(body)
    });
  }

  function deleteTask(id) {
    return apiFetch('/board/api/tasks/' + encodeURIComponent(id), { method: 'DELETE' });
  }

  // ---- Toast ----
  function showToast(message, type) {
    type = type || 'error';
    var container = document.getElementById('toasts');
    var el = document.createElement('div');
    el.className = 'toast ' + type;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(function() {
      el.classList.add('removing');
      setTimeout(function() { el.remove(); }, 200);
    }, 3000);
  }

  // ---- Parse tags ----
  function parseTags(tagStr) {
    if (!tagStr) return [];
    try {
      var parsed = JSON.parse(tagStr);
      return Array.isArray(parsed) ? parsed : [];
    } catch(e) {
      console.warn('Malformed tags JSON:', tagStr);
      return [];
    }
  }

  // ---- Safe DOM builder helpers ----
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        if (k === 'className') node.className = attrs[k];
        else if (k === 'style' && typeof attrs[k] === 'string') node.style.cssText = attrs[k];
        else if (k.startsWith('data-')) node.setAttribute(k, attrs[k]);
        else node.setAttribute(k, attrs[k]);
      }
    }
    if (children) {
      if (!Array.isArray(children)) children = [children];
      children.forEach(function(c) {
        if (typeof c === 'string') node.appendChild(document.createTextNode(c));
        else if (c) node.appendChild(c);
      });
    }
    return node;
  }

  // ---- Render: Login ----
  function renderLogin() {
    var app = document.getElementById('app');
    app.textContent = '';

    var screen = el('div', { className: 'login-screen' });
    var card = el('div', { className: 'login-card' });
    card.appendChild(el('h1', null, 'Board Access'));
    card.appendChild(el('p', null, 'Enter your access token to continue'));

    var input = el('input', { type: 'password', id: 'login-token', placeholder: 'Access token', autocomplete: 'off' });
    card.appendChild(input);

    var btn = el('button', { id: 'login-btn' }, 'Enter');
    card.appendChild(btn);
    screen.appendChild(card);
    app.appendChild(screen);

    function doLogin() {
      var val = input.value.trim();
      if (!val) return;
      // Navigate with ?token= so the server sets the HttpOnly cookie
      window.location.href = '/board?token=' + encodeURIComponent(val);
    }
    btn.addEventListener('click', doLogin);
    input.addEventListener('keydown', function(e) { if (e.key === 'Enter') doLogin(); });
    input.focus();
  }

  // ---- Render: Loading ----
  function renderLoading() {
    var app = document.getElementById('app');
    app.textContent = '';
    var overlay = el('div', { className: 'loading-overlay' });
    overlay.appendChild(el('div', { className: 'spinner' }));
    app.appendChild(overlay);
  }

  // ---- Get sorted tasks for a column ----
  function getColumnTasks(colKey) {
    var arr = [];
    tasks.forEach(function(t) { if (t.column === colKey) arr.push(t); });
    arr.sort(function(a, b) { return a.position - b.position; });
    return arr;
  }

  // ---- Build card element ----
  function buildCard(task, colColor, isDone) {
    var card = el('div', {
      className: 'card' + (isDone ? ' done-card' : ''),
      draggable: isMobile() ? 'false' : 'true',
      tabindex: '0',
      'data-id': task.id,
      style: 'border-left-color:' + colColor
    });

    // Delete button
    var delBtn = el('button', {
      className: 'card-delete',
      'data-delete': task.id,
      title: 'Delete task',
      'aria-label': 'Delete task'
    });
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2m3 0v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6h14');
    svg.appendChild(path);
    delBtn.appendChild(svg);
    card.appendChild(delBtn);

    // Actions menu button (three dots)
    var actionsBtn = el('button', {
      className: 'card-actions',
      'data-actions-id': task.id,
      title: 'Task actions',
      'aria-label': 'Task actions'
    });
    actionsBtn.textContent = '\u22EE';
    card.appendChild(actionsBtn);

    // Title
    var titleEl = el('div', { className: 'card-title', 'data-title-id': task.id }, task.title);
    card.appendChild(titleEl);

    // Body preview
    if (task.body) {
      card.appendChild(el('div', { className: 'card-body-preview' }, task.body));
    }

    // Tags
    var tags = parseTags(task.tags);
    if (tags.length > 0) {
      var tagsContainer = el('div', { className: 'card-tags' });
      tags.forEach(function(tag) {
        tagsContainer.appendChild(el('span', { className: 'tag-pill' }, String(tag)));
      });
      card.appendChild(tagsContainer);
    }

    return card;
  }

  // ---- Build column element ----
  function buildColumn(col) {
    var colTasks = getColumnTasks(col.key);
    var column = el('div', { className: 'column', 'data-column': col.key });

    // Header
    var header = el('div', { className: 'column-header' });
    var headerLeft = el('div', { className: 'column-header-left' });
    headerLeft.appendChild(el('span', { className: 'column-dot', style: 'background:' + col.color }));
    headerLeft.appendChild(el('span', { className: 'column-name' }, col.label));
    header.appendChild(headerLeft);
    header.appendChild(el('span', { className: 'column-count' }, String(colTasks.length)));
    column.appendChild(header);

    // Body
    var body = el('div', { className: 'column-body', 'data-column': col.key });

    if (colTasks.length === 0) {
      body.appendChild(el('div', { className: 'column-empty' }, 'No tasks'));
    } else {
      colTasks.forEach(function(task) {
        body.appendChild(el('div', { className: 'drop-indicator', 'data-before': task.id }));
        body.appendChild(buildCard(task, col.color, col.key === 'done'));
      });
      body.appendChild(el('div', { className: 'drop-indicator', 'data-before': '__end__' }));
    }
    column.appendChild(body);

    // Add card form (hidden)
    var addForm = el('div', { className: 'add-card-form', 'data-add-column': col.key, style: 'display:none' });
    addForm.appendChild(el('input', { className: 'add-card-input', placeholder: 'Task title...', 'data-add-input': col.key }));
    column.appendChild(addForm);

    // Add button
    var addWrapper = el('div', null);
    addWrapper.style.cssText = 'padding:0 8px 8px';
    var addBtn = el('button', { className: 'add-card-btn', 'data-add-btn': col.key }, '+ Add task');
    addWrapper.appendChild(addBtn);
    column.appendChild(addWrapper);

    return column;
  }

  // ---- Column Tabs (mobile) ----
  function buildColumnTabs() {
    var bar = el('div', { className: 'column-tabs' });
    COLUMNS.forEach(function(col) {
      var count = getColumnTasks(col.key).length;
      var tab = el('button', {
        className: 'column-tab' + (col.key === activeColumnKey ? ' active' : ''),
        'data-tab': col.key
      });
      tab.appendChild(el('span', { className: 'tab-dot', style: 'background:' + col.color }));
      tab.appendChild(document.createTextNode(col.label));
      tab.appendChild(el('span', { className: 'tab-count' }, String(count)));
      tab.addEventListener('click', function() {
        activeColumnKey = col.key;
        applyActiveColumn();
      });
      bar.appendChild(tab);
    });
    return bar;
  }

  function applyActiveColumn() {
    // Update tabs
    document.querySelectorAll('.column-tab').forEach(function(tab) {
      tab.classList.toggle('active', tab.dataset.tab === activeColumnKey);
    });
    // Update columns
    document.querySelectorAll('.column').forEach(function(col) {
      col.classList.toggle('active-column', col.dataset.column === activeColumnKey);
    });
  }

  // ---- Render: Board ----
  function renderBoard() {
    var app = document.getElementById('app');
    app.textContent = '';

    var totalCount = tasks.size;
    var appEl = el('div', { className: 'app' });

    // Header
    var headerEl = el('div', { className: 'app-header' });
    var headerInner = el('div', null);
    headerInner.style.cssText = 'display:flex;align-items:baseline';
    headerInner.appendChild(el('span', { className: 'app-title' }, 'Task Board'));
    headerInner.appendChild(el('span', { className: 'app-subtitle' }, totalCount + ' tasks'));
    headerEl.appendChild(headerInner);
    appEl.appendChild(headerEl);

    // Column tabs for mobile
    appEl.appendChild(buildColumnTabs());

    // Board grid
    var board = el('div', { className: 'board' });
    COLUMNS.forEach(function(col) {
      board.appendChild(buildColumn(col));
    });
    appEl.appendChild(board);

    // Apply active column for mobile view
    applyActiveColumn();

    app.appendChild(appEl);
    bindBoardEvents();
  }

  // ---- Actions Menu ----
  var _docClickCleanup = null;
  var _sheetEscCleanup = null;

  function closeActionsMenu() {
    var existing = document.querySelector('.actions-menu');
    if (existing) existing.remove();
    // Sheet is a child of backdrop — removing backdrop removes sheet too
    var backdrop = document.querySelector('.actions-sheet-backdrop');
    if (backdrop) backdrop.remove();
    if (_docClickCleanup) { _docClickCleanup(); _docClickCleanup = null; }
    if (_sheetEscCleanup) { _sheetEscCleanup(); _sheetEscCleanup = null; }
  }

  function showActionsMenu(taskId, btnEl) {
    closeActionsMenu();
    var task = tasks.get(taskId);
    if (!task) {
      showToast('Task no longer exists — refreshing');
      fetchTasks().then(renderBoard);
      return;
    }

    var colTasks = getColumnTasks(task.column);
    var isFirst = colTasks.length > 0 && colTasks[0].id === taskId;
    var isLast = colTasks.length > 0 && colTasks[colTasks.length - 1].id === taskId;

    function doMove(targetCol, posHint) {
      closeActionsMenu();
      moveTask(taskId, targetCol, null, posHint).then(function() {
        showToast('Task moved', 'success');
        return fetchTasks();
      }).then(renderBoard).catch(function(err) {
        showToast('Move failed: ' + err.message);
        fetchTasks().then(renderBoard).catch(function() {
          showToast('Could not refresh board — please reload the page');
        });
      });
    }

    function buildMenuItems(container) {
      // Column moves
      COLUMNS.forEach(function(col) {
        var btn = el('button', null);
        var dot = el('span', { className: 'menu-dot', style: 'background:' + col.color });
        btn.appendChild(dot);
        btn.appendChild(document.createTextNode('Move to ' + col.label));
        if (col.key === task.column) {
          btn.disabled = true;
        } else {
          btn.addEventListener('click', function() { doMove(col.key, null); });
        }
        container.appendChild(btn);
      });

      // Separator
      container.appendChild(el('div', { className: 'menu-separator' }));

      // Position moves
      var topBtn = el('button', null);
      topBtn.appendChild(document.createTextNode('\u2191 Move to Top'));
      if (isFirst || colTasks.length <= 1) {
        topBtn.disabled = true;
      } else {
        topBtn.addEventListener('click', function() { doMove(task.column, 'top'); });
      }
      container.appendChild(topBtn);

      var bottomBtn = el('button', null);
      bottomBtn.appendChild(document.createTextNode('\u2193 Move to Bottom'));
      if (isLast || colTasks.length <= 1) {
        bottomBtn.disabled = true;
      } else {
        bottomBtn.addEventListener('click', function() { doMove(task.column, 'bottom'); });
      }
      container.appendChild(bottomBtn);
    }

    if (isMobile()) {
      // Bottom sheet
      var backdrop = el('div', { className: 'actions-sheet-backdrop' });
      var sheet = el('div', { className: 'actions-sheet' });
      sheet.appendChild(el('div', { className: 'sheet-handle' }));
      var title = el('div', { className: 'sheet-title' });
      title.textContent = task.title.length > 40 ? task.title.substring(0, 40) + '...' : task.title;
      sheet.appendChild(title);
      buildMenuItems(sheet);
      backdrop.appendChild(sheet);
      document.body.appendChild(backdrop);
      backdrop.addEventListener('click', function(e) {
        if (e.target === backdrop) closeActionsMenu();
      });
      // Escape key to dismiss (tablets with keyboards)
      function onSheetEsc(e) {
        if (e.key === 'Escape') closeActionsMenu();
      }
      document.addEventListener('keydown', onSheetEsc);
      _sheetEscCleanup = function() { document.removeEventListener('keydown', onSheetEsc); };
    } else {
      // Desktop dropdown
      var menu = el('div', { className: 'actions-menu' });
      buildMenuItems(menu);
      document.body.appendChild(menu);

      // Position relative to button
      var rect = btnEl.getBoundingClientRect();
      var menuHeight = menu.offsetHeight;
      var spaceBelow = window.innerHeight - rect.bottom;
      if (spaceBelow < menuHeight + 8) {
        menu.style.top = (rect.top - menuHeight - 4) + 'px';
      } else {
        menu.style.top = (rect.bottom + 4) + 'px';
      }
      menu.style.left = Math.min(rect.left, window.innerWidth - 200) + 'px';

      // Close on outside click (delayed to avoid closing immediately)
      setTimeout(function() {
        function onDocClick(e) {
          if (!menu.contains(e.target)) {
            closeActionsMenu();
          }
        }
        document.addEventListener('click', onDocClick);
        _docClickCleanup = function() { document.removeEventListener('click', onDocClick); };
      }, 10);
    }
  }

  // ---- Event Bindings ----
  function bindBoardEvents() {
    // Drag and drop
    document.querySelectorAll('.card[draggable]').forEach(function(card) {
      card.addEventListener('dragstart', onDragStart);
      card.addEventListener('dragend', onDragEnd);
      card.addEventListener('keydown', onCardKeydown);
    });

    document.querySelectorAll('.column-body').forEach(function(body) {
      body.addEventListener('dragover', onDragOver);
      body.addEventListener('dragleave', onDragLeave);
      body.addEventListener('drop', onDrop);
    });

    // Double-click to edit title
    document.querySelectorAll('.card-title').forEach(function(titleEl) {
      titleEl.addEventListener('dblclick', onTitleDblClick);
    });

    // Click card body to open detail modal
    document.querySelectorAll('.card').forEach(function(card) {
      card.addEventListener('click', onCardClick);
    });

    // Delete buttons
    document.querySelectorAll('.card-delete').forEach(function(btn) {
      btn.addEventListener('click', onDeleteClick);
    });

    // Action menu buttons
    document.querySelectorAll('.card-actions').forEach(function(btn) {
      btn.addEventListener('click', function(e) {
        e.stopPropagation();
        showActionsMenu(btn.dataset.actionsId, btn);
      });
    });

    // Add card buttons
    document.querySelectorAll('.add-card-btn').forEach(function(btn) {
      btn.addEventListener('click', onAddClick);
    });
  }

  // ---- Drag and Drop ----
  function onDragStart(e) {
    var card = e.currentTarget;
    var id = card.dataset.id;
    var col = card.closest('.column').dataset.column;
    dragState = { taskId: id, sourceColumn: col };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', id);
    requestAnimationFrame(function() { card.classList.add('dragging'); });
  }

  function onDragEnd(e) {
    e.currentTarget.classList.remove('dragging');
    dragState = null;
    clearAllIndicators();
    document.querySelectorAll('.column-body').forEach(function(b) {
      b.classList.remove('drag-over');
    });
  }

  function clearAllIndicators() {
    document.querySelectorAll('.drop-indicator').forEach(function(ind) {
      ind.classList.remove('visible');
      ind.style.background = '';
    });
  }

  function onDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    var body = e.currentTarget;
    body.classList.add('drag-over');

    clearAllIndicators();

    var indicators = body.querySelectorAll('.drop-indicator');
    var closest = null;
    var closestDist = Infinity;
    indicators.forEach(function(ind) {
      var rect = ind.getBoundingClientRect();
      var mid = rect.top + rect.height / 2;
      var dist = Math.abs(e.clientY - mid);
      if (dist < closestDist) { closestDist = dist; closest = ind; }
    });
    if (closest) {
      var col = body.dataset.column;
      closest.style.background = COLUMN_COLORS[col] || '#60a5fa';
      closest.classList.add('visible');
    }
  }

  function onDragLeave(e) {
    var body = e.currentTarget;
    if (!body.contains(e.relatedTarget)) {
      body.classList.remove('drag-over');
      clearAllIndicators();
    }
  }

  function onDrop(e) {
    e.preventDefault();
    var body = e.currentTarget;
    body.classList.remove('drag-over');
    clearAllIndicators();

    if (!dragState) return;
    var taskId = dragState.taskId;
    var targetColumn = body.dataset.column;

    // Find which indicator was closest
    var indicators = Array.from(body.querySelectorAll('.drop-indicator'));
    var closest = null;
    var closestDist = Infinity;
    indicators.forEach(function(ind) {
      var rect = ind.getBoundingClientRect();
      var mid = rect.top + rect.height / 2;
      var dist = Math.abs(e.clientY - mid);
      if (dist < closestDist) { closestDist = dist; closest = ind; }
    });

    var afterId = null;
    if (closest) {
      var beforeId = closest.dataset.before;
      var cards = Array.from(body.querySelectorAll('.card'));
      if (beforeId === '__end__') {
        if (cards.length > 0) {
          var lastCard = cards[cards.length - 1];
          if (lastCard.dataset.id !== taskId) afterId = lastCard.dataset.id;
        }
      } else {
        for (var i = 0; i < cards.length; i++) {
          if (cards[i].dataset.id === beforeId) {
            if (i > 0 && cards[i - 1].dataset.id !== taskId) {
              afterId = cards[i - 1].dataset.id;
            }
            break;
          }
        }
      }
    }

    moveTask(taskId, targetColumn, afterId).then(function() {
      showToast('Task moved', 'success');
      return fetchTasks();
    }).then(renderBoard).catch(function(err) {
      showToast('Move failed: ' + err.message);
      fetchTasks().then(renderBoard);
    });
  }

  // ---- Inline Title Edit ----
  function onTitleDblClick(e) {
    e.stopPropagation();
    var titleEl = e.currentTarget;
    var id = titleEl.dataset.titleId;
    var task = tasks.get(id);
    if (!task) return;

    var input = document.createElement('input');
    input.className = 'card-title-input';
    input.value = task.title;
    titleEl.replaceWith(input);
    input.focus();
    input.select();

    function save() {
      var newTitle = input.value.trim();
      if (!newTitle || newTitle === task.title) {
        fetchTasks().then(renderBoard);
        return;
      }
      updateTask(id, { title: newTitle }).then(function() {
        showToast('Title updated', 'success');
        return fetchTasks();
      }).then(renderBoard).catch(function(err) {
        showToast('Update failed: ' + err.message);
        fetchTasks().then(renderBoard);
      });
    }

    input.addEventListener('blur', save);
    input.addEventListener('keydown', function(ev) {
      if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); }
      if (ev.key === 'Escape') {
        input.removeEventListener('blur', save);
        fetchTasks().then(renderBoard);
      }
    });
  }

  // ---- Card Click -> Detail Modal ----
  function onCardClick(e) {
    if (e.target.closest('.card-delete') || e.target.closest('.card-actions') || e.target.closest('.card-title-input')) return;
    if (e.detail === 2) return;

    var card = e.currentTarget;
    var id = card.dataset.id;
    var task = tasks.get(id);
    if (task) showDetailModal(task);
  }

  function showDetailModal(task) {
    var tags = parseTags(task.tags);
    var colColor = COLUMN_COLORS[task.column] || '#64748b';

    var backdrop = el('div', { className: 'modal-backdrop' });
    var modal = el('div', { className: 'modal-card' });

    // Column indicator
    var colRow = el('div', null);
    colRow.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:4px';
    colRow.appendChild(el('span', { className: 'column-dot', style: 'background:' + colColor }));
    var colLabel = el('span', null, task.column);
    colLabel.style.cssText = 'font-size:12px;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.5px';
    colRow.appendChild(colLabel);
    modal.appendChild(colRow);

    // Title
    modal.appendChild(el('div', { className: 'modal-label' }, 'Title'));
    var titleInput = el('input', { className: 'modal-input', id: 'modal-title', value: task.title });
    modal.appendChild(titleInput);

    // Description
    modal.appendChild(el('div', { className: 'modal-label' }, 'Description'));
    var bodyInput = el('textarea', { className: 'modal-input', id: 'modal-body' }, task.body || '');
    modal.appendChild(bodyInput);

    // Tags
    modal.appendChild(el('div', { className: 'modal-label' }, 'Tags (comma-separated)'));
    var tagsInput = el('input', { className: 'modal-input', id: 'modal-tags', value: tags.join(', ') });
    modal.appendChild(tagsInput);

    // Metadata
    var meta = el('div', null);
    meta.style.cssText = 'margin-top:12px;font-size:11px;color:var(--text-muted)';
    var metaText = 'Created: ' + task.created_at + ' | Updated: ' + task.updated_at;
    if (task.done_at) metaText += ' | Done: ' + task.done_at;
    meta.textContent = metaText;
    modal.appendChild(meta);

    // Actions
    var actions = el('div', { className: 'modal-actions' });
    var cancelBtn = el('button', { className: 'btn btn-ghost' }, 'Cancel');
    var saveBtn = el('button', { className: 'btn btn-primary' }, 'Save');
    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);
    modal.appendChild(actions);

    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    backdrop.addEventListener('click', function(e) {
      if (e.target === backdrop) backdrop.remove();
    });

    cancelBtn.addEventListener('click', function() { backdrop.remove(); });

    saveBtn.addEventListener('click', function() {
      var newTitle = titleInput.value.trim();
      var newBody = bodyInput.value.trim();
      var newTagsStr = tagsInput.value.trim();
      var newTags = newTagsStr ? newTagsStr.split(',').map(function(t) { return t.trim(); }).filter(Boolean) : [];

      if (!newTitle) { showToast('Title cannot be empty'); return; }

      updateTask(task.id, {
        title: newTitle,
        body: newBody,
        tags: newTags
      }).then(function() {
        backdrop.remove();
        showToast('Task updated', 'success');
        return fetchTasks();
      }).then(renderBoard).catch(function(err) {
        showToast('Update failed: ' + err.message);
      });
    });

    titleInput.focus();

    function onKey(e) {
      if (e.key === 'Escape') { backdrop.remove(); document.removeEventListener('keydown', onKey); }
    }
    document.addEventListener('keydown', onKey);
  }

  // ---- Delete ----
  function onDeleteClick(e) {
    e.stopPropagation();
    var id = e.currentTarget.dataset.delete;
    var task = tasks.get(id);
    if (!task) return;

    if (!confirm('Delete "' + task.title + '"?')) return;

    deleteTask(id).then(function() {
      showToast('Task deleted', 'success');
      return fetchTasks();
    }).then(renderBoard).catch(function(err) {
      showToast('Delete failed: ' + err.message);
    });
  }

  // ---- Add Card ----
  function onAddClick(e) {
    var column = e.currentTarget.dataset.addBtn;
    var form = document.querySelector('[data-add-column="' + column + '"]');
    var btn = e.currentTarget;
    form.style.display = 'block';
    btn.style.display = 'none';
    var input = form.querySelector('.add-card-input');
    input.value = '';
    input.focus();

    function cleanup() {
      form.style.display = 'none';
      btn.style.display = 'flex';
      input.removeEventListener('blur', onBlur);
      input.removeEventListener('keydown', onKey);
    }

    function submit() {
      var title = input.value.trim();
      if (!title) { cleanup(); return; }
      createTask(column, title).then(function() {
        showToast('Task created', 'success');
        return fetchTasks();
      }).then(renderBoard).catch(function(err) {
        showToast('Create failed: ' + err.message);
        cleanup();
      });
    }

    function onBlur() {
      setTimeout(function() { submit(); }, 100);
    }

    function onKey(ev) {
      if (ev.key === 'Enter') { ev.preventDefault(); input.removeEventListener('blur', onBlur); submit(); }
      if (ev.key === 'Escape') { cleanup(); }
    }

    input.addEventListener('blur', onBlur);
    input.addEventListener('keydown', onKey);
  }

  // ---- Card Keyboard ----
  function onCardKeydown(e) {
    if (e.key === 'Enter') {
      var id = e.currentTarget.dataset.id;
      var task = tasks.get(id);
      if (task) showDetailModal(task);
    }
  }

  // ---- Load and render ----
  function loadAndRender() {
    fetchTasks().then(function() {
      renderBoard();
    }).catch(function(err) {
      if (err.message && err.message.indexOf('401') !== -1) {
        hasSession = false;
        renderLogin();
        showToast('Session expired — please re-enter your token');
      } else {
        showToast('Failed to load tasks: ' + err.message);
        renderBoard();
      }
    });
  }

  // ---- Init ----
  initAuth();
  // Always try to load — the HttpOnly cookie is invisible to JS.
  // If no valid cookie, the 401 handler shows the login screen.
  renderLoading();
  loadAndRender();
})();
</script>
</body>
</html>`;
}
