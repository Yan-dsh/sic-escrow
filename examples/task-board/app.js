/* SIC task board — read-only, no wallet, no backend.
 *
 * Reads VERSION(), nextTaskId() and getTask(id) from SICEscrow on Base mainnet,
 * then recovers the amount each task was *posted* with from the TaskPosted logs
 * (see nominal.js). Every task read goes out as one JSON-RPC batch (a single
 * HTTP request); if an endpoint refuses array payloads the page falls back to
 * paced single calls, so a public RPC is never hit with a burst.
 */
const CONTRACT = '0x6a156bb17046cb941b79ac7691b242163f98a472';
const CONTRACT_VERSION_FALLBACK = 'SICEscrow-0.3.x (unread)';
const RPCS = [
  'https://mainnet.base.org',
  'https://base-rpc.publicnode.com',
  'https://base.llamarpc.com',
];
const CHAIN_ID = 8453;
const PACED_GAP_MS = 120;

// nominal.js is a plain script: Node gets module.exports, the browser gets this.
const nominal = window.SicNominal;

// Only the three calls this page needs. Nothing writable, nothing that signs.
const ABI = [
  'function VERSION() view returns (string)',
  'function nextTaskId() view returns (uint256)',
  // Deployed v0.3 struct: 11 fields, no taskArbiter (that field arrives in v0.4).
  'function getTask(uint256 taskId) view returns (tuple(address poster, address worker, uint256 amount, uint64 deadline, uint64 postedAt, uint64 submittedAt, uint16 feeBpsSnapshot, uint8 status, bytes32 specHash, bytes32 resultHash, bytes32 disputeReasonHash))',
];

/**
 * Selector self-test. A board that decodes with a wrong selector does not crash
 * - it prints plausible, wrong numbers (a wrong getTask selector can still
 * return a word-aligned blob). These two selectors are the contract's own,
 * computed independently with ethers.id at load: if the human-readable ABI
 * below ever stops producing them, refuse to render rather than show numbers.
 */
const EXPECTED_SELECTORS = {
  "nextTaskId()": "0xfdc3d8d7",
  "getTask(uint256)": "0x1d65e77e",
};
function assertSelectors(ethersLib) {
  for (const [signature, expected] of Object.entries(EXPECTED_SELECTORS)) {
    const actual = ethersLib.id(signature).slice(0, 10);
    if (actual !== expected) {
      throw new Error('ABI self-test failed: ' + signature + ' hashes to ' + actual + ', expected ' + expected);
    }
  }
}
const STATUS = ['None', 'Open', 'Assigned', 'Submitted', 'Disputed', 'Accepted', 'Refunded', 'Resolved', 'Cancelled'];
const OPEN_STATUSES = new Set(['Open', 'Assigned', 'Submitted']);
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const state = { tasks: [], filter: 'all', provider: null, rpcLabel: '', logRpcLabel: '', mode: '', version: '', scan: null, scanDone: false, scanNote: '', scanSkipped: [] };

function el(id) { return document.getElementById(id); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function comma(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

function showError(msg) {
  el('err').innerHTML = '<div class="err">' + msg +
    ' <button id="retry" type="button">Retry</button></div>';
  const retry = el('retry');
  if (retry) retry.addEventListener('click', () => { el('err').innerHTML = ''; boot(); });
}

function connect(url) {
  // No staticNetwork: ethers runs eth_chainId once, so "wrong chain" is a real
  // answer from the endpoint rather than a value we assumed.
  return new ethers.JsonRpcProvider(url, CHAIN_ID, { batchMaxCount: 25 });
}

function noteOf(url) {
  try { return new URL(url).host; } catch (e) { return url; }
}

async function pickProvider() {
  const notes = [];
  for (const url of RPCS) {
    try {
      const provider = connect(url);
      const net = await provider.getNetwork();
      if (Number(net.chainId) !== CHAIN_ID) throw new Error('wrong chain ' + net.chainId);
      state.provider = provider;
      state.rpcLabel = noteOf(url);
      el('rpc').textContent = 'rpc: ' + state.rpcLabel;
      return provider;
    } catch (e) {
      notes.push(noteOf(url) + ': ' + (e && e.shortMessage ? e.shortMessage : e && e.message ? e.message : e));
    }
  }
  throw new Error('no RPC endpoint answered (' + RPCS.length + ' tried) — ' + notes.join('; '));
}

/** One retry with a short backoff: public RPCs rate-limit under bursts. */
async function call(fn, ...args) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await fn(...args);
    } catch (e) {
      if (attempt === 1) throw e;
      await sleep(400);
    }
  }
}

function relative(deadlineSec) {
  const diff = Number(deadlineSec) * 1000 - Date.now();
  const abs = Math.abs(diff);
  const units = [[86400000, 'd'], [3600000, 'h'], [60000, 'm']];
  for (const [ms, label] of units) {
    if (abs >= ms) {
      const n = Math.round(abs / ms);
      return diff >= 0 ? 'in ' + n + label : n + label + ' ago';
    }
  }
  return diff >= 0 ? 'in <1m' : '<1m ago';
}

function utc(sec) {
  if (!sec || Number(sec) === 0) return '—';
  return new Date(Number(sec) * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function short(hex) { return hex && hex !== '0x' + '0'.repeat(64) ? hex.slice(0, 10) + '…' : '—'; }

function addrLink(hex) {
  if (!hex || hex === ZERO_ADDRESS) return '—';
  return '<a href="https://basescan.org/address/' + hex + '" target="_blank" rel="noreferrer">' +
    hex.slice(0, 10) + '…</a>';
}

/** Why a task has no posted amount — the same reason the scan recorded, in words. */
function missingReason(taskId) {
  const scan = state.scan;
  if (!scan) return state.scanNote || 'the TaskPosted log scan has not run';
  const span = scan.scannedFromBlock === null
    ? 'nothing was scanned'
    : 'blocks ' + comma(scan.scannedFromBlock) + '–' + comma(scan.scannedToBlock) + ' (' + scan.windowCount + ' windows)';
  if (scan.failed.length) {
    return 'no TaskPosted log for task #' + taskId + ' in the part that was scanned: ' + span +
      '; ' + scan.failed.length + ' window(s) failed — first: ' + scan.failed[0].fromBlock + '→' + scan.failed[0].toBlock +
      ' ' + scan.failed[0].reason;
  }
  if (scan.missingIds && scan.missingIds.length) {
    return 'no TaskPosted log for task #' + taskId + ' anywhere in ' + span +
      '; the contract reports the task, so its log is outside the scanned range or the event shape changed. Nothing is invented here.';
  }
  return 'the scan has not covered this task yet: ' + span;
}

function nominalCell(t) {
  if (!state.scan) {
    // Still scanning reads differently from "scanned and found nothing": the
    // second one is a result and has to say so.
    const pending = !state.scanDone;
    const inner = pending
      ? '<span class="muted" title="' + esc(state.scanNote || 'scanning TaskPosted logs') + '">…scanning logs</span>'
      : '<span class="unavailable" title="' + esc(missingReason(t.id)) + '">unavailable</span>';
    return '<div class="col"><div class="lbl">nominal (posted)</div><div class="val">' + inner + '</div></div>';
  }
  const posted = state.scan.byTaskId[t.id];
  if (!posted) {
    return '<div class="col"><div class="lbl">nominal (posted)</div>' +
      '<div class="val"><span class="unavailable" title="' + esc(missingReason(t.id)) + '">unavailable</span></div></div>';
  }
  const tip = 'TaskPosted #' + t.id + ' in block ' + comma(posted.blockNumber) + ' · tx ' + posted.txHash +
    ' · poster ' + posted.poster + ' · feeBps ' + posted.feeBps;
  // deadlines arrive as BigInt from ethers and as Number from the decoder: compare as BigInt.
  const mismatch = posted.poster.toLowerCase() !== t.poster.toLowerCase() ||
    BigInt(posted.deadline) !== BigInt(t.deadline);
  const flag = mismatch
    ? ' <span class="warn" title="The log and getTask() disagree on poster or deadline — treat this number as suspect">!</span>'
    : '';
  return '<div class="col"><div class="lbl">nominal (posted)</div>' +
    '<div class="val"><b>' + nominal.formatUsdc(posted.amount) + ' USDC</b>' +
    '<span class="muted info" title="' + esc(tip) + '">ⓘ</span>' + flag + '</div></div>';
}

function settleableCell(t) {
  const usdc = t.amountUsdc + ' USDC';
  // getTask().amount is the USDC still in escrow, not the posted reward: v0.3
  // zeroes it when the task settles.
  const tip = t.settled
    ? 'getTask().amount is what is still locked for this task; v0.3 zeroes it once the task settles, so 0.00 here is correct and says nothing about the reward'
    : 'getTask().amount — the USDC still locked and payable for this task right now';
  return '<div class="col"><div class="lbl">settleable now</div>' +
    '<div class="val" title="' + esc(tip) + '"><b>' + usdc + '</b>' +
    (t.settled ? '<span class="muted"> (settled)</span>' : '') + '</div></div>';
}

function render() {
  const list = el('list');
  const shown = state.tasks.filter((t) => {
    if (state.filter === 'all') return true;
    if (state.filter === 'open') return OPEN_STATUSES.has(t.statusName);
    return t.statusName === state.filter;
  });

  if (shown.length === 0) {
    list.className = 'muted';
    list.textContent = state.tasks.length === 0 ? 'No tasks yet (nextTaskId = 1).' : 'No tasks match this filter.';
    return;
  }
  list.className = '';
  list.innerHTML = shown.map((t) => {
    const open = OPEN_STATUSES.has(t.statusName);
    return '<div class="task' + (open ? ' open' : '') + '">' +
      '<div class="row"><span class="id">Task #' + t.id + '</span>' +
      '<span class="status">' + t.statusName + '</span></div>' +
      '<div class="amounts">' + nominalCell(t) + settleableCell(t) + '</div>' +
      '<div class="meta">' +
        '<span>deadline: ' + utc(t.deadline) + ' <span class="muted">(' + relative(t.deadline) + ')</span></span>' +
        '<span>poster: ' + addrLink(t.poster) + '</span>' +
        '<span>worker: ' + addrLink(t.worker) + '</span>' +
        '<span>specHash: <span class="mono" title="' + (t.specHash || '') + '">' + short(t.specHash) + '</span></span>' +
        '<span><a href="https://basescan.org/address/' + CONTRACT + '#readContract" target="_blank" rel="noreferrer">BaseScan ↗</a></span>' +
      '</div></div>';
  }).join('');
}

function renderFilters() {
  const filters = ['all', 'open', 'Open', 'Assigned', 'Submitted', 'Disputed', 'Accepted', 'Refunded', 'Resolved', 'Cancelled'];
  const count = (f) => {
    if (f === 'all') return state.tasks.length;
    if (f === 'open') return state.tasks.filter((t) => OPEN_STATUSES.has(t.statusName)).length;
    return state.tasks.filter((t) => t.statusName === f).length;
  };
  el('filters').innerHTML = filters.map((f) =>
    '<button data-f="' + f + '" aria-pressed="' + (state.filter === f) + '">' +
    (f === 'all' ? 'All' : f === 'open' ? 'Open (all)' : f) +
    (state.tasks.length ? ' <span class="muted">' + count(f) + '</span>' : '') + '</button>').join('');
  el('filters').querySelectorAll('button').forEach((b) => {
    b.addEventListener('click', () => { state.filter = b.dataset.f; renderFilters(); render(); });
  });
}

/** One JSON-RPC batch for every task; paced singles only if the batch is refused. */
async function readTasks(contract, ids) {
  let batchError = null;
  try {
    const rows = await call(() => Promise.all(ids.map((id) => contract.getTask(id))));
    return { rows, mode: 'batch (1 request)' };
  } catch (e) {
    // Keep the reason: if the paced path also fails, the message is the useful part.
    batchError = e;
  }
  const rows = [];
  try {
    for (const id of ids) {
      rows.push(await call(() => contract.getTask(id)));
      await sleep(PACED_GAP_MS);
    }
  } catch (e) {
    const why = e && e.message ? e.message : String(e);
    const first = batchError && batchError.message ? ' — the batched read failed first: ' + batchError.message : '';
    throw new Error(why + first);
  }
  return { rows, mode: ids.length + ' paced requests, ' + PACED_GAP_MS + 'ms apart' };
}

/**
 * Ask an endpoint for a small eth_getLogs slice. Returns null when it answers,
 * or the reason it refused. Plain fetch on purpose: an endpoint that rejects
 * logs (mainnet.base.org's free tier answers 429 or "request limit reached")
 * would otherwise be retried by the provider's own backoff before we could move on.
 */
async function probeLogs(url, head) {
  const from = Math.max(nominal.DEPLOY_BLOCK, head - 1000);
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'eth_getLogs',
    params: [{ address: CONTRACT, topics: [nominal.TASK_POSTED_TOPIC0], fromBlock: nominal.hexBlock(from), toBlock: nominal.hexBlock(head) }],
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: ctrl.signal });
    const json = await res.json();
    if (json && json.error) return JSON.stringify(json.error).slice(0, 120);
    if (!res.ok) return 'HTTP ' + res.status;
    return null;
  } catch (e) {
    return 'probe failed: ' + (e && e.message ? e.message : e);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Recover posted amounts from TaskPosted logs. mainnet.base.org refuses
 * eth_getLogs on its free tier, so an endpoint that cannot serve logs is
 * skipped and the next one is tried; the header names the one that worked.
 */
async function scanPostedAmounts(ids) {
  const head = await call(() => state.provider.getBlockNumber());
  const skipped = [];
  const order = [state.rpcLabel].concat(RPCS.map(noteOf)).filter((v, i, a) => v && a.indexOf(v) === i);
  for (const label of order) {
    const url = RPCS.find((u) => noteOf(u) === label) || label;
    el('logs').textContent = 'checking eth_getLogs on ' + label + '…';
    const refusal = await probeLogs(url, head);
    if (refusal) { skipped.push(label + ': ' + refusal); continue; }
    const provider = connect(url);
    state.scanNote = 'scanning TaskPosted logs from block ' + comma(nominal.DEPLOY_BLOCK) + ' to ' + comma(head) + ' via ' + label;
    el('logs').textContent = state.scanNote;
    try {
      const scan = await nominal.scanTaskPosted({
        getLogs: (args) => call(() => provider.getLogs({
          address: args.address, topics: args.topics, fromBlock: args.fromBlock, toBlock: args.toBlock,
        })),
        address: CONTRACT,
        fromBlock: nominal.DEPLOY_BLOCK,
        toBlock: head,
        expectedIds: ids,
        gapMs: 150,
        pause: sleep,
        onWindow: (w) => {
          el('logs').textContent = 'scanning TaskPosted logs: window ' + w.index + ' · block ' +
            comma(w.toBlock) + ' · ' + w.found + '/' + ids.length + ' found' + (w.failed ? ' · ' + w.failed + ' failed' : '');
        },
      });
      state.scan = scan;
      state.scanDone = true;
      state.logRpcLabel = label;
      state.scanSkipped = skipped;
      state.scanNote = '';
      return scan;
    } catch (e) {
      if (e && (e.endpointCannotServeLogs || e.firstWindowRefused)) {
        skipped.push(label + ': ' + String(e.message).slice(0, 90));
        continue;
      }
      throw e;
    }
  }
  state.scanDone = true;
  state.scanSkipped = skipped;
  state.scanNote = 'no endpoint would serve eth_getLogs — ' + skipped.join('; ');
  el('logs').textContent = state.scanNote;
  return null;
}

function describeScan() {
  const scan = state.scan;
  if (!scan) return state.scanNote || 'logs: not scanned';
  const span = scan.scannedFromBlock === null
    ? 'nothing scanned'
    : comma(scan.scannedFromBlock) + '→' + comma(scan.scannedToBlock);
  const skipped = state.scanSkipped && state.scanSkipped.length
    ? ' · skipped: ' + state.scanSkipped.length + ' endpoint(s) that will not serve logs'
    : '';
  el('logs').title = (state.scanSkipped || []).join(' | ') || 'the endpoint that answered eth_getLogs';
  return 'logs: ' + span + ' · ' + scan.windowCount + ' windows of ' + comma(scan.range) +
    ' · ' + scan.failed.length + ' failed · via ' + state.logRpcLabel + skipped;
}

async function boot() {
  assertSelectors(ethers);
  el('addr').textContent = CONTRACT;
  el('scan').href = 'https://basescan.org/address/' + CONTRACT;
  el('ver').textContent = state.version || '…';
  el('list').className = 'muted';
  el('list').textContent = 'Loading tasks…';
  renderFilters();

  try {
    const provider = await pickProvider();
    const contract = new ethers.Contract(CONTRACT, ABI, provider);

    const version = await call(() => contract.VERSION()).catch(() => CONTRACT_VERSION_FALLBACK);
    state.version = version;
    el('ver').textContent = version;

    const next = Number(await call(() => contract.nextTaskId()));
    const ids = [];
    for (let i = 1; i < next; i += 1) ids.push(i);

    const { rows, mode } = await readTasks(contract, ids);
    state.mode = mode;
    state.tasks = rows.map((t, i) => ({
      id: ids[i],
      statusName: STATUS[Number(t.status)] ?? 'Unknown(' + Number(t.status) + ')',
      settled: !OPEN_STATUSES.has(STATUS[Number(t.status)] ?? 'None') && STATUS[Number(t.status)] !== 'None',
      amountUsdc: nominal.formatUsdc(t.amount),
      deadline: t.deadline,
      poster: t.poster,
      worker: t.worker,
      specHash: t.specHash,
    }));
    el('mode').textContent = 'read: ' + mode;
    renderFilters();
    render();

    // Tasks first, posted amounts second: the board is usable while the scan runs.
    await scanPostedAmounts(ids);
    el('logs').textContent = describeScan();
    render();
  } catch (e) {
    showError('Could not read the contract: ' + (e && e.message ? e.message : e) +
      '<br><span class="muted">Public RPCs rate-limit. Retry, reload in a moment, or pass ?rpc=https://your-endpoint in the URL.</span>');
    el('list').textContent = '';
  }
}

// Optional RPC override: ?rpc=https://…
const override = new URLSearchParams(location.search).get('rpc');
if (override) RPCS.unshift(override);

boot();
