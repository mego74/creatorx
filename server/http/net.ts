/** Who is asking, and for which host: the two things a request says about itself that cannot be taken on trust. */

/**
 * The address to hold a client to account by.
 *
 * X-Forwarded-For is written by whoever sent the request, so by default it is
 * ignored and the socket's address is used. Behind `trustedProxies` reverse
 * proxies, each proxy appends the address it saw: the client is that many
 * entries from the end of the chain, and anything further left is the
 * client's own claim.
 */
export function clientIp(forwardedFor: string | undefined, socketAddress: string | undefined, trustedProxies: number): string {
  const socket = socketAddress || 'unknown'
  if (trustedProxies <= 0) return socket
  const chain = [
    ...(forwardedFor ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
    socket,
  ]
  // Fewer entries than proxies means the request did not come through all of them: use the nearest one we have.
  return chain[Math.max(0, chain.length - 1 - trustedProxies)]
}

/** True if `hostname` (no port) is one this server answers for. `null` allows any. */
export function hostAllowed(hostname: string, allowed: string[] | null): boolean {
  return allowed === null || allowed.includes(hostname.toLowerCase())
}
