import { BytesCapabilityHandler, CapabilityHandler } from './types';
import { MISC_CAPABILITIES } from './misc';
import { ZLIB_CAPABILITIES } from './zlib';
import { CHILD_CAPABILITIES } from './child';
import { DNS_CAPABILITIES } from './dns';
import { NET_CAPABILITIES } from './net';
import { HTTP_CAPABILITIES } from './http';
import { CRYPTO_CAPABILITIES } from './crypto';
import { TLS_CRYPTO_CAPABILITIES, TLS_AEAD_BYTES_CAPABILITIES } from './tls-crypto';
import { TLS_ROOTS_CAPABILITIES } from './tls-roots';
import { QUIC_CRYPTO_CAPABILITIES } from './quic-crypto';
import { INTL_CAPABILITIES } from './intl';
import { SHARED_CAPABILITIES } from './shared';
import { VM_CAPABILITIES } from './vm';
import { MLKEM_CAPABILITIES } from './mlkem';
import { X509_CAPABILITIES } from './x509';

/** Every host operation a guest may call, by name. Each area file owns its own operations. */
export const CAPABILITIES: Record<string, CapabilityHandler> = {
    ...MISC_CAPABILITIES,
    ...ZLIB_CAPABILITIES,
    ...CHILD_CAPABILITIES,
    ...DNS_CAPABILITIES,
    ...NET_CAPABILITIES,
    ...HTTP_CAPABILITIES,
    ...CRYPTO_CAPABILITIES,
    ...TLS_CRYPTO_CAPABILITIES,
    ...TLS_ROOTS_CAPABILITIES,
    ...QUIC_CRYPTO_CAPABILITIES,
    ...INTL_CAPABILITIES,
    ...SHARED_CAPABILITIES,
    ...VM_CAPABILITIES,
    ...MLKEM_CAPABILITIES,
    ...X509_CAPABILITIES
};

/**
 * Capabilities reached through the binary answer channel. Kept separate from CAPABILITIES so an
 * ordinary JSON capability can never be asked for an ArrayBuffer and a bytes capability can never
 * be reached through the JSON channel. Only a capability listed here answers with raw bytes.
 */
export const BYTES_OUT_CAPABILITIES: Record<string, BytesCapabilityHandler> = {
    ...TLS_AEAD_BYTES_CAPABILITIES
};
