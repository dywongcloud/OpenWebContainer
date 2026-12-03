# Pending validation

One line per changed file: `file | row | witness`. Literal outputs of every witness named below are
recorded in `docs/VALIDATION_WITNESSES.md`; `AGENTS.md` and `docs/workflows.md` carry the swarm record.
The witnesses are the checks in `packages/core/scripts/` and `packages/gateway/scripts/`; this ledger
names them, it is not itself a check. W3 is a Node-hosted container with no page at all, so it
witnesses `configureGateway()` reconnecting the same container. W10 is a bounded browser
no-reload witness for a gateway-ONLY restart: its page origin is a harness-only Vite config and
it does NOT cover restarting the published Vite plugin. W2's browser runs used a stale worker
bundle through two wrong workspace links; W9 is the corrected-bundle re-run to cite.

Witnesses: W1 `node scripts/check-uplink-gate.mjs` (14 suites, default and OWC_LIVE=1);
W2 real Chrome on :5173 (PG_OK, REDIS_OK, DENIED, TLS_OK, REST_OK, EXPOSE :3000, host-side 200, /info 421; pre-link-correction bundle);
W3 `check-container-bridge.mts` (container.expose + gateway restart with a new token in a Node-hosted container);
W4 `tsc --noEmit` for gateway, core, api, playground app and playground node;
W5 two-step `BUILD_TARGET=worker tsup` then `tsup`, `settleIO=1`, generated-file checks current;
W6 shadowed-openssl mutation (check-uplink-tls exits 1, gate exits 1);
W7 docs grep for streaming, "five measured", OWC_LIVE and phantom FETCH claims;
W8 byte-compare the 51 feature-commit blobs against this tree;
W9 corrected-bundle full real-Chrome re-run after both workspace links were repointed;
W10 gateway-only restart with distinct BEFORE_PONG/AFTER_PONG markers on the corrected bundle.

## Changed files

- `AGENTS.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
- `Readme.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
- `apps/playground/src/App.tsx` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `apps/playground/src/hooks/useContainer.ts` | owc-aaa-inbound-exposure | W1 gate + W2 real Chrome + W3 full-container bridge + W4 tsc + W5 dist
- `docs/README.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
- `docs/api.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
- `docs/architecture.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
- `docs/external-databases.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare + W1 gate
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
- `packages/core/scripts/check-uplink-gate.mjs` | owc-aaa-session-continuity | W1 gate + W3 full-container bridge (T3) + W4 tsc + W5 dist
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
- `docs/VALIDATION_WITNESSES.md` | owc-aaa-claims-closure | W1..W8 literal outputs

- `.claude/workflows/owc-aaa-recursive-swarm.js` | owc-aaa-claims-closure | W7 docs grep + W1 gate
- `.claude/workflows/owc-aaa-swarm-cell.js` | owc-aaa-claims-closure | W7 docs grep + W1 gate
- `docs/PENDING_VALIDATION.md` | owc-aaa-claims-closure | W7 docs grep + W8 published blob compare

## Out of reach (held, not rows)

- QuickJS ALS invariant, TLS 1.2, UDP, hosted public exposure, >=95% corpus gate,
  Fast Refresh `/_next/hmr`, hidden/throttled-tab timer modality and production `next build`
  with Tailwind pieces remain open; see `docs/known-limitations.md`.

- `ccn-*` and `csig-*` PRD rows are unrelated to this work and were left untouched.
