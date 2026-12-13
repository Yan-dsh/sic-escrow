# Read-only SIC task board

A static page that lists SIC tasks straight from the escrow contract on Base
mainnet. No wallet, no keys, no backend, no build step.

**Contract:** `0x6a156bb17046cb941b79ac7691b242163f98a472` (SICEscrow v0.3)

## Run

```bash
npx serve . -l 3077     # any static server works; there is nothing to build
```

Open <http://127.0.0.1:3077>. Deploy by serving this folder from any static host
(GitHub Pages needs Pages enabled with the folder as its root).

## What it shows

Per task: id, status, **posted** amount (from the `TaskPosted` log) and the
**settleable** amount (`getTask().amount`, which is zeroed on settlement),
deadline in UTC plus relative, poster, worker, specHash, and a BaseScan link.
Open/assigned/submitted tasks carry a green left border; the filter chips narrow
by status.

## How it reads the chain

- `nextTaskId()` then `getTask(1..n-1)`, queued in one tick so ethers sends a
  single batched JSON-RPC request; an endpoint that rejects arrays falls back to
  one call per task with a 120 ms gap.
- Posted amounts come from `eth_getLogs` over `TaskPosted`. The contract was
  deployed at block `65,900,534` (bisected with `eth_getCode`); free RPCs cap the
  range at 50,000 blocks, so the scan walks windows and stops as soon as every
  known task id has a log.
- Endpoints are tried in order (`mainnet.base.org`, `base-rpc.publicnode.com`,
  `base.llamarpc.com`); the header shows which one answered and what was skipped.
  `?rpc=` overrides.
- Every failure is shown with its reason: an empty list would be indistinguishable
  from "no tasks".

## v0.3 vs v0.4 struct

The deployed `Task` has **11 fields and no `taskArbiter`**; that field is v0.4.
An ABI copied from `SICEscrowV04.sol` decodes the live struct to garbage.

## Check it

```bash
node test.js      # reads the live contract; prints nextTaskId, each task, then OK
```

Exits non-zero if the contract is unreachable or a task comes back in an
unexpected shape, so it is usable as a smoke test.

## Limits

Free RPCs rate-limit; the page says so and offers a retry. The batched path is
what every endpoint here supports, so the 120 ms fallback is exercised by unit
reasoning rather than by a real endpoint that rejects arrays. Evidence screenshots
from the review round were removed from the diff to keep the change reviewable;
they are reproducible by running `node test.js` and opening the page.
