(() => {
  'use strict';

  const INITIAL_LOG_COUNT = 50000;
  const STREAM_BATCH_SIZE = 5;
  const STREAM_TICK_MS = 200; // 5 logs / 200ms = 25 logs/sec
  const ROW_HEIGHT = 28;
  const POOL_SIZE = 56; // Hard cap strictly <= 60 .log-row nodes at all times
  const OVERSCAN = 4;
  const BOTTOM_THRESHOLD_PX = 24;

  const SERVICES = ['edge-gw', 'auth-api', 'billing', 'db-pool', 'worker-04', 'cache-01'];
  const MESSAGES = {
    INFO: [
      'GET /api/v2/orders 200 OK (18ms)',
      'Session refreshed for user_id=48219',
      'Cache hit ratio steady at 94.2%',
      'Worker heartbeat acknowledged in 4ms',
      'Completed batch sync for 128 records',
    ],
    WARN: [
      'Connection pool utilization at 84% (threshold 80%)',
      'Retry #2 scheduled for upstream webhook delivery',
      'Slow query detected: SELECT * FROM invoices (642ms)',
      'Rate limit approaching for client_ip=10.42.8.19',
    ],
    ERROR: [
      '502 Bad Gateway from upstream payment-service',
      'Connection timeout after 5000ms on shard-03',
      'Unhandled rejection: ECONNRESET during socket read',
      'Sanitized payload rejected: <script>alert("xss")</script>',
    ],
    DEBUG: [
      'Decoded JWT header alg=RS256 kid=key-2026-q4',
      'Evicted 14 expired keys from LRU bucket #7',
      'Dispatching job_id=99102 to queue=priority',
      'Parsed request body (412 bytes) in 0.4ms',
    ],
  };

  const $ = (id) => document.getElementById(id);

  const state = {
    allLogs: [],
    filteredLogs: [],
    activeLevels: new Set(['INFO', 'WARN', 'ERROR', 'DEBUG']),
    searchQuery: '',
    useRegex: false,
    searchMatcher: null,
    matchIndices: [],
    matchSet: new Set(),
    activeMatchPos: -1,
    isStreaming: true,
    isAutoScroll: true,
    isProgrammaticScroll: false,
    nextId: 1,
    errorBuckets: Array(30).fill(0),
    currentSecErrors: 0,
  };

  const viewport = $('viewport');
  const spacer = $('spacer');
  const content = $('content');
  const sparkCanvas = $('sparkline');
  const sparkCtx = sparkCanvas.getContext('2d');

  const rowPool = [];
  let renderQueued = false;
  let streamTimer = null;
  let sparkTimer = null;

  /**
   * Generates a single mock server log entry with weighted severity levels.
   * @param {number} id
   * @param {number} timestampMs
   * @returns {{ id: number, time: string, level: string, service: string, message: string, searchText: string }}
   */
  function createMockLog(id, timestampMs) {
    const r = Math.random();
    const level = r < 0.55 ? 'INFO' : r < 0.77 ? 'DEBUG' : r < 0.91 ? 'WARN' : 'ERROR';
    const service = SERVICES[id % SERVICES.length];
    const pool = MESSAGES[level];
    const message = pool[Math.floor(Math.random() * pool.length)];
    const d = new Date(timestampMs);
    const time =
      String(d.getHours()).padStart(2, '0') +
      ':' +
      String(d.getMinutes()).padStart(2, '0') +
      ':' +
      String(d.getSeconds()).padStart(2, '0') +
      '.' +
      String(d.getMilliseconds()).padStart(3, '0');

    return {
      id,
      time,
      level,
      service,
      message,
      searchText: `${service} ${message}`,
    };
  }

  /**
   * Pre-creates a fixed pool of POOL_SIZE (56 <= 60) .log-row DOM elements once.
   */
  function buildRowPool() {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < POOL_SIZE; i++) {
      const el = document.createElement('div');
      el.className = 'log-row';
      el.hidden = true;

      const idEl = document.createElement('span');
      idEl.className = 'cell-id';
      const timeEl = document.createElement('span');
      timeEl.className = 'cell-time';
      const levelEl = document.createElement('span');
      levelEl.className = 'cell-level';
      const serviceEl = document.createElement('span');
      serviceEl.className = 'cell-service';
      const msgEl = document.createElement('span');
      msgEl.className = 'cell-msg';

      el.append(idEl, timeEl, levelEl, serviceEl, msgEl);
      frag.appendChild(el);
      rowPool.push({ el, idEl, timeEl, levelEl, serviceEl, msgEl });
    }
    content.appendChild(frag);
  }

  /**
   * Computes the visible slice of rows from scrollTop, strictly capped to POOL_SIZE.
   * @param {number} scrollTop
   * @param {number} viewportHeight
   * @param {number} totalCount
   * @returns {{ start: number, end: number, offsetY: number }}
   */
  function getVisibleRange(scrollTop, viewportHeight, totalCount) {
    const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
    const needed = Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2;
    const cappedCount = Math.min(POOL_SIZE, needed);
    const end = Math.min(totalCount, start + cappedCount);
    return { start, end, offsetY: start * ROW_HEIGHT };
  }

  /**
   * Builds a RegExp matcher for plain-text or regex search with safe error handling.
   * @param {string} query
   * @param {boolean} useRegex
   * @returns {RegExp | null}
   */
  function compileSearchMatcher(query, useRegex) {
    const errEl = $('search-error');
    if (!query) {
      errEl.hidden = true;
      return null;
    }
    try {
      const pattern = useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(pattern, 'gi');
      errEl.hidden = true;
      return regex;
    } catch (err) {
      errEl.textContent = `Invalid regex: ${err.message}`;
      errEl.hidden = false;
      return null;
    }
  }

  /**
   * Tests whether a log entry matches the current searchMatcher.
   * @param {{ searchText: string }} log
   * @returns {boolean}
   */
  function matchesSearch(log) {
    if (!state.searchMatcher) return false;
    state.searchMatcher.lastIndex = 0;
    return state.searchMatcher.test(log.searchText);
  }

  /**
   * Safely renders highlighted search matches inside a cell using text nodes and <mark>.
   * Never uses innerHTML to prevent XSS from raw log text.
   * @param {HTMLElement} targetEl
   * @param {string} text
   */
  function renderHighlightedText(targetEl, text) {
    if (!state.searchMatcher) {
      targetEl.textContent = text;
      return;
    }

    const regex = new RegExp(state.searchMatcher.source, 'gi');
    const frag = document.createDocumentFragment();
    let lastIndex = 0;
    let match;

    while ((match = regex.exec(text)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      if (match.index > lastIndex) {
        frag.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }
      const mark = document.createElement('mark');
      mark.className = 'hl';
      mark.textContent = match[0];
      frag.appendChild(mark);
      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < text.length) {
      frag.appendChild(document.createTextNode(text.slice(lastIndex)));
    }

    targetEl.textContent = '';
    targetEl.appendChild(frag);
  }

  /**
   * Rebuilds filteredLogs and matchIndices when level filters or search query change.
   */
  function rebuildFilteredAndMatches() {
    state.searchMatcher = compileSearchMatcher(state.searchQuery, state.useRegex);
    state.filteredLogs = [];
    state.matchIndices = [];
    state.matchSet.clear();

    for (let i = 0; i < state.allLogs.length; i++) {
      const log = state.allLogs[i];
      if (!state.activeLevels.has(log.level)) continue;
      const filteredIdx = state.filteredLogs.length;
      state.filteredLogs.push(log);

      if (matchesSearch(log)) {
        state.matchIndices.push(filteredIdx);
        state.matchSet.add(filteredIdx);
      }
    }

    state.activeMatchPos = state.matchIndices.length ? 0 : -1;
    updateSearchUI();
    scheduleRender();
  }

  /**
   * Programmatically scrolls the viewport without triggering user-scroll pause.
   * @param {number} top
   */
  function scrollViewportTo(top) {
    state.isProgrammaticScroll = true;
    viewport.scrollTop = top;
    requestAnimationFrame(() => {
      state.isProgrammaticScroll = false;
    });
  }

  /**
   * Jumps directly to the next or previous matching row inside filteredLogs.
   * @param {1 | -1} delta
   */
  function jumpToMatch(delta) {
    const total = state.matchIndices.length;
    if (!total) return;

    state.activeMatchPos = (state.activeMatchPos + delta + total) % total;
    const filteredRowIndex = state.matchIndices[state.activeMatchPos];
    const targetTop = Math.max(
      0,
      filteredRowIndex * ROW_HEIGHT - viewport.clientHeight / 2 + ROW_HEIGHT / 2
    );

    state.isAutoScroll = false;
    $('jump-latest-btn').hidden = false;
    scrollViewportTo(targetTop);
    updateSearchUI();
    scheduleRender();
  }

  /**
   * Updates the fixed DOM pool for the currently visible virtual window.
   */
  function render() {
    renderQueued = false;
    const total = state.filteredLogs.length;
    const totalHeight = total * ROW_HEIGHT;
    spacer.style.height = `${totalHeight}px`;

    if (state.isAutoScroll) {
      const maxTop = Math.max(0, totalHeight - viewport.clientHeight);
      if (Math.abs(viewport.scrollTop - maxTop) > 1) {
        scrollViewportTo(maxTop);
      }
    }

    const { start, end, offsetY } = getVisibleRange(
      viewport.scrollTop,
      viewport.clientHeight,
      total
    );
    content.style.transform = `translateY(${offsetY}px)`;

    const activeRowIndex =
      state.activeMatchPos >= 0 ? state.matchIndices[state.activeMatchPos] : -1;

    const visibleCount = end - start;
    for (let i = 0; i < POOL_SIZE; i++) {
      const slot = rowPool[i];
      if (i >= visibleCount) {
        slot.el.hidden = true;
        continue;
      }

      const rowIdx = start + i;
      const log = state.filteredLogs[rowIdx];
      slot.el.hidden = false;

      let cls = 'log-row';
      if (rowIdx % 2 === 1) cls += ' odd';
      if (state.matchSet.has(rowIdx)) cls += ' is-match';
      if (rowIdx === activeRowIndex) cls += ' is-active-match';
      slot.el.className = cls;

      slot.idEl.textContent = `#${log.id}`;
      slot.timeEl.textContent = log.time;
      slot.levelEl.textContent = log.level;
      slot.levelEl.className = `cell-level lvl-${log.level}`;
      renderHighlightedText(slot.serviceEl, log.service);
      renderHighlightedText(slot.msgEl, log.message);
    }

    updateStatsUI();
  }

  /**
   * Batches DOM updates to at most once per animation frame.
   */
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(render);
  }

  /**
   * Streams STREAM_BATCH_SIZE new logs per tick (25/sec) with O(1) incremental filtering.
   */
  function pushStreamBatch() {
    if (!state.isStreaming) return;
    const now = Date.now();
    let matchAdded = false;

    for (let i = 0; i < STREAM_BATCH_SIZE; i++) {
      const log = createMockLog(state.nextId++, now + i * 20);
      state.allLogs.push(log);
      if (log.level === 'ERROR') state.currentSecErrors += 1;

      if (state.activeLevels.has(log.level)) {
        const filteredIdx = state.filteredLogs.length;
        state.filteredLogs.push(log);
        if (matchesSearch(log)) {
          state.matchIndices.push(filteredIdx);
          state.matchSet.add(filteredIdx);
          matchAdded = true;
        }
      }
    }

    if (matchAdded) updateSearchUI();
    scheduleRender();
  }

  /**
   * Draws the live Canvas error-rate sparkline for the last 30 seconds.
   */
  function drawSparkline() {
    const w = sparkCanvas.width;
    const h = sparkCanvas.height;
    sparkCtx.clearRect(0, 0, w, h);

    const maxVal = Math.max(5, ...state.errorBuckets);
    const stepX = w / (state.errorBuckets.length - 1);

    sparkCtx.beginPath();
    state.errorBuckets.forEach((val, idx) => {
      const x = idx * stepX;
      const y = h - 3 - (val / maxVal) * (h - 6);
      if (idx === 0) sparkCtx.moveTo(x, y);
      else sparkCtx.lineTo(x, y);
    });
    sparkCtx.strokeStyle = '#d92626';
    sparkCtx.lineWidth = 2;
    sparkCtx.stroke();
  }

  function updateStatsUI() {
    $('stat-total').textContent = state.allLogs.length.toLocaleString();
    $('stat-filtered').textContent = state.filteredLogs.length.toLocaleString();
    $('stat-dom').textContent = `${document.querySelectorAll('.log-row').length} / 60`;
    $('stat-rate').textContent = state.isStreaming ? '25 / sec' : 'Paused';
  }

  function updateSearchUI() {
    const total = state.matchIndices.length;
    const current = total && state.activeMatchPos >= 0 ? state.activeMatchPos + 1 : 0;
    $('match-count').textContent = state.searchQuery
      ? `${current} / ${total}`
      : '0 matches';
    $('prev-match-btn').disabled = total === 0;
    $('next-match-btn').disabled = total === 0;
  }

  function init() {
    buildRowPool();

    const startTime = Date.now() - INITIAL_LOG_COUNT * 40;
    for (let i = 0; i < INITIAL_LOG_COUNT; i++) {
      state.allLogs.push(createMockLog(state.nextId++, startTime + i * 40));
    }
    state.filteredLogs = state.allLogs.slice();

    viewport.addEventListener('scroll', () => {
      if (!state.isProgrammaticScroll) {
        const distFromBottom =
          viewport.scrollHeight - (viewport.scrollTop + viewport.clientHeight);
        if (distFromBottom > BOTTOM_THRESHOLD_PX) {
          if (state.isAutoScroll) {
            state.isAutoScroll = false;
            $('jump-latest-btn').hidden = false;
          }
        } else if (!state.isAutoScroll) {
          state.isAutoScroll = true;
          $('jump-latest-btn').hidden = true;
        }
      }
      scheduleRender();
    });

    $('jump-latest-btn').addEventListener('click', () => {
      state.isAutoScroll = true;
      $('jump-latest-btn').hidden = true;
      scrollViewportTo(Math.max(0, state.filteredLogs.length * ROW_HEIGHT - viewport.clientHeight));
      scheduleRender();
    });

    $('stream-btn').addEventListener('click', () => {
      state.isStreaming = !state.isStreaming;
      const btn = $('stream-btn');
      btn.textContent = state.isStreaming ? 'Pause Stream' : 'Resume Stream';
      btn.classList.toggle('paused', !state.isStreaming);
      updateStatsUI();
    });

    document.querySelectorAll('.lvl-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const lvl = btn.dataset.level;
        if (state.activeLevels.has(lvl)) state.activeLevels.delete(lvl);
        else state.activeLevels.add(lvl);
        const on = state.activeLevels.has(lvl);
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-pressed', String(on));
        rebuildFilteredAndMatches();
      });
    });

    $('search-input').addEventListener('input', (e) => {
      state.searchQuery = e.target.value.trim();
      rebuildFilteredAndMatches();
    });

    $('search-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        jumpToMatch(e.shiftKey ? -1 : 1);
      }
    });

    $('regex-btn').addEventListener('click', () => {
      state.useRegex = !state.useRegex;
      $('regex-btn').classList.toggle('active', state.useRegex);
      $('regex-btn').setAttribute('aria-pressed', String(state.useRegex));
      rebuildFilteredAndMatches();
    });

    $('prev-match-btn').addEventListener('click', () => jumpToMatch(-1));
    $('next-match-btn').addEventListener('click', () => jumpToMatch(1));
    window.addEventListener('resize', scheduleRender);

    streamTimer = setInterval(pushStreamBatch, STREAM_TICK_MS);
    sparkTimer = setInterval(() => {
      state.errorBuckets.push(state.currentSecErrors);
      state.errorBuckets.shift();
      state.currentSecErrors = 0;
      drawSparkline();
    }, 1000);

    window.addEventListener('beforeunload', () => {
      clearInterval(streamTimer);
      clearInterval(sparkTimer);
    });

    drawSparkline();
    render();
  }

  init();
})();
