// Impact Graph for Jira — Custom UI bootstrap.
//
// Flow: read the current issue from the panel context (Forge bridge),
// ask the resolver for the full graph (getGraphData), then render it.
// Two tabs share the same loaded data: "Graph" (SVG map + details
// table) and "Stale Links" (only the stale nodes of this blast radius).
// Clicking a node re-centres the graph on that issue; "Back to start
// issue" returns to the panel's issue.
//
// The bridge (@forge/bridge) is bundled into index.js by esbuild — there
// is no CDN involved at runtime.
import { invoke, view } from '@forge/bridge';
import { renderGraph, renderDetails, renderStaleList } from './graph.js';

const statusEl = document.getElementById('status');
const summaryEl = document.getElementById('summary');
const toolbarEl = document.getElementById('toolbar');
const resetBtn = document.getElementById('reset-btn');
const refreshBtn = document.getElementById('refresh-btn');
const countsEl = document.getElementById('counts');
const tabsEl = document.getElementById('tabs');
const tabGraphBtn = document.getElementById('tab-graph');
const tabStaleBtn = document.getElementById('tab-stale');
const staleCountEl = document.getElementById('stale-count');
const graphWrap = document.getElementById('graph-wrap');
const detailsEl = document.getElementById('details');
const staleViewEl = document.getElementById('stale-view');

// The issue this panel was opened from. null until the context arrives
// — there is NO demo fallback: loading a hardcoded issue (CLSD-6) when
// the panel has no context would silently show another issue's graph on
// a site that does not have that issue. If the context is missing, the
// panel says so plainly instead.
let startIssueKey = null;
// The last successfully loaded graph, shared by both tabs so switching
// tabs never re-fetches. Default tab is Graph.
let currentData = null;
let currentTab = 'graph';
// Race guard: re-centring fast (clicking several nodes in a row) must
// not let an older, slower response overwrite a newer graph. Each load
// takes a sequence number; a response that is no longer the latest is
// discarded instead of rendered.
let loadSeq = 0;

function showStatus(message, isError) {
  statusEl.textContent = message;
  statusEl.className = isError ? 'status error' : 'status';
}

// Render whichever tab is active from currentData. Called after every
// load and every tab switch.
function renderActiveTab() {
  if (!currentData) return;
  const isGraph = currentTab === 'graph';
  tabGraphBtn.classList.toggle('active', isGraph);
  tabStaleBtn.classList.toggle('active', !isGraph);
  graphWrap.hidden = !isGraph;
  detailsEl.hidden = !isGraph;
  staleViewEl.hidden = isGraph;
  if (isGraph) {
    renderGraph(graphWrap, currentData, (key) => {
      if (key !== currentData.start) loadGraph(key);
    });
    renderDetails(detailsEl, currentData);
  } else {
    renderStaleList(staleViewEl, currentData);
  }
}

function switchTab(tab) {
  currentTab = tab;
  renderActiveTab();
}

// Load the graph centred on `issueKey` and render it.
async function loadGraph(issueKey) {
  const mySeq = ++loadSeq;
  // Block double clicks while a load is in flight: both toolbar
  // buttons stay disabled until THIS load settles. A discarded older
  // load must not re-enable them while a newer load is still running,
  // so the finally block checks the sequence number first.
  refreshBtn.disabled = true;
  resetBtn.disabled = true;
  showStatus(`Loading Impact Graph for ${issueKey}…`, false);
  try {
    const data = await invoke('getGraphData', { issueKey });
    if (mySeq !== loadSeq) return; // a newer load started — discard this response
    if (!data || data.error) {
      showStatus(`Could not load the graph: ${data?.error || 'unknown error'}`, true);
      return;
    }
    currentData = data;
    const staleCount = data.nodes.filter((n) => n.stale).length;
    // Kalau pengecekan remotelink gagal untuk sebagian node, flag stale
    // mereka tidak bisa dipercaya — katakan terus terang di ringkasan
    // (dan di tabel, kolom Stale menampilkan "Unknown — check failed"),
    // jangan diam-diam menampilkan "no stale links".
    const staleErrorCount = data.nodes.filter((n) => n.staleError).length;
    // Kalau ada issue yang gagal dibaca saat traversal, graf bisa
    // terpotong di bawahnya — katakan terus terang juga (M4). Angka
    // link di sini adalah jumlah LINK (satu per pasangan link Jira,
    // M3), sama dengan yang digambar.
    const readErrorCount = data.readErrorCount || 0;
    const assigneeErrorCount = data.nodes.filter((n) => n.assigneeError).length;
    const linkCount = Array.isArray(data.links) ? data.links.length : data.edges.length;
    summaryEl.textContent =
      `Blast radius from ${data.start}: ${data.count} issue(s), ${linkCount} link(s)` +
      (staleCount ? `, ${staleCount} stale link(s) found` : ', no stale links') +
      (staleErrorCount ? `, stale check failed for ${staleErrorCount} issue(s)` : '') +
      (readErrorCount ? `, could not read ${readErrorCount} issue(s) — graph may be incomplete` : '') +
      (assigneeErrorCount ? `, assignee unknown for ${assigneeErrorCount} issue(s)` : '') +
      (data.truncated ? ' — graph truncated at 50 nodes' : '');
    countsEl.textContent = `${data.count} issue(s) · ${linkCount} link(s)`;
    toolbarEl.hidden = false;
    tabsEl.hidden = false;
    // Badge jumlah di tab Stale Links — kosong bila 0, supaya tab tetap
    // bersih saat tidak ada stale link.
    staleCountEl.textContent = staleCount ? `(${staleCount})` : '';
    statusEl.textContent = '';
    renderActiveTab();
  } catch (e) {
    if (mySeq !== loadSeq) return; // a newer load started — discard this error too
    showStatus(`Could not load the graph: ${String(e)}`, true);
  } finally {
    // Re-enable the toolbar buttons only if no newer load has started
    // since — otherwise the newer load owns the buttons until it
    // settles. (If a newer load started, its own finally does this.)
    if (mySeq === loadSeq) {
      refreshBtn.disabled = false;
      resetBtn.disabled = false;
    }
  }
}

// Entry point: the panel context tells us which issue the user is looking
// at. Without a context issue there is nothing honest to load — the panel
// says so instead of silently showing a demo issue's graph.
async function init() {
  try {
    const context = await view.getContext();
    const key = context?.extension?.issue?.key || context?.issue?.key || null;
    if (key) startIssueKey = key;
  } catch (e) {
    // Outside the Forge iframe (or context unavailable): no start issue.
    console.log('Impact Graph: no panel context', e);
  }
  resetBtn.addEventListener('click', () => { if (startIssueKey) loadGraph(startIssueKey); });
  // Refresh re-loads the graph centred on the panel's start issue —
  // the same call the Back button makes, so a refresh can never show
  // a different graph than a reset. It is the retry path when a load
  // fails: without it the user could only click a node or reload the
  // whole issue.
  refreshBtn.addEventListener('click', () => { if (startIssueKey) loadGraph(startIssueKey); });
  tabGraphBtn.addEventListener('click', () => switchTab('graph'));
  tabStaleBtn.addEventListener('click', () => switchTab('stale'));
  if (!startIssueKey) {
    showStatus('Open this panel from a Jira issue to see its Impact Graph.', true);
    return;
  }
  // The toolbar (Back + Refresh) is visible from the first load, not
  // only after a success — otherwise a failed first load would leave
  // the user with no way to retry except reloading the whole issue.
  toolbarEl.hidden = false;
  await loadGraph(startIssueKey);
}

init();
