(() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  const FAULT_META = {
    down: { label: 'Down', blurb: 'Refuses or resets the connection' },
    hang: { label: 'Hangs', blurb: 'Accepts the connection and never answers' },
    error: { label: 'Errors', blurb: 'Returns 503 service unavailable' },
    garbage: { label: 'Nonsense', blurb: 'Returns HTML instead of JSON' },
    ghost: { label: 'Lost reply', blurb: 'Delivered upstream, then drops the reply' },
    slow: { label: 'Slow', blurb: 'Answers after a long delay' },
    limit: { label: 'Rate limited', blurb: 'Returns 429 too many requests' },
  };

  const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  const WIDE_MQ = window.matchMedia('(min-width: 980px)');

  const embeddedDataEl = document.getElementById('deadfresh-report');
  const IS_STATIC = Boolean(embeddedDataEl);

  const state = {
    runs: [],
    latestRunId: null,
    activeRunId: null,
    run: null,
    serverRunning: false,
    connectionLost: false,
    activeJourney: null,
    selectedCaseId: null,
    view: 'grid', // 'grid' | 'detail' (used on < 980px)
    focusedRow: 0,
    focusedCol: 0,
    hasInitializedSelection: false,
    userNavigatedToGrid: false,
    renderedVideoKey: null,
    currentVideoEl: null,
    currentTimelineTotalMs: 1000,
    eventSource: null,
    actionError: null,
    lastExit: null,
    userPicked: false,
  };

  // DOM references
  const dom = {
    appTitle: document.getElementById('app-title'),
    runStatusPill: document.getElementById('run-status-pill'),
    runTally: document.getElementById('run-tally'),
    runPickerWrap: document.getElementById('run-picker-wrap'),
    runSelect: document.getElementById('run-select'),
    runControls: document.getElementById('run-controls'),
    btnRehearseAll: document.getElementById('btn-rehearse-all'),
    btnStop: document.getElementById('btn-stop'),
    connectionBanner: document.getElementById('connection-banner'),
    connectionBannerIcon: document.getElementById('connection-banner-icon'),
    btnReconnect: document.getElementById('btn-reconnect'),
    stateBanner: document.getElementById('state-banner'),
    journeyBar: document.getElementById('journey-bar'),
    workspace: document.getElementById('workspace'),
    emptyState: document.getElementById('empty-state'),
    discoveringState: document.getElementById('discovering-state'),
    baselineFailedState: document.getElementById('baseline-failed-state'),
    splitShell: document.getElementById('split-shell'),
    gridPane: document.getElementById('grid-pane'),
    detailPane: document.getElementById('detail-pane'),
    srAnnounce: document.getElementById('sr-announce'),
  };

  // Safe DOM construction helpers (never innerHTML)
  function clearNode(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'className') {
          node.className = String(v);
        } else if (k === 'text') {
          node.textContent = String(v);
        } else if (k === 'dataset' && typeof v === 'object') {
          for (const [dk, dv] of Object.entries(v)) {
            if (dv !== undefined && dv !== null) {
              node.dataset[dk] = String(dv);
            }
          }
        } else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (v === true) {
          node.setAttribute(k, '');
        } else {
          node.setAttribute(k, String(v));
        }
      }
    }
    if (children !== undefined && children !== null) {
      const list = Array.isArray(children) ? children : [children];
      for (const child of list) {
        if (child === undefined || child === null || child === false) continue;
        if (typeof child === 'string' || typeof child === 'number') {
          node.appendChild(document.createTextNode(String(child)));
        } else {
          node.appendChild(child);
        }
      }
    }
    return node;
  }

  function svgEl(tag, attrs, children) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== undefined && v !== null) {
          node.setAttribute(k, String(v));
        }
      }
    }
    if (children) {
      for (const child of children) {
        if (child) node.appendChild(child);
      }
    }
    return node;
  }

  // Distinct drawn SVG marks (readable without color, never emoji)
  function createMark(kind, size = 14) {
    const svg = svgEl('svg', {
      width: size,
      height: size,
      viewBox: '0 0 14 14',
      fill: 'none',
      'aria-hidden': 'true',
      focusable: 'false',
    });

    if (kind === 'fail') {
      // Bold diagonal cross
      svg.appendChild(svgEl('path', {
        d: 'M2.75 2.75L11.25 11.25M11.25 2.75L2.75 11.25',
        stroke: 'currentColor',
        'stroke-width': '2.1',
        'stroke-linecap': 'square',
      }));
    } else if (kind === 'crashed') {
      // Diamond with vertical bar
      svg.appendChild(svgEl('path', {
        d: 'M7 1.5L12.5 7L7 12.5L1.5 7Z',
        stroke: 'currentColor',
        'stroke-width': '1.6',
      }));
      svg.appendChild(svgEl('path', {
        d: 'M7 4.2V7.8M7 9.6V10.1',
        stroke: 'currentColor',
        'stroke-width': '1.6',
        'stroke-linecap': 'square',
      }));
    } else if (kind === 'warn') {
      // Stroked triangle with exclamation bar
      svg.appendChild(svgEl('path', {
        d: 'M7 1.75L12.5 11.5H1.5L7 1.75Z',
        stroke: 'currentColor',
        'stroke-width': '1.5',
        'stroke-linejoin': 'miter',
      }));
      svg.appendChild(svgEl('path', {
        d: 'M7 5.2V8.2M7 9.8V10.3',
        stroke: 'currentColor',
        'stroke-width': '1.5',
        'stroke-linecap': 'square',
      }));
    } else if (kind === 'pass') {
      // Crisp checkmark
      svg.appendChild(svgEl('path', {
        d: 'M2.25 7.4L5.5 10.65L11.75 3.4',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'square',
        'stroke-linejoin': 'miter',
      }));
    } else if (kind === 'unused') {
      // Open circle with horizontal bar (host not reached)
      svg.appendChild(svgEl('circle', {
        cx: '7',
        cy: '7',
        r: '4.75',
        stroke: 'currentColor',
        'stroke-width': '1.4',
      }));
      svg.appendChild(svgEl('path', {
        d: 'M4.5 7H9.5',
        stroke: 'currentColor',
        'stroke-width': '1.4',
      }));
    } else if (kind === 'running') {
      // Rotating quarter-arc cue ring
      svg.appendChild(svgEl('circle', {
        cx: '7',
        cy: '7',
        r: '4.75',
        stroke: 'currentColor',
        'stroke-width': '1.5',
        opacity: '0.28',
      }));
      const arc = svgEl('path', {
        d: 'M7 2.25A4.75 4.75 0 0 1 11.75 7',
        stroke: 'currentColor',
        'stroke-width': '1.8',
        'stroke-linecap': 'square',
        class: 'mark-spin',
      });
      svg.appendChild(arc);
    } else if (kind === 'pending') {
      // Open dashed square
      svg.appendChild(svgEl('rect', {
        x: '2.75',
        y: '2.75',
        width: '8.5',
        height: '8.5',
        stroke: 'currentColor',
        'stroke-width': '1.3',
        'stroke-dasharray': '2.2 1.8',
      }));
    } else if (kind === 'back') {
      svg.appendChild(svgEl('path', {
        d: 'M8.5 2.5L4 7L8.5 11.5M4.5 7H12',
        stroke: 'currentColor',
        'stroke-width': '1.6',
        'stroke-linecap': 'square',
      }));
    } else if (kind === 'copy') {
      svg.appendChild(svgEl('rect', {
        x: '4.5',
        y: '4.5',
        width: '7',
        height: '7.5',
        stroke: 'currentColor',
        'stroke-width': '1.3',
      }));
      svg.appendChild(svgEl('path', {
        d: 'M2.5 9.5V2.5H9.5',
        stroke: 'currentColor',
        'stroke-width': '1.3',
      }));
    } else {
      svg.appendChild(svgEl('circle', {
        cx: '7',
        cy: '7',
        r: '3',
        stroke: 'currentColor',
        'stroke-width': '1.4',
      }));
    }
    return svg;
  }

  function faultLabel(faultId) {
    return (FAULT_META[faultId] && FAULT_META[faultId].label) || String(faultId || '');
  }

  function faultBlurb(faultId) {
    return (FAULT_META[faultId] && FAULT_META[faultId].blurb) || '';
  }

  function formatMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '00:00.0';
    const totalTenths = Math.round(ms / 100);
    const tenths = totalTenths % 10;
    const totalSec = Math.floor(totalTenths / 10);
    const sec = totalSec % 60;
    const min = Math.floor(totalSec / 60);
    return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${tenths}`;
  }

  function formatDuration(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
    return `${(ms / 1000).toFixed(1)}s`;
  }

  function formatSources(sources) {
    if (!Array.isArray(sources) || sources.length === 0) return 'Unknown caller';
    const hasServer = sources.includes('server');
    const hasBrowser = sources.includes('browser');
    if (hasServer && hasBrowser) return 'Server and browser';
    if (hasServer) return 'Server';
    if (hasBrowser) return 'Browser';
    return sources.join(', ');
  }

  function safeAssetUrl(runId, relPath) {
    if (typeof relPath !== 'string' || relPath.length === 0) return null;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relPath) || relPath.startsWith('//') || relPath.includes('..') || relPath.includes('\\')) {
      return null;
    }
    if (IS_STATIC) {
      return relPath;
    }
    if (!runId) return null;
    const encoded = relPath.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    return `/runs/${encodeURIComponent(runId)}/${encoded}`;
  }

  function announce(message) {
    dom.srAnnounce.textContent = '';
    requestAnimationFrame(() => {
      dom.srAnnounce.textContent = message;
    });
  }

  async function copyText(text, triggerButton, defaultLabel) {
    let copied = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (!copied) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
      document.body.removeChild(ta);
    }
    if (triggerButton) {
      const orig = defaultLabel || triggerButton.textContent;
      triggerButton.textContent = copied ? 'Copied' : 'Copy failed';
      announce(copied ? 'Copied to clipboard' : 'Could not copy to clipboard');
      setTimeout(() => {
        if (triggerButton.isConnected) {
          triggerButton.textContent = orig;
        }
      }, 1600);
    }
  }

  function getCaseDisplayState(c) {
    if (!c) {
      return { mark: 'pending', word: 'None', tone: 'pending', label: 'No case' };
    }
    if (c.status === 'crashed') {
      return { mark: 'crashed', word: 'Crashed', tone: 'fail', label: 'Crashed' };
    }
    if (c.status === 'running') {
      return { mark: 'running', word: 'Live', tone: 'live', label: 'Running' };
    }
    if (c.status === 'pending') {
      return { mark: 'pending', word: 'Queued', tone: 'pending', label: 'Pending' };
    }
    if (c.verdict === 'fail') {
      return { mark: 'fail', word: 'Fail', tone: 'fail', label: 'Failed' };
    }
    if (c.verdict === 'warn') {
      return { mark: 'warn', word: 'Warn', tone: 'warn', label: 'Warning' };
    }
    if (c.verdict === 'pass') {
      if (c.reached === false) {
        return { mark: 'unused', word: 'Not hit', tone: 'pending', label: 'Passed, host not contacted' };
      }
      return { mark: 'pass', word: 'Pass', tone: 'pass', label: 'Passed' };
    }
    return { mark: 'pending', word: 'Queued', tone: 'pending', label: 'Pending' };
  }

  function rankCaseSeverity(c) {
    if (!c) return -1;
    const findings = Array.isArray(c.findings) ? c.findings : [];
    const failCount = findings.filter((f) => f.severity === 'fail').length;
    const warnCount = findings.filter((f) => f.severity === 'warn').length;
    const roleBoost = c.role === 'payments' || c.role === 'orders' ? 100 : 0;

    if (c.status === 'crashed') return 10000 + failCount * 200 + roleBoost;
    if (c.verdict === 'fail') return 5000 + failCount * 200 + roleBoost + warnCount * 10;
    if (c.verdict === 'warn') return 2000 + warnCount * 50 + roleBoost;
    if (c.verdict === 'pass' && c.reached !== false) return 500;
    if (c.status === 'running') return 300;
    if (c.verdict === 'pass') return 200;
    return 100;
  }

  function pickWorstCase(run) {
    if (!run || !Array.isArray(run.cases) || run.cases.length === 0) return null;
    let best = null;
    let bestScore = -1;
    for (const c of run.cases) {
      const score = rankCaseSeverity(c);
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    return best;
  }

  function readCaseIdFromHash() {
    const hash = window.location.hash || '';
    const match = hash.match(/^#case=(.+)$/);
    if (!match) return null;
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return null;
    }
  }

  function writeCaseIdToHash(caseId) {
    const nextHash = caseId ? `#case=${encodeURIComponent(caseId)}` : '';
    if (window.location.hash !== nextHash) {
      try {
        window.history.replaceState(null, '', nextHash || window.location.pathname + window.location.search);
      } catch {
        // file:// or restricted history fallback
        if (nextHash) window.location.hash = nextHash;
      }
    }
  }

  function getJourneys(run) {
    if (!run) return [];
    if (Array.isArray(run.journeys) && run.journeys.length > 0) return run.journeys;
    const seen = new Set();
    for (const c of run.cases || []) {
      if (c.journey) seen.add(c.journey);
    }
    return Array.from(seen);
  }

  function getHostsForJourney(run, journey) {
    const hosts = Array.isArray(run?.hosts) ? run.hosts : [];
    if (hosts.length > 0) return hosts;
    const seen = new Map();
    for (const c of run?.cases || []) {
      if (journey && c.journey && c.journey !== journey) continue;
      if (!seen.has(c.host)) {
        seen.set(c.host, {
          host: c.host,
          role: c.role || 'other',
          sources: [],
          requests: 0,
          writes: 0,
          firstStep: '',
        });
      }
    }
    return Array.from(seen.values());
  }

  function getFaults(run) {
    if (Array.isArray(run?.faults) && run.faults.length > 0) return run.faults;
    const seen = new Set();
    for (const c of run?.cases || []) {
      if (c.fault) seen.add(c.fault);
    }
    return Array.from(seen);
  }

  function getCaseMap(run, journey) {
    const map = new Map();
    for (const c of run?.cases || []) {
      if (journey && c.journey && c.journey !== journey) continue;
      map.set(`${c.host}\0${c.fault}`, c);
    }
    return map;
  }

  function findCaseById(run, caseId) {
    if (!run || !caseId) return null;
    if (Array.isArray(run.cases)) {
      const found = run.cases.find((c) => c.id === caseId);
      if (found) return found;
    }
    if (run.baseline && typeof run.baseline === 'object') {
      for (const bc of Object.values(run.baseline)) {
        if (bc && bc.id === caseId) return bc;
      }
    }
    return null;
  }

  function computeTotals(run) {
    if (run?.totals && typeof run.totals === 'object') {
      return {
        fail: Number(run.totals.fail) || 0,
        warn: Number(run.totals.warn) || 0,
        pass: Number(run.totals.pass) || 0,
        pending: Number(run.totals.pending) || 0,
        crashed: Number(run.totals.crashed) || 0,
      };
    }
    const totals = { fail: 0, warn: 0, pass: 0, pending: 0, crashed: 0 };
    for (const c of run?.cases || []) {
      if (c.status === 'crashed' && !c.verdict) totals.crashed += 1;
      else if (c.verdict === 'fail') totals.fail += 1;
      else if (c.verdict === 'warn') totals.warn += 1;
      else if (c.verdict === 'pass') totals.pass += 1;
      else totals.pending += 1;
    }
    return totals;
  }

  function selectCase(caseId, { openDetail = true, updateHash = true } = {}) {
    const run = state.run;
    const c = findCaseById(run, caseId);
    if (!c) return;
    state.selectedCaseId = c.id;
    state.userPicked = true;
    if (c.journey) {
      state.activeJourney = c.journey;
    }
    if (openDetail) {
      state.view = 'detail';
      state.userNavigatedToGrid = false;
    }
    if (updateHash) {
      writeCaseIdToHash(c.id);
    }
    render();
  }

  function showGridView() {
    state.view = 'grid';
    state.userNavigatedToGrid = true;
    render();
    requestAnimationFrame(() => {
      const activeBtn = dom.gridPane.querySelector(`.cue-cell[data-case-id="${CSS.escape(state.selectedCaseId || '')}"]`);
      if (activeBtn) activeBtn.focus();
    });
  }

  // API calls (live mode only)
  async function fetchRunsList() {
    if (IS_STATIC) return;
    try {
      const res = await fetch('/api/runs', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      state.runs = Array.isArray(data.runs) ? data.runs : [];
      state.latestRunId = data.latest || null;
      state.serverRunning = Boolean(data.running);
      state.lastExit = data.lastExit || null;
      if (!state.activeRunId && state.latestRunId) {
        state.activeRunId = state.latestRunId;
      }
      renderTopbar();
    } catch {
      // handled by SSE banner
    }
  }

  async function loadRunById(runId) {
    if (IS_STATIC || !runId) return;
    try {
      const res = await fetch(`/api/runs/${encodeURIComponent(runId)}`, { cache: 'no-store' });
      if (!res.ok) return;
      const run = await res.json();
      applyIncomingRun(run, { resetSelection: true });
    } catch {
      // ignore
    }
  }

  async function postAction(endpoint, payload) {
    if (IS_STATIC) return;
    state.actionError = null;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        state.actionError = data.error || `Request failed (${res.status})`;
        render();
        return;
      }
      if (endpoint === '/api/rehearse') {
        state.serverRunning = true;
        state.lastExit = null;
        announce('Rehearsal started');
        // Follow the new run even if an older run was picked
        connectStream(null);
      } else if (endpoint === '/api/stop') {
        if (data.stopped === false) {
          state.actionError = 'This run was not started from the panel. Stop it where it was started (Ctrl-C in that terminal).';
          render();
          return;
        }
        announce('Stopping the rehearsal');
      }
      renderTopbar();
    } catch {
      state.actionError = 'Could not reach the panel server.';
      render();
    }
  }

  function connectStream(runId) {
    if (IS_STATIC) return;
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    const streamUrl = runId
      ? `/api/stream?run=${encodeURIComponent(runId)}`
      : '/api/stream';
    const es = new EventSource(streamUrl);
    state.eventSource = es;

    es.addEventListener('open', () => {
      if (state.connectionLost) {
        state.connectionLost = false;
        renderBanners();
      }
      fetchRunsList();
    });

    es.addEventListener('run', (evt) => {
      state.connectionLost = false;
      try {
        const run = JSON.parse(evt.data);
        applyIncomingRun(run);
        fetchRunsList();
      } catch {
        // ignore malformed event
      }
    });

    es.addEventListener('status', (evt) => {
      state.connectionLost = false;
      try {
        const info = JSON.parse(evt.data);
        if (typeof info.running === 'boolean') {
          state.serverRunning = info.running;
        }
        if ('lastExit' in info) {
          state.lastExit = info.lastExit || null;
        }
        if (info.latest === null && !state.run) {
          render();
        } else {
          renderTopbar();
          renderBanners();
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener('error', () => {
      state.connectionLost = true;
      renderBanners();
    });
  }

  function applyIncomingRun(run, { resetSelection = false } = {}) {
    if (!run || typeof run !== 'object') return;
    const isNewRunId = state.run && state.run.id !== run.id;
    const prevStatus = state.run && !isNewRunId ? state.run.status : null;
    if (isNewRunId || resetSelection) state.userPicked = false;
    state.run = run;
    state.activeRunId = run.id || state.activeRunId;
    if (run.status === 'running' || run.status === 'discovering') {
      state.serverRunning = true;
    } else if (run.status === 'done' || run.status === 'cancelled' || run.status === 'baseline-failed') {
      state.serverRunning = false;
    }

    const journeys = getJourneys(run);
    if (!state.activeJourney || !journeys.includes(state.activeJourney)) {
      state.activeJourney = journeys[0] || null;
    }

    if (resetSelection || isNewRunId || !state.hasInitializedSelection) {
      state.hasInitializedSelection = true;
      const hashCaseId = readCaseIdFromHash();
      const fromHash = findCaseById(run, hashCaseId);
      if (fromHash) {
        state.selectedCaseId = fromHash.id;
        if (fromHash.journey) state.activeJourney = fromHash.journey;
        state.view = 'detail';
      } else if (run.status === 'done' || run.status === 'cancelled') {
        const worst = pickWorstCase(run);
        if (worst) {
          state.selectedCaseId = worst.id;
          if (worst.journey) state.activeJourney = worst.journey;
          state.view = 'detail';
          writeCaseIdToHash(worst.id);
        }
      } else if (run.status === 'running') {
        const worstOrRunning = pickWorstCase(run);
        if (worstOrRunning) {
          state.selectedCaseId = worstOrRunning.id;
          if (worstOrRunning.journey) state.activeJourney = worstOrRunning.journey;
        }
        state.view = WIDE_MQ.matches ? 'detail' : 'grid';
      }
    } else if (state.selectedCaseId && !findCaseById(run, state.selectedCaseId)) {
      const worst = pickWorstCase(run);
      state.selectedCaseId = worst ? worst.id : null;
    } else if (!state.userPicked) {
      // Until the user picks a cell, follow the worst case as the sheet fills in,
      // and open it when the run finishes.
      const finished = run.status === 'done' || run.status === 'cancelled';
      const worst = pickWorstCase(run);
      if (worst && (worst.id !== state.selectedCaseId || (finished && prevStatus && prevStatus !== run.status))) {
        state.selectedCaseId = worst.id;
        if (worst.journey) state.activeJourney = worst.journey;
        if (finished) {
          state.view = 'detail';
          writeCaseIdToHash(worst.id);
        }
      }
    }

    render();
  }

  // Renderers
  function renderTopbar() {
    const run = state.run;
    dom.appTitle.textContent = run?.name ? run.name : 'DeadFresh';
    document.title = run?.name ? `${run.name} / DeadFresh` : 'DeadFresh rehearsal sheet';

    clearNode(dom.runStatusPill);
    delete dom.runStatusPill.dataset.tone;

    if (run) {
      if (run.status === 'discovering') {
        dom.runStatusPill.dataset.tone = 'live';
        dom.runStatusPill.appendChild(createMark('running', 12));
        dom.runStatusPill.appendChild(document.createTextNode('Learning hosts'));
      } else if (run.status === 'running') {
        const total = (run.cases || []).length;
        const done = (run.cases || []).filter((c) => c.status === 'done' || c.status === 'crashed').length;
        dom.runStatusPill.dataset.tone = 'live';
        dom.runStatusPill.appendChild(createMark('running', 12));
        dom.runStatusPill.appendChild(document.createTextNode(total > 0 ? `Running (${done} of ${total})` : 'Running'));
      } else if (run.status === 'baseline-failed') {
        dom.runStatusPill.dataset.tone = 'fail';
        dom.runStatusPill.appendChild(createMark('fail', 12));
        dom.runStatusPill.appendChild(document.createTextNode('Baseline failed'));
      } else if (run.status === 'cancelled') {
        dom.runStatusPill.dataset.tone = 'warn';
        dom.runStatusPill.appendChild(createMark('warn', 12));
        dom.runStatusPill.appendChild(document.createTextNode('Cancelled'));
      } else if (run.status === 'done') {
        const totals = computeTotals(run);
        if (totals.fail > 0 || totals.warn > 0 || totals.crashed > 0) {
          // The tally beside it carries the verdict counts
          dom.runStatusPill.appendChild(document.createTextNode('Finished'));
        } else {
          dom.runStatusPill.dataset.tone = 'pass';
          dom.runStatusPill.appendChild(createMark('pass', 12));
          dom.runStatusPill.appendChild(document.createTextNode('All clean'));
        }
      }
    }

    clearNode(dom.runTally);
    if (run && run.status !== 'discovering' && run.status !== 'baseline-failed') {
      const t = computeTotals(run);
      const parts = [
        { key: 'fail', count: t.fail, label: `${t.fail} fail`, tone: t.fail > 0 ? 'fail' : 'muted' },
        { key: 'warn', count: t.warn, label: `${t.warn} warn`, tone: t.warn > 0 ? 'warn' : 'muted' },
        { key: 'pass', count: t.pass, label: `${t.pass} pass`, tone: t.pass > 0 ? 'pass' : 'muted' },
      ];
      if (t.crashed > 0) {
        parts.push({ key: 'crashed', count: t.crashed, label: `${t.crashed} could not be tested`, tone: 'fail' });
      }
      if (t.pending > 0) {
        parts.push({ key: 'pending', count: t.pending, label: `${t.pending} queued`, tone: 'muted' });
      }
      for (const p of parts) {
        dom.runTally.appendChild(el('span', { className: 'tally-item', dataset: { tone: p.tone }, text: p.label }));
      }
    }

    // Run picker (live mode, when > 1 run)
    if (!IS_STATIC && state.runs.length > 1) {
      dom.runPickerWrap.hidden = false;
      const currentVal = state.activeRunId || state.latestRunId || '';
      clearNode(dom.runSelect);
      for (const r of state.runs) {
        const opt = el('option', { value: r.id, text: r.id });
        if (r.id === currentVal) opt.selected = true;
        dom.runSelect.appendChild(opt);
      }
    } else {
      dom.runPickerWrap.hidden = true;
    }

    // Run controls (hidden in static report)
    if (IS_STATIC) {
      dom.runControls.hidden = true;
    } else {
      dom.runControls.hidden = false;
      const busy = state.serverRunning || run?.status === 'running' || run?.status === 'discovering';
      dom.btnRehearseAll.disabled = busy;
      dom.btnStop.hidden = !busy;
    }
  }

  function renderBanners() {
    clearNode(dom.connectionBannerIcon);
    dom.connectionBannerIcon.appendChild(createMark('warn', 14));
    dom.connectionBanner.hidden = IS_STATIC || !state.connectionLost;

    clearNode(dom.stateBanner);
    dom.stateBanner.className = 'banner';
    dom.stateBanner.hidden = true;

    const run = state.run;
    if (state.actionError) {
      dom.stateBanner.classList.add('banner-fail');
      dom.stateBanner.hidden = false;
      dom.stateBanner.appendChild(el('div', { className: 'banner-body' }, [
        el('span', { className: 'banner-icon' }, createMark('fail', 14)),
        el('span', { text: state.actionError }),
      ]));
      return;
    }

    const exit = state.lastExit;
    const exitRunKnown = exit && ((run && run.id === exit.runId) || state.runs.some((r) => r.id === exit.runId));
    if (!IS_STATIC && exit && exit.message && exit.code !== 0 && exit.code !== 1 && !exitRunKnown) {
      dom.stateBanner.classList.add('banner-fail');
      dom.stateBanner.hidden = false;
      dom.stateBanner.appendChild(el('div', { className: 'banner-body' }, [
        el('span', { className: 'banner-icon' }, createMark('fail', 14)),
        el('span', { className: 'banner-text' }, [
          el('strong', { text: 'The rehearsal could not start. ' }),
          el('span', { className: 'banner-detail', text: exit.message }),
        ]),
      ]));
      return;
    }

    if (!run) return;

    if (run.status === 'cancelled') {
      const done = (run.cases || []).filter((c) => c.status === 'done' || c.status === 'crashed').length;
      const total = (run.cases || []).length;
      dom.stateBanner.classList.add('banner-warn');
      dom.stateBanner.hidden = false;
      dom.stateBanner.appendChild(el('div', { className: 'banner-body' }, [
        el('span', { className: 'banner-icon' }, createMark('warn', 14)),
        el('span', { text: `Rehearsal stopped early. ${done} of ${total} cases completed.` }),
      ]));
      return;
    }

    if (run.status === 'done') {
      const totals = computeTotals(run);
      if (totals.fail === 0 && totals.warn === 0 && totals.crashed === 0 && totals.pass > 0) {
        dom.stateBanner.classList.add('banner-pass');
        dom.stateBanner.hidden = false;
        dom.stateBanner.appendChild(el('div', { className: 'banner-body' }, [
          el('span', { className: 'banner-icon' }, createMark('pass', 14)),
          el('span', { text: `All clean. Every tested host failure (${totals.pass} cases) was handled cleanly.` }),
        ]));
        return;
      }
    }

    if (Array.isArray(run.leaks) && run.leaks.length > 0) {
      const summary = run.leaks
        .slice(0, 3)
        .map((l) => `${l.command || 'process'} -> ${l.remote || 'external'}`)
        .join(', ');
      dom.stateBanner.classList.add('banner-warn');
      dom.stateBanner.hidden = false;
      dom.stateBanner.appendChild(el('div', { className: 'banner-body' }, [
        el('span', { className: 'banner-icon' }, createMark('warn', 14)),
        el('span', { text: `Proxy bypass detected (${run.leaks.length}): ${summary}` }),
      ]));
    }
  }

  function renderJourneyBar() {
    const run = state.run;
    const journeys = getJourneys(run);
    if (!run || run.status === 'discovering' || run.status === 'baseline-failed' || journeys.length <= 1) {
      dom.journeyBar.hidden = true;
      clearNode(dom.journeyBar);
      return;
    }
    dom.journeyBar.hidden = false;
    dom.journeyBar.setAttribute('role', 'tablist');
    clearNode(dom.journeyBar);

    for (const j of journeys) {
      const jCases = (run.cases || []).filter((c) => c.journey === j);
      const failCount = jCases.filter((c) => c.status === 'crashed' || c.verdict === 'fail').length;
      const isSelected = j === state.activeJourney;
      const btn = el('button', {
        type: 'button',
        role: 'tab',
        className: 'journey-tab',
        'aria-selected': isSelected ? 'true' : 'false',
        onClick: () => {
          state.activeJourney = j;
          const matching = (run.cases || []).filter((c) => c.journey === j);
          if (matching.length > 0 && (!state.selectedCaseId || !matching.some((c) => c.id === state.selectedCaseId))) {
            const worst = pickWorstCase({ cases: matching });
            if (worst) {
              state.selectedCaseId = worst.id;
              writeCaseIdToHash(worst.id);
            }
          }
          render();
        },
      }, [
        el('span', { text: j }),
        el('span', {
          className: 'journey-tab-count',
          dataset: { tone: failCount > 0 ? 'fail' : 'muted' },
          text: failCount > 0 ? `${failCount} fail` : `${jCases.length}`,
        }),
      ]);
      dom.journeyBar.appendChild(btn);
    }
  }

  function renderEmptyState() {
    clearNode(dom.emptyState);
    const cmds = [
      {
        cmd: 'deadfresh discover',
        desc: 'Walk each journey once to learn which outside hosts the app calls.',
      },
      {
        cmd: 'deadfresh run',
        desc: 'Rehearse each host failure, check for user harm, and record clips.',
      },
    ];

    const list = el('div', { className: 'command-list' });
    for (const item of cmds) {
      const copyBtn = el('button', {
        type: 'button',
        className: 'btn btn-quiet',
        text: 'Copy',
        onClick: (e) => copyText(item.cmd, e.currentTarget, 'Copy'),
      });
      list.appendChild(el('div', { className: 'command-row' }, [
        el('div', { className: 'command-info' }, [
          el('code', { className: 'command-code', text: item.cmd }),
          el('span', { className: 'command-desc', text: item.desc }),
        ]),
        copyBtn,
      ]));
    }

    dom.emptyState.appendChild(el('h2', { className: 'state-head', text: 'No rehearsals yet' }));
    dom.emptyState.appendChild(el('p', {
      className: 'state-lead',
      text: 'Start a rehearsal from your terminal, or run one directly from this panel. Results appear here live as each case finishes.',
    }));
    dom.emptyState.appendChild(list);

    if (!IS_STATIC) {
      dom.emptyState.appendChild(el('div', { className: 'state-actions' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          text: 'Rehearse all',
          disabled: state.serverRunning,
          onClick: () => postAction('/api/rehearse', {}),
        }),
      ]));
    }
  }

  function renderDiscoveringState(run) {
    clearNode(dom.discoveringState);
    dom.discoveringState.appendChild(el('h2', { className: 'state-head' }, [
      createMark('running', 16),
      el('span', { text: 'Learning outside hosts' }),
    ]));
    dom.discoveringState.appendChild(el('p', {
      className: 'state-lead',
      text: 'Walking your normal journeys once behind the outbound proxy to map every outside host and the step where it first appears.',
    }));

    const hosts = Array.isArray(run.hosts) ? run.hosts : [];
    if (hosts.length > 0) {
      const ul = el('ul', { className: 'discovered-list' });
      for (const h of hosts) {
        const metaParts = [h.role || 'other', formatSources(h.sources)];
        if (h.firstStep) metaParts.push(`First step: ${h.firstStep}`);
        ul.appendChild(el('li', { className: 'discovered-item' }, [
          el('span', { className: 'discovered-host', text: h.host }),
          el('span', { className: 'discovered-meta', text: metaParts.join(' / ') }),
        ]));
      }
      dom.discoveringState.appendChild(ul);
    } else {
      dom.discoveringState.appendChild(el('p', {
        className: 'quiet-note',
        text: 'Waiting for outbound requests from the app and browser.',
      }));
    }
  }

  function renderBaselineFailedState(run) {
    clearNode(dom.baselineFailedState);
    dom.baselineFailedState.appendChild(el('h2', { className: 'state-head' }, [
      createMark('fail', 16),
      el('span', { text: 'Baseline journey failed' }),
    ]));
    dom.baselineFailedState.appendChild(el('p', {
      className: 'state-lead',
      text: 'Fault rehearsal did not start because the normal journey did not complete cleanly.',
    }));

    dom.baselineFailedState.appendChild(el('div', { className: 'problem-box' }, [
      el('p', {
        className: 'problem-text',
        text: run.problem || 'The baseline run failed. Check your app startup, stand-ins, or allowWrites configuration and try again.',
      }),
    ]));

    if (run.baseline && typeof run.baseline === 'object') {
      const entries = Object.entries(run.baseline);
      if (entries.length > 0) {
        const ul = el('ul', { className: 'discovered-list' });
        for (const [jName, bCase] of entries) {
          const detail = bCase?.headline || (bCase?.steps || []).find((s) => s.error)?.error || bCase?.status || '';
          ul.appendChild(el('li', { className: 'discovered-item' }, [
            el('span', { className: 'discovered-host', text: jName }),
            el('span', { className: 'discovered-meta', text: detail }),
          ]));
        }
        dom.baselineFailedState.appendChild(ul);
      }
    }

    if (!IS_STATIC) {
      dom.baselineFailedState.appendChild(el('div', { className: 'state-actions' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          text: 'Rehearse all',
          disabled: state.serverRunning,
          onClick: () => postAction('/api/rehearse', {}),
        }),
      ]));
    }
  }

  function renderGrid(run) {
    const activeEl = document.activeElement;
    const focusedCaseId = activeEl && activeEl.classList?.contains('cue-cell')
      ? activeEl.dataset.caseId
      : null;

    clearNode(dom.gridPane);

    const hosts = getHostsForJourney(run, state.activeJourney);
    const faults = getFaults(run);
    const caseMap = getCaseMap(run, state.activeJourney);

    const header = el('div', { className: 'cue-sheet-header' }, [
      el('h2', {
        className: 'cue-sheet-title',
        text: state.activeJourney && getJourneys(run).length > 1
          ? `Cue sheet / ${state.activeJourney}`
          : 'Cue sheet',
      }),
      el('p', {
        className: 'cue-sheet-hint',
        text: `${hosts.length} ${hosts.length === 1 ? 'host' : 'hosts'}, ${faults.length} ${faults.length === 1 ? 'fault' : 'faults'}`,
      }),
    ]);
    dom.gridPane.appendChild(header);

    if (hosts.length === 0 || faults.length === 0) {
      dom.gridPane.appendChild(el('p', {
        className: 'quiet-note',
        text: 'No host and fault combinations recorded in this run.',
      }));
      return;
    }

    const matrix = el('div', {
      className: 'cue-matrix',
      role: 'grid',
      'aria-label': 'Outside hosts by injected fault',
    });
    matrix.style.setProperty('--fault-cols', String(faults.length));

    // Header row
    matrix.appendChild(el('div', { className: 'matrix-corner', role: 'columnheader', text: 'Outside host' }));
    for (const f of faults) {
      matrix.appendChild(el('div', {
        className: 'matrix-col-head',
        role: 'columnheader',
        title: faultBlurb(f),
        text: faultLabel(f),
      }));
    }

    // Track cell coordinates for arrow-key movement
    const cellGrid = [];

    hosts.forEach((hostObj, rowIdx) => {
      const hostMetaParts = [];
      if (hostObj.sources && hostObj.sources.length > 0) {
        hostMetaParts.push(formatSources(hostObj.sources));
      }
      if (hostObj.firstStep) {
        hostMetaParts.push(`First: ${hostObj.firstStep}`);
      }

      const hostCell = el('div', { className: 'matrix-host-cell', role: 'rowheader' }, [
        el('div', { className: 'host-name-row' }, [
          el('span', { className: 'host-name', text: hostObj.host }),
          hostObj.role ? el('span', { className: 'host-role', text: hostObj.role }) : null,
        ]),
        hostMetaParts.length > 0
          ? el('div', { className: 'host-meta', text: hostMetaParts.join(' / ') })
          : null,
      ]);
      matrix.appendChild(hostCell);

      const rowBtns = [];
      faults.forEach((faultId, colIdx) => {
        const c = caseMap.get(`${hostObj.host}\0${faultId}`) || null;
        const wrap = el('div', {
          className: 'cue-cell-wrap',
          role: 'gridcell',
          dataset: { lastCol: colIdx === faults.length - 1 ? 'true' : 'false' },
        });

        if (!c) {
          wrap.appendChild(el('div', { className: 'cue-cell-empty', text: 'n/a' }));
          rowBtns.push(null);
        } else {
          const disp = getCaseDisplayState(c);
          const isSelected = c.id === state.selectedCaseId;
          const isTabTarget = isSelected || (!state.selectedCaseId && rowIdx === 0 && colIdx === 0);
          const ariaLabel = `${hostObj.host}, ${faultLabel(faultId)}: ${disp.label}${c.headline ? `. ${c.headline}` : ''}`;

          const btn = el('button', {
            type: 'button',
            className: 'cue-cell',
            tabindex: isTabTarget ? '0' : '-1',
            'aria-selected': isSelected ? 'true' : 'false',
            'aria-label': ariaLabel,
            title: c.headline || `${hostObj.host} / ${faultLabel(faultId)}`,
            dataset: {
              caseId: c.id,
              verdict: c.verdict || '',
              status: c.status || '',
              reached: c.reached === false ? 'false' : 'true',
              row: String(rowIdx),
              col: String(colIdx),
            },
            onClick: () => {
              state.focusedRow = rowIdx;
              state.focusedCol = colIdx;
              selectCase(c.id, { openDetail: true, updateHash: true });
            },
          }, [
            createMark(disp.mark, 14),
            el('span', { className: 'cue-cell-word', text: disp.word }),
          ]);
          wrap.appendChild(btn);
          rowBtns.push(btn);
        }
        matrix.appendChild(wrap);
      });
      cellGrid.push(rowBtns);
    });

    // Ensure at least one cell has tabindex="0"
    if (!matrix.querySelector('.cue-cell[tabindex="0"]')) {
      const firstBtn = matrix.querySelector('.cue-cell');
      if (firstBtn) firstBtn.setAttribute('tabindex', '0');
    }

    matrix.addEventListener('keydown', (evt) => {
      const target = evt.target;
      if (!target || !target.classList || !target.classList.contains('cue-cell')) return;
      const r = Number(target.dataset.row);
      const c = Number(target.dataset.col);
      let nr = r;
      let nc = c;

      let dr = 0;
      let dc = 0;
      if (evt.key === 'ArrowRight') dc = 1;
      else if (evt.key === 'ArrowLeft') dc = -1;
      else if (evt.key === 'ArrowDown') dr = 1;
      else if (evt.key === 'ArrowUp') dr = -1;
      else if (evt.key === 'Home') { nc = -1; dc = 1; }
      else if (evt.key === 'End') { nc = faults.length; dc = -1; }
      else return;

      evt.preventDefault();
      // Step in the pressed direction, skipping combinations that have no case
      let nextBtn = null;
      for (;;) {
        nr += dr;
        nc += dc;
        if (nr < 0 || nr >= hosts.length || nc < 0 || nc >= faults.length) break;
        nextBtn = cellGrid[nr] && cellGrid[nr][nc];
        if (nextBtn) break;
      }
      if (!nextBtn) return;

      for (const b of matrix.querySelectorAll('.cue-cell[tabindex="0"]')) {
        b.setAttribute('tabindex', '-1');
      }
      nextBtn.setAttribute('tabindex', '0');
      nextBtn.focus();
      state.focusedRow = nr;
      state.focusedCol = nc;

      const nextCaseId = nextBtn.dataset.caseId;
      if (nextCaseId && WIDE_MQ.matches) {
        selectCase(nextCaseId, { openDetail: false, updateHash: true });
      }
    });

    const scrollWrap = el('div', { className: 'matrix-scroll' }, matrix);
    dom.gridPane.appendChild(scrollWrap);

    // Compact drawn-mark legend so every symbol is self-explanatory
    const legend = el('div', { className: 'cue-legend', 'aria-label': 'Verdict legend' }, [
      el('span', { className: 'legend-item', dataset: { tone: 'fail' } }, [createMark('fail', 12), 'Fail']),
      el('span', { className: 'legend-item', dataset: { tone: 'warn' } }, [createMark('warn', 12), 'Warn']),
      el('span', { className: 'legend-item', dataset: { tone: 'pass' } }, [createMark('pass', 12), 'Pass']),
      el('span', { className: 'legend-item' }, [createMark('unused', 12), 'Not hit']),
      el('span', { className: 'legend-item', dataset: { tone: 'live' } }, [createMark('running', 12), 'Live']),
      el('span', { className: 'legend-item' }, [createMark('pending', 12), 'Queued']),
    ]);
    dom.gridPane.appendChild(legend);

    // Restore focus during live updates
    if (focusedCaseId) {
      const restored = matrix.querySelector(`.cue-cell[data-case-id="${CSS.escape(focusedCaseId)}"]`);
      if (restored) restored.focus({ preventScroll: true });
    }
  }

  // Text nodes with <wbr> after each "/" so long paths wrap at segment boundaries
  function pathWithBreaks(text) {
    const parts = String(text).split('/');
    const out = [];
    parts.forEach((part, i) => {
      out.push(document.createTextNode(i < parts.length - 1 ? `${part}/` : part));
      if (i < parts.length - 1) out.push(document.createElement('wbr'));
    });
    return out;
  }

  function analyzeWrites(c) {
    const traffic = Array.isArray(c.traffic) ? c.traffic : [];
    const hostEntries = traffic.filter((entry) => entry && entry.host === c.host);
    const writes = hostEntries.filter((entry) => WRITE_METHODS.has(String(entry.method || '').toUpperCase()));
    const readCount = hostEntries.length - writes.length;

    const countsByEndpoint = new Map();
    const keysByEndpoint = new Map();
    for (const w of writes) {
      const sig = `${String(w.method || '').toUpperCase()} ${w.path || '/'}`;
      countsByEndpoint.set(sig, (countsByEndpoint.get(sig) || 0) + 1);
      if (!keysByEndpoint.has(sig)) keysByEndpoint.set(sig, new Set());
      keysByEndpoint.get(sig).add(w.key || '');
    }

    const seenIndex = new Map();
    const rows = writes.map((w) => {
      const method = String(w.method || '').toUpperCase();
      const reqPath = w.path || '/';
      const sig = `${method} ${reqPath}`;
      const total = countsByEndpoint.get(sig) || 1;
      const idx = (seenIndex.get(sig) || 0) + 1;
      seenIndex.set(sig, idx);
      const repeated = total > 1;
      const keys = keysByEndpoint.get(sig);
      const sameKey = repeated && Boolean(w.key) && keys && keys.size === 1;
      return {
        t: typeof w.t === 'number' ? w.t : null,
        method,
        path: reqPath,
        delivered: Boolean(w.delivered),
        blocked: Boolean(w.blocked),
        repeated,
        repeatIndex: idx,
        repeatTotal: total,
        sameKey,
        faulted: w.faulted || null,
        note: w.note || null,
      };
    });

    return { rows, readCount };
  }

  function analyzeKept(c) {
    if (!c.kept || typeof c.kept !== 'object') return [];
    return Object.entries(c.kept).map(([name, pair]) => {
      const before = pair && pair.before !== undefined && pair.before !== null ? String(pair.before) : '';
      const after = pair && pair.after !== undefined && pair.after !== null ? String(pair.after) : '';
      const hadBefore = before.trim() !== '' && before.trim() !== '0';
      const changed = before !== after;
      const lost = hadBefore && !c.completed && changed;
      return { name, before, after, lost, changed };
    });
  }

  function computeTimelineTotalMs(c) {
    let maxMs = typeof c.durationMs === 'number' && c.durationMs > 0 ? c.durationMs : 0;
    for (const s of c.steps || []) {
      if (typeof s.startedAt === 'number') maxMs = Math.max(maxMs, s.startedAt);
      if (typeof s.endedAt === 'number') maxMs = Math.max(maxMs, s.endedAt);
    }
    for (const e of c.events || []) {
      if (typeof e.t === 'number') maxMs = Math.max(maxMs, e.t);
    }
    for (const f of c.findings || []) {
      if (typeof f.t === 'number') maxMs = Math.max(maxMs, f.t);
    }
    return Math.max(maxMs, 1000);
  }

  // Clips speed up long waits, so clip time is not recording time. `clipMap` (written beside the clip)
  // says which recording span plays where; without it the two are treated as equal.
  function validClipMap(c) {
    const map = c && c.clipMap;
    return map && Array.isArray(map.segments) && map.segments.length > 0 ? map : null;
  }

  function recordingMsToClipSec(c, ms) {
    const map = validClipMap(c);
    if (!map) return Math.max(0, ms / 1000);
    const segs = map.segments;
    for (const s of segs) {
      if (ms <= s.srcEndMs) {
        const within = Math.max(0, ms - s.srcStartMs);
        return (s.outStartMs + within / (s.speed || 1)) / 1000;
      }
    }
    const last = segs[segs.length - 1];
    return (last.outStartMs + (last.srcEndMs - last.srcStartMs) / (last.speed || 1)) / 1000;
  }

  function clipSecToRecordingMs(c, sec) {
    const map = validClipMap(c);
    const outMs = sec * 1000;
    if (!map) return outMs;
    for (const s of map.segments) {
      const outEnd = s.outStartMs + (s.srcEndMs - s.srcStartMs) / (s.speed || 1);
      if (outMs <= outEnd) return s.srcStartMs + Math.max(0, outMs - s.outStartMs) * (s.speed || 1);
    }
    return map.srcDurationMs || map.segments[map.segments.length - 1].srcEndMs;
  }

  function seekVideo(ms) {
    const video = state.currentVideoEl;
    if (!video || typeof ms !== 'number' || !Number.isFinite(ms)) return;
    const c = findCaseById(state.run, state.selectedCaseId);
    const sec = recordingMsToClipSec(c, Math.max(0, ms));
    if (Number.isFinite(video.duration) && video.duration > 0) {
      video.currentTime = Math.min(video.duration, sec);
    } else {
      video.currentTime = sec;
    }
    updatePlayheadUi(ms);
  }

  function updatePlayheadUi(currentMs) {
    const playhead = dom.detailPane.querySelector('.timeline-playhead');
    if (playhead && state.currentTimelineTotalMs > 0) {
      const pct = Math.max(0, Math.min(100, (currentMs / state.currentTimelineTotalMs) * 100));
      playhead.style.left = `${pct}%`;
    }
    const stepBtns = dom.detailPane.querySelectorAll('.step-row-btn[data-start]');
    for (const btn of stepBtns) {
      const start = Number(btn.dataset.start);
      const end = Number(btn.dataset.end);
      const active = currentMs >= start && currentMs <= end;
      btn.dataset.active = active ? 'true' : 'false';
    }
    const segs = dom.detailPane.querySelectorAll('.timeline-seg[data-start]');
    for (const seg of segs) {
      const start = Number(seg.dataset.start);
      const end = Number(seg.dataset.end);
      seg.dataset.active = currentMs >= start && currentMs <= end ? 'true' : 'false';
    }
  }

  function renderDetail(run) {
    const c = findCaseById(run, state.selectedCaseId);
    if (!c) {
      state.renderedVideoKey = null;
      state.currentVideoEl = null;
      clearNode(dom.detailPane);
      dom.detailPane.appendChild(el('div', {
        className: 'detail-empty',
        text: 'Select a cell in the cue sheet to inspect its clip, step timeline, writes, and fix prompt.',
      }));
      return;
    }

    const journeyCases = (run.cases || []).filter((x) => !state.activeJourney || x.journey === state.activeJourney);
    const caseIdx = journeyCases.findIndex((x) => x.id === c.id);
    const prevCase = caseIdx > 0 ? journeyCases[caseIdx - 1] : null;
    const nextCase = caseIdx >= 0 && caseIdx < journeyCases.length - 1 ? journeyCases[caseIdx + 1] : null;

    const clipUrl = safeAssetUrl(run.id, c.clip);
    const posterUrl = safeAssetUrl(run.id, c.poster);
    const stripUrl = safeAssetUrl(run.id, c.strip);
    const desiredVideoKey = `${run.id || ''}:${c.id}:${c.status}:${clipUrl || 'none'}`;

    // Preserve existing video element if clip has not changed across live SSE polls
    let preservedVideo = null;
    if (state.renderedVideoKey === desiredVideoKey && state.currentVideoEl) {
      preservedVideo = state.currentVideoEl;
    }

    clearNode(dom.detailPane);

    // Top navigation strip inside case pane
    const navLeft = el('div', { className: 'detail-nav-group' }, [
      el('button', {
        type: 'button',
        className: 'btn btn-quiet detail-back-btn',
        onClick: showGridView,
      }, [
        createMark('back', 14),
        el('span', { text: 'Cue sheet' }),
      ]),
      el('button', {
        type: 'button',
        className: 'btn btn-quiet',
        disabled: !prevCase,
        'aria-label': 'Previous case',
        text: 'Prev',
        onClick: () => prevCase && selectCase(prevCase.id, { openDetail: true, updateHash: true }),
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-quiet',
        disabled: !nextCase,
        'aria-label': 'Next case',
        text: 'Next',
        onClick: () => nextCase && selectCase(nextCase.id, { openDetail: true, updateHash: true }),
      }),
    ]);

    const navRight = el('div', { className: 'detail-nav-group' });
    if (!IS_STATIC) {
      const busy = state.serverRunning || run.status === 'running' || run.status === 'discovering';
      navRight.appendChild(el('button', {
        type: 'button',
        className: 'btn',
        disabled: busy,
        text: 'Rehearse this case',
        onClick: () => postAction('/api/rehearse', { runId: run.id, cases: [c.id], cutAt: c.cutAt || 'start' }),
      }));
    }

    dom.detailPane.appendChild(el('div', { className: 'detail-nav' }, [navLeft, navRight]));

    const body = el('div', { className: 'detail-body' });

    // Case header & headline
    const disp = getCaseDisplayState(c);
    const idLine = el('div', { className: 'case-id-line' }, [
      el('span', { className: 'case-host', text: c.host }),
      el('span', { className: 'case-sep', text: '/' }),
      el('span', { className: 'case-fault-label', text: faultLabel(c.fault) }),
      c.journey && getJourneys(run).length > 1
        ? el('span', { className: 'case-journey-name', text: `(${c.journey})` })
        : null,
    ]);

    const verdictLine = el('span', { className: 'case-verdict-line', dataset: { tone: disp.tone } }, [
      createMark(disp.mark, 14),
      el('span', { text: disp.label }),
      c.durationMs ? el('span', { className: 'case-duration', text: formatDuration(c.durationMs) }) : null,
    ]);

    const subMetaParts = [];
    if (c.role) subMetaParts.push(`Role: ${c.role}`);
    if (c.cutAt) subMetaParts.push(`Cut at: ${c.cutAt}`);
    if (faultBlurb(c.fault)) subMetaParts.push(faultBlurb(c.fault));

    const headlineText = c.headline || (
      c.status === 'pending'
        ? 'Waiting in queue for rehearsal.'
        : c.status === 'running'
          ? 'Rehearsal is running for this case.'
          : c.verdict === 'pass'
            ? (c.reached === false ? 'This host was not contacted during the journey.' : 'Failure handled without harming the user.')
            : 'No summary headline recorded.'
    );

    body.appendChild(el('div', { className: 'case-header' }, [
      el('div', { className: 'case-header-top' }, [idLine, verdictLine]),
      el('h2', { className: 'case-headline', text: headlineText }),
      subMetaParts.length > 0
        ? el('div', { className: 'case-submeta', text: subMetaParts.join(' / ') })
        : null,
    ]));

    // Video clip section
    const clipSection = el('div', { className: 'clip-section' });
    if (c.status === 'pending') {
      state.renderedVideoKey = desiredVideoKey;
      state.currentVideoEl = null;
      clipSection.appendChild(el('div', { className: 'clip-placeholder' }, [
        createMark('pending', 18),
        el('span', { text: 'Case still pending. Video clip will appear once rehearsed.' }),
      ]));
    } else if (c.status === 'running') {
      state.renderedVideoKey = desiredVideoKey;
      state.currentVideoEl = null;
      clipSection.appendChild(el('div', { className: 'clip-placeholder' }, [
        createMark('running', 18),
        el('span', { text: 'Recording rehearsal clip now.' }),
      ]));
    } else if (!clipUrl) {
      state.renderedVideoKey = desiredVideoKey;
      state.currentVideoEl = null;
      const placeholderChildren = [
        createMark('warn', 18),
        el('span', { text: 'Clip missing for this case. Rehearse it again to record one.' }),
      ];
      if (posterUrl || stripUrl) {
        placeholderChildren.push(el('img', {
          className: 'clip-fallback-img',
          src: posterUrl || stripUrl,
          alt: `Snapshot for ${c.host} ${faultLabel(c.fault)}`,
        }));
      }
      clipSection.appendChild(el('div', { className: 'clip-placeholder' }, placeholderChildren));
    } else {
      const frame = el('div', { className: 'clip-frame' });
      let videoEl;
      if (preservedVideo) {
        videoEl = preservedVideo;
      } else {
        videoEl = el('video', {
          className: 'clip-video',
          src: clipUrl,
          poster: posterUrl || undefined,
          controls: true,
          muted: true,
          loop: true,
          playsinline: true,
          autoplay: true,
          preload: 'metadata',
        });
        videoEl.muted = true;
        videoEl.loop = true;
        videoEl.playsInline = true;

        videoEl.addEventListener('timeupdate', () => {
          updatePlayheadUi(clipSecToRecordingMs(findCaseById(state.run, state.selectedCaseId), videoEl.currentTime));
        });
        videoEl.addEventListener('loadedmetadata', () => {
          if (!validClipMap(c) && Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
            state.currentTimelineTotalMs = Math.max(
              state.currentTimelineTotalMs,
              Math.round(videoEl.duration * 1000),
            );
          }
          const playPromise = videoEl.play();
          if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch(() => {});
          }
        });
        videoEl.addEventListener('error', () => {
          if (!frame.isConnected) return;
          clearNode(frame);
          frame.className = 'clip-placeholder';
          frame.appendChild(createMark('warn', 18));
          frame.appendChild(el('span', { text: 'Clip could not be loaded. The file may be missing.' }));
          if (posterUrl || stripUrl) {
            frame.appendChild(el('img', {
              className: 'clip-fallback-img',
              src: posterUrl || stripUrl,
              alt: `Fallback snapshot for ${c.host}`,
            }));
          }
        });
        state.renderedVideoKey = desiredVideoKey;
        state.currentVideoEl = videoEl;
      }
      frame.appendChild(videoEl);
      clipSection.appendChild(frame);
    }
    body.appendChild(clipSection);

    // Findings section
    const findings = Array.isArray(c.findings) ? c.findings : [];
    const findingsSec = el('section', { className: 'detail-section' }, [
      el('div', { className: 'detail-section-head' }, [
        el('h3', { className: 'detail-section-title', text: 'Findings' }),
        el('span', { className: 'detail-section-note', text: `${findings.length}` }),
      ]),
    ]);
    if (findings.length === 0) {
      findingsSec.appendChild(el('p', {
        className: 'quiet-note',
        text: c.status === 'pending' || c.status === 'running'
          ? 'Checks will run when the journey completes.'
          : c.reached === false
            ? 'Host was never contacted during this journey.'
            : 'No user-facing failures detected.',
      }));
    } else {
      const fList = el('ul', { className: 'finding-list' });
      for (const f of findings) {
        const sev = f.severity === 'warn' ? 'warn' : 'fail';
        const metaChildren = [
          f.check ? el('span', { className: 'finding-check', text: f.check }) : null,
        ];
        if (typeof f.t === 'number') {
          metaChildren.push(el('button', {
            type: 'button',
            className: 'seek-link',
            title: 'Seek clip to this finding',
            text: formatMs(f.t),
            onClick: () => seekVideo(f.t),
          }));
        }
        fList.appendChild(el('li', { className: 'finding-item' }, [
          el('div', { className: 'finding-head' }, [
            el('span', { className: 'finding-title-wrap', dataset: { severity: sev } }, [
              createMark(sev, 13),
              el('span', { text: f.title || f.check || 'Finding' }),
            ]),
            el('span', { className: 'finding-meta' }, metaChildren),
          ]),
          f.detail ? el('p', { className: 'finding-detail', text: f.detail }) : null,
        ]));
      }
      findingsSec.appendChild(fList);
    }
    body.appendChild(findingsSec);

    // Step timeline on video time axis
    const totalMs = computeTimelineTotalMs(c);
    state.currentTimelineTotalMs = totalMs;
    const steps = Array.isArray(c.steps) ? c.steps : [];
    const events = Array.isArray(c.events) ? c.events : [];

    const timelineSec = el('section', { className: 'detail-section' }, [
      el('div', { className: 'detail-section-head' }, [
        el('h3', { className: 'detail-section-title', text: 'Step timeline' }),
        state.currentVideoEl ? el('span', { className: 'detail-section-note', text: 'Pick a step to jump the clip there' }) : null,
      ]),
    ]);

    if (steps.length === 0 && events.length === 0) {
      timelineSec.appendChild(el('p', { className: 'quiet-note', text: 'No step timings recorded yet.' }));
    } else {
      const axis = el('div', {
        className: 'timeline-axis',
        role: 'group',
        'aria-label': 'Video time axis',
        onClick: (evt) => {
          if (evt.target && evt.target.classList?.contains('timeline-seg')) return;
          const rect = axis.getBoundingClientRect();
          if (rect.width <= 0) return;
          const ratio = Math.max(0, Math.min(1, (evt.clientX - rect.left) / rect.width));
          seekVideo(ratio * state.currentTimelineTotalMs);
        },
      });

      for (const s of steps) {
        const start = typeof s.startedAt === 'number' ? s.startedAt : 0;
        const end = typeof s.endedAt === 'number' && s.endedAt >= start ? s.endedAt : Math.min(totalMs, start + 300);
        const leftPct = (start / totalMs) * 100;
        const widthPct = Math.max(1.5, ((end - start) / totalMs) * 100);
        const seg = el('button', {
          type: 'button',
          className: 'timeline-seg',
          title: `${s.name} (${formatMs(start)})`,
          'aria-label': `Seek to step ${s.name} at ${formatMs(start)}`,
          dataset: {
            status: s.status || 'ok',
            start: String(start),
            end: String(end),
          },
          onClick: () => seekVideo(start),
        });
        seg.style.left = `${leftPct}%`;
        seg.style.width = `${Math.min(100 - leftPct, widthPct)}%`;
        axis.appendChild(seg);
      }

      for (const ev of events) {
        if (typeof ev.t !== 'number') continue;
        if (ev.type === 'step') continue;
        const tick = el('span', {
          className: 'timeline-tick',
          title: `${formatMs(ev.t)} ${ev.text || ev.type}`,
          dataset: { type: ev.type || 'event' },
        });
        tick.style.left = `${Math.max(0, Math.min(99.5, (ev.t / totalMs) * 100))}%`;
        axis.appendChild(tick);
      }

      axis.appendChild(el('span', { className: 'timeline-playhead', 'aria-hidden': 'true' }));
      timelineSec.appendChild(axis);

      timelineSec.appendChild(el('div', { className: 'timeline-scale' }, [
        el('span', { text: '00:00.0' }),
        el('span', { text: formatMs(totalMs / 2) }),
        el('span', { text: formatMs(totalMs) }),
      ]));

      const stepList = el('ul', { className: 'step-list' });
      for (const s of steps) {
        const start = typeof s.startedAt === 'number' ? s.startedAt : 0;
        const end = typeof s.endedAt === 'number' ? s.endedAt : start;
        let statusTone = 'ok';
        let statusMark = 'pass';
        let statusWord = 'Ok';
        if (s.status === 'ok-on-retry') {
          statusTone = 'warn';
          statusMark = 'warn';
          statusWord = s.attempts > 1 ? `Retried (${s.attempts})` : 'Retried';
        } else if (s.status === 'failed') {
          statusTone = 'fail';
          statusMark = 'fail';
          statusWord = s.attempts > 1 ? `Failed (${s.attempts})` : 'Failed';
        } else if (s.status === 'skipped') {
          statusTone = 'muted';
          statusMark = 'unused';
          statusWord = 'Skipped';
        }

        const btn = el('button', {
          type: 'button',
          className: 'step-row-btn',
          dataset: { start: String(start), end: String(end) },
          onClick: () => seekVideo(start),
        }, [
          el('span', { className: 'step-time', text: formatMs(start) }),
          el('span', { className: 'step-main' }, [
            el('span', { className: 'step-name', text: s.name || 'Step' }),
            s.error ? el('span', { className: 'step-err', text: s.error }) : null,
          ]),
          el('span', { className: 'step-status', dataset: { tone: statusTone } }, [
            createMark(statusMark, 12),
            el('span', { text: statusWord }),
          ]),
        ]);
        stepList.appendChild(el('li', null, btn));
      }

      // Include key non-step events (cut, retry, reload)
      for (const ev of events) {
        if (ev.type !== 'cut' && ev.type !== 'retry' && ev.type !== 'reload') continue;
        const evTime = typeof ev.t === 'number' ? ev.t : 0;
        const tone = ev.type === 'cut' ? 'fail' : 'warn';
        const evLabel = ev.type === 'cut' ? 'Cut' : ev.type === 'retry' ? 'Retry' : 'Reload';
        const btn = el('button', {
          type: 'button',
          className: 'step-row-btn',
          onClick: () => seekVideo(evTime),
        }, [
          el('span', { className: 'step-time', text: formatMs(evTime) }),
          el('span', { className: 'step-main' }, [
            el('span', { className: 'step-name', text: ev.text || evLabel }),
          ]),
          el('span', { className: 'step-status', dataset: { tone } }, [
            createMark(tone === 'fail' ? 'fail' : 'warn', 12),
            el('span', { text: evLabel }),
          ]),
        ]);
        stepList.appendChild(el('li', null, btn));
      }

      timelineSec.appendChild(stepList);
    }
    body.appendChild(timelineSec);

    // Writes sent to the host
    const { rows: writeRows, readCount } = analyzeWrites(c);
    const writesSec = el('section', { className: 'detail-section' }, [
      el('div', { className: 'detail-section-head' }, [
        el('h3', { className: 'detail-section-title', text: 'Writes sent to host' }),
        el('span', {
          className: 'detail-section-note',
          text: `${writeRows.length} ${writeRows.length === 1 ? 'write' : 'writes'}`,
        }),
      ]),
    ]);

    if (writeRows.length === 0) {
      writesSec.appendChild(el('p', {
        className: 'quiet-note',
        text: readCount > 0
          ? `No writes sent to ${c.host} (${readCount} read ${readCount === 1 ? 'request' : 'requests'}).`
          : `No writes sent to ${c.host}.`,
      }));
    } else {
      const table = el('table', { className: 'data-table' }, [
        el('thead', null, el('tr', null, [
          el('th', { text: 'Time' }),
          el('th', { text: 'Request' }),
          el('th', { text: 'Delivery' }),
          el('th', { text: 'Notes' }),
        ])),
      ]);
      const tbody = el('tbody');
      for (const w of writeRows) {
        let delMark = 'unused';
        let delTone = 'muted';
        let delText = 'Not delivered';
        if (w.blocked) {
          delMark = 'warn';
          delTone = 'warn';
          delText = 'Blocked';
        } else if (w.delivered) {
          delMark = 'pass';
          delTone = 'pass';
          delText = 'Delivered';
        }

        const noteParts = [];
        if (w.repeated) {
          noteParts.push(w.sameKey
            ? `Repeated (${w.repeatIndex} of ${w.repeatTotal}, same key)`
            : `Repeated (${w.repeatIndex} of ${w.repeatTotal})`);
        }
        if (w.faulted) noteParts.push(`Fault: ${faultLabel(w.faulted)}`);
        if (w.note) noteParts.push(w.note);

        const timeCell = w.t !== null
          ? el('button', {
            type: 'button',
            className: 'seek-link',
            text: formatMs(w.t),
            onClick: () => seekVideo(w.t),
          })
          : el('span', { className: 'mono', text: 'n/a' });

        tbody.appendChild(el('tr', null, [
          el('td', null, timeCell),
          el('td', { className: 'mono' }, pathWithBreaks(`${w.method} ${w.path}`)),
          el('td', null, el('span', { className: 'status-inline', dataset: { tone: delTone } }, [
            createMark(delMark, 12),
            el('span', { text: delText }),
          ])),
          el('td', null, noteParts.length > 0
            ? el('span', {
              className: 'status-inline status-note',
              dataset: { tone: w.repeated && !w.sameKey ? 'fail' : 'muted' },
              text: noteParts.join(' / '),
            })
            : el('span', { className: 'quiet-note', text: 'Once' })),
        ]));
      }
      table.appendChild(tbody);
      writesSec.appendChild(el('div', { className: 'data-table-wrap' }, table));
    }
    body.appendChild(writesSec);

    // Kept or lost state
    const keptItems = analyzeKept(c);
    const keptSec = el('section', { className: 'detail-section' }, [
      el('div', { className: 'detail-section-head' }, [
        el('h3', { className: 'detail-section-title', text: 'Kept or lost state' }),
        el('span', { className: 'detail-section-note', text: `${keptItems.length}` }),
      ]),
    ]);

    if (keptItems.length === 0) {
      keptSec.appendChild(el('p', { className: 'quiet-note', text: 'No state values tracked with keep().' }));
    } else {
      const table = el('table', { className: 'data-table' }, [
        el('thead', null, el('tr', null, [
          el('th', { text: 'Value' }),
          el('th', { text: 'Before' }),
          el('th', { text: 'After reload' }),
          el('th', { text: 'Result' }),
        ])),
      ]);
      const tbody = el('tbody');
      for (const k of keptItems) {
        const tone = k.lost ? 'fail' : 'pass';
        const mark = k.lost ? 'fail' : 'pass';
        const resultLabel = k.lost ? 'Lost' : (k.changed ? 'Updated' : 'Kept');
        tbody.appendChild(el('tr', null, [
          el('td', { className: 'mono', text: k.name }),
          el('td', { className: 'mono', text: k.before || '(empty)' }),
          el('td', { className: 'mono', text: k.after || '(empty)' }),
          el('td', null, el('span', { className: 'status-inline', dataset: { tone } }, [
            createMark(mark, 12),
            el('span', { text: resultLabel }),
          ])),
        ]));
      }
      table.appendChild(tbody);
      keptSec.appendChild(el('div', { className: 'data-table-wrap' }, table));
    }
    body.appendChild(keptSec);

    // Fix prompt
    if (c.fixPrompt) {
      const copyLabel = el('span', { text: 'Copy fix prompt' });
      const copyBtn = el('button', {
        type: 'button',
        className: 'btn',
        onClick: () => copyText(c.fixPrompt, copyLabel, 'Copy fix prompt'),
      }, [
        createMark('copy', 12),
        copyLabel,
      ]);

      body.appendChild(el('section', { className: 'detail-section' }, [
        el('div', { className: 'detail-section-head' }, [
          el('h3', { className: 'detail-section-title', text: 'Fix prompt' }),
          copyBtn,
        ]),
        el('pre', { className: 'fix-prompt-pre', text: c.fixPrompt }),
      ]));
    }

    dom.detailPane.appendChild(body);
  }

  let lastDetailKey = null;

  function render() {
    // Live updates rebuild the sheet; keep the reader's place.
    const scroller = document.scrollingElement || document.documentElement;
    const oldMatrix = dom.gridPane.querySelector('.matrix-scroll');
    const saved = {
      page: scroller.scrollTop,
      grid: dom.gridPane.scrollTop,
      detail: dom.detailPane.scrollTop,
      matrixLeft: oldMatrix ? oldMatrix.scrollLeft : 0,
    };
    renderInner();
    scroller.scrollTop = saved.page;
    dom.gridPane.scrollTop = saved.grid;
    dom.detailPane.scrollTop = saved.detail;
    const newMatrix = dom.gridPane.querySelector('.matrix-scroll');
    if (newMatrix) newMatrix.scrollLeft = saved.matrixLeft;
  }

  function renderInner() {
    renderTopbar();
    renderBanners();
    renderJourneyBar();

    const run = state.run;
    dom.emptyState.hidden = true;
    dom.discoveringState.hidden = true;
    dom.baselineFailedState.hidden = true;
    dom.splitShell.hidden = true;

    if (!run) {
      dom.emptyState.hidden = false;
      renderEmptyState();
      return;
    }

    if (run.status === 'discovering') {
      dom.discoveringState.hidden = false;
      renderDiscoveringState(run);
      return;
    }

    if (run.status === 'baseline-failed') {
      dom.baselineFailedState.hidden = false;
      renderBaselineFailedState(run);
      return;
    }

    dom.splitShell.hidden = false;
    dom.workspace.dataset.view = state.view;
    renderGrid(run);

    // Only rebuild the inspector when what it shows changed, so a playing clip and the
    // reader's scroll position survive the many updates of a live run.
    const journeyIds = (run.cases || []).filter((x) => !state.activeJourney || x.journey === state.activeJourney).map((x) => x.id);
    const detailKey = JSON.stringify([
      run.id, run.status, state.serverRunning, state.activeJourney, getJourneys(run).length, journeyIds,
      findCaseById(run, state.selectedCaseId),
    ]);
    if (detailKey !== lastDetailKey || !dom.detailPane.firstChild) {
      lastDetailKey = detailKey;
      renderDetail(run);
    }
  }

  // Event bindings
  dom.btnRehearseAll.addEventListener('click', () => {
    postAction('/api/rehearse', {});
  });

  dom.btnStop.addEventListener('click', () => {
    postAction('/api/stop', {});
  });

  dom.btnReconnect.addEventListener('click', () => {
    connectStream(state.activeRunId && state.activeRunId !== state.latestRunId ? state.activeRunId : null);
  });

  dom.runSelect.addEventListener('change', () => {
    const nextId = dom.runSelect.value;
    if (!nextId) return;
    state.activeRunId = nextId;
    loadRunById(nextId);
    connectStream(nextId === state.latestRunId ? null : nextId);
  });

  window.addEventListener('hashchange', () => {
    const hashCaseId = readCaseIdFromHash();
    if (hashCaseId && state.run) {
      const c = findCaseById(state.run, hashCaseId);
      if (c && c.id !== state.selectedCaseId) {
        selectCase(c.id, { openDetail: true, updateHash: false });
      }
    }
  });

  window.addEventListener('keydown', (evt) => {
    if (evt.key === 'Escape' && !WIDE_MQ.matches && state.view === 'detail') {
      evt.preventDefault();
      showGridView();
    }
  });

  WIDE_MQ.addEventListener('change', () => {
    if (WIDE_MQ.matches && !state.selectedCaseId && state.run) {
      const worst = pickWorstCase(state.run);
      if (worst) {
        state.selectedCaseId = worst.id;
      }
    }
    render();
  });

  // Boot
  if (IS_STATIC) {
    try {
      const parsed = JSON.parse(embeddedDataEl.textContent || 'null');
      if (parsed) {
        applyIncomingRun(parsed, { resetSelection: true });
      } else {
        render();
      }
    } catch {
      render();
    }
  } else {
    render();
    fetchRunsList();
    connectStream(null);
  }
})();
