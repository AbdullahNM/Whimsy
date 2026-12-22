let dirHandle = null;
let currentTurn = 0;
let selectedChoice = null;
let resolvingTurnAction = false;
let switchingCampaign = true;
let loadingWorkspace = false;
let campaignConfigs = {};
let activeConfig = null;
let gameplayManifest = {};

// View Mode States for Sidebar Tabs
let currentStatusView = 'hud'; // 'hud' or 'markdown'
let currentRelationsView = 'cards'; // 'cards' or 'markdown'
let currentItemsView = 'cards'; // 'cards' or 'markdown'
let currentOntologyView = 'graph'; // 'graph' or 'markdown'

let campaignData = {
  status: '',
  relations: '',
  items: '',
  statusJson: null,
  relationsJson: null,
  itemsJson: null,
  ontologyJson: null,
  narrativeSteering: '',
  upcomingHooks: '',
  agentChannel: [],
  activeTurns: []
};

function getEngineBaseUrl() {
  const endpointEl = document.getElementById('local-endpoint-url');
  const raw = (endpointEl && endpointEl.value && endpointEl.value.trim())
    || (typeof localStorage !== 'undefined' && localStorage.getItem('cyoa_local_endpoint'))
    || 'http://localhost:8000/generate';
  return raw.replace(/\/generate\/?$/i, '').replace(/\/+$/, '');
}

// Register Service Worker for PWA / Mobile Install
if ('serviceWorker' in navigator && (typeof window === 'undefined' || !window.__INLINED_BUILD__)) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js')
      .then(reg => console.log('PWA ServiceWorker registered:', reg.scope))
      .catch(err => console.log('ServiceWorker registration skipped:', err));
  });
}

// Helpers
function getNestedValue(obj, path) {
  if (!obj || !path) return undefined;
  return path.split('.').reduce((prev, curr) => (prev && prev[curr] !== undefined) ? prev[curr] : undefined, obj);
}

function setNestedValue(obj, path, value) {
  if (!obj || !path) return false;
  const parts = path.split('.');
  let node = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (typeof node[key] !== 'object' || node[key] === null) node[key] = {};
    node = node[key];
  }
  node[parts[parts.length - 1]] = value;
  return true;
}

function escapeHtml(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Robust, non-greedy Markdown parser (HTML-escaped before tag formatting)
function parseInlineMarkdown(text) {
  if (!text) return '';
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>')
    .replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+?)__/g, '<strong>$1</strong>')
    .replace(/(^|[^\*])\*([^\*]+?)\*([^\*]|$)/g, '$1<em>$2</em>$3')
    .replace(/(^|[^_])_([^_]+?)_([^_]|$)/g, '$1<em>$2</em>$3');
}

function renderMarkdown(text) {
  if (!text) return '';

  // 1. Extract and preserve code blocks (``` ... ```)
  const codeBlocks = [];
  let processed = text.replace(/```([a-z0-9_-]*)\n([\s\S]*?)```/gim, (match, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre class="code-block"><code class="lang-${escapeHtml(lang)}">${escapeHtml(code.trim())}</code></pre>`);
    return `%%CODEBLOCK_${idx}%%`;
  });

  // 2. Extract and format receipts & system blocks safely (escaped inside tag)
  const receiptBlocks = [];
  processed = processed
    .replace(/\[(XP RESOLUTION:[\s\S]*?)\]/gi, (match, inner) => {
      const idx = receiptBlocks.length;
      receiptBlocks.push(`<div class="receipt-block"><span class="receipt-tag">[${escapeHtml(inner)}]</span></div>`);
      return `%%RECEIPTBLOCK_${idx}%%`;
    })
    .replace(/\[(CURRENCY RESOLUTION:[\s\S]*?)\]/gi, (match, inner) => {
      const idx = receiptBlocks.length;
      receiptBlocks.push(`<div class="receipt-block"><span class="receipt-tag">[${escapeHtml(inner)}]</span></div>`);
      return `%%RECEIPTBLOCK_${idx}%%`;
    })
    .replace(/\[(SYS:[\s\S]*?)\]/gi, (match, inner) => {
      const idx = receiptBlocks.length;
      receiptBlocks.push(`<div class="receipt-block sys-block"><span class="receipt-tag">[${escapeHtml(inner)}]</span></div>`);
      return `%%RECEIPTBLOCK_${idx}%%`;
    });

  // 3. Process line-by-line block elements
  const lines = processed.split('\n');
  const outputLines = [];
  let inUl = false;
  let inOl = false;

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];

    // Preserved code or receipt blocks
    if (line.trim().startsWith('%%CODEBLOCK_') || line.trim().startsWith('%%RECEIPTBLOCK_')) {
      if (inUl) { outputLines.push('</ul>'); inUl = false; }
      if (inOl) { outputLines.push('</ol>'); inOl = false; }
      outputLines.push(line);
      continue;
    }

    // Horizontal rule: --- or === or ***
    if (/^(\s*[-*_]){3,}\s*$/.test(line) || /^={10,}\s*$/.test(line)) {
      if (inUl) { outputLines.push('</ul>'); inUl = false; }
      if (inOl) { outputLines.push('</ol>'); inOl = false; }
      outputLines.push('<hr class="divider">');
      continue;
    }

    // Headers
    if (/^#### (.*$)/.test(line)) {
      if (inUl) { outputLines.push('</ul>'); inUl = false; }
      if (inOl) { outputLines.push('</ol>'); inOl = false; }
      outputLines.push(`<h4>${parseInlineMarkdown(line.replace(/^#### /, ''))}</h4>`);
      continue;
    }
    if (/^### (.*$)/.test(line)) {
      if (inUl) { outputLines.push('</ul>'); inUl = false; }
      if (inOl) { outputLines.push('</ol>'); inOl = false; }
      outputLines.push(`<h3>${parseInlineMarkdown(line.replace(/^### /, ''))}</h3>`);
      continue;
    }
    if (/^## (.*$)/.test(line)) {
      if (inUl) { outputLines.push('</ul>'); inUl = false; }
      if (inOl) { outputLines.push('</ol>'); inOl = false; }
      outputLines.push(`<h2>${parseInlineMarkdown(line.replace(/^## /, ''))}</h2>`);
      continue;
    }
    if (/^# (.*$)/.test(line)) {
      if (inUl) { outputLines.push('</ul>'); inUl = false; }
      if (inOl) { outputLines.push('</ol>'); inOl = false; }
      outputLines.push(`<h1>${parseInlineMarkdown(line.replace(/^# /, ''))}</h1>`);
      continue;
    }

    // Sub-item task list check item (indented):   - [X] or   - [ ]
    const subCheckMatch = line.match(/^(\s+|\t+)[-*]\s*\[([ xX])\]\s*(.*)/);
    if (subCheckMatch) {
      if (!inUl) { outputLines.push('<ul class="task-list">'); inUl = true; }
      const isChecked = subCheckMatch[2].toLowerCase() === 'x';
      const checkIcon = isChecked ? '<span class="task-box checked">☑</span>' : '<span class="task-box">☐</span>';
      outputLines.push(`<li class="task-item sub-item">${checkIcon} ${parseInlineMarkdown(subCheckMatch[3])}</li>`);
      continue;
    }

    // Sub-item unordered list item (indented):   - or   *
    const subUlMatch = line.match(/^(\s+|\t+)[-*]\s+(.*)/);
    if (subUlMatch) {
      if (!inUl) { outputLines.push('<ul>'); inUl = true; }
      outputLines.push(`<li class="sub-item">${parseInlineMarkdown(subUlMatch[2])}</li>`);
      continue;
    }

    // Sub-item ordered list item (indented):   1. or 1)
    const subOlMatch = line.match(/^(\s+|\t+)(\d+)[\.\)]\s+(.*)/);
    if (subOlMatch) {
      if (!inOl) { outputLines.push('<ol>'); inOl = true; }
      outputLines.push(`<li class="sub-item ordered-sub-item">${parseInlineMarkdown(subOlMatch[3])}</li>`);
      continue;
    }

    // Top-level Task list check item: - [X] or - [ ]
    const checkMatch = line.match(/^[-*]\s*\[([ xX])\]\s*(.*)/);
    if (checkMatch) {
      if (!inUl) { outputLines.push('<ul class="task-list">'); inUl = true; }
      const isChecked = checkMatch[1].toLowerCase() === 'x';
      const checkIcon = isChecked ? '<span class="task-box checked">☑</span>' : '<span class="task-box">☐</span>';
      outputLines.push(`<li class="task-item">${checkIcon} ${parseInlineMarkdown(checkMatch[2])}</li>`);
      continue;
    }

    // Top-level Unordered list item: * or -
    const ulMatch = line.match(/^[-*]\s+(.*)/);
    if (ulMatch) {
      if (!inUl) { outputLines.push('<ul>'); inUl = true; }
      outputLines.push(`<li>${parseInlineMarkdown(ulMatch[1])}</li>`);
      continue;
    }

    // Top-level Ordered list item: 1. or 1)
    const olMatch = line.match(/^(\d+)[\.\)]\s+(.*)/);
    if (olMatch) {
      if (!inOl) { outputLines.push('<ol>'); inOl = true; }
      outputLines.push(`<li>${parseInlineMarkdown(olMatch[2])}</li>`);
      continue;
    }

    // Close open lists on non-list lines
    if (inUl) { outputLines.push('</ul>'); inUl = false; }
    if (inOl) { outputLines.push('</ol>'); inOl = false; }

    // Blockquote: >
    if (/^>\s*(.*)/.test(line)) {
      outputLines.push(`<blockquote>${parseInlineMarkdown(line.replace(/^>\s*/, ''))}</blockquote>`);
      continue;
    }

    if (!line.trim()) {
      continue;
    }

    outputLines.push(`<p>${parseInlineMarkdown(line)}</p>`);
  }

  if (inUl) outputLines.push('</ul>');
  if (inOl) outputLines.push('</ol>');

  let result = outputLines.join('\n');

  // Restore preserved receipts and code blocks
  receiptBlocks.forEach((rb, idx) => {
    result = result.replace(`%%RECEIPTBLOCK_${idx}%%`, rb);
  });
  codeBlocks.forEach((cb, idx) => {
    result = result.replace(`%%CODEBLOCK_${idx}%%`, cb);
  });

  return result;
}

const renderSimpleMarkdown = renderMarkdown; // Compatibility alias

// DOM Elements
const toggleSidebarBtn = document.getElementById('toggle-sidebar-btn');
const expandSidebarBtn = document.getElementById('expand-sidebar-btn');
const sidebar = document.getElementById('sidebar');
const folderPickerBtn = document.getElementById('folder-picker-btn');
const syncStatus = document.getElementById('sync-status');
const topMetricsContainer = document.getElementById('top-metrics-container');
const storyStream = document.getElementById('story-stream');
const readingScroll = document.getElementById('reading-scroll');
const choiceGrid = document.getElementById('choice-buttons-container');
const recalInput = document.getElementById('recal-input');
const submitActionBtn = document.getElementById('submit-action-btn');
const campaignSelect = document.getElementById('campaign-select');
const defaultSidebarTabs = [...document.querySelectorAll('.sidebar-tabs .tab-btn')]
  .map(button => ({ id: button.dataset.tab, label: button.textContent }));

// IndexedDB Directory Handle Persistence
const DB_NAME = 'CYOA_ENGINE_DB';
const DB_VERSION = 1;
const STORE_NAME = 'handles';


// Toast Notification Utility
function showToast(message, type = 'info', duration = 4000) {
  const existing = document.querySelector('.toast-alert');
  if (existing) existing.remove();
  const toast = document.createElement('div');
  toast.className = `toast-alert toast-${type}`;
  toast.innerHTML = `<span>${escapeHtml(message)}</span><button style="background:none;border:none;color:#fff;cursor:pointer;margin-left:8px;font-size:14px;line-height:1;" onclick="this.parentElement.remove()">✕</button>`;
  document.body.appendChild(toast);
  setTimeout(() => { if (toast.parentElement) toast.remove(); }, duration);
}

// Strict Workspace Validation
async function validateWorkspaceHandle(handle) {
  if (!handle) return false;
  try {
    // 1. Check if handle contains CAMPAIGNS subdirectory with at least one folder
    try {
      const campaignsDir = await handle.getDirectoryHandle('CAMPAIGNS');
      for await (const entry of campaignsDir.values()) {
        if (entry.kind === 'directory' && !entry.name.startsWith('.')) {
          return { type: 'workspace_root', handle };
        }
      }
    } catch (e) {}

    // 2. Check if handle itself contains campaign_config.json
    try {
      await handle.getFileHandle('campaign_config.json');
      return { type: 'campaign_dir', handle };
    } catch (e) {}

    // 3. Check if handle contains GAMEPLAY and TURNS folders
    try {
      await handle.getDirectoryHandle('GAMEPLAY');
      await handle.getDirectoryHandle('TURNS');
      return { type: 'campaign_dir', handle };
    } catch (e) {}

    return false;
  } catch (err) {
    return false;
  }
}

function openHandleDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveStoredHandle(handle) {
  try {
    const db = await openHandleDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(handle, 'workspace_dir');
  } catch (e) {
    console.warn('Could not store handle in IndexedDB:', e);
  }
}

async function getStoredHandle() {
  try {
    const db = await openHandleDB();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get('workspace_dir');
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch (e) {
    return null;
  }
}

// Load Campaign Configs & Initial Gameplay Data
async function loadInitialData() {
  try {
    if (typeof window !== 'undefined' && window.__CAMPAIGN_CONFIGS__ && window.__GAMEPLAY_MANIFEST__) {
      campaignConfigs = window.__CAMPAIGN_CONFIGS__;
      gameplayManifest = window.__GAMEPLAY_MANIFEST__;
    } else {
      const [confRes, gameRes] = await Promise.all([
        fetch('campaign_configs.json'),
        fetch('gameplay_manifest.json')
      ]);
      campaignConfigs = await confRes.json();
      gameplayManifest = await gameRes.json();

      // Also discover live campaigns from local Python engine if online
      if (typeof fetch === 'function') {
        try {
          const engRes = await fetch(`${getEngineBaseUrl()}/api/campaigns`, { method: 'GET' });
          if (engRes && engRes.ok) {
            const engData = await engRes.json();
            if (engData && engData.configs) {
              campaignConfigs = { ...campaignConfigs, ...engData.configs };
            }
          }
        } catch (e) {
          // Local engine offline; static manifest remains active
        }
      }
    }

    // Resolve the selection against the campaigns available in this build.
    const campaignIds = Object.keys(campaignConfigs);
    const savedCampaign = localStorage.getItem('cyoa_selected_campaign');
    const targetVal = [savedCampaign, campaignSelect?.value].find(id => campaignIds.includes(id))
      ?? campaignIds[0];

    if (campaignSelect) {
      campaignSelect.innerHTML = '';
      campaignIds.forEach(id => {
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = campaignConfigs[id].title || id;
        if (id === targetVal) opt.selected = true;
        campaignSelect.appendChild(opt);
      });
      campaignSelect.value = targetVal ?? '';
    }

    renderCampaignPicker();
    await loadCampaignFromStorageOrManifest(targetVal);

    // Check for existing stored folder handle
    const storedHandle = await getStoredHandle();
    if (storedHandle) {
      const isValid = await validateWorkspaceHandle(storedHandle);
      if (isValid) {
        dirHandle = storedHandle;
        try {
        let perm = await storedHandle.queryPermission({ mode: 'readwrite' });
        if (perm !== 'granted') {
          perm = await storedHandle.queryPermission({ mode: 'read' });
        }
        if (perm === 'granted') {
          syncStatus.textContent = storedHandle.name;
          syncStatus.className = 'status-pill status-connected';
          syncStatus.title = 'Workspace connected';
          await loadWorkspace(storedHandle);
        } else {
          syncStatus.textContent = `Reconnect: ${storedHandle.name}`;
          syncStatus.className = 'status-pill status-reconnect';
          syncStatus.title = 'Click to re-authorize workspace folder access';
        }
      } catch (err) {
        syncStatus.textContent = `Reconnect: ${storedHandle.name}`;
        syncStatus.className = 'status-pill status-reconnect';
        syncStatus.title = 'Click to re-authorize workspace folder access';
      }
      }
    } else {
      syncStatus.textContent = 'IndexedDB Active';
      syncStatus.className = 'status-pill status-indexeddb';
      syncStatus.title = 'IndexedDB Offline Storage Active (Zero Backend Required)';
    }
  } catch (e) {
    console.error('Failed to load initial configs/manifest:', e);
  } finally {
    switchingCampaign = false;
    updateCampaignPickerAvailability();
  }
}

async function attemptReconnect(handle) {
  if (!handle || switchingCampaign || loadingWorkspace || resolvingTurnAction) return false;
  try {
    const perm = await handle.requestPermission({ mode: 'readwrite' });
    if (perm === 'granted') {
      const isValid = await validateWorkspaceHandle(handle);
      if (!isValid) {
        showToast("Stored folder is not a valid Whimsy workspace (missing CAMPAIGNS/ or campaign_config.json).", "error");
        syncStatus.textContent = 'Invalid Folder';
        syncStatus.className = 'status-pill status-disconnected';
        return false;
      }
      if (switchingCampaign || loadingWorkspace || resolvingTurnAction) return false;
      dirHandle = handle;
      syncStatus.textContent = handle.name;
      syncStatus.className = 'status-pill status-connected';
      syncStatus.title = 'Workspace connected';
      await loadWorkspace(handle);
      return true;
    } else {
      syncStatus.textContent = `⚡ Reconnect: ${handle.name}`;
      syncStatus.className = 'status-pill status-reconnect';
    }
  } catch (e) {
    console.warn('Reconnect error:', e);
  }
  return false;
}

// One-click Reconnection on sync-status pill
syncStatus.addEventListener('click', async () => {
  if (dirHandle) {
    await attemptReconnect(dirHandle);
  }
});

function renderInitialCampaignScene(campaignId) {
  storyStream.innerHTML = '';
  const conf = campaignConfigs[campaignId] || {};
  const statusJson = campaignData.statusJson;
  const loc = statusJson?.scene_anchor?.location || 'Unknown Coordinates';
  const ctx = statusJson?.scene_anchor?.context || 'Awaiting initial action.';
  const time = statusJson?.scene_anchor?.time || '';

  const card = document.createElement('div');
  card.className = 'scene-card welcome-card';
  card.innerHTML = `
    <div class="turn-header">${escapeHtml(conf.title || campaignId).toUpperCase()} • PROLOGUE</div>
    <h2 id="latest-scene" tabindex="-1">${escapeHtml(conf.genre || 'New Campaign Adventure')}</h2>
    <p><strong>Coordinates:</strong> ${escapeHtml(loc)}</p>
    <p>${escapeHtml(ctx)}</p>
    ${time ? `<div style="font-size:11px; color:var(--gold-primary); margin-top:6px;">⏱ ${escapeHtml(time)}</div>` : ''}
  `;
  storyStream.appendChild(card);

  readingScroll.scrollTop = 0;
  updateActiveRecalBanner('');
  const hooks = campaignData.upcomingHooks || '';
  renderAvailableChoices(/\[OPTIONS(?: & TYPABLE REFERENCE)?\]/i.test(hooks) ? hooks : `[OPTIONS]\n${hooks}`);
}

function loadManifestDataIntoUI() {
  const selectedId = campaignSelect ? campaignSelect.value : '';
  const campData = gameplayManifest[selectedId] || {};
  currentTurn = campData.status_json?.turn || 1;

  campaignData.status = campData.status || '';
  campaignData.relations = campData.relations || '';
  campaignData.items = campData.items || '';
  campaignData.statusJson = campData.status_json || null;
  campaignData.relationsJson = campData.relations_json || null;
  campaignData.itemsJson = campData.items_json || null;
  campaignData.ontologyJson = campData.ontology_json || null;
  campaignData.narrativeSteering = campData.narrative_steering || '';
  campaignData.upcomingHooks = campData.upcoming_hooks || '';
  campaignData.agentChannel = campData.agent_channel || [];

  // Reset active turns and populate from manifest
  campaignData.activeTurns = campData.active_turns ? JSON.parse(JSON.stringify(campData.active_turns)) : [];

  renderSchemaDrivenStatus(campaignData.statusJson, activeConfig, campData.status);
  renderRelations(campaignData.relationsJson, campData.relations);
  renderItems(campaignData.itemsJson, campData.items);
  renderOntology(campaignData.ontologyJson);
  renderIdeas(campaignData.narrativeSteering, campaignData.upcomingHooks);
  extractMetrics(campData.status, campData.items, campaignData.statusJson);
  populateLoreCategories();
  if (loreCategorySelect && loreCategorySelect.value) {
    renderWorldBibleCategory(loreCategorySelect.value);
  }
  updateEvolutionHUD();
  updateShadowNarratorView();

  if (campaignData.activeTurns.length > 0) {
    if (!campData.status_json?.turn) currentTurn = Math.max(...campaignData.activeTurns.map(turnNumber)) + 1;
    renderStoryStream(campaignData.activeTurns);
  } else {
    renderInitialCampaignScene(selectedId);
  }
}


async function hydrateCampaignFromLocalEngine(campaignId) {
  if (typeof fetch !== 'function' || (typeof window !== 'undefined' && window.__INLINED_BUILD__)) {
    return null;
  }
  try {
    const res = await fetch(`${getEngineBaseUrl()}/api/campaign?campaign=${encodeURIComponent(campaignId)}`, { method: 'GET' });
    if (!res || !res.ok) return null;
    const bundle = await res.json();
    if (bundle && bundle.config) {
      campaignConfigs[campaignId] = bundle.config;
      gameplayManifest[campaignId] = bundle;
      if (bundle.world_bible && Object.keys(bundle.world_bible).length > 0) {
        if (!worldBibleData || Array.isArray(worldBibleData.CORE) || Array.isArray(worldBibleData.PLACES)) {
          const existingFlat = worldBibleData || {};
          worldBibleData = { [campaignId]: bundle.world_bible };
          if (Object.keys(existingFlat).length > 0 && campaignId !== 'template_campaign') {
            worldBibleData.template_campaign = existingFlat;
          }
        } else {
          worldBibleData[campaignId] = bundle.world_bible;
        }
      }
      return bundle;
    }
  } catch (e) {
    // Engine offline
  }
  return null;
}

// Load campaign either from IndexedDB persistent store, live local engine, or bundled gameplay manifest (R3)
async function loadCampaignFromStorageOrManifest(campaignId) {
  const selectedId = campaignId || (campaignSelect ? campaignSelect.value : 'template_campaign');
  campaignData = {};
  applyActiveCampaignConfig();
  const engineBundle = await hydrateCampaignFromLocalEngine(selectedId);
  if (engineBundle && engineBundle.config !== activeConfig) applyActiveCampaignConfig();
  let savedCampaign = null;
  let savedTurns = [];

  try {
    if (window.WhimsyStorage) {
      savedCampaign = await window.WhimsyStorage.getCampaignState(selectedId);
      savedTurns = await window.WhimsyStorage.getTurns(selectedId);
    }
  } catch (e) {
    console.warn('Could not read campaign state from IndexedDB:', e);
  }

  // If local engine has newer/equal turns on disk and no newer IndexedDB override, prefer live engine bundle
  const diskTurn = engineBundle?.status_json?.turn || 0;
  const savedTurn = savedCampaign?.currentTurn || savedCampaign?.state?.turn || 0;
  if (engineBundle && diskTurn > savedTurn) {
    savedCampaign = null;
  }

  if (savedCampaign && savedCampaign.state) {
    const manifestEntry = (gameplayManifest && gameplayManifest[selectedId]) || {};
    campaignData.statusJson = savedCampaign.state;
    campaignData.status = savedCampaign.statusMd || manifestEntry.status || '';
    campaignData.relations = manifestEntry.relations || '';
    campaignData.items = manifestEntry.items || '';
    campaignData.relationsJson = manifestEntry.relations_json || null;
    campaignData.itemsJson = manifestEntry.items_json || null;
    campaignData.ontologyJson = manifestEntry.ontology_json || null;
    campaignData.upcomingHooks = manifestEntry.upcoming_hooks || '';
    campaignData.narrativeSteering = manifestEntry.narrative_steering || '';
    campaignData.agentChannel = manifestEntry.agent_channel || [];

    if (savedTurns && savedTurns.length > 0) {
      campaignData.activeTurns = savedTurns.map(t => ({
        name: t.name || `turn_${String(t.turnNumber).padStart(4, '0')}.md`,
        content: t.content
      }));
      currentTurn = savedCampaign.currentTurn || (savedTurns[savedTurns.length - 1].turnNumber + 1);
    } else {
      campaignData.activeTurns = [];
      currentTurn = savedCampaign.currentTurn || savedCampaign.state.turn || 1;
    }

    renderSchemaDrivenStatus(campaignData.statusJson, activeConfig, campaignData.status);
    renderRelations(campaignData.relationsJson, campaignData.relations);
    renderItems(campaignData.itemsJson, campaignData.items);
    renderOntology(campaignData.ontologyJson);
    renderIdeas(campaignData.narrativeSteering, campaignData.upcomingHooks);
    extractMetrics(campaignData.status, campaignData.items, campaignData.statusJson);
    populateLoreCategories();
    if (loreCategorySelect && loreCategorySelect.value) {
      renderWorldBibleCategory(loreCategorySelect.value);
    }
    updateEvolutionHUD();
    updateShadowNarratorView();

    const turnEl = document.getElementById('val-turn');
    if (turnEl) turnEl.textContent = currentTurn;

    if (campaignData.activeTurns.length > 0) {
      renderStoryStream(campaignData.activeTurns);
    } else {
      renderInitialCampaignScene(selectedId);
    }
    return;
  }

  loadManifestDataIntoUI();
}

function renderOfferedChoices(offeredChoices) {
  clearOfferedChoices();
  if (!offeredChoices?.length) return;
  offeredChoices.forEach(c => {
    const index = Number(c?.index);
    if (!Number.isSafeInteger(index) || index < 1 || typeof c.text !== 'string') return;
    const btn = document.createElement('button');
    btn.className = 'choice-btn';
    btn.dataset.choice = index;
    btn.innerHTML = `<span class="choice-num">${index}</span> <span class="choice-desc">${escapeHtml(c.text)}</span>`;
    choiceGrid.appendChild(btn);
    submitActionBtn.disabled = false;
  });
  setupChoiceButtonListeners();
}

function applyActiveCampaignConfig() {
  const selectedId = campaignSelect ? campaignSelect.value : '';
  activeConfig = campaignConfigs[selectedId];
  if (!activeConfig) return;

  // Campaign colors are inherited by the campaign preset. Reader palettes override them on the body.
  const themeVariables = {
    bg_dark: '--bg-dark', bg_slate: '--bg-slate', bg_card: '--bg-card',
    gold_primary: '--gold-primary', gold_dim: '--gold-dim', accent_glow: '--gold-glow',
    text_ivory: '--text-ivory', font_family: '--campaign-font'
  };
  Object.entries(themeVariables).forEach(([key, variable]) => {
    const value = activeConfig.theme?.[key];
    if (value) document.documentElement.style.setProperty(variable, value);
    else document.documentElement.style.removeProperty(variable);
  });

  // 2. Render Dynamic Top Bar Metrics from Schema
  if (topMetricsContainer) {
    topMetricsContainer.innerHTML = '';
    (activeConfig.metrics || []).forEach(m => {
      const safeId = escapeHtml(String(m.id || '').replace(/[^a-zA-Z0-9_-]/g, ''));
      const pill = document.createElement('span');
      pill.className = 'metric-pill';
      pill.id = `metric-pill-${safeId}`;
      pill.innerHTML = `${escapeHtml(String(m.label ?? ''))}: <strong id="val-${safeId}">—</strong>`;
      topMetricsContainer.appendChild(pill);
    });
  }

  // 3. Render Dynamic Sidebar Tabs from Schema
  const tabsContainer = document.querySelector('.sidebar-tabs');
  if (tabsContainer) {
    tabsContainer.innerHTML = '';
    const tabList = [...(activeConfig.sidebar?.tabs || defaultSidebarTabs)];
    if (!tabList.some(t => t.id === 'shadow-tab')) {
      tabList.push({ id: 'shadow-tab', label: 'Shadow GM' });
    }
    tabList.forEach((tab, idx) => {
      const btn = document.createElement('button');
      btn.className = idx === 0 ? 'tab-btn active' : 'tab-btn';
      btn.dataset.tab = tab.id;
      btn.textContent = tab.label;
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
        document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
        btn.classList.add('active');
        const target = document.getElementById(tab.id);
        if (target) target.classList.add('active');
        if (tab.id === 'shadow-tab') updateShadowNarratorView();
      });
      tabsContainer.appendChild(btn);
    });

    // Ensure the first tab pane is active
    const firstTab = tabList[0];
    if (firstTab) {
      document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
      const target = document.getElementById(firstTab.id);
      if (target) target.classList.add('active');
    }
  }

  // 4. Render Dynamic Schema-Driven Status Card
  if (campaignData.statusJson || campaignData.status) {
    renderSchemaDrivenStatus(campaignData.statusJson, activeConfig, campaignData.status);
  }
  if (campaignData.relationsJson || campaignData.relations) {
    renderRelations(campaignData.relationsJson, campaignData.relations);
  }
  if (campaignData.itemsJson || campaignData.items) {
    renderItems(campaignData.itemsJson, campaignData.items);
  }
  if (campaignData.ontologyJson) {
    renderOntology(campaignData.ontologyJson);
  }

  // 5. Render Dynamic Arcs & Steering
  renderIdeas(campaignData.narrativeSteering, campaignData.upcomingHooks);

  // 6. Update top bar metrics from active campaign state
  extractMetrics(campaignData.status, campaignData.items, campaignData.statusJson);

  // 7. Update Evolution HUD (Mode badge, Focus pill, Clock)
  updateEvolutionHUD();
  updateShadowNarratorView();
}

function updateEvolutionHUD(mode, zoom, time) {
  // 1. Operational Mode badge
  const modeBadge = document.getElementById('hud-mode-badge');
  if (modeBadge) {
    const resolvedMode = mode || (activeConfig && activeConfig.operational_mode) || 'classic_cyoa';
    if (resolvedMode === 'freeform_simulation') {
      modeBadge.textContent = 'Freeform Simulation';
      modeBadge.className = 'hud-badge mode-badge mode-freeform';
    } else {
      modeBadge.textContent = 'Classic CYOA';
      modeBadge.className = 'hud-badge mode-badge mode-classic';
    }
  }

  // 2. Narrative Focus / Zoom pill
  const focusPill = document.getElementById('hud-focus-pill');
  if (focusPill) {
    const rawZoom = zoom
      || (campaignData.statusJson && campaignData.statusJson.pacing_state && campaignData.statusJson.pacing_state.zoom_level)
      || 'detailed_scene';
    const zoomLabels = {
      'detailed_scene': 'Detailed Scene',
      'short_summary': 'Summary',
      'montage': 'Montage',
      'time_skip': 'Time Skip'
    };
    focusPill.textContent = zoomLabels[rawZoom] || 'Detailed Scene';
    focusPill.dataset.zoom = rawZoom;
  }

  // 3. In-Game Time / Simulation Clock
  const clockEl = document.getElementById('val-clock');
  if (clockEl) {
    const clockTime = time
      || (campaignData.statusJson && campaignData.statusJson.pacing_state && campaignData.statusJson.pacing_state.timeline_stamp)
      || (campaignData.statusJson && campaignData.statusJson.scene_anchor && campaignData.statusJson.scene_anchor.time)
      || 'Day 1, 08:00';
    clockEl.textContent = clockTime;
  }
}


// 1. Schema-Driven Status Renderer (HUD Card vs Markdown View)
function renderSchemaDrivenStatus(statusJson, config, markdownFallback = '') {
  const statusContainer = document.getElementById('status-render');
  if (!statusContainer) return;

  if (!statusJson || !config || !config.entity_header) {
    if (markdownFallback) {
      statusContainer.innerHTML = renderMarkdown(markdownFallback);
    }
    return;
  }

  let html = `
    <div class="status-view-toggle">
      <button class="toggle-view-btn ${currentStatusView === 'hud' ? 'active' : ''}" id="btn-view-hud">📊 HUD Card</button>
      <button class="toggle-view-btn ${currentStatusView === 'markdown' ? 'active' : ''}" id="btn-view-md">📜 Living Record</button>
    </div>
  `;

  if (currentStatusView === 'markdown') {
    html += `<div class="status-markdown-view">${renderMarkdown(markdownFallback || campaignData.status || '')}</div>`;
    statusContainer.innerHTML = html;
    attachStatusToggleListeners(statusJson, config, markdownFallback);
    return;
  }

  // Entity Badge Header
  const title = getNestedValue(statusJson, config.entity_header.title_path) || 'Active Entity';
  const subtitle = getNestedValue(statusJson, config.entity_header.subtitle_path) || '';
  const tags = (config.entity_header.tag_paths || [])
    .map(p => getNestedValue(statusJson, p))
    .filter(Boolean);

  html += `
    <div class="status-badge-card">
      <div class="badge-title">${escapeHtml(title)}</div>
      ${subtitle ? `<div class="badge-subtitle">${escapeHtml(subtitle)}</div>` : ''}
      <div class="badge-tags">
        ${tags.map(t => `<span class="tag">${escapeHtml(String(t))}</span>`).join('')}
      </div>
    </div>
  `;

  const sections = config.status_sections || {};

  // Progression Bars
  if (sections.progression_bars && sections.progression_bars.bars) {
    html += `
      <div class="accordion-section">
        <div class="accordion-header active">${escapeHtml(sections.progression_bars.title || 'Progression')}</div>
        <div class="accordion-body">
    `;
    sections.progression_bars.bars.forEach(bar => {
      const val = getNestedValue(statusJson, bar.path) ?? 0;
      const maxVal = bar.max_path ? (getNestedValue(statusJson, bar.max_path) ?? 100) : 100;
      const pct = Math.max(0, Math.min(100, Math.round((val / maxVal) * 100)));
      const rawColor = String(bar.color || '').trim();
      const safeBarColor = /^(?:#[0-9a-fA-F]{3,8}|var\(--[a-zA-Z0-9-]+\)|[a-zA-Z]+)$/.test(rawColor) ? rawColor : 'var(--gold-primary)';
      html += `
        <div class="stat-bar-group">
          <div class="stat-bar-label">
            <span>${escapeHtml(String(bar.label || ''))}</span>
            <span><strong>${escapeHtml(String(val))}</strong> / ${escapeHtml(String(maxVal))} ${escapeHtml(String(bar.unit || ''))}</span>
          </div>
          <div class="progress-bar">
            <div class="progress-fill" style="width: ${pct}%; background-color: ${safeBarColor};"></div>
          </div>
        </div>
      `;
    });
    html += `</div></div>`;
  }

  // Stat Grid Boxes
  if (sections.stat_grid && sections.stat_grid.boxes) {
    html += `
      <div class="accordion-section">
        <div class="accordion-header">${escapeHtml(sections.stat_grid.title || 'Counters & Vitals')}</div>
        <div class="accordion-body">
          <div class="stat-grid">
    `;
    sections.stat_grid.boxes.forEach(box => {
      const val = getNestedValue(statusJson, box.path);
      if (val !== undefined && val !== null) {
        html += `
          <div class="stat-box">
            <span class="lbl">${escapeHtml(String(box.label || ''))}</span>
            <span class="val">${escapeHtml(String(val))} ${escapeHtml(String(box.suffix || ''))}</span>
          </div>
        `;
      }
    });
    html += `</div></div></div>`;
  }

  // Attributes / Aptitudes Grid
  if (sections.attributes_grid && sections.attributes_grid.dict_path) {
    const dict = getNestedValue(statusJson, sections.attributes_grid.dict_path);
    if (dict && typeof dict === 'object') {
      const maxScale = sections.attributes_grid.max_scale || 100;
      html += `
        <div class="accordion-section">
          <div class="accordion-header">${escapeHtml(sections.attributes_grid.title || 'Aptitudes & Attributes')}</div>
          <div class="accordion-body">
            <ul class="clean-stat-list">
      `;
      for (const [k, v] of Object.entries(dict)) {
        const formattedKey = k.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
        html += `<li><span>${escapeHtml(formattedKey)}:</span> <strong>${escapeHtml(String(v))}/${escapeHtml(String(maxScale))}</strong></li>`;
      }
      html += `</ul></div></div>`;
    }
  }

  // Inventory / Catalysts Status
  if (sections.inventory_status && sections.inventory_status.array_path) {
    const arr = getNestedValue(statusJson, sections.inventory_status.array_path);
    if (Array.isArray(arr) && arr.length > 0) {
      const nameKey = sections.inventory_status.item_name_key || 'name';
      const statusKey = sections.inventory_status.item_status_key || 'secured';
      const locKey = sections.inventory_status.item_location_key || 'location';
      html += `
        <div class="accordion-section">
          <div class="accordion-header">${escapeHtml(sections.inventory_status.title || 'Sacred Relics & Catalysts')}</div>
          <div class="accordion-body">
            <ul class="clean-stat-list" style="grid-template-columns: 1fr;">
      `;
      arr.forEach(item => {
        const check = item[statusKey] ? '☑' : '☐';
        const loc = item[locKey] ? ` <em style="color:var(--text-muted); font-size:11px;">(${escapeHtml(item[locKey])})</em>` : '';
        html += `<li><span>${check} ${escapeHtml(item[nameKey] || '')}</span>${loc}</li>`;
      });
      html += `</ul></div></div>`;
    }
  }

  // Scene Anchor
  if (sections.scene_anchor) {
    const loc = getNestedValue(statusJson, sections.scene_anchor.location_path);
    const ctx = getNestedValue(statusJson, sections.scene_anchor.context_path);
    const time = getNestedValue(statusJson, sections.scene_anchor.time_path);
    if (loc || ctx || time) {
      html += `
        <div class="accordion-section">
          <div class="accordion-header">${escapeHtml(sections.scene_anchor.title || 'Scene Anchor')}</div>
          <div class="accordion-body">
            ${loc ? `<p style="margin:0; font-size:12px; color:var(--text-ivory);"><strong>Coordinates:</strong> ${escapeHtml(loc)}</p>` : ''}
            ${ctx ? `<p style="margin:4px 0 0 0; font-size:12px; color:var(--text-muted); line-height:1.4;">${escapeHtml(ctx)}</p>` : ''}
            ${time ? `<div style="font-size:11px; color:var(--gold-primary); margin-top:4px;">⏱ ${escapeHtml(time)}</div>` : ''}
          </div>
        </div>
      `;
    }
  }

  statusContainer.innerHTML = html;
  attachStatusToggleListeners(statusJson, config, markdownFallback);
}

function attachStatusToggleListeners(statusJson, config, markdownFallback) {
  const btnHud = document.getElementById('btn-view-hud');
  const btnMd = document.getElementById('btn-view-md');
  if (btnHud) {
    btnHud.addEventListener('click', () => {
      currentStatusView = 'hud';
      renderSchemaDrivenStatus(statusJson, config, markdownFallback);
    });
  }
  if (btnMd) {
    btnMd.addEventListener('click', () => {
      currentStatusView = 'markdown';
      renderSchemaDrivenStatus(statusJson, config, markdownFallback);
    });
  }
}

// 2. Structured Relations Renderer
function renderRelations(relationsJson, markdownFallback = '') {
  const container = document.getElementById('relations-render');
  if (!container) return;

  if (!relationsJson) {
    container.innerHTML = renderMarkdown(markdownFallback || campaignData.relations || '');
    return;
  }

  let html = `
    <div class="status-view-toggle">
      <button class="toggle-view-btn ${currentRelationsView === 'cards' ? 'active' : ''}" id="btn-rel-cards">👥 Companion & Faction Cards</button>
      <button class="toggle-view-btn ${currentRelationsView === 'markdown' ? 'active' : ''}" id="btn-rel-md">📜 Living Registry</button>
    </div>
  `;

  if (currentRelationsView === 'markdown') {
    html += `<div class="status-markdown-view">${renderMarkdown(markdownFallback || campaignData.relations || '')}</div>`;
    container.innerHTML = html;
    attachRelationsToggleListeners(relationsJson, markdownFallback);
    return;
  }

  // Dynamic Generic Category Loop for ANY campaign genre (Teen Romance, Sci-Fi, Mystery, Fantasy, etc.)
  const knownRelKeys = ['campaign_id'];
  for (const [key, val] of Object.entries(relationsJson)) {
    if (knownRelKeys.includes(key)) continue;
    if (Array.isArray(val) && val.length > 0) {
      const groupTitle = key.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
      html += `<div class="accordion-header active" style="margin:12px 0 8px 0; border-radius:4px;">${escapeHtml(groupTitle)}</div>`;
      val.forEach(item => {
        let accentClass = 'close';
        const keyLower = key.toLowerCase();
        if (keyLower.includes('rival') || keyLower.includes('threat') || keyLower.includes('faction') || keyLower.includes('suspect') || keyLower.includes('warning')) {
          accentClass = 'warning';
        } else if (keyLower.includes('mentor') || keyLower.includes('faculty') || keyLower.includes('informant') || keyLower.includes('witness')) {
          accentClass = 'mentor';
        }

        const name = item.name || item.title || 'Contact';
        const status = item.status || item.disposition || item.threat_level || item.standing || (item.threat_level ? 'Threat: ' + item.threat_level : 'Active');
        const subtitle = item.division || item.role || item.archetype || item.affiliation || item.alibi || '';
        const standing = item.standing ? `<strong>Standing:</strong> ${escapeHtml(String(item.standing))}` : '';
        const notes = item.notes || item.details || item.desc || item.disposition || '';

        html += `
          <div class="relation-card ${accentClass}">
            <div class="rel-name">
              <span>${escapeHtml(name)}</span>
              <span class="rel-tag">${escapeHtml(String(status))}</span>
            </div>
            ${subtitle ? `<div style="font-size:11px; color:var(--gold-primary); margin-bottom:4px;">${escapeHtml(subtitle)}</div>` : ''}
            ${standing ? `<div style="font-size:11px; color:var(--accent-cyan); margin-bottom:6px;">${standing}</div>` : ''}
            ${notes ? `<div class="rel-desc">${escapeHtml(notes)}</div>` : ''}
          </div>
        `;
      });
    }
  }

  container.innerHTML = html;
  attachRelationsToggleListeners(relationsJson, markdownFallback);
}

function attachRelationsToggleListeners(relationsJson, markdownFallback) {
  const btnCards = document.getElementById('btn-rel-cards');
  const btnMd = document.getElementById('btn-rel-md');
  if (btnCards) {
    btnCards.addEventListener('click', () => {
      currentRelationsView = 'cards';
      renderRelations(relationsJson, markdownFallback);
    });
  }
  if (btnMd) {
    btnMd.addEventListener('click', () => {
      currentRelationsView = 'markdown';
      renderRelations(relationsJson, markdownFallback);
    });
  }
}

// 3. Structured Items / Inventory Renderer (Genre-Agnostic)
function renderItems(itemsJson, markdownFallback = '') {
  const container = document.getElementById('items-render');
  if (!container) return;

  if (!itemsJson) {
    container.innerHTML = renderMarkdown(markdownFallback || campaignData.items || '');
    return;
  }

  let html = `
    <div class="status-view-toggle">
      <button class="toggle-view-btn ${currentItemsView === 'cards' ? 'active' : ''}" id="btn-items-cards">🎒 Inventory Cards</button>
      <button class="toggle-view-btn ${currentItemsView === 'markdown' ? 'active' : ''}" id="btn-items-md">📜 Living Ledger</button>
    </div>
  `;

  if (currentItemsView === 'markdown') {
    html += `<div class="status-markdown-view">${renderMarkdown(markdownFallback || campaignData.items || '')}</div>`;
    container.innerHTML = html;
    attachItemsToggleListeners(itemsJson, markdownFallback);
    return;
  }

  // Currency / Wealth Ledger (if purse exists)
  if (itemsJson.purse) {
    const p = itemsJson.purse;
    html += `
      <div class="accordion-header active" style="margin-bottom:8px; border-radius:4px;">Currency / Wealth Ledger (${escapeHtml(p.display || '')})</div>
    `;
    if (p.gold !== undefined || p.platinum !== undefined) {
      html += `
        <div class="coin-grid">
          <div class="coin-box plat"><div class="coin-num">${p.platinum || 0}</div><div class="coin-denom">Platinum</div></div>
          <div class="coin-box gold"><div class="coin-num">${p.gold || 0}</div><div class="coin-denom">Gold</div></div>
          <div class="coin-box silver"><div class="coin-num">${p.silver || 0}</div><div class="coin-denom">Silver</div></div>
          <div class="coin-box copper"><div class="coin-num">${p.copper || 0}</div><div class="coin-denom">Copper</div></div>
        </div>
      `;
    } else {
      html += `
        <div class="stat-box" style="margin-bottom:10px;">
          <span class="lbl">Current Balance</span>
          <span class="val">${escapeHtml(p.display || String(p.credits || p.dollars || p.funds || p.cash || 0))}</span>
        </div>
      `;
    }
  }

  // Dynamic Array Sections (Equipped, Clues, Cyberware, Documents, Keepsakes, Evidence, Relics)
  const knownItemKeys = ['campaign_id', 'purse'];
  for (const [key, val] of Object.entries(itemsJson)) {
    if (knownItemKeys.includes(key)) continue;
    if (Array.isArray(val) && val.length > 0) {
      const sectionTitle = key.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
      html += `<div class="accordion-header" style="margin:12px 0 8px 0; border-radius:4px;">${escapeHtml(sectionTitle)}</div>`;
      val.forEach(item => {
        const title = item.name || item.title || 'Item';
        let tag = item.slot || item.type || item.status || item.condition || 'Active';
        if (item.secured !== undefined) {
          tag = item.secured ? '☑ Secured' : '☐ Missing';
        }
        const specs = item.specs || item.details || item.grants || item.notes || item.desc || '';
        const loc = item.location ? `Location: <strong>${escapeHtml(item.location)}</strong>` : '';

        html += `
          <div class="item-card">
            <div class="item-card-header">
              <span class="item-card-title">${escapeHtml(title)}</span>
              <span class="tag">${escapeHtml(String(tag))}</span>
            </div>
            ${loc || specs ? `<div class="item-card-desc">${loc ? loc + ' | ' : ''}${escapeHtml(specs)}</div>` : ''}
          </div>
        `;
      });
    }
  }

  container.innerHTML = html;
  attachItemsToggleListeners(itemsJson, markdownFallback);
}

function attachItemsToggleListeners(itemsJson, markdownFallback) {
  const btnCards = document.getElementById('btn-items-cards');
  const btnMd = document.getElementById('btn-items-md');
  if (btnCards) {
    btnCards.addEventListener('click', () => {
      currentItemsView = 'cards';
      renderItems(itemsJson, markdownFallback);
    });
  }
  if (btnMd) {
    btnMd.addEventListener('click', () => {
      currentItemsView = 'markdown';
      renderItems(itemsJson, markdownFallback);
    });
  }
}

// 4. Structured Ontology & Lineage Graph Renderer
let activeOntologyFilter = 'all';

function renderOntology(ontologyJson, markdownFallback = '') {
  const container = document.getElementById('ontology-render');
  if (!container) return;

  if (!ontologyJson) {
    container.innerHTML = renderMarkdown(markdownFallback || '<p class=\"hint\">No lineage ontology loaded.</p>');
    return;
  }

  let html = `
    <div class=\"status-view-toggle\">
      <button class=\"toggle-view-btn ${currentOntologyView === 'graph' ? 'active' : ''}\" id=\"btn-ont-graph\">🌳 Knowledge Graph & Trees</button>
      <button class=\"toggle-view-btn ${currentOntologyView === 'markdown' ? 'active' : ''}\" id=\"btn-ont-md\">📜 Living House Lore</button>
    </div>
  `;

  if (currentOntologyView === 'markdown') {
    html += `<div class=\"status-markdown-view\">${renderMarkdown(markdownFallback || '### Prominent Houses & Lineages\n*Refer to WORLD_BIBLE/FACTIONS/prominent_houses_and_clans.md for comprehensive prose histories.*')}</div>`;
    container.innerHTML = html;
    attachOntologyToggleListeners(ontologyJson, markdownFallback);
    return;
  }

  // Filter Pills
  html += `
    <div class=\"lore-pills\" style=\"margin-bottom:12px;\">
      <button class=\"lore-pill ${activeOntologyFilter === 'all' ? 'active' : ''}\" data-ont-filter=\"all\">All</button>
      <button class=\"lore-pill ${activeOntologyFilter === 'guardrails' ? 'active' : ''}\" data-ont-filter=\"guardrails\">Guardrails</button>
      <button class=\"lore-pill ${activeOntologyFilter === 'cohorts' ? 'active' : ''}\" data-ont-filter=\"cohorts\">Cohorts</button>
      <button class=\"lore-pill ${activeOntologyFilter === 'houses' ? 'active' : ''}\" data-ont-filter=\"houses\">Great Houses</button>
      <button class=\"lore-pill ${activeOntologyFilter === 'edges' ? 'active' : ''}\" data-ont-filter=\"edges\">Kinship & Edges</button>
    </div>
  `;

  // 1. Mandatory Disambiguation Guardrails
  if ((activeOntologyFilter === 'all' || activeOntologyFilter === 'guardrails') && ontologyJson.disambiguation_rules) {
    html += `<div class=\"accordion-header active\" style=\"margin:12px 0 8px 0; border-radius:4px;\">🛡️ Disambiguation Guardrails (Anti-Collision)</div>`;
    ontologyJson.disambiguation_rules.forEach(rule => {
      html += `
        <div class=\"relation-card warning\" style=\"margin-bottom:8px;\">
          <div class=\"rel-name\">
            <span>${escapeHtml(rule.rule_id.replace('RULE_', ''))}</span>
            <span class=\"rel-tag\" style=\"background:rgba(239, 68, 68, 0.2); color:#f87171;\">Strict Guardrail</span>
          </div>
          <div style=\"font-size:11px; color:#fca5a5; margin:4px 0;\">${escapeHtml(rule.confusion_risk)}</div>
          <div class=\"rel-desc\" style=\"color:var(--text-ivory); font-weight:500;\"><strong>Guidance:</strong> ${escapeHtml(rule.operational_guardrail)}</div>
        </div>
      `;
    });
  }

  // 2. Cohort Rosters
  if ((activeOntologyFilter === 'all' || activeOntologyFilter === 'cohorts') && ontologyJson.cohort_rosters) {
    html += `<div class=\"accordion-header active\" style=\"margin:12px 0 8px 0; border-radius:4px;\">⚔️ Academy Cohorts & Doctrines</div>`;
    const chars = ontologyJson.characters || {};
    for (const [cId, cohort] of Object.entries(ontologyJson.cohort_rosters)) {
      const memberNames = (cohort.members || []).map(mId => {
        const c = chars[mId];
        return c ? c.name : mId;
      }).join(', ');

      html += `
        <div class=\"relation-card close\" style=\"margin-bottom:8px;\">
          <div class=\"rel-name\">
            <span>${escapeHtml(cohort.cohort_name)}</span>
            <span class=\"rel-tag\">${escapeHtml(cohort.division ? cohort.division.split('(')[0].trim() : 'Cohort')}</span>
          </div>
          <div style=\"font-size:11px; color:var(--gold-primary); margin:4px 0;\"><strong>Doctrine:</strong> ${escapeHtml(cohort.tactical_doctrine || '')}</div>
          <div class=\"rel-desc\"><strong>Roster:</strong> ${escapeHtml(memberNames)}</div>
        </div>
      `;
    }
  }

  // 3. Great Houses & Lineages
  if ((activeOntologyFilter === 'all' || activeOntologyFilter === 'houses') && ontologyJson.houses_and_lineages) {
    html += `<div class=\"accordion-header active\" style=\"margin:12px 0 8px 0; border-radius:4px;\">🏰 Great Houses & Lineages</div>`;
    for (const [hId, house] of Object.entries(ontologyJson.houses_and_lineages)) {
      html += `
        <div class=\"relation-card mentor\" style=\"margin-bottom:8px;\">
          <div class=\"rel-name\">
            <span>${escapeHtml(house.house_name)}</span>
            <span class=\"rel-tag\">${escapeHtml(house.status_tier || 'House')}</span>
          </div>
          <div style=\"font-size:11px; color:var(--gold-primary); margin:2px 0;\"><em>\"${escapeHtml(house.motto || '')}\"</em></div>
          <div style=\"font-size:11px; color:var(--text-dim); margin-bottom:4px;\"><strong>Seat:</strong> ${escapeHtml(house.seat_or_territory || 'Unassigned')}</div>
          <div class=\"rel-desc\">${escapeHtml(house.ancestral_rite || '')}</div>
        </div>
      `;
    }
  }

  // 4. Relational Graph Edges
  if ((activeOntologyFilter === 'all' || activeOntologyFilter === 'edges') && ontologyJson.relational_graph_edges) {
    html += `<div class=\"accordion-header active\" style=\"margin:12px 0 8px 0; border-radius:4px;\">🔗 Key Relational Graph Edges</div>`;
    const chars = ontologyJson.characters || {};
    ontologyJson.relational_graph_edges.forEach(edge => {
      const srcName = chars[edge.source] ? chars[edge.source].name : edge.source;
      const tgtName = chars[edge.target] ? chars[edge.target].name : edge.target;
      const relType = edge.type ? edge.type.replace(/_/g, ' ').toUpperCase() : 'BOND';

      let edgeClass = '';
      if (edge.type.includes('kinship')) edgeClass = 'close';
      else if (edge.type.includes('rival') || edge.type.includes('enmity')) edgeClass = 'warning';
      else if (edge.type.includes('mentor')) edgeClass = 'mentor';

      html += `
        <div class=\"relation-card ${edgeClass}\" style=\"margin-bottom:6px;\">
          <div class=\"rel-name\">
            <span>${escapeHtml(srcName)} ➔ ${escapeHtml(tgtName)}</span>
            <span class=\"rel-tag\">${escapeHtml(relType)}</span>
          </div>
          <div class=\"rel-desc\">${escapeHtml(edge.description || '')}</div>
        </div>
      `;
    });
  }

  container.innerHTML = html;
  attachOntologyToggleListeners(ontologyJson, markdownFallback);
}

function attachOntologyToggleListeners(ontologyJson, markdownFallback) {
  const btnGraph = document.getElementById('btn-ont-graph');
  const btnMd = document.getElementById('btn-ont-md');
  if (btnGraph) {
    btnGraph.addEventListener('click', () => {
      currentOntologyView = 'graph';
      renderOntology(ontologyJson, markdownFallback);
    });
  }
  if (btnMd) {
    btnMd.addEventListener('click', () => {
      currentOntologyView = 'markdown';
      renderOntology(ontologyJson, markdownFallback);
    });
  }

  // Filter pills
  document.querySelectorAll('[data-ont-filter]').forEach(pill => {
    pill.addEventListener('click', () => {
      activeOntologyFilter = pill.dataset.ontFilter;
      renderOntology(ontologyJson, markdownFallback);
    });
  });
}

// 5. Dynamic Arcs & Steering Renderer
function renderIdeas(narrativeSteering = '', upcomingHooks = '') {
  const container = document.getElementById('ideas-render');
  if (!container) return;

  let combined = '';
  if (narrativeSteering) {
    combined += narrativeSteering.trim() + '\n\n';
  }
  if (upcomingHooks) {
    if (combined && !upcomingHooks.trim().startsWith('#')) {
      combined += '### Upcoming Hooks & Leads\n';
    }
    combined += upcomingHooks.trim();
  }

  if (combined.trim()) {
    container.innerHTML = renderMarkdown(combined);
  } else {
    container.innerHTML = '<p class="hint">No narrative steering or arc notes recorded for this campaign.</p>';
  }
}

// Pacing & Settings
const settingsBtn = document.getElementById('settings-btn');
const settingsModal = document.getElementById('settings-modal');
const closeSettingsBtn = document.getElementById('close-settings-btn');
const closeSettingsXBtn = document.getElementById('close-settings-x-btn');
const saveSettingsBtn = document.getElementById('save-settings-btn');
const apiKeyInput = document.getElementById('gemini-api-key');
const toggleApiKeyVisBtn = document.getElementById('toggle-api-key-vis');
const providerSelect = document.getElementById('provider-select');
const pacingSelect = document.getElementById('pacing-select');
const modelSelect = document.getElementById('gemini-model-select');
const customModelInput = document.getElementById('custom-model-input');
const apiBaseInput = document.getElementById('api-base-url');
const maxTurnsInput = document.getElementById('max-turns-input');
const localEndpointInput = document.getElementById('local-endpoint-url');
const localEndpointGroup = document.getElementById('local-endpoint-group');
const tierKeyHint = document.getElementById('tier-key-hint');
const testConnBtn = document.getElementById('test-connection-btn');
const testConnResult = document.getElementById('connection-test-result');

// Load stored settings
if (localStorage.getItem('gemini_api_key') && apiKeyInput) {
  apiKeyInput.value = localStorage.getItem('gemini_api_key');
}
if (localStorage.getItem('cyoa_provider') && providerSelect) {
  providerSelect.value = localStorage.getItem('cyoa_provider');
}
if (localStorage.getItem('cyoa_pacing') && pacingSelect) {
  pacingSelect.value = localStorage.getItem('cyoa_pacing');
}
if (localStorage.getItem('cyoa_model') && modelSelect) {
  modelSelect.value = localStorage.getItem('cyoa_model');
}
if (localStorage.getItem('cyoa_custom_model') && customModelInput) {
  customModelInput.value = localStorage.getItem('cyoa_custom_model');
}
if (localStorage.getItem('cyoa_api_base') && apiBaseInput) {
  apiBaseInput.value = localStorage.getItem('cyoa_api_base');
}
if (localStorage.getItem('cyoa_local_endpoint') && localEndpointInput) {
  localEndpointInput.value = localStorage.getItem('cyoa_local_endpoint');
}
if (localStorage.getItem('cyoa_max_turns') && maxTurnsInput) {
  maxTurnsInput.value = localStorage.getItem('cyoa_max_turns');
}

const SESSION_PROVIDER_MODES = ['opencode', 'claude-code', 'orca', 'gemini-cli'];

function isLocalEngineModel(modelVal) {
  return modelVal === 'local-antigravity' || modelVal === 'local-endpoint' || SESSION_PROVIDER_MODES.includes(modelVal);
}

function getLocalEngineOrigin() {
  if (typeof getEngineBaseUrl === 'function') {
    return getEngineBaseUrl();
  }
  const endpoint = (localEndpointInput && localEndpointInput.value.trim()) || localStorage.getItem('cyoa_local_endpoint') || 'http://localhost:8000/generate';
  try {
    return new URL(endpoint).origin;
  } catch (e) {
    return 'http://localhost:8000';
  }
}

function getEffectiveModel() {
  const custom = customModelInput && customModelInput.value ? customModelInput.value.trim() : '';
  if (custom) return custom;
  if (modelSelect && modelSelect.value) return modelSelect.value;
  return localStorage.getItem('cyoa_custom_model') || localStorage.getItem('cyoa_model') || 'local-antigravity';
}

function getEffectiveProvider() {
  const p = providerSelect && providerSelect.value ? providerSelect.value : (localStorage.getItem('cyoa_provider') || 'auto');
  return p === 'auto' ? '' : p;
}

function updateTierKeyHint() {
  if (!tierKeyHint) return;
  const tierEl = document.getElementById('narration-tier-select');
  const tierVal = tierEl ? tierEl.value : '1';
  const rawKey = (apiKeyInput && typeof apiKeyInput.value === 'string') ? apiKeyInput.value.trim() : '';
  const hasKey = rawKey.length > 5;
  if (hasKey && tierVal === '1') {
    tierKeyHint.classList?.remove('hidden');
    tierKeyHint.innerHTML = '<span>You entered an API key, but Tier 1 (Offline) is selected. Switch to Tier 2 (Local Engine) or Tier 3 (Browser Cloud) to use it.</span>'
      + '<button type="button" id="quick-switch-tier2-btn" class="action-btn small primary">Use Tier 2</button>';
    const swBtn = document.getElementById('quick-switch-tier2-btn');
    if (swBtn && tierEl) {
      swBtn.addEventListener('click', () => {
        tierEl.value = '2';
        updateTierKeyHint();
      });
    }
  } else {
    tierKeyHint.classList?.add('hidden');
  }
}

function updateModelSettingsVisibility() {
  if (!modelSelect || !localEndpointGroup) return;
  const tierEl = document.getElementById('narration-tier-select');
  const isLocal = !tierEl || tierEl.value === '2' || isLocalEngineModel(modelSelect.value);
  localEndpointGroup.style.display = isLocal ? 'block' : 'none';
  updateTierKeyHint();
}
if (modelSelect) {
  modelSelect.addEventListener('change', updateModelSettingsVisibility);
  updateModelSettingsVisibility();
}
if (apiKeyInput) {
  apiKeyInput.addEventListener('input', updateTierKeyHint);
}
if (toggleApiKeyVisBtn && apiKeyInput) {
  toggleApiKeyVisBtn.addEventListener('click', () => {
    const hidden = apiKeyInput.type === 'password';
    apiKeyInput.type = hidden ? 'text' : 'password';
    toggleApiKeyVisBtn.textContent = hidden ? 'Hide' : 'Show';
  });
}

let settingsReturnFocus;
function openSettings(trigger) {
  settingsReturnFocus = trigger;
  updateModelSettingsVisibility();
  if (testConnResult) {
    testConnResult.textContent = '';
    testConnResult.className = 'connection-status-text';
  }
  settingsModal?.classList.remove('hidden');
  closeSettingsXBtn?.focus();
}

function closeSettings() {
  if (!settingsModal || settingsModal.classList.contains('hidden')) return;
  settingsModal.classList.add('hidden');
  if (settingsReturnFocus?.getClientRects().length) settingsReturnFocus.focus({ preventScroll: true });
}

settingsBtn?.addEventListener('click', () => openSettings(document.querySelector('#campaign-tools > summary')));
closeSettingsBtn?.addEventListener('click', closeSettings);
closeSettingsXBtn?.addEventListener('click', closeSettings);
settingsModal?.addEventListener('keydown', event => {
  if (event.key !== 'Tab') return;
  const controls = [...settingsModal.querySelectorAll('button, input, select, textarea, a[href]')]
    .filter(control => !control.disabled && control.tabIndex >= 0 && control.getClientRects().length);
  const first = controls[0];
  const last = controls.at(-1);
  if (event.shiftKey ? event.target === first : event.target === last) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
});
if (saveSettingsBtn) {
  saveSettingsBtn.addEventListener('click', () => {
    const trimmedKey = (apiKeyInput && typeof apiKeyInput.value === 'string') ? apiKeyInput.value.trim() : '';
    localStorage.setItem('gemini_api_key', trimmedKey);
    if (providerSelect) localStorage.setItem('cyoa_provider', providerSelect.value);
    if (pacingSelect) localStorage.setItem('cyoa_pacing', pacingSelect.value);
    if (modelSelect) localStorage.setItem('cyoa_model', modelSelect.value);
    if (customModelInput) localStorage.setItem('cyoa_custom_model', (customModelInput.value || '').trim());
    if (apiBaseInput) localStorage.setItem('cyoa_api_base', (apiBaseInput.value || '').trim());
    if (localEndpointInput) localStorage.setItem('cyoa_local_endpoint', (localEndpointInput.value || '').trim());
    if (maxTurnsInput) localStorage.setItem('cyoa_max_turns', maxTurnsInput.value);

    const tierElem = document.getElementById('narration-tier-select');
    if (tierElem) {
      localStorage.setItem('cyoa_narration_tier', tierElem.value);
    }
    closeSettings();
    if (trimmedKey) {
      const qsStrip = document.getElementById('quickstart-strip');
      if (qsStrip) qsStrip.classList?.add('hidden');
    }
    showToast('Settings saved.', 'success', 2500);
  });
}

if (testConnBtn && typeof fetch === 'function') {
  testConnBtn.addEventListener('click', async () => {
    if (!testConnResult) return;
    testConnBtn.disabled = true;
    testConnResult.className = 'connection-status-text';
    testConnResult.textContent = 'Testing connection...';
    const key = apiKeyInput ? apiKeyInput.value.trim() : '';
    const model = getEffectiveModel();
    const provider = getEffectiveProvider();
    const apiBaseUrl = apiBaseInput ? apiBaseInput.value.trim() : '';
    const tierEl = document.getElementById('narration-tier-select');
    const tierVal = tierEl ? tierEl.value : '1';

    try {
      if (tierVal === '2' || (!key && tierVal !== '3')) {
        const res = await fetch(`${getEngineBaseUrl()}/api/test_connection`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: key, provider, model, apiBaseUrl })
        });
        const data = await res.json();
        if (res.ok && data.ok) {
          testConnResult.className = 'connection-status-text ok';
          testConnResult.textContent = data.message || 'Connected!';
        } else {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
      } else if (key && window.cloudNarrator) {
        const prov = window.cloudNarrator._resolveProvider(key, model, provider || null, apiBaseUrl || null);
        if (prov === 'gemini') {
          const cleanM = (model || 'gemini-2.5-flash').split('/').pop();
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${cleanM}:generateContent?key=${key}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents: [{ parts: [{ text: 'Reply with OK.' }] }] })
          });
          if (!r.ok) throw new Error(`Gemini HTTP ${r.status}`);
        } else {
          const url = apiBaseUrl || (prov === 'fastrouter' ? 'https://api.fastrouter.ai/api/v1/chat/completions' : 'https://openrouter.ai/api/v1/chat/completions');
          let actualM = model.replace(/^(openrouter|fastrouter)\//, '');
          if (actualM === 'local-antigravity' || actualM === 'local-endpoint') {
            actualM = prov === 'fastrouter' ? 'openai/gpt-4o-mini' : 'anthropic/claude-3.5-sonnet';
          }
          const r = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
            body: JSON.stringify({ model: actualM, messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 12 })
          });
          if (!r.ok) throw new Error(`${prov} HTTP ${r.status}`);
        }
        testConnResult.className = 'connection-status-text ok';
        testConnResult.textContent = `Connected directly to ${prov}!`;
      } else {
        testConnResult.className = 'connection-status-text ok';
        testConnResult.textContent = 'Tier 1 Offline mode ready (no key needed).';
      }
    } catch (err) {
      testConnResult.className = 'connection-status-text err';
      testConnResult.textContent = `Failed: ${err.message}`;
    } finally {
      testConnBtn.disabled = false;
    }
  });
}

// Load stored narration tier
const narrationTierSelect = document.getElementById('narration-tier-select');
if (narrationTierSelect) {
  const storedTier = localStorage.getItem('cyoa_narration_tier');
  if (storedTier) narrationTierSelect.value = storedTier;
  narrationTierSelect.addEventListener('change', updateModelSettingsVisibility);
}

// Save Management: Export Save JSON
const exportSaveBtn = document.getElementById('export-save-btn');
if (exportSaveBtn) {
  exportSaveBtn.addEventListener('click', async () => {
    try {
      const cid = campaignSelect ? campaignSelect.value : 'template_campaign';
      const saveData = await window.WhimsyStorage.exportSave(cid);
      const blob = new Blob([JSON.stringify(saveData, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `whimsy_save_${cid}_turn_${currentTurn}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Campaign save exported successfully!', 'success');
    } catch (e) {
      showToast(`Export error: ${e.message}`, 'error');
    }
  });
}

// Save Management: Import Save JSON
const importSaveBtn = document.getElementById('import-save-btn');
const importSaveFile = document.getElementById('import-save-file');
if (importSaveBtn && importSaveFile) {
  importSaveBtn.addEventListener('click', () => importSaveFile.click());
  importSaveFile.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      await window.WhimsyStorage.importSave(data);
      showToast(`Imported save for ${data.campaignId || 'campaign'}!`, 'success');
      const imported = data.campaignId || campaignSelect.value;
      if ([...campaignSelect.options].some(option => option.value === imported)) {
        await switchCampaign(imported, { importedSave: true });
      }
      closeSettings();
    } catch (err) {
      showToast(`Import error: ${err.message}`, 'error');
    }
  });
}


const campaignMenu = document.getElementById('campaign-menu');

function renderCampaignPicker() {
  if (!document.body || !campaignMenu) return;
  const current = campaignSelect.selectedOptions[0];
  const summary = campaignMenu.querySelector('summary');
  const name = current?.textContent || 'Choose campaign';
  document.getElementById('campaign-name').textContent = name;
  summary.title = name;
  summary.setAttribute('aria-label', 'Campaign, ' + name);

  const options = document.getElementById('campaign-options');
  options.querySelectorAll('label').forEach(label => label.remove());
  for (const option of campaignSelect.options) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    const text = document.createElement('span');
    input.type = 'radio';
    input.name = 'campaign-picker';
    input.value = option.value;
    input.checked = option.selected;
    text.textContent = option.textContent;
    label.append(input, text);
    options.appendChild(label);
  }
  updateCampaignPickerAvailability();
}

function updateCampaignPickerAvailability() {
  if (!document.body || !campaignMenu) return;
  const status = document.getElementById('campaign-switch-status');
  const message = resolvingTurnAction ? 'Finish the current turn to switch campaigns.' :
    switchingCampaign || loadingWorkspace ? 'Loading campaign?' : '';
  status.hidden = !message;
  status.textContent = message;
  campaignMenu.querySelectorAll('input').forEach(input => { input.disabled = Boolean(message); });
}

async function switchCampaign(id, { importedSave = false } = {}) {
  const previous = campaignSelect.value;
  if (switchingCampaign || loadingWorkspace || resolvingTurnAction || (id === previous && !importedSave)) return;
  switchingCampaign = true;
  campaignSelect.value = id;
  renderCampaignPicker();
  clearOfferedChoices();
  try {
    await loadCampaignFromStorageOrManifest(id);
    if (dirHandle && !importedSave) await loadWorkspace(dirHandle);
    localStorage.setItem('cyoa_selected_campaign', id);
    recalInput.value = '';
  } catch (error) {
    campaignSelect.value = previous;
    await loadCampaignFromStorageOrManifest(previous);
    if (dirHandle) await loadWorkspace(dirHandle);
    showToast(`Could not switch campaigns: ${error.message}`, 'error');
  } finally {
    switchingCampaign = false;
    renderCampaignPicker();
  }
}

campaignMenu?.addEventListener('change', event => switchCampaign(event.target.value));

// Sidebar Controls: Toggle & Expand
sidebar?.classList?.add('collapsed');
toggleSidebarBtn.addEventListener('click', () => {
  const collapsed = sidebar.classList.toggle('collapsed');
  toggleSidebarBtn.setAttribute('aria-expanded', String(!collapsed));
});

expandSidebarBtn.addEventListener('click', () => {
  sidebar.classList.toggle('expanded');
  expandSidebarBtn.textContent = sidebar.classList.contains('expanded') ? '⤡' : '⤢';
});

// World Bible Data & Browser Logic
let worldBibleData = null;
const loreCategorySelect = document.getElementById('lore-category-select');
const loreArticleList = document.getElementById('lore-article-list');
const loreArticleContent = document.getElementById('lore-article-content');

async function initWorldBible() {
  try {
    if (typeof window !== 'undefined' && window.__WORLD_BIBLE_DATA__) {
      worldBibleData = window.__WORLD_BIBLE_DATA__;
    } else {
      const res = await fetch('world_bible_data.json');
      worldBibleData = await res.json();
    }
    populateLoreCategories();
    if (loreCategorySelect && loreCategorySelect.value) {
      renderWorldBibleCategory(loreCategorySelect.value);
    }
  } catch (err) {
    console.error('Failed to load world bible data:', err);
    if (loreArticleContent) {
      loreArticleContent.innerHTML = '<p style="color:var(--accent-crimson)">Failed to load World Bible manifest.</p>';
    }
  }
}

const LORE_CATEGORY_LABELS = {
  CORE: 'CORE (Rules & Systems)',
  PLACES: 'PLACES (Locations & Architecture)',
  PEOPLE: 'PEOPLE (Characters)',
  FACTIONS: 'FACTIONS (Organisations & Powers)',
  GUIDES: 'GUIDES (Turn Rules & Schemas)'
};

function getActiveWorldBibleScope() {
  if (!worldBibleData) return null;
  const selectedId = campaignSelect ? campaignSelect.value : 'template_campaign';
  if (selectedId && worldBibleData[selectedId] && typeof worldBibleData[selectedId] === 'object' && !Array.isArray(worldBibleData[selectedId])) {
    return worldBibleData[selectedId];
  }
  if (worldBibleData.template_campaign && typeof worldBibleData.template_campaign === 'object' && !Array.isArray(worldBibleData.template_campaign)) {
    return worldBibleData.template_campaign;
  }
  return worldBibleData;
}

// Only offer categories that actually contain articles in world_bible_data.json.
function populateLoreCategories() {
  const scopedBible = getActiveWorldBibleScope();
  if (!loreCategorySelect || !scopedBible) return;

  const available = Object.keys(scopedBible).filter(k => Array.isArray(scopedBible[k]) && scopedBible[k].length > 0);
  if (available.length === 0) return;

  const preferred = ['CORE', 'PLACES', 'PEOPLE', 'FACTIONS', 'GUIDES'];
  available.sort((a, b) => {
    const ia = preferred.indexOf(a);
    const ib = preferred.indexOf(b);
    return (ia === -1 ? preferred.length : ia) - (ib === -1 ? preferred.length : ib) || a.localeCompare(b);
  });

  const previous = loreCategorySelect.value;
  loreCategorySelect.innerHTML = '';
  available.forEach(key => {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = LORE_CATEGORY_LABELS[key] || key.toUpperCase();
    loreCategorySelect.appendChild(opt);
  });
  loreCategorySelect.value = available.includes(previous) ? previous : available[0];
}

if (loreCategorySelect) {
  loreCategorySelect.addEventListener('change', () => {
    if (worldBibleData) {
      renderWorldBibleCategory(loreCategorySelect.value);
    }
  });
}

function renderWorldBibleCategory(category) {
  const scopedBible = getActiveWorldBibleScope();
  if (!scopedBible || !scopedBible[category]) {
    if (loreArticleList) loreArticleList.innerHTML = '<p class="text-muted">No articles found in this category.</p>';
    if (loreArticleContent) loreArticleContent.innerHTML = '';
    return;
  }

  const articles = scopedBible[category];
  loreArticleList.innerHTML = '';

  articles.forEach((art, idx) => {
    const pill = document.createElement('button');
    pill.className = idx === 0 ? 'lore-pill active' : 'lore-pill';
    pill.textContent = art.title;
    pill.addEventListener('click', () => {
      document.querySelectorAll('.lore-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      renderArticleContent(art);
    });
    loreArticleList.appendChild(pill);
  });

  if (articles.length > 0) {
    renderArticleContent(articles[0]);
  }
}

function renderArticleContent(article) {
  loreArticleContent.innerHTML = `
    <div class="article-header">
      <h3>${article.title}</h3>
      <span class="article-id">${article.id}.md</span>
    </div>
    <div class="article-body">
      ${renderMarkdown(article.content)}
    </div>
  `;
}

initWorldBible();
setupChoiceButtonListeners();

function setupChoiceButtonListeners() {
  document.querySelectorAll('.choice-btn').forEach(btn => {
    btn.setAttribute('aria-pressed', 'false');
    btn.addEventListener('click', () => {
      document.querySelectorAll('.choice-btn').forEach(b => {
        b.classList.toggle('selected', b === btn);
        b.setAttribute('aria-pressed', String(b === btn));
      });
      selectedChoice = {
        num: btn.dataset.choice,
        text: btn.querySelector('.choice-desc').textContent.trim()
      };
    });
  });
}

// Submit Action Button (Choice + RECAL)
submitActionBtn.addEventListener('click', () => {
  if (selectedChoice) {
    executeTurnAction(selectedChoice.num, selectedChoice.text);
  } else if (activeConfig?.operational_mode === 'freeform_simulation' && recalInput.value.trim()) {
    executeTurnAction('', recalInput.value.trim());
  } else {
    alert('Select a numbered choice first.');
  }
});

async function executeTurnAction(choiceNum, choiceText) {
  if (submitActionBtn.disabled || resolvingTurnAction || switchingCampaign || loadingWorkspace) return;
  resolvingTurnAction = true;
  updateCampaignPickerAvailability();
  submitActionBtn.disabled = true;
  storyStream.querySelector('.retained-scene')?.remove();
  const resolvingTurn = currentTurn;
  const recal = recalInput.value.trim();
  const playerAction = recal ? `${choiceNum}. ${choiceText} [RECAL: ${recal}]` : `${choiceNum}. ${choiceText}`;
  recalInput.value = '';

  // Render Player action card
  appendCard(`Turn ${resolvingTurn} • Player Action`, `<p><strong>${escapeHtml(playerAction)}</strong></p>`, true);

  // Show thinking indicator
  const loadingBody = appendCard(`Turn ${resolvingTurn} • Game Master`, '<p role="status"><em>Resolving your choice…</em></p>');
  loadingBody.parentElement.scrollIntoView({ block: 'nearest' });
  const pendingScrollTop = readingScroll.scrollTop;
  const pendingFocus = document.activeElement;

  const selectedCampaign = campaignSelect ? campaignSelect.value : 'template_campaign';
  const tierSelect = document.getElementById('narration-tier-select');
  const preferredTier = tierSelect ? parseInt(tierSelect.value, 10) : (parseInt(localStorage.getItem('cyoa_narration_tier'), 10) || 1);

  try {
    const pacing = localStorage.getItem('cyoa_pacing') || 'standard';
    const apiKey = (apiKeyInput && apiKeyInput.value.trim()) || localStorage.getItem('gemini_api_key') || '';
    const selectedModel = typeof getEffectiveModel === 'function' ? getEffectiveModel() : (modelSelect ? modelSelect.value : 'local-antigravity');
    const selectedProvider = typeof getEffectiveProvider === 'function' ? getEffectiveProvider() : (localStorage.getItem('cyoa_provider') || '');
    const apiBaseUrl = (apiBaseInput && apiBaseInput.value.trim()) || localStorage.getItem('cyoa_api_base') || '';
    const localEndpoint = (localEndpointInput && localEndpointInput.value.trim()) || localStorage.getItem('cyoa_local_endpoint') || 'http://localhost:8000/generate';

    const activeCfg = campaignConfigs[selectedCampaign] || activeConfig || {};
    const stateInput = campaignData.statusJson || (gameplayManifest[selectedCampaign] && gameplayManifest[selectedCampaign].status_json) || { turn: resolvingTurn };

    const actionInput = (activeCfg.operational_mode === 'freeform_simulation' && recal)
      ? playerAction
      : ((choiceNum !== undefined && choiceNum !== null && String(choiceNum).trim() !== '')
          ? String(choiceNum).trim()
          : playerAction);

    const coreConfig = {
      ...activeCfg,
      seed: (activeCfg.seed !== undefined ? activeCfg.seed : 42) + resolvingTurn,
      operational_mode: activeCfg.operational_mode || 'classic_cyoa'
    };

    const narratorContext = {
      sceneAnchor: stateInput.scene_anchor,
      character: stateInput.character,
      activeConfig: activeCfg,
      upcomingHooks: campaignData.upcomingHooks,
      statusText: campaignData.status,
      relationsText: campaignData.relations,
      itemsText: campaignData.items,
      agentChannel: campaignData.agentChannel,
      genre: activeCfg.genre
    };

    let outcome, narration;
    if (window.tieredNarrator) {
      const res = await window.tieredNarrator.resolveTurn({
        state: stateInput,
        action: actionInput,
        config: coreConfig,
        preferredTier: preferredTier,
        context: narratorContext,
        apiKey: apiKey,
        model: selectedModel,
        provider: selectedProvider,
        apiBaseUrl: apiBaseUrl,
        pacing: pacing,
        localEndpoint: localEndpoint,
        campaign: selectedCampaign,
        currentTurn: resolvingTurn,
        commit: selectedCampaign !== 'template_campaign'
      });
      outcome = res.outcome;
      narration = res.narration;
    } else if (window.DeterministicCore && window.DeterministicCore.Core) {
      outcome = window.DeterministicCore.Core.resolve(stateInput, actionInput, coreConfig);
      narration = {
        text: `You proceed with: ${playerAction}\n\n[OPTIONS]\n` + (outcome.offered_choices || []).map(c => `${c.index}. ${c.text}`).join('\n'),
        tierUsed: 1
      };
    } else {
      throw new Error('DeterministicCore is required for turn resolution.');
    }

    const response = narration.text;
    if (narration.fallbackOccurred && narration.error) {
      showToast(`Using offline narrator fallback: ${narration.error}`, 'error', 5000);
    }

    // Format full turn file content with standard Turn / Player Action / GM Response headers
    const turnFileName = `turn_${String(resolvingTurn).padStart(4, '0')}.md`;
    const fullTurnContent = `# Turn ${resolvingTurn}\n\n## Player Action\n${playerAction}\n\n## GM Response\n${response}\n`;

    campaignData.activeTurns = campaignData.activeTurns || [];
    campaignData.activeTurns.push({ name: turnFileName, content: fullTurnContent });

    // Apply deterministic outcome state
    if (outcome && outcome.next_state) {
      campaignData.statusJson = outcome.next_state;
    }

    const completionFocus = document.activeElement;
    const movedFocus = completionFocus !== pendingFocus && completionFocus !== document.body;
    const focusedChoice = movedFocus && choiceGrid.contains(completionFocus) ? completionFocus.dataset.choice : null;
    renderStoryStream(campaignData.activeTurns, { followingPlay: true, pendingScrollTop, movedFocus });

    // Advance turn counter
    currentTurn = (outcome?.next_state?.turn) || (resolvingTurn + 1);
    const turnEl = document.getElementById('val-turn');
    if (turnEl) turnEl.textContent = currentTurn;

    if (campaignData.status) {
      campaignData.status = campaignData.status.replace(/Turn\*?:\s*\*?\d+\*?/i, `Turn**: **${currentTurn}**`);
    }

    // Refresh UI with deterministic state
    renderSchemaDrivenStatus(campaignData.statusJson, activeConfig, campaignData.status);
    extractMetrics(campaignData.status, campaignData.items, campaignData.statusJson);
    updateEvolutionHUD();
    updateShadowNarratorView();

    // Persist to IndexedDB (R3)
    if (window.WhimsyStorage) {
      await window.WhimsyStorage.saveTurn(selectedCampaign, resolvingTurn, {
        name: turnFileName,
        content: fullTurnContent,
        playerAction,
        gmResponse: response,
        outcome: outcome.toDict ? outcome.toDict() : outcome
      });
      await window.WhimsyStorage.saveCampaignState(selectedCampaign, {
        state: campaignData.statusJson,
        currentTurn: currentTurn,
        statusMd: campaignData.status
      });
      await window.WhimsyStorage.recordReplayStep(selectedCampaign, {
        turnNumber: resolvingTurn,
        action: actionInput,
        outcome: outcome.toDict ? outcome.toDict() : outcome,
        initialState: campaignData.initialState || stateInput
      });
    }

    // Dual persistence to disk if workspace handle is connected (skip duplicate write when Tier 2 engine committed)
    if (dirHandle && narration.tierUsed !== 2) {
      await updateAndPersistState(response);
      await saveTurnToDisk(resolvingTurn, playerAction, response);
    }

    // Offer new choices from deterministic outcome or response
    renderAvailableChoices(response, outcome?.offered_choices, narration.tierUsed >= 2);
    if (focusedChoice && document.activeElement === document.body) {
      const equivalent = [...choiceGrid.children].find(btn => btn.dataset.choice === focusedChoice);
      (equivalent || choiceGrid).focus({ preventScroll: true });
    }
  } catch (err) {
    submitActionBtn.disabled = false;
    loadingBody.innerHTML = `<p style="color: var(--accent-crimson)"><strong>Resolution Error:</strong> ${escapeHtml(err.message)}</p>`;
  } finally {
    resolvingTurnAction = false;
    updateCampaignPickerAvailability();
  }
}

async function updateAndPersistState(text) {
  let modified = false;

  // 1. XP Resolution
  const xpMatch = text.match(/\[XP RESOLUTION:\s*Previous:\s*(\d+)\s*\|\s*Delta:\s*([+\-]?\d+)(?:\s*\((.*?)\))?\s*\|\s*New Total:\s*(\d+)\s*\/\s*(\d+)\]/i) ||
                  text.match(/\[XP RESOLUTION:.*?New Total:\s*(\d+)\s*\/\s*(\d+)\]/i);
  if (xpMatch) {
    const curXP = parseInt(xpMatch[xpMatch.length - 2]);
    const maxXP = parseInt(xpMatch[xpMatch.length - 1]);
    const xpStr = `${curXP} / ${maxXP}`;
    const xpEl = document.getElementById('val-xp');
    if (xpEl) xpEl.textContent = xpStr;

    if (campaignData.statusJson && campaignData.statusJson.progression) {
      campaignData.statusJson.progression.xp = curXP;
      campaignData.statusJson.progression.xp_threshold = maxXP;
      modified = true;
    }
    if (campaignData.status) {
      campaignData.status = campaignData.status.replace(/XP:\s*\d+\s*\/\s*\d+/i, `XP: ${xpStr}`);
      modified = true;
    }
  }

  // 2. Currency Resolution
  const currMatch = text.match(/\[CURRENCY RESOLUTION:.*?New Purse:\s*([^\]]+)\]/i);
  if (currMatch) {
    const newPurse = currMatch[1].trim();
    const purseEl = document.getElementById('val-purse');
    if (purseEl) purseEl.textContent = newPurse;

    if (campaignData.statusJson && campaignData.statusJson.purse) {
      campaignData.statusJson.purse.display = newPurse;
      const gMatch = newPurse.match(/(\d+)\s*G/i);
      const sMatch = newPurse.match(/(\d+)\s*S/i);
      const cMatch = newPurse.match(/(\d+)\s*C/i);
      if (gMatch) campaignData.statusJson.purse.gold = parseInt(gMatch[1]);
      if (sMatch) campaignData.statusJson.purse.silver = parseInt(sMatch[1]);
      if (cMatch) campaignData.statusJson.purse.copper = parseInt(cMatch[1]);
      modified = true;
    }
    if (campaignData.items) {
      campaignData.items = campaignData.items.replace(/(\*\*Current Coin\*\*:\s*`)[^`]+(`)/i, `$1${newPurse}$2`);
      modified = true;
    }
  }

  // 3. System Block (Turn + every metric declared in campaign_config.json)
  const sysMatch = text.match(/\[SYS:\s*(.*?)\]/i);
  if (sysMatch) {
    const parts = sysMatch[1].split('|').map(p => p.trim());
    const metrics = (activeConfig && activeConfig.metrics) || [];
    let turnParsed = false;

    parts.forEach(p => {
      const lower = p.toLowerCase();

      if (lower.startsWith('turn') || lower.startsWith('cycle')) {
        if (turnParsed) return;
        const num = p.match(/\d+/);
        if (num) {
          currentTurn = parseInt(num[0]);
          if (campaignData.statusJson) campaignData.statusJson.turn = currentTurn;
          modified = true;
          turnParsed = true;
        }
        return;
      }

      // Resolve this segment against the active campaign's declared metrics.
      const metric = metrics.find(m => {
        const label = String(m.label || '').toLowerCase();
        const id = String(m.id || '').toLowerCase();
        return (label && lower.startsWith(label)) || (id && lower.startsWith(id));
      });
      if (!metric || !campaignData.statusJson) return;

      if (metric.type === 'text') {
        const colon = p.indexOf(':');
        const raw = (colon >= 0 ? p.slice(colon + 1) : p.replace(/^[^\d]*/, '')).trim();
        if (raw && metric.path) {
          setNestedValue(campaignData.statusJson, metric.path, raw);
          modified = true;
        }
        return;
      }

      const nums = p.match(/-?\d+(?:\.\d+)?/g);
      if (!nums || nums.length === 0) return;

      if (metric.path) setNestedValue(campaignData.statusJson, metric.path, parseFloat(nums[0]));
      if (metric.max_path && nums.length > 1) {
        setNestedValue(campaignData.statusJson, metric.max_path, parseFloat(nums[1]));
      }
      modified = true;
    });
  }

  // Re-render HUD with updated values (sidebar + schema-driven metric pills)
  if (campaignData.statusJson && activeConfig) {
    renderSchemaDrivenStatus(campaignData.statusJson, activeConfig, campaignData.status);
    extractMetrics(campaignData.status, campaignData.items, campaignData.statusJson);
  }

  // Write updated state back to disk if folder is connected
  if (modified && dirHandle) {
    try {
      const campaignHandle = await getWorkspaceCampaign(dirHandle, campaignSelect.value);
      if (!campaignHandle) return;

      const gameplayDir = await campaignHandle.getDirectoryHandle('GAMEPLAY');
      if (campaignData.statusJson) {
        await writeTextFile(gameplayDir, 'status.json', JSON.stringify(campaignData.statusJson, null, 2));
      }
      if (campaignData.status) {
        await writeTextFile(gameplayDir, 'status.md', campaignData.status);
      }
      if (campaignData.items) {
        await writeTextFile(gameplayDir, 'items.md', campaignData.items);
      }
      console.log('Successfully mutated and persisted GAMEPLAY/status.json, status.md, and items.md to disk!');
    } catch (e) {
      console.error('Failed to persist mutated state to disk:', e);
    }
  }
}

function clearOfferedChoices() {
  choiceGrid.innerHTML = '';
  selectedChoice = null;
  submitActionBtn.disabled = activeConfig?.operational_mode !== 'freeform_simulation';
}

function renderAvailableChoices(text, outcomeChoices, preferProse = false) {
  const { optionsText } = splitTurnNarrativeAndReceipts(text);
  const proseChoices = parseChoiceLines(optionsText);
  const mode = activeConfig?.operational_mode || 'classic_cyoa';
  const configuredChoices = campaignData.statusJson?.offered_choices ||
    activeConfig?.offered_choices || activeConfig?.choices;
  const candidates = preferProse ? [proseChoices, outcomeChoices] : [outcomeChoices, proseChoices];
  candidates.push(configuredChoices);
  if (mode === 'classic_cyoa') candidates.push(window.DeterministicCore?.DEFAULT_FALLBACK_CHOICES);
  renderOfferedChoices(candidates.find(choices => choices?.length));
}

function parseChoiceLines(text) {
  const choices = [];
  for (const line of text.split('\n')) {
    const clean = line.replace(/[*`]/g, '').trim();
    const numbered = clean.match(/^(\d+)[.)]\s+(.+)$/);
    const bullet = line.trim().match(/^[-*•]\s+(.+)$/);
    if (numbered) choices.push({ index: Number(numbered[1]), text: numbered[2] });
    else if (bullet) choices.push({ index: choices.length + 1, text: bullet[1].replace(/[*`]/g, '') });
  }
  return choices;
}

// File System Access & Multi-Campaign Workspace Loading with strict validation
folderPickerBtn.addEventListener('click', async () => {
  if (switchingCampaign || loadingWorkspace || resolvingTurnAction) return;
  if (!window.showDirectoryPicker) {
    alert("File System Access API is not supported in this browser (common on mobile browsers). You can continue playing seamlessly with built-in manifest data and local engine sync!");
    return;
  }
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    if (switchingCampaign || loadingWorkspace || resolvingTurnAction) return;
    const validation = await validateWorkspaceHandle(handle);
    if (switchingCampaign || loadingWorkspace || resolvingTurnAction) return;
    if (!validation) {
      showToast("Selected folder does not contain a valid Whimsy workspace (missing CAMPAIGNS/ or campaign_config.json).", "error", 6000);
      syncStatus.textContent = 'Invalid Folder';
      syncStatus.className = 'status-pill status-disconnected';
      syncStatus.title = 'Selected folder is not a valid Whimsy workspace.';
      return;
    }
    dirHandle = handle;
    syncStatus.textContent = dirHandle.name;
    syncStatus.className = 'status-pill status-connected';
    syncStatus.title = 'Workspace connected: ' + dirHandle.name;
    await loadWorkspace(handle);
    await saveStoredHandle(handle);
    showToast(`Connected workspace: ${dirHandle.name}`, 'success');
  } catch (err) {
    if (err.name !== 'AbortError') {
      console.warn('Folder selection error:', err);
      showToast(`Error accessing folder: ${err.message}`, 'error');
    }
  }
});

async function getWorkspaceCampaign(rootHandle, id, discover = false) {
  let campaignsDir = rootHandle;
  try {
    campaignsDir = await rootHandle.getDirectoryHandle('CAMPAIGNS');
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
  }

  if (discover && campaignsDir !== rootHandle) {
    for await (const entry of campaignsDir.values()) {
      if (entry.kind !== 'directory' || /^[_.]/.test(entry.name)) continue;
      try {
        const config = JSON.parse(await readTextFile(entry, 'campaign_config.json'));
        campaignConfigs[entry.name] = config;
        if (![...campaignSelect.options].some(option => option.value === entry.name)) {
          campaignSelect.add(new Option(config.title || entry.name, entry.name));
        }
      } catch (error) {
        console.warn('Could not read campaign configuration:', entry.name, error);
      }
    }
    renderCampaignPicker();
  }

  try {
    return await campaignsDir.getDirectoryHandle(id);
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
  }

  if (campaignsDir === rootHandle) {
    let directId = rootHandle.name;
    try {
      const config = JSON.parse(await readTextFile(rootHandle, 'campaign_config.json'));
      directId = config.id || directId;
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error;
    }
    if (directId === id) return rootHandle;
  }
  return null;
}

async function loadWorkspace(rootHandle) {
  if (loadingWorkspace) return;
  loadingWorkspace = true;
  updateCampaignPickerAvailability();
  try {
    const selectedCampaign = campaignSelect.value;
    const campaignHandle = await getWorkspaceCampaign(rootHandle, selectedCampaign, true);
    if (!campaignHandle) return;

    campaignData.activeTurns = [];
    // 1. Load GAMEPLAY (JSON + MD)
    try {
      const gameplayDir = await campaignHandle.getDirectoryHandle('GAMEPLAY');
      
      // Load structured JSON files if available
      try {
        const statusJsonText = await readTextFile(gameplayDir, 'status.json');
        campaignData.statusJson = JSON.parse(statusJsonText);
      } catch(e) {}

      try {
        const relJsonText = await readTextFile(gameplayDir, 'relations.json');
        campaignData.relationsJson = JSON.parse(relJsonText);
      } catch(e) {}

      try {
        const itemsJsonText = await readTextFile(gameplayDir, 'items.json');
        campaignData.itemsJson = JSON.parse(itemsJsonText);
      } catch(e) {}

      // Load Markdown files
      try { campaignData.status = await readTextFile(gameplayDir, 'status.md'); } catch(e) {}
      try { campaignData.relations = await readTextFile(gameplayDir, 'relations.md'); } catch(e) {}
      try { campaignData.items = await readTextFile(gameplayDir, 'items.md'); } catch(e) {}
      try { campaignData.upcomingHooks = await readTextFile(gameplayDir, 'upcoming_hooks.md'); } catch(e) {
        campaignData.upcomingHooks = gameplayManifest[selectedCampaign]?.upcoming_hooks || '';
      }

      // Load Ontology if available
      try {
        const ontologyText = await readTextFile(campaignHandle, 'ontology.json');
        campaignData.ontologyJson = JSON.parse(ontologyText);
      } catch(e) {
        campaignData.ontologyJson = null;
      }

      // Load narrative steering from IDEAS if available
      try {
        const ideasDir = await campaignHandle.getDirectoryHandle('IDEAS');
        campaignData.narrativeSteering = await readTextFile(ideasDir, 'narrative_steering.md');
      } catch(e) {
        campaignData.narrativeSteering = gameplayManifest[selectedCampaign]?.narrative_steering || '';
      }
      
      activeConfig = campaignConfigs[selectedCampaign] || activeConfig;
      applyActiveCampaignConfig();
    } catch (e) {
      console.warn('Could not read GAMEPLAY folder for campaign:', selectedCampaign, e);
    }

    // 2. Load Active Turns
    try {
      const turnsDir = await campaignHandle.getDirectoryHandle('TURNS');
      const activeDir = await turnsDir.getDirectoryHandle('ACTIVE');
      campaignData.activeTurns = [];

      for await (const entry of activeDir.values()) {
        if (entry.kind === 'file' && entry.name.endsWith('.md')) {
          const content = await readTextFile(activeDir, entry.name);
          campaignData.activeTurns.push({ name: entry.name, content });
        }
      }
    } catch (e) {
      console.warn('No active turns found on disk in:', selectedCampaign);
    }

    if (campaignData.activeTurns.length > 0) {
      renderStoryStream(campaignData.activeTurns);
      const turnNums = campaignData.activeTurns.map(t => parseInt((t.name.match(/\d+/) || [0])[0]));
      const maxTurn = Math.max(...turnNums);
      if (maxTurn > 0) {
        currentTurn = maxTurn + 1;
        const turnEl = document.getElementById('val-turn');
        if (turnEl) turnEl.textContent = currentTurn;
      }
    } else if (gameplayManifest[selectedCampaign]?.active_turns?.length > 0) {
      campaignData.activeTurns = JSON.parse(JSON.stringify(gameplayManifest[selectedCampaign].active_turns));
      renderStoryStream(campaignData.activeTurns);
    } else {
      renderInitialCampaignScene(selectedCampaign);
    }

  } catch (err) {
    console.error('Failed to load workspace:', err);
  } finally {
    loadingWorkspace = false;
    updateCampaignPickerAvailability();
  }
}

function returnToLatest() {
  storyStream.querySelector('.retained-scene')?.remove();
  const heading = document.getElementById('latest-scene');
  if (!heading) return;
  heading.scrollIntoView({ block: 'start' });
  heading.focus({ preventScroll: true });
}

function renderStoryStream(turns, { followingPlay = false, pendingScrollTop, movedFocus } = {}) {
  if (!turns?.length) return;
  turns.sort((a, b) => turnNumber(a) - turnNumber(b));
  const latest = turns.at(-1);
  const earlier = turns.slice(0, -1);
  const oldHistory = storyStream.querySelector('.turn-history');
  const scrollTop = readingScroll.scrollTop;
  const preservePosition = followingPlay && (scrollTop < pendingScrollTop - 2 || movedFocus);
  const previousScene = storyStream.querySelector(':scope > :is(.current-scene, .welcome-card)');
  const viewportTop = readingScroll.getBoundingClientRect().top;
  const readingHistory = oldHistory?.open && oldHistory.getBoundingClientRect().bottom > viewportTop;
  // Keep the previous scene mounted while a reader is still in it, even with history closed.
  const retained = preservePosition && previousScene &&
    (previousScene.contains(document.activeElement) ||
      (!readingHistory && previousScene.getBoundingClientRect().bottom > viewportTop)) ? previousScene : null;
  const retainedTop = retained?.getBoundingClientRect().top;

  let history = followingPlay ? oldHistory : null;
  if (!history && earlier.length) {
    history = document.createElement('details');
    history.className = 'turn-history';
    history.innerHTML = '<summary></summary>';
    history.addEventListener('toggle', () => {
      if (history.open) {
        const scene = storyStream.querySelector('.retained-scene');
        if (scene && scene.dataset.archived === 'true' && !scene.contains(document.activeElement)) {
          scene.remove();
        }
      }
    });
  }

  storyStream.querySelectorAll(':scope > .scene-card').forEach(card => {
    if (card !== retained) card.remove();
  });
  if (retained) {
    retained.querySelector('#latest-scene')?.removeAttribute('id');
    retained.dataset.archived = String(retained.classList.contains('current-scene'));
    retained.classList.remove('current-scene');
    retained.classList.add('retained-scene');
  }
  if (!followingPlay) oldHistory?.remove();
  if (history) {
    history.querySelector('summary').textContent = `Earlier turns (${earlier.length})`;
    earlier.slice(history.children.length - 1).forEach(turn => {
      history.appendChild(createTurnArticle(turn, false));
    });
    if (!history.isConnected) storyStream.prepend(history);
  }
  storyStream.appendChild(createTurnArticle(latest, true));

  updateActiveRecalBanner(latest.content);
  if (followingPlay) {
    if (preservePosition) {
      const offset = retained ? retained.getBoundingClientRect().top - retainedTop : 0;
      readingScroll.scrollTop = scrollTop + offset;
    } else {
      returnToLatest();
    }
  } else {
    renderAvailableChoices(latest.content);
    readingScroll.scrollTop = 0;
  }
}

function turnNumber(turn) {
  return Number(turn.name.match(/\d+/)?.[0] || 0);
}

function createTurnArticle(turn, isLatest) {
  const { cleanNarrative, receipts, optionsText } = splitTurnNarrativeAndReceipts(turn.content);
  const { prose, action } = splitTurnHeading(cleanNarrative);
  const label = turnNumber(turn) ? `Turn ${turnNumber(turn)}` : turn.name.replace(/\.md$/, '');
  const title = campaignData.statusJson?.scene_anchor?.location;
  const sceneTitle = typeof title === 'string' && title.trim() ? title : 'Current scene';
  const article = document.createElement('article');
  article.className = `scene-card ${isLatest ? 'current-scene' : 'history-scene'}`;
  article.innerHTML = `
    ${isLatest ? `
      <div class="scene-frontispiece" id="latest-scene" tabindex="-1">
        <p class="scene-turn">${escapeHtml(label)}</p>
        <h2 class="scene-heading">${escapeHtml(sceneTitle)}</h2>
      </div>` : `<h2 class="scene-heading">${escapeHtml(label)}</h2>`}
    <div class="turn-content">${renderMarkdown(prose)}</div>
    ${receipts.length || action || (!isLatest && optionsText) ? `
      <details class="turn-receipts-drawer">
        <summary class="receipts-summary">Turn details</summary>
        <div class="receipts-body">
          ${action ? renderMarkdown(`### Player action\n\n${action}`) : ''}
          ${renderMarkdown(receipts.join('\n\n'))}
          ${!isLatest && optionsText ? renderMarkdown(`### Choices offered\n\n${optionsText}`) : ''}
        </div>
      </details>` : ''}
  `;
  if (isLatest) {
    article.firstElementChild.append(document.getElementById('scene-landscape').content.cloneNode(true));
  }
  return article;
}

function splitTurnHeading(narrative) {
  const body = narrative.replace(/^#\s+Turn\s+\d+\s*$/im, '').trim();
  const response = body.match(/^##\s+Player Action[^\S\n]*\n([\s\S]*?)^##\s+GM Response[^\S\n]*$/im);
  return response && response.index === 0
    ? { prose: body.slice(response[0].length).trim(), action: response[1].trim() }
    : { prose: body, action: '' };
}

function splitTurnNarrativeAndReceipts(rawContent) {
  if (!rawContent) return { cleanNarrative: '', receipts: [], optionsText: '' };

  const receipts = [];
  let narrative = rawContent;
  let optionsText = '';

  // Extract ## System State Delta JSON blocks into receipts so raw JSON stays out of narrative prose
  narrative = narrative.replace(/##\s*System State Delta[\s\S]*?(?=\n#\s|$)/gi, (deltaBlock) => {
    receipts.push(deltaBlock.trim());
    return '';
  });

  // Extract receipt blocks: [XP RESOLUTION...], [PROGRESSION...], [CURRENCY...], [ITEM RESOLUTION...], [SYS: ...]
  const receiptRegex = /\[(?:PROGRESSION(?:\/XP)? RESOLUTION|XP RESOLUTION|CURRENCY(?:\/RESOURCE)? RESOLUTION|ITEM RESOLUTION|SYS)[^\]]*\]/gi;
  let match;
  while ((match = receiptRegex.exec(narrative)) !== null) {
    receipts.push(match[0]);
  }

  // Extract options text if present
  const optionsMatch = narrative.match(/\[OPTIONS(?: & TYPABLE REFERENCE)?\]([\s\S]*?)(?=\[SYS:|\[(?:PROGRESSION|XP|CURRENCY|ITEM)|##\s*System State Delta|\n\n\[|$)/i);
  if (optionsMatch) {
    optionsText = optionsMatch[1].trim();
  }

  // Remove [OPTIONS & TYPABLE REFERENCE] heading & section
  narrative = narrative.replace(/(?:#{1,4}\s*)?\[OPTIONS(?: & TYPABLE REFERENCE)?\][\s\S]*?(?=\[SYS:|\[(?:PROGRESSION|XP|CURRENCY|ITEM)|##\s*System State Delta|\n\n\[|$)/i, '');
  narrative = narrative.replace(/(?:#{1,4}\s*)?\[OPTIONS(?: & TYPABLE REFERENCE)?\][\s\S]*/i, '');

  // Remove standalone receipt tags from narrative
  narrative = narrative.replace(/\[(?:PROGRESSION(?:\/XP)? RESOLUTION|XP RESOLUTION|CURRENCY(?:\/RESOURCE)? RESOLUTION|ITEM RESOLUTION|SYS)[^\]]*\]/gi, '');

  // Strip trailing horizontal rules and extra whitespace
  narrative = narrative.replace(/(?:---|\*\*\*)\s*$/gm, '').trim();

  return { cleanNarrative: narrative, receipts, optionsText };
}

function updateActiveRecalBanner(text) {
  const recalBanner = document.getElementById('active-recal-banner');
  const recalTextEl = document.getElementById('active-recal-text');
  const recalExpiresEl = document.getElementById('active-recal-expires');
  if (!recalBanner) return;

  if (!text) {
    recalBanner.classList.add('hidden');
    return;
  }

  const match = text.match(/Active RECAL:\s*([^\]\n]+?)(?:\s*-\s*Expires:\s*Turn\s*(\d+)|\]|\n|$)/i);
  if (match && !/^(?:none|n\/a|[-—])?$/i.test(match[1].trim())) {
    const recalText = match[1].trim();
    const expiresTurn = match[2];
    recalBanner.classList.remove('hidden');
    if (recalTextEl) recalTextEl.textContent = recalText;
    if (recalExpiresEl) {
      recalExpiresEl.textContent = expiresTurn ? `(Expires: Turn ${expiresTurn})` : '';
    }
  } else {
    recalBanner.classList.add('hidden');
  }
}

// Wire up clear recal button
const btnClearRecal = document.getElementById('btn-clear-recal');
if (btnClearRecal) {
  btnClearRecal.addEventListener('click', () => {
    const recalBanner = document.getElementById('active-recal-banner');
    if (recalBanner) recalBanner.classList.add('hidden');
  });
}

async function readTextFile(dirHandle, filename) {
  const fileHandle = await dirHandle.getFileHandle(filename);
  const file = await fileHandle.getFile();
  return await file.text();
}

async function writeTextFile(dirHandle, filename, content) {
  const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(content);
  await writable.close();
}

function extractMetrics(statusText, itemsText = '', statusJson = null) {
  const combined = (statusText || '') + '\n' + (itemsText || '');

  if (!activeConfig || !activeConfig.metrics) return;

  activeConfig.metrics.forEach(m => {
    const el = document.getElementById(`val-${m.id}`);
    if (!el) return;

    // 1. Try structured statusJson first (highest priority & zero ambiguity)
    if (statusJson && m.path) {
      let val = getNestedValue(statusJson, m.path);
      if ((val === undefined || val === null) && m.id === 'purse' && statusJson.purse) {
        val = statusJson.purse;
      }
      if (val !== undefined && val !== null) {
        if (m.id === 'turn') {
          currentTurn = parseInt(val) || currentTurn;
          el.textContent = currentTurn;
          return;
        }
        if (m.id === 'purse' || typeof val === 'object') {
          if (typeof val === 'object') {
            if (val.display) {
              el.textContent = val.display;
              return;
            }
            const parts = [];
            if (val.gold) parts.push(`${val.gold}G`);
            if (val.silver) parts.push(`${val.silver}S`);
            if (val.copper) parts.push(`${val.copper}C`);
            if (parts.length > 0) {
              el.textContent = parts.join(' ');
              return;
            }
          }
        }
        if (m.max_path) {
          const maxVal = getNestedValue(statusJson, m.max_path);
          el.textContent = maxVal !== undefined ? `${val} / ${maxVal}` : val;
          return;
        }
        el.textContent = val;
        return;
      }
    }

    // 2. Fallback to Regex / text parsing
    if (m.id === 'turn') {
      const turnMatch = combined.match(/(?:Turn|Cycle)\s*[:\*\s]*(\d+)/i);
      if (turnMatch) currentTurn = parseInt(turnMatch[1]);
      el.textContent = currentTurn;
    } else if (m.id === 'xp') {
      const xpMatch = combined.match(/XP\s*[:\*\s]*(\d+)\s*\/\s*(\d+)/i);
      if (xpMatch) {
        el.textContent = `${xpMatch[1]} / ${xpMatch[2]}`;
      }
    } else if (m.id === 'strain') {
      const strainMatch = combined.match(/Strain(?:\s*Buffer)?\s*[:\*\s]*([0-9]+)(?:\s*\/\s*([0-9]+))?/i);
      if (strainMatch) {
        el.textContent = strainMatch[2] ? `${strainMatch[1]} / ${strainMatch[2]}` : strainMatch[1];
      }
    } else if (m.id === 'purse') {
      const coinMatch = combined.match(/Current Coin\**:\s*`([^`]+)`/i) ||
                        combined.match(/Currency Purse\**:\s*([^\n\r]+)/i) ||
                        combined.match(/Purse\**:\s*([^\n\r]+)/i);
      if (coinMatch) {
        let purseStr = coinMatch[1]
          .replace(/\*\*/g, '')
          .replace(/0\s*Platinum\s*[,\|]?\s*/i, '')
          .replace(/(\d+)\s*Gold(?:\s*Crowns?)?/gi, '$1G')
          .replace(/(\d+)\s*Silver(?:\s*Marks?)?/gi, '$1S')
          .replace(/(\d+)\s*Copper(?:\s*Cogs?)?/gi, '$1C')
          .replace(/\s*,\s*/g, ' ')
          .replace(/\s*\|\s*/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        purseStr = purseStr.replace(/\.$/, '');
        el.textContent = purseStr;
      }
    } else if (m.regex) {
      const reg = new RegExp(m.regex, 'i');
      const match = combined.match(reg);
      if (match) {
        el.textContent = match[2] ? `${match[1]} / ${match[2]}` : match[1];
      }
    }
  });
}

async function saveTurnToDisk(turnNum, playerAction, gmResponse) {
  try {
    const campaignHandle = await getWorkspaceCampaign(dirHandle, campaignSelect.value);
    if (!campaignHandle) return;

    const turnsDir = await campaignHandle.getDirectoryHandle('TURNS');
    const activeDir = await turnsDir.getDirectoryHandle('ACTIVE');

    const turnFile = `turn_${String(turnNum).padStart(4, '0')}.md`;
    const turnContent = `# Turn ${turnNum}\n\n## Player Action\n${playerAction}\n\n## GM Response\n${gmResponse}\n`;
    const fileHandle = await activeDir.getFileHandle(turnFile, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(turnContent);
    await writable.close();
    console.log(`Successfully written: ${turnFile}`);
  } catch (err) {
    console.error('Failed to save turn file:', err);
  }
}

function appendCard(header, htmlContent, isPlayer = false) {
  const card = document.createElement('div');
  card.className = isPlayer ? 'scene-card player-card' : 'scene-card';
  
  const headerEl = document.createElement('div');
  headerEl.className = 'turn-header';
  headerEl.textContent = header;
  
  const bodyEl = document.createElement('div');
  bodyEl.className = 'turn-content';
  bodyEl.innerHTML = htmlContent;

  card.appendChild(headerEl);
  card.appendChild(bodyEl);
  storyStream.appendChild(card);
  return bodyEl;
}


// Shadow Narrator View & Consultation Handler
function renderShadowChannelFeed(messages) {
  const feedEl = document.getElementById('shadow-channel-feed');
  if (!feedEl) return;
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) {
    feedEl.innerHTML = '<div class="empty-hint">No channel directives recorded yet.</div>';
    return;
  }
  feedEl.innerHTML = list.map(m => {
    const sender = String(m.sender || 'SHADOW').toUpperCase();
    const recipient = String(m.recipient || (sender === 'SHADOW' ? 'ACTIVE' : 'SHADOW')).toUpperCase();
    const isFromActive = sender === 'ACTIVE';
    const turnLabel = m.turn !== undefined && m.turn !== null ? `Turn ${m.turn}` : 'Live';
    return `
      <div class="channel-msg ${isFromActive ? 'from-active' : 'from-shadow'}">
        <div class="channel-msg-meta">
          <span>${escapeHtml(sender)} &rarr; ${escapeHtml(recipient)}</span>
          <span>${escapeHtml(turnLabel)}</span>
        </div>
        <div class="channel-msg-body">${escapeHtml(m.content || '')}</div>
      </div>
    `;
  }).join('');
  feedEl.scrollTop = feedEl.scrollHeight;
}

async function refreshShadowChannel(campaign) {
  if (typeof fetch !== 'function') return;
  try {
    const res = await fetch(`${getEngineBaseUrl()}/api/channel?campaign=${encodeURIComponent(campaign)}`);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.messages)) {
        campaignData.agentChannel = data.messages;
        renderShadowChannelFeed(campaignData.agentChannel);
      }
    }
  } catch (e) {
    // Engine offline; use in-memory channel
  }
}

function updateShadowNarratorView() {
  const statusJson = campaignData.statusJson || {};
  const pacingState = statusJson.pacing_state || {};
  
  const modeEl = document.getElementById('shadow-val-mode');
  const zoomEl = document.getElementById('shadow-val-zoom');
  const intensityEl = document.getElementById('shadow-val-intensity');
  const clockEl = document.getElementById('shadow-val-clock');
  
  if (modeEl) {
    const rawMode = statusJson.operational_mode || (activeConfig && activeConfig.operational_mode) || 'classic_cyoa';
    modeEl.textContent = rawMode === 'classic_cyoa' ? 'Classic CYOA' : 'Freeform Sim';
  }
  if (zoomEl) {
    const rawZoom = pacingState.zoom_level || 'detailed_scene';
    zoomEl.textContent = rawZoom.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
  }
  if (intensityEl) {
    const rawIntensity = pacingState.narrative_intensity !== undefined ? pacingState.narrative_intensity : 1;
    intensityEl.textContent = `${rawIntensity}/5`;
  }
  if (clockEl) {
    clockEl.textContent = pacingState.timeline_stamp || statusJson.timeline || 'Act I';
  }

  const renderEl = document.getElementById('shadow-steering-render');
  if (renderEl) {
    const steering = campaignData.narrativeSteering || '# Narrative Steering\n\nNo steering notes recorded for this campaign.';
    renderEl.innerHTML = renderMarkdown(steering);
  }

  renderShadowChannelFeed(campaignData.agentChannel);

  const campaign = campaignSelect ? campaignSelect.value : 'template_campaign';
  refreshShadowChannel(campaign);
  updateShadowTelemetryAndCalibration(campaign);
  updateSessionStatusView(campaign);
}

async function updateSessionStatusView(campaign) {
  const activeEl = document.getElementById('session-active-status');
  const shadowEl = document.getElementById('session-shadow-status');
  if (!activeEl && !shadowEl) return;
  if (activeEl) activeEl.textContent = 'Unavailable';
  if (shadowEl) shadowEl.textContent = 'Unavailable';

  try {
    const res = await fetch(`${getLocalEngineOrigin()}/api/sessions/status?campaign=${encodeURIComponent(campaign || 'template_campaign')}`);
    if (!res.ok) return;
    const data = await res.json();
    if (campaignSelect?.value !== campaign || !Array.isArray(data.sessions)) return;
    const sessions = data.sessions;
    const active = sessions.find(s => s.role === 'active_gm');
    const shadow = sessions.find(s => s.role === 'shadow_narrator');

    if (activeEl) {
      activeEl.textContent = active
        ? `${active.provider} (${active.turns_since_compaction}/${active.compaction_interval_turns})`
        : 'No active session';
    }
    if (shadowEl) {
      shadowEl.textContent = shadow
        ? `${shadow.provider} (${shadow.turns_since_compaction}/${shadow.compaction_interval_turns})`
        : 'No active session';
    }
  } catch (err) {
    // Engine offline
  }
}

async function updateShadowTelemetryAndCalibration(campaign) {
  if (typeof fetch !== 'function') return;
  const baseUrl = getEngineBaseUrl();
  try {
    const telRes = await fetch(`${baseUrl}/telemetry?campaign=${encodeURIComponent(campaign)}`);
    if (telRes.ok) {
      const telData = await telRes.json();
      const summary = telData.summary || {};
      const turnsEl = document.getElementById('shadow-telemetry-turns');
      const latencyEl = document.getElementById('shadow-telemetry-latency');
      const tokensEl = document.getElementById('shadow-telemetry-tokens');
      const violationsEl = document.getElementById('shadow-telemetry-violations');

      if (turnsEl) turnsEl.textContent = summary.total_turns !== undefined ? summary.total_turns : 0;
      if (latencyEl) latencyEl.textContent = `${summary.avg_latency_ms || 0}ms`;
      if (tokensEl) {
        const avgComp = summary.token_budgets?.avg_completion_tokens || 0;
        tokensEl.textContent = `${avgComp} tok`;
      }
      if (violationsEl) {
        const totalV = summary.style_violation_frequency?.total_violations || 0;
        violationsEl.textContent = totalV;
      }
    }
  } catch (err) {
    // Engine server offline or telemetry unavailable
  }

  try {
    const calRes = await fetch(`${baseUrl}/calibration?campaign=${encodeURIComponent(campaign)}`);
    if (calRes.ok) {
      const calData = await calRes.json();
      const calib = calData.calibration || {};
      const statusEl = document.getElementById('shadow-calib-status');
      const groundingEl = document.getElementById('shadow-calib-grounding');
      const continuityEl = document.getElementById('shadow-calib-continuity');
      const pacingEl = document.getElementById('shadow-calib-pacing');
      const styleEl = document.getElementById('shadow-calib-style');
      const steeringEl = document.getElementById('shadow-calib-steering');
      const advBox = document.getElementById('shadow-calibration-advisory');

      if (statusEl) {
        const status = (calib.health_status || 'HEALTHY').toUpperCase();
        statusEl.textContent = status;
        statusEl.style.color = status === 'HEALTHY' ? 'var(--accent-green)' : (status === 'WARNING' ? 'var(--accent-amber)' : 'var(--accent-crimson)');
      }

      const dims = calib.dimension_averages || {};
      if (groundingEl) groundingEl.textContent = dims.world_grounding !== undefined ? dims.world_grounding.toFixed(1) : '5.0';
      if (continuityEl) continuityEl.textContent = dims.tactical_continuity !== undefined ? dims.tactical_continuity.toFixed(1) : '5.0';
      if (pacingEl) pacingEl.textContent = dims.pacing_alignment !== undefined ? dims.pacing_alignment.toFixed(1) : '5.0';
      if (styleEl) styleEl.textContent = dims.style_contract_adherence !== undefined ? dims.style_contract_adherence.toFixed(1) : '5.0';
      if (steeringEl) steeringEl.textContent = dims.shadow_gm_steering !== undefined ? dims.shadow_gm_steering.toFixed(1) : '5.0';

      if (advBox) {
        if (calib.advisory_prompt) {
          advBox.classList.remove('hidden');
          advBox.textContent = calib.advisory_prompt;
        } else {
          advBox.classList.add('hidden');
          advBox.textContent = '';
        }
      }
    }
  } catch (err) {
    // Engine server offline or calibration unavailable
  }
}

function setupShadowNarrator() {
  const consultBtn = document.getElementById('shadow-consult-btn');
  const queryInput = document.getElementById('shadow-query-input');
  const resultBox = document.getElementById('shadow-consult-result');
  const postToggle = document.getElementById('shadow-post-channel-toggle');
  const recalToggle = document.getElementById('shadow-apply-recal-toggle');

  document.querySelectorAll('.shadow-preset-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      if (queryInput) {
        queryInput.value = chip.dataset.preset || chip.textContent.trim();
        queryInput.focus();
      }
    });
  });

  async function handleConsult() {
    if (!queryInput || !resultBox) return;
    const query = queryInput.value.trim();
    if (!query) return;

    const postToChannel = postToggle ? Boolean(postToggle.checked) : true;
    const applyRecal = recalToggle ? Boolean(recalToggle.checked) : false;

    resultBox.classList?.remove('hidden');
    resultBox.innerHTML = '<em>Consulting Shadow Narrator...</em>';
    if (consultBtn) consultBtn.disabled = true;

    const campaign = campaignSelect ? campaignSelect.value : 'template_campaign';
    const apiKey = (apiKeyInput && apiKeyInput.value.trim()) || localStorage.getItem('gemini_api_key') || '';
    const model = typeof getEffectiveModel === 'function' ? getEffectiveModel() : '';
    const provider = typeof getEffectiveProvider === 'function' ? getEffectiveProvider() : '';
    const apiBaseUrl = (apiBaseInput && apiBaseInput.value.trim()) || localStorage.getItem('cyoa_api_base') || '';
    const consultPayload = {
      campaign,
      query,
      apiKey,
      model,
      provider,
      apiBaseUrl,
      post_to_channel: postToChannel,
      apply_recal: applyRecal
    };
    if (SESSION_PROVIDER_MODES.includes(model)) {
      consultPayload.provider = model;
      consultPayload.use_session = true;
    }

    try {
      const res = await fetch(`${getEngineBaseUrl()}/shadow/consult`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(consultPayload)
      });
      if (res.ok) {
        const data = await res.json();
        resultBox.innerHTML = renderMarkdown(data.advice || 'No advice returned.');
        if (Array.isArray(data.channel_messages)) {
          campaignData.agentChannel = data.channel_messages;
          renderShadowChannelFeed(campaignData.agentChannel);
          showToast('Directive posted to Active GM channel (agent_channel.md).', 'success', 3500);
        }
        if (applyRecal) {
          updateActiveRecalBanner(`[SYS: Active RECAL: ${query} - Expires: Turn ${currentTurn + 5}]`);
        }
        updateSessionStatusView(campaign);
      } else {
        throw new Error(`Server returned ${res.status}`);
      }
    } catch (err) {
      const pacing = campaignData.statusJson?.pacing_state || {};
      const zoom = pacing.zoom_level || 'detailed_scene';
      const intensity = pacing.narrative_intensity !== undefined ? pacing.narrative_intensity : 1;
      const directive = `Honor player steering ("${query}") at zoom '${zoom}' and intensity ${intensity}/5.`;
      const advice = `**Shadow Narrator Advisory** (Browser Mode):\n\n- **Focus & Intensity**: ${zoom} • Level ${intensity}/5\n- **Steering**: *${query}*\n\n**Active GM Directive**: ${directive}`;
      resultBox.innerHTML = renderMarkdown(advice);
      if (postToChannel) {
        campaignData.agentChannel = [...(campaignData.agentChannel || []), {
          id: `MSG-${String((campaignData.agentChannel?.length || 0) + 1).padStart(3, '0')}`,
          sender: 'SHADOW',
          recipient: 'ACTIVE',
          turn: currentTurn,
          content: directive
        }].slice(-10);
        renderShadowChannelFeed(campaignData.agentChannel);
        showToast('Directive queued in browser channel for Active GM.', 'info', 3000);
      }
      if (applyRecal) {
        updateActiveRecalBanner(`[SYS: Active RECAL: ${query} - Expires: Turn ${currentTurn + 5}]`);
      }
    } finally {
      if (consultBtn) consultBtn.disabled = false;
    }
  }

  if (consultBtn) consultBtn.addEventListener('click', handleConsult);
  if (queryInput) {
    queryInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') handleConsult();
    });
  }

  const compactBtn = document.getElementById('session-compact-btn');
  const resetBtn = document.getElementById('session-reset-btn');
  const feedbackEl = document.getElementById('session-action-feedback');

  if (compactBtn) {
    compactBtn.addEventListener('click', async () => {
      const campaign = campaignSelect ? campaignSelect.value : 'template_campaign';
      const selectedModel = modelSelect ? modelSelect.value : (localStorage.getItem('cyoa_model') || 'local-antigravity');
      const body = { campaign };
      if (SESSION_PROVIDER_MODES.includes(selectedModel)) body.provider = selectedModel;
      if (feedbackEl) feedbackEl.textContent = 'Compacting sessions...';
      try {
        const res = await fetch(`${getLocalEngineOrigin()}/api/sessions/compact`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
        if (feedbackEl) feedbackEl.textContent = `Compacted ${(data.sessions || []).length} session(s).`;
        updateSessionStatusView(campaign);
      } catch (err) {
        if (feedbackEl) feedbackEl.textContent = `Compaction error: ${err.message}`;
      }
    });
  }

  if (resetBtn) {
    resetBtn.addEventListener('click', async () => {
      const campaign = campaignSelect ? campaignSelect.value : 'template_campaign';
      if (feedbackEl) feedbackEl.textContent = 'Resetting sessions...';
      try {
        const res = await fetch(`${getLocalEngineOrigin()}/api/sessions/reset`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ campaign, role: 'all' })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
        if (feedbackEl) feedbackEl.textContent = `Reset ${(data.cleared_roles || []).length} session(s).`;
        updateSessionStatusView(campaign);
      } catch (err) {
        if (feedbackEl) feedbackEl.textContent = `Reset error: ${err.message}`;
      }
    });
  }
}

function setupReaderControls() {
  const menu = document.getElementById('theme-menu');
  const tools = document.getElementById('campaign-tools');
  if (!document.body || !menu) return;
  const palettes = Array.from(menu.querySelectorAll('input[name="palette"]'));
  const motion = document.getElementById('ambient-motion');
  const themeName = document.getElementById('theme-name');
  const picker = document.getElementById('reading-theme');

  function applyPreferences() {
    const selected = palettes.find(input => input.checked);
    document.body.dataset.readingTheme = selected.value;
    document.body.dataset.motion = motion.checked ? 'on' : 'off';
    themeName.textContent = selected.parentElement.textContent.trim();
    picker.setAttribute('aria-label', 'Reading theme, ' + themeName.textContent);
  }

  try {
    const saved = localStorage.getItem('whimsy_reading_theme');
    const palette = palettes.find(input => input.value === saved);
    if (palette) palette.checked = true;
    motion.checked = localStorage.getItem('whimsy_ambient_motion') !== 'off';
  } catch {
    // Keep the HTML defaults when browser storage is unavailable.
  }
  applyPreferences();
  menu.addEventListener('change', () => {
    applyPreferences();
    try {
      localStorage.setItem('whimsy_reading_theme', document.body.dataset.readingTheme);
      localStorage.setItem('whimsy_ambient_motion', document.body.dataset.motion);
    } catch {
      // The current reading session can still use both preferences.
    }
  });

  document.getElementById('return-latest-btn').addEventListener('click', returnToLatest);
  for (const panel of [campaignMenu, menu, tools].filter(Boolean)) {
    document.addEventListener('click', event => {
      if (!panel.contains(event.target)) {
        if (panel.open && (panel.contains(document.activeElement) || document.activeElement === document.body)) {
          panel.querySelector('summary').focus({ preventScroll: true });
        }
        panel.open = false;
      }
    });
    panel.addEventListener('focusout', event => {
      if (event.relatedTarget && !panel.contains(event.relatedTarget)) panel.open = false;
    });
  }

  for (const panel of [campaignMenu, menu].filter(Boolean)) {
    const summary = panel.querySelector('summary');
    panel.addEventListener('click', event => {
      if (event.target.matches('input[type="radio"]')) {
        panel.open = false;
        summary.focus({ preventScroll: true });
      }
    });
    panel.addEventListener('keydown', event => {
      if (event.key === 'Enter' && event.target.matches('input[type="radio"]')) {
        event.preventDefault();
        event.target.click();
        return;
      }
      const keys = ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End'];
      if (!keys.includes(event.key) || !event.target.matches('summary, input[type="radio"]')) return;
      event.preventDefault();
      const items = [...panel.querySelectorAll('input[type="radio"]:enabled')];
      if (event.target === summary) {
        panel.open = true;
        (event.key === 'End' ? items.at(-1) : event.key === 'Home' ? items[0] :
          items.find(input => input.checked))?.focus();
      } else {
        const index = items.indexOf(event.target);
        const step = ['ArrowUp', 'ArrowLeft'].includes(event.key) ? -1 : 1;
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
          (index + step + items.length) % items.length;
        items[next]?.focus();
      }
    });
  }

  tools.querySelectorAll('button').forEach(button => {
    button.addEventListener('click', () => { tools.open = false; });
  });
}

// Campaign Generation Modal Wizard
function setupNewCampaignWizard() {
  const newCampBtn = document.getElementById('new-campaign-btn');
  const newCampModal = document.getElementById('new-campaign-modal');
  const cancelBtn = document.getElementById('cancel-new-campaign-btn');
  const closeBtn = document.getElementById('close-new-campaign-modal-btn') || document.getElementById('close-new-campaign-btn');
  const form = document.getElementById('new-campaign-form');

  if (!newCampBtn || !newCampModal || !form) return;

  function openModal() {
    newCampModal.classList.remove('hidden');
  }
  function closeModal() {
    newCampModal.classList.add('hidden');
  }

  newCampBtn.addEventListener('click', openModal);
  if (cancelBtn) cancelBtn.addEventListener('click', closeModal);
  if (closeBtn) closeBtn.addEventListener('click', closeModal);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const cidInput = document.getElementById('new-campaign-id');
    const titleInput = document.getElementById('new-campaign-title');
    const genreInput = document.getElementById('new-campaign-genre');
    const modeInput = document.getElementById('new-campaign-mode');
    const pacingInput = document.getElementById('new-campaign-pacing');
    const purseInput = document.getElementById('new-campaign-purse');
    const nameInput = document.getElementById('new-campaign-protagonist-name');
    const roleInput = document.getElementById('new-campaign-protagonist-role');
    const premiseInput = document.getElementById('new-campaign-premise');

    const payload = {
      campaign_id: cidInput ? cidInput.value.trim() : 'custom_campaign',
      title: titleInput ? titleInput.value.trim() : '',
      genre: genreInput ? genreInput.value.trim() : 'Adventure',
      operational_mode: modeInput ? modeInput.value : 'classic_cyoa',
      pacing_profile: pacingInput ? pacingInput.value : 'balanced',
      purse: purseInput ? purseInput.value.trim() : '500 credits',
      protagonist_name: nameInput ? nameInput.value.trim() : 'Protagonist',
      protagonist_role: roleInput ? roleInput.value.trim() : 'Explorer',
      premise: premiseInput ? premiseInput.value.trim() : 'At the threshold of a new journey.'
    };

    const submitBtn = document.getElementById('create-campaign-submit-btn');
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Initializing...';
    }

    try {
      const res = await fetch('http://localhost:8000/init_campaign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || `HTTP error ${res.status}`);
      }
      const data = await res.json();
      const newId = data.campaign_id;
      showToast(`Campaign '${data.title || newId}' initialized successfully!`, 'success');
      
      campaignConfigs[newId] = data.config;
      if (campaignSelect) {
        let optExists = false;
        for (let i = 0; i < campaignSelect.options.length; i++) {
          if (campaignSelect.options[i].value === newId) {
            optExists = true;
            break;
          }
        }
        if (!optExists) {
          const opt = document.createElement('option');
          opt.value = newId;
          opt.textContent = data.title || newId;
          campaignSelect.appendChild(opt);
        }
        await switchCampaign(newId);
      }
      closeModal();
      form.reset();
    } catch (err) {
      showToast(`Initialization failed: ${err.message}`, 'error');
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = '🚀 Initialize Campaign';
      }
    }
  });
}

function setupStaticTabListeners() {
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      const target = document.getElementById(btn.dataset.tab);
      if (target) target.classList.add('active');
      if (btn.dataset.tab === 'shadow-tab') {
        updateShadowNarratorView();
      }
    });
  });
}

// First-Time Usage Onboarding Modal & Quickstart Strip
function setupOnboardingAndShortcuts() {
  const modal = document.getElementById('onboarding-modal');
  const helpBtn = document.getElementById('help-guide-btn');
  const closeBtn = document.getElementById('close-onboarding-btn');
  const skipBtn = document.getElementById('onboarding-skip-btn');
  const nextBtn = document.getElementById('onboarding-next-btn');
  const dontShowChk = document.getElementById('onboarding-dont-show-checkbox');
  const openSettingsFromGuide = document.getElementById('onboarding-open-settings-btn');
  const tabs = document.querySelectorAll('.onboarding-tab');
  const panels = document.querySelectorAll('.onboarding-step');

  const qsStrip = document.getElementById('quickstart-strip');
  const qsSettingsBtn = document.getElementById('qs-open-settings-btn');
  const qsGuideBtn = document.getElementById('qs-open-guide-btn');
  const qsDismissBtn = document.getElementById('qs-dismiss-btn');

  let currentStep = 1;

  function setStep(step) {
    currentStep = Math.max(1, Math.min(3, step));
    tabs.forEach(t => {
      const active = parseInt(t.dataset.step, 10) === currentStep;
      t.classList?.toggle('active', active);
    });
    panels.forEach(p => {
      const active = parseInt(p.dataset.stepPanel, 10) === currentStep;
      p.classList?.toggle('active', active);
    });
    if (nextBtn) {
      nextBtn.textContent = currentStep >= 3 ? 'Start Playing' : 'Next';
    }
  }

  function openOnboarding(step = 1) {
    if (!modal) return;
    setStep(step);
    modal.classList?.remove('hidden');
  }

  function closeOnboarding(persistPreference = true) {
    if (!modal) return;
    modal.classList?.add('hidden');
    if (persistPreference && (!dontShowChk || dontShowChk.checked !== false)) {
      localStorage.setItem('whimsy_onboarding_seen', 'true');
    }
  }

  tabs.forEach(t => {
    t.addEventListener('click', () => setStep(parseInt(t.dataset.step, 10) || 1));
  });
  if (helpBtn) helpBtn.addEventListener('click', () => openOnboarding(1));
  if (closeBtn) closeBtn.addEventListener('click', () => closeOnboarding(true));
  if (skipBtn) skipBtn.addEventListener('click', () => closeOnboarding(true));
  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      if (currentStep < 3) {
        setStep(currentStep + 1);
      } else {
        closeOnboarding(true);
      }
    });
  }
  if (openSettingsFromGuide) {
    openSettingsFromGuide.addEventListener('click', () => {
      closeOnboarding(true);
      openSettings(document.querySelector('#campaign-tools > summary'));
    });
  }

  if (qsSettingsBtn) {
    qsSettingsBtn.addEventListener('click', () => {
      openSettings(qsSettingsBtn);
    });
  }
  if (qsGuideBtn) qsGuideBtn.addEventListener('click', () => openOnboarding(1));
  if (qsDismissBtn && qsStrip) {
    qsDismissBtn.addEventListener('click', () => {
      qsStrip.classList?.add('hidden');
      localStorage.setItem('whimsy_quickstart_dismissed', 'true');
    });
  }

  // Show onboarding on first open in real interactive browser sessions
  const hasRealDOM = typeof document !== 'undefined' && typeof document.body !== 'undefined' && document.body !== null;
  if (hasRealDOM && !window.__INLINED_BUILD__) {
    if (localStorage.getItem('whimsy_onboarding_seen') !== 'true') {
      if (dontShowChk) dontShowChk.checked = true;
      openOnboarding(1);
    }
    const hasKey = Boolean(localStorage.getItem('gemini_api_key'));
    if (qsStrip && !hasKey && localStorage.getItem('whimsy_quickstart_dismissed') !== 'true') {
      qsStrip.classList?.remove('hidden');
    }
  }

  // Keyboard shortcuts: Escape closes modals, 1-9 picks choices, Enter in recalInput submits
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (settingsModal && !settingsModal.classList.contains('hidden')) {
          closeSettings();
          return;
        }
        const panel = document.querySelector('#top-bar details[open]');
        if (panel) {
          panel.open = false;
          panel.querySelector('summary').focus({ preventScroll: true });
          return;
        }
        if (sidebar?.classList && !sidebar.classList.contains('collapsed')) {
          sidebar.classList.add('collapsed');
          toggleSidebarBtn.setAttribute('aria-expanded', 'false');
          if (sidebar.contains(document.activeElement)) toggleSidebarBtn.focus();
        }
        modal?.classList?.add('hidden');
        document.getElementById('new-campaign-modal')?.classList?.add('hidden');
        return;
      }
      const tag = (e.target && e.target.tagName || '').toLowerCase();
      if (e.target?.isContentEditable || ['input', 'textarea', 'select'].includes(tag) ||
          e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
          document.querySelector('.modal-overlay:not(.hidden), #top-bar details[open]')) return;
      if (/^[1-9]$/.test(e.key)) {
        const btn = document.querySelector(`.choice-btn[data-choice="${e.key}"]`);
        if (btn) btn.click();
      }
    });
  }

  if (recalInput) {
    recalInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (selectedChoice) {
          executeTurnAction(selectedChoice.num, selectedChoice.text);
        } else if (activeConfig?.operational_mode === 'freeform_simulation' && recalInput.value.trim()) {
          executeTurnAction('', recalInput.value.trim());
        }
      }
    });
  }
}

// Initialize new UI components
setupStaticTabListeners();
setupReaderControls();
setupNewCampaignWizard();
setupShadowNarrator();
setupOnboardingAndShortcuts();
loadInitialData();
