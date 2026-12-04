# Pending validation

One line per changed file: `file | row | witness`. Literal outputs of every witness named below are
recorded in `docs/VALIDATION_WITNESSES.md`; `AGENTS.md` and `docs/workflows.md` carry the swarm record.
The witnesses are the checks in `packages/core/scripts/` and `packages/gateway/scripts/`; this ledger
names them, it is not itself a check. W3 is a Node-hosted container with no page at all, so it
witnesses `configureGateway()` reconnecting the same container. W10 is a bounded browser
no-reload witness for a gateway-ONLY restart: its page origin is a harness-only Vite config and
it does NOT cover restarting the published Vite plugin. W2's browser runs used a stale worker
bundle through two wrong workspace links; W9 is the corrected-bundle re-run to cite.

Witnesses: W1 `node scripts/check-uplink-gate.mjs` (22 suites, default offline; one `OWC_LIVE=1` run was green on this host but its stdout is NOT quoted in this ledger);
W2 real Chrome on :5173 (PG_OK, REDIS_OK, DENIED, TLS_OK, REST_OK, EXPOSE :3000, host-side 200, /info 421; pre-link-correction bundle);
W3 `check-container-bridge.mts` (container.expose + gateway restart with a new token in a Node-hosted container);
W4 `tsc --noEmit` for gateway, core, api, playground app and playground node;
W5 two-step `BUILD_TARGET=worker tsup` then `tsup`, `settleIO=1`, generated-file checks current;
W6 shadowed-openssl mutation (check-uplink-tls exits 1, gate exits 1);
W7 historical docs grep for the RESERVED-streaming, "five measured", OWC_LIVE and phantom-FETCH claims of the published tree (superseded by W13's implemented path);
W8 byte-compare the 51 feature-commit blobs against this tree;
W9 corrected-bundle full real-Chrome re-run after both workspace links were repointed;
W10 gateway-only restart with distinct BEFORE_PONG/AFTER_PONG markers on the corrected bundle;
W11 `check-tls-throughput.mts` (15 checks: binary AEAD parity, size/AAD/prototype-key bounds, within-run boundary ratio, 4 MiB bulk hash; 19 with the optional two-tree A/B) and `check-tls-bridge-bound.mts` (bridge bound before the host copy) and `check-tls-fallback.mts` (mixed-bridge fallback);
W12 real Chrome on :5173 (small TLS handshake, 64 KiB/256 KiB/1 MiB round trips on both trees, rebuilt-bundle markers);
W13 streaming FETCH/FETCH_HEAD offline: `check-gateway-fetch-stream.mts` (37), `check-uplink-fetch.mts` (21), `check-http-wire-route.mts` (15), W1's 22-suite gate and the recursive swarm `wf_fd0f8ac9-541` (read-only research);
W14 `check-redis-driver.mts` (13, real ioredis in a Node-hosted guest against an in-process RESP fixture; needs `OWC_DB_PACKAGES`, NOT in the gate);
W15 `check-virtual-nic.mts` (29), `examples/virtual-nic/live-nic.mts` (6), `check-cluster-namespace.mts` (15) and the bounded Rust/WASM measurement (no Rust code added).

## Changed files

- `AGENTS.md` | owc-aaa-claims-closure, owc-tls-throughput | W1 gate + W4 tsc + W7 docs grep + W8 blob compare + W11/W12 + full audit (29942 bytes at c2f08a46; this tree's AGENTS.md is 29958 bytes)
- `Readme.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
- `apps/playground/src/App.tsx` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `apps/playground/src/hooks/useContainer.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `docs/README.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
- `docs/api.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
- `docs/architecture.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
- `docs/external-databases.md` | owc-aaa-claims-closure, owc-tls-throughput | W1 gate + W7 docs grep + W8 blob compare + W11/W12 ratios
- `docs/known-limitations.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
- `docs/reference/isolation-boundaries.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
- `docs/workflows.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
- `packages/api/src/container/container.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/api/src/container/types.ts` | owc-aaa-http-rest | W1 gate + W2 real Chrome (REST_OK/BROWSER_ROUTE_FAIL) + W4 tsc + W5 dist
- `packages/api/src/gateway.ts` | owc-aaa-http-rest | W1 gate + W2 real Chrome (REST_OK/BROWSER_ROUTE_FAIL) + W4 tsc + W5 dist
- `packages/api/src/worker/types.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/core/package.json` | owc-aaa-session-continuity | W1 gate + W3 full-container bridge (T3) + W4 tsc + W5 dist
- `packages/core/scripts/build-ca-roots.mjs` | owc-aaa-session-continuity | W1 gate + W3 full-container bridge (T3) + W4 tsc + W5 dist
- `packages/core/scripts/check-container-bridge.mts` | owc-aaa-session-continuity | W1 gate + W3 full-container bridge (T3) + W4 tsc + W5 dist
- `packages/core/scripts/check-uplink-fixes.mts` | owc-aaa-session-continuity | W1 gate + W3 full-container bridge (T3) + W4 tsc + W5 dist
- `packages/core/scripts/check-uplink-gate.mjs` | owc-aaa-session-continuity, owc-tls-throughput | W1 gate (17 suites, 0 failed, 0 held) + W3 T3 + W4 tsc + W5 dist
- `packages/core/scripts/check-uplink-inbound.mts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/core/scripts/check-uplink-tls.mts` | owc-aaa-session-continuity | W1 gate + W3 full-container bridge (T3) + W4 tsc + W5 dist
- `packages/core/src/container.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/core/src/network/uplink/client.ts` | owc-aaa-session-continuity | W1 gate + W3 full-container bridge (T3) + W4 tsc + W5 dist
- `packages/core/src/network/uplink/protocol.ts` | owc-aaa-session-continuity | W1 gate + W3 full-container bridge (T3) + W4 tsc + W5 dist
- `packages/core/src/network/uplink/types.ts` | owc-aaa-session-continuity | W1 gate + W3 full-container bridge (T3) + W4 tsc + W5 dist
- `packages/core/src/network/virtual/host-http.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/core/src/network/virtual/hub.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/core/src/process/executors/node/runtime/capabilities/http.ts` | owc-aaa-http-rest | W1 gate + W2 real Chrome (REST_OK/BROWSER_ROUTE_FAIL) + W4 tsc + W5 dist
- `packages/core/src/process/executors/node/runtime/services.ts` | owc-aaa-http-rest | W1 gate + W2 real Chrome (REST_OK/BROWSER_ROUTE_FAIL) + W4 tsc + W5 dist
- `packages/core/src/worker-code.d.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/core/src/worker-entry.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/gateway/README.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
- `packages/gateway/package.json` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/gateway/scripts/check-gateway-fetch.mts` | owc-aaa-http-rest | W1 gate + W2 real Chrome (REST_OK/BROWSER_ROUTE_FAIL) + W4 tsc + W5 dist
- `packages/gateway/scripts/check-gateway-fixes.mts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/gateway/scripts/check-inbound.mts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/gateway/src/cli.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/gateway/src/config.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/gateway/src/fetch.ts` | owc-aaa-http-rest | W1 gate + W2 real Chrome (REST_OK/BROWSER_ROUTE_FAIL) + W4 tsc + W5 dist
- `packages/gateway/src/inbound.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/gateway/src/index.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/gateway/src/policy.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/gateway/src/protocol.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/gateway/src/server.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `packages/gateway/src/vite.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist

- `packages/gateway/scripts/check-gateway-fetch-bounds.mts` | owc-aaa-http-rest | W1 gate + W4 tsc
- `docs/VALIDATION_WITNESSES.md` | owc-aaa-claims-closure, owc-tls-throughput | W1..W12 literal outputs

- `.claude/workflows/owc-aaa-recursive-swarm.js` | owc-aaa-claims-closure | W7 docs grep + W1 gate
- `.claude/workflows/owc-aaa-swarm-cell.js` | owc-aaa-claims-closure | W7 docs grep + W1 gate
- `docs/PENDING_VALIDATION.md` | owc-aaa-claims-closure, owc-tls-throughput | W7 docs grep + W8 blob compare + W11/W12 ledger

- `packages/core/src/process/executors/node/runtime/capabilities/types.ts` | owc-tls-throughput | W1 gate + W4 tsc + W11 parity
- `packages/core/src/process/executors/node/runtime/capabilities/tls-crypto.ts` | owc-tls-throughput | W1 gate + W4 tsc + W11 parity / error paths
- `packages/core/src/process/executors/node/runtime/capabilities/index.ts` | owc-tls-throughput | W1 gate + W4 tsc + W11 registry isolation
- `packages/core/src/process/executors/node/runtime/capabilities/dispatch.ts` | owc-tls-throughput | W1 gate + W4 tsc + W11 unknown-op refusal
- `packages/core/src/process/executors/node/runtime/host-bridge.ts` | owc-tls-throughput | W1 gate + W4 tsc + W5 dist + W11 binary answer
- `packages/core/src/process/executors/node/process.ts` | owc-tls-throughput | W1 gate + W4 tsc + W5 dist + W11 binary answer
- `packages/core/src/process/executors/node/runtime/guest/spine.ts` | owc-tls-throughput | W1 gate + W4 tsc + W5 dist + W11 guest helper
- `packages/core/src/process/executors/node/runtime/guest/modules/tls-engine.ts` | owc-tls-throughput | W1 gate + W4 tsc + W5 dist + W11 A/B + check-uplink-tls 6 MiB hash
- `packages/core/src/process/executors/node/runtime/guest/modules/tls.ts` | owc-tls-throughput | W1 gate + W4 tsc + W5 dist + W11 A/B
- `packages/core/scripts/check-tls-throughput.mts` | owc-tls-throughput | W1 gate (15 checks) + W11 A/B control
- `packages/core/scripts/check-tls-bridge-bound.mts` | owc-tls-throughput | W1 gate + W11 bridge bound
- `packages/core/scripts/check-tls-fallback.mts` | owc-tls-throughput | W1 gate + W11 mixed-bridge fallback

## Streaming FETCH, virtual NIC, cluster and driver witnesses (owc-aaa-streaming-nic)

- `AGENTS.md` | owc-aaa-streaming-nic | W1 gate + W4 tsc + W13/W15 + full audit (< 30000 bytes)
- `docs/PENDING_VALIDATION.md` | owc-aaa-streaming-nic | W1 gate + W7 historical docs grep + W13/W14/W15
- `docs/VALIDATION_WITNESSES.md` | owc-aaa-streaming-nic | W1 gate + W13/W14/W15 literal lines
- `docs/external-databases.md` | owc-aaa-streaming-nic | W1 gate + W7 + W13/W14/W15
- `docs/known-limitations.md` | owc-aaa-streaming-nic | W1 gate + W7 + W13
- `docs/architecture.md` | owc-aaa-streaming-nic | W7 + W13 (transport paragraph)
- `docs/workflows.md` | owc-aaa-streaming-nic | W13 swarm run record (read-only research, no endorsement claim)
- `packages/gateway/README.md` | owc-aaa-streaming-nic | W1 gate + W7 + W13
- `packages/gateway/src/protocol.ts` | owc-aaa-streaming-nic | W1 generated-copy check + W13 decoders/caps
- `packages/gateway/src/fetch-stream.ts` | owc-aaa-streaming-nic | W13 (37 checks: both directions, CREDIT, guards, teardown)
- `packages/gateway/src/server.ts` | owc-aaa-streaming-nic | W1 gate + W13 WELCOME/dispatch/limits
- `packages/gateway/src/fetch.ts` | owc-aaa-streaming-nic | W1 gate + W13 stale RESERVED header comment removed
- `packages/gateway/scripts/check-gateway-fetch-stream.mts` | owc-aaa-streaming-nic | W13 (37 checks)
- `packages/gateway/scripts/check-gateway-fixes.mts` | owc-aaa-streaming-nic | W1 gate (phantom-frame regressions updated to the implemented path)
- `packages/core/src/network/uplink/protocol.ts` | owc-aaa-streaming-nic | W1 generated-copy check
- `packages/core/src/network/uplink/client.ts` | owc-aaa-streaming-nic | W1 gate + W13 (21 checks)
- `packages/core/src/network/uplink/types.ts` | owc-aaa-streaming-nic | W4 tsc + W13 (optional fetch keeps typed legacy uplinks valid)
- `packages/core/src/index.ts` | owc-aaa-streaming-nic | W4 tsc + W13 (streaming types exported)
- `packages/core/src/process/executors/node/runtime/capabilities/http.ts` | owc-aaa-streaming-nic | W13 (15 checks: wire arm + unchanged buffered fallback)
- `packages/core/scripts/check-uplink-fetch.mts` | owc-aaa-streaming-nic | W13 (21 checks)
- `packages/core/scripts/check-http-wire-route.mts` | owc-aaa-streaming-nic | W13 (15 checks)
- `packages/core/scripts/check-uplink-gate.mjs` | owc-aaa-streaming-nic | W1 (22 suites, 0 failed, 0 held)
- `packages/core/src/network/virtual/nic.ts` | owc-aaa-streaming-nic | W15 (29 checks)
- `packages/core/src/network/virtual/hub.ts` | owc-aaa-streaming-nic | W1 gate + W15 attachNic
- `packages/core/src/network/manager.ts` | owc-aaa-streaming-nic | W1 gate + W15 passthrough
- `packages/core/scripts/check-virtual-nic.mts` | owc-aaa-streaming-nic | W15 (29 checks)
- `examples/virtual-nic/README.md` | owc-aaa-streaming-nic | W15 (live example steps, no real-Chrome claim)
- `examples/virtual-nic/live-nic.mts` | owc-aaa-streaming-nic | W15 (6 checks, host-side request to the minted hostname)
- `packages/core/src/process/executors/node/runtime/guest/modules/child.ts` | owc-aaa-streaming-nic | W15 cluster Worker casing
- `packages/core/scripts/check-cluster-namespace.mts` | owc-aaa-streaming-nic | W15 (15 checks)
- `packages/core/scripts/check-redis-driver.mts` | owc-aaa-streaming-nic | W14 (13 checks, HELD when the offline package tree is absent)

## Out of reach (held, not rows)

- QuickJS ALS invariant, TLS 1.2, UDP, hosted public exposure, >=95% corpus gate,
  Fast Refresh `/_next/hmr`, hidden/throttled-tab timer modality and production `next build`
  with Tailwind pieces remain open; see `docs/known-limitations.md`.

- `ccn-*` and `csig-*` PRD rows are unrelated to this work and were left untouched.
