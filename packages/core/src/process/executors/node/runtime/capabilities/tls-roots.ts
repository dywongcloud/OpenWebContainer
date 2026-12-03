import { CapabilityHandler } from './types';
import { CA_ROOTS_PEM } from './ca-roots.generated';

/**
 * The root certificates a guest TLS client trusts when it is given no `ca` (see scripts/build-ca-roots.mjs). One call answers all of
 * them as PEM text: the guest parses them once per process and keeps them, so the cost is paid by the first TLS connection of a program
 * and not again.
 */
export const TLS_ROOTS_CAPABILITIES: Record<string, CapabilityHandler> = {
    'tls.roots': () => CA_ROOTS_PEM.join('\n'),
};
