/**
 * Proxy hops whose `X-Forwarded-For` Fastify accepts when resolving `request.ip`.
 *
 * Only loopback and private ranges are trusted: the reverse proxy (host nginx via
 * the Docker bridge, or the k8s ingress) always connects from one of them, while
 * clients and Cloudflare come from public addresses. `trustProxy: true` would trust
 * every hop, making `request.ip` the left-most, client-supplied XFF entry — a fresh
 * throttler bucket per forged header.
 *
 * `loopback` = 127.0.0.0/8, ::1; `uniquelocal` = 10/8, 172.16/12, 192.168/16, fc00::/7.
 */
export const TRUST_PROXY = 'loopback,uniquelocal';
