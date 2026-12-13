// node test.js — reads the live contract without a browser.
// Fails loudly if the contract is unreachable, its version drifted, a task does
// not decode to the 11-word v0.3 struct, or the posted amount cannot be
// recovered from the TaskPosted logs.
const https = require('https');
const nominal = require('./nominal.js');

const ADDR = '0x6a156bb17046cb941b79ac7691b242163f98a472';
const CHAIN_ID = 8453;
const STATUS = ['None', 'Open', 'Assigned', 'Submitted', 'Disputed', 'Accepted', 'Refunded', 'Resolved', 'Cancelled'];

// Same order as the page. mainnet.base.org refuses eth_getLogs on its free tier,
// so the log scan moves on to the next endpoint; that path runs on every test.
const RPCS = [
  'https://mainnet.base.org',
  'https://base-rpc.publicnode.com',
  'https://base.llamarpc.com',
];

function rpc(url, method, params, attempts) {
  const tries = attempts || 3;
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const target = new URL(url);
    const req = https.request({
      hostname: target.hostname,
      path: target.pathname,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'user-agent': 'sic-task-board/test' },
      timeout: 25000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(data); } catch (e) { reject(new Error('non-JSON from ' + method + ': ' + data.slice(0, 120))); return; }
        if (parsed.error) {
          const err = new Error(JSON.stringify(parsed.error));
          if (tries > 1 && !/maximum block range/i.test(err.message)) {
            setTimeout(() => rpc(url, method, params, tries - 1).then(resolve, reject), 500);
            return;
          }
          reject(err);
          return;
        }
        resolve(parsed.result);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout on ' + method + ' via ' + target.hostname)); });
    req.write(body);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Decode a single ABI string return value: word0 offset, word at that offset is
// the length, then the utf8 bytes.
function decodeString(hex) {
  const raw = hex.slice(2);
  const at = parseInt(raw.slice(0, 64), 16) * 2;
  const chars = parseInt(raw.slice(at, at + 64), 16) * 2;
  return Buffer.from(raw.slice(at + 64, at + 64 + chars), 'hex').toString('utf8');
}

const pad = (s, n) => String(s).padEnd(n);
const comma = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

(async () => {
  const started = Date.now();
  let url = RPCS[0];
  let head = 0;
  for (const candidate of RPCS) {
    try {
      const chainId = parseInt(await rpc(candidate, 'eth_chainId', []), 16);
      if (chainId !== CHAIN_ID) throw new Error('chainId ' + chainId);
      head = parseInt(await rpc(candidate, 'eth_blockNumber', []), 16);
      url = candidate;
      break;
    } catch (e) {
      console.log('endpoint   ' + new URL(candidate).host + ' unusable: ' + e.message.slice(0, 100));
    }
  }
  if (!head) throw new Error('no RPC endpoint answered');

  const code = await rpc(url, 'eth_getCode', [ADDR, 'latest']);
  if (!code || code === '0x') throw new Error('no code at ' + ADDR + ' on Base mainnet');

  const v = await rpc(url, 'eth_call', [{ to: ADDR, data: '0xffa1ad74' }, 'latest']);
  if (!v) throw new Error('VERSION() failed');
  const version = decodeString(v);
  if (!version.startsWith('SICEscrow-0.3')) throw new Error('unexpected version ' + version + ' (this decoder is pinned to v0.3)');

  const next = await rpc(url, 'eth_call', [{ to: ADDR, data: '0xfdc3d8d7' }, 'latest']);
  if (!next) throw new Error('nextTaskId failed');
  const n = parseInt(next, 16);

  console.log('version    =', version);
  console.log('nextTaskId =', n);
  console.log('head       =', comma(head), '(' + new URL(url).host + ')');
  console.log('deploy     =', comma(nominal.DEPLOY_BLOCK), '(first block with code, bisected; see nominal.js)');
  if (n < 2) throw new Error('expected tasks to exist');

  // The tasks themselves: getTask() is the live escrow state.
  const rows = [];
  for (let i = 1; i < n; i += 1) {
    const data = '0x1d65e77e' + i.toString(16).padStart(64, '0');
    const t = await rpc(url, 'eth_call', [{ to: ADDR, data }, 'latest']);
    if (!t || t.length < 2 + 64 * 11) throw new Error('task ' + i + ' returned an unexpected shape');
    const words = t.slice(2).match(/.{64}/g);
    if (words.length !== 11) throw new Error('task ' + i + ' decoded to ' + words.length + ' words, expected 11 (v0.3)');
    rows.push({
      id: i,
      poster: '0x' + words[0].slice(24),
      worker: '0x' + words[1].slice(24),
      settleable: BigInt('0x' + words[2]),
      deadline: Number(BigInt('0x' + words[3])),
      status: parseInt(words[7], 16),
    });
  }

  // Posted amounts come from TaskPosted only.
  const expectedIds = rows.map((r) => r.id);
  let scan = null;
  let logEndpoint = null;
  const skipped = [];
  for (const candidate of RPCS) {
    try {
      scan = await nominal.scanTaskPosted({
        getLogs: ({ address, topics, fromBlock, toBlock }) => rpc(candidate, 'eth_getLogs', [{
          address, topics, fromBlock: nominal.hexBlock(fromBlock), toBlock: nominal.hexBlock(toBlock),
        }]),
        address: ADDR,
        fromBlock: nominal.DEPLOY_BLOCK,
        toBlock: head,
        expectedIds,
        gapMs: 150,
        pause: sleep,
      });
      logEndpoint = new URL(candidate).host;
      break;
    } catch (e) {
      if (e.endpointCannotServeLogs || e.firstWindowRefused) { skipped.push(new URL(candidate).host + ': ' + e.message.slice(0, 90)); continue; }
      throw e;
    }
  }
  if (!scan) throw new Error('no endpoint could serve eth_getLogs (' + skipped.join('; ') + ')');

  const scanned = scan.scannedFromBlock === null
    ? 'nothing scanned'
    : comma(scan.scannedFromBlock) + ' -> ' + comma(scan.scannedToBlock);
  const cap = scan.adjustedRange ? ' (endpoint capped it at ' + comma(scan.adjustedRange) + ')' : '';
  console.log('log source =', logEndpoint, '| window', comma(scan.range), 'blocks' + cap);
  if (skipped.length) console.log('skipped    =', skipped.join('; '));
  console.log('scanned    =', scanned, '| ' + scan.windowCount + ' windows, ' + scan.failed.length + ' failed, ' + ((Date.now() - started) / 1000).toFixed(1) + 's total');
  console.log('stopped    =', scan.stopReason);
  if (scan.scannedToBlock !== null && scan.scannedToBlock < head) {
    console.log('unscanned  =', comma(scan.scannedToBlock + 1) + ' -> ' + comma(head) + ' (' + comma(head - scan.scannedToBlock) + ' blocks, nothing left to find in them)');
  }
  if (scan.failed.length) scan.failed.forEach((f) => console.log('FAILED WIN =', f.fromBlock + '->' + f.toBlock, f.reason.slice(0, 120)));

  let missing = 0;
  for (const row of rows) {
    const posted = scan.byTaskId[row.id];
    const label = pad('task ' + row.id + ' (' + (STATUS[row.status] || 'Unknown') + ')', 20);
    if (!posted) {
      missing += 1;
      const why = scan.failed.length
        ? scan.failed.length + ' window(s) failed inside ' + scanned + ': ' + scan.failed[0].reason.slice(0, 80)
        : 'no TaskPosted log in ' + scanned;
      console.log(label, 'nominal = ' + pad('unavailable', 12), '| settleable now = ' + pad(nominal.formatUsdc(row.settleable) + ' USDC', 12), '(' + why + ')');
      continue;
    }
    const mismatch = posted.poster.toLowerCase() !== row.poster.toLowerCase() || posted.deadline !== row.deadline;
    console.log(label,
      'nominal = ' + pad(nominal.formatUsdc(posted.amount) + ' USDC', 12),
      '| settleable now = ' + pad(nominal.formatUsdc(row.settleable) + ' USDC', 12),
      '| log block ' + comma(posted.blockNumber),
      '| tx ' + posted.txHash.slice(0, 10) + '…' + posted.txHash.slice(-4),
      mismatch ? '| MISMATCH vs getTask (poster/deadline differ)' : '');
  }

  if (missing) throw new Error(missing + ' task(s) without a recoverable posted amount');
  if (!scan.complete) throw new Error('log scan incomplete: ' + scan.failed.length + ' window(s) failed');
  console.log('OK');
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
