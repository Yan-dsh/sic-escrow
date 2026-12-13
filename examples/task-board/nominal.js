/* SIC task board — recover the amount a task was *posted* with.
 *
 * getTask().amount is the USDC still locked for that task, and v0.3 zeroes it
 * when the task settles, so a paid-out task reads 0.00 no matter what it paid.
 * The posted amount survives only in the TaskPosted event, so it has to be
 * found with eth_getLogs.
 *
 * The event, read out of the repo (not guessed):
 *   src/SICEscrow.sol          <- the contract deployed at the address below (VERSION() = SICEscrow-0.3.0)
 *     event TaskPosted(uint256 indexed taskId, address indexed poster, uint256 amount,
 *                      uint64 deadline, bytes32 specHash, uint16 feeBpsSnapshot);
 *   contracts/SICEscrowV04.sol <- v0.4 draft: the same six fields, then
 *                      address taskArbiter, bool bounty
 * So the six-field signature is the one that matches mainnet, and its topic0 is
 * TASK_POSTED_TOPIC0. Decoding uses the first two topics (taskId, poster) plus
 * four data words (amount, deadline, specHash, feeBps) — the exact layout the
 * v0.3 struct in getTask() is built from.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SicNominal = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  const TASK_POSTED_SIGNATURE = 'TaskPosted(uint256,address,uint256,uint64,bytes32,uint16)';
  const TASK_POSTED_TOPIC0 = '0x07de8ee6900cae3cc430b65d983b76e725019e9352ace666ad09cfbafe5c0c96';

  // First block at which the escrow has code. Found by bisecting eth_getCode
  // against base-rpc.publicnode.com (22 calls): code is present at 65,900,534 and
  // absent at 65,900,533. A hardcoded constant beats a bisection on every page
  // load; README.md records the procedure and evidence/log-scan.txt the run.
  const DEPLOY_BLOCK = 65900534;

  // Public RPCs cap eth_getLogs by block range: base-rpc.publicnode.com answers
  // "exceed maximum block range: 50000" above this. An endpoint that caps lower
  // is handled at runtime by re-reading the number out of its error.
  const DEFAULT_MAX_RANGE = 50000;
  const DEFAULT_GAP_MS = 150;

  function defaultSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function hexBlock(n) { return '0x' + Number(n).toString(16); }

  /** Decode one TaskPosted log. Returns null for a log that is not this shape. */
  function decodeTaskPosted(log) {
    if (!log || !Array.isArray(log.topics) || log.topics.length !== 3) return null;
    const words = (log.data || '0x').slice(2).match(/.{64}/g);
    if (!words || words.length < 4) return null;
    return {
      taskId: Number(BigInt(log.topics[1])),
      poster: '0x' + log.topics[2].slice(26),
      amount: BigInt('0x' + words[0]),
      deadline: Number(BigInt('0x' + words[1])),
      specHash: '0x' + words[2],
      feeBps: Number(BigInt('0x' + words[3])),
      blockNumber: Number(BigInt(log.blockNumber)),
      txHash: log.transactionHash,
    };
  }

  /** USDC has 6 decimals. At least two digits, never a misleading 0.00 for a dust amount. */
  function formatUsdc(raw, minDp, maxDp) {
    const dp = Math.min(Math.max(minDp === undefined ? 2 : minDp, 0), 6);
    const top = Math.max(dp, Math.min(maxDp === undefined ? 6 : maxDp, 6));
    const value = BigInt(raw);
    const whole = value / 1000000n;
    let frac = (value % 1000000n).toString().padStart(6, '0');
    let end = 6;
    while (end > dp && frac[end - 1] === '0') end -= 1;
    frac = frac.slice(0, end);
    return whole.toString() + (frac ? '.' + frac : '');
  }

  /** "exceed maximum block range: 50000" -> 50000 */
  function rangeCapFromError(message) {
    const m = /maximum block range:?\s*(\d+)/i.exec(String(message || ''));
    return m ? Number(m[1]) : 0;
  }

  /** An endpoint that simply does not serve eth_getLogs, as opposed to one that caps the range. */
  function isUnsupportedEndpointError(message) {
    const text = String(message || '');
    if (rangeCapFromError(text)) return false;
    return /not supported|does not support|unsupported|request limit reached|too many requests|429|rate limit|apikey|api key|forbidden|not available|unauthorized/i.test(text);
  }

  /**
   * Walk [fromBlock, toBlock] in windows, collecting TaskPosted logs.
   *
   * Stops early once every id in expectedIds has a log *and* no window failed:
   * with all of them in hand there is nothing further down to learn, and that is
   * what keeps a page load to a handful of requests instead of the whole history.
   *
   * Returns coverage as first-class data — the page prints it, and a task with no
   * log gets "unavailable" plus the reason, never an invented number.
   */
  async function scanTaskPosted(options) {
    const getLogs = options.getLogs;
    const address = options.address;
    const fromBlock = Number(options.fromBlock);
    const toBlock = Number(options.toBlock);
    const expectedIds = (options.expectedIds || []).map(Number);
    const pause = options.pause || defaultSleep;
    const gapMs = options.gapMs === undefined ? DEFAULT_GAP_MS : options.gapMs;
    const maxWindows = options.maxWindows || 2000;
    let range = options.maxRange || DEFAULT_MAX_RANGE;

    const byTaskId = Object.create(null);
    const failed = [];
    let scannedFrom = null;
    let scannedTo = null;
    let windowCount = 0;
    let adjustedRange = 0;
    let stopReason = 'scanned to head';

    while (fromBlock + windowCount * range <= toBlock) {
      const from = fromBlock + windowCount * range;
      const to = Math.min(from + range - 1, toBlock);
      let logs;
      try {
        logs = await getLogs({ address: address, topics: [TASK_POSTED_TOPIC0], fromBlock: from, toBlock: to });
      } catch (e) {
        const cap = rangeCapFromError(e && e.message);
        if (cap && cap < range) {
          // This endpoint caps tighter than assumed: re-plan with its number.
          range = cap;
          adjustedRange = cap;
          continue;
        }
        // An endpoint that cannot answer the very first window will not answer the
        // rest either: report it as unusable so the caller rotates instead of
        // grinding through the whole history against a dead endpoint.
        if (isUnsupportedEndpointError(e && e.message) || windowCount === 0) {
          const err = new Error(String((e && e.message) || e));
          err.endpointCannotServeLogs = isUnsupportedEndpointError(e && e.message);
          err.firstWindowRefused = windowCount === 0;
          throw err;
        }
        failed.push({ fromBlock: from, toBlock: to, reason: String((e && e.message) || e).slice(0, 200) });
        logs = [];
      }
      windowCount += 1;
      for (const log of logs) {
        const decoded = decodeTaskPosted(log);
        if (decoded) byTaskId[decoded.taskId] = decoded;
      }
      scannedFrom = scannedFrom === null ? from : scannedFrom;
      scannedTo = to;
      if (options.onWindow) {
        options.onWindow({ index: windowCount, fromBlock: from, toBlock: to, found: Object.keys(byTaskId).length, failed: failed.length });
      }

      const haveAll = expectedIds.length > 0 && expectedIds.every((id) => byTaskId[id]);
      if (haveAll && failed.length === 0) {
        stopReason = 'found TaskPosted for every task; stopped before scanning the rest of the history';
        break;
      }
      if (windowCount >= maxWindows) { stopReason = 'hit the window cap'; break; }
      if (to < toBlock) await pause(gapMs);
      if (to >= toBlock) break;
    }

    return {
      byTaskId: byTaskId,
      complete: failed.length === 0,
      expectedIds: expectedIds,
      missingIds: expectedIds.filter((id) => !byTaskId[id]),
      failed: failed,
      range: range,
      adjustedRange: adjustedRange,
      windowCount: windowCount,
      scannedFromBlock: scannedFrom,
      scannedToBlock: scannedTo,
      stopReason: stopReason,
    };
  }

  return {
    TASK_POSTED_SIGNATURE: TASK_POSTED_SIGNATURE,
    TASK_POSTED_TOPIC0: TASK_POSTED_TOPIC0,
    DEPLOY_BLOCK: DEPLOY_BLOCK,
    DEFAULT_MAX_RANGE: DEFAULT_MAX_RANGE,
    DEFAULT_GAP_MS: DEFAULT_GAP_MS,
    decodeTaskPosted: decodeTaskPosted,
    formatUsdc: formatUsdc,
    scanTaskPosted: scanTaskPosted,
    hexBlock: hexBlock,
  };
});
