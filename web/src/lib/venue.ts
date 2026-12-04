/**
 * Which market a page belongs to. The site has two, each a complete exchange
 * of its own, and the address says which one you are in:
 *
 *   /            the first page (it shows prices from the demo)
 *   /demo/…      the demo: play money, invented creators, a fast clock
 *   /real/…      the real market: your own account, checked creators, real time.
 *                Until it opens, only /real/ops answers (the staff sign-in);
 *                everything else under it leads to the waiting list.
 *
 * Moving between them is a full page load on purpose. Nothing is shared
 * between the two: not the sign-in, not the prices, not the cache.
 */
import type { VenueId } from '@shared/types'

const first = typeof window === 'undefined' ? '' : window.location.pathname.split('/')[1]

/** The market this page is in; null on the first page. */
export const VENUE: VenueId | null = first === 'demo' || first === 'real' ? first : null

/** Each market has its own API. The first page reads whichever one the site shows off. */
export const API_BASE = `/api/${VENUE ?? 'home'}`

/** Where the router is mounted, so that a link to /markets means this market's. */
export const BASENAME = VENUE ? `/${VENUE}` : '/'

export const VENUE_NAME: Record<VenueId, string> = { demo: 'Demo', real: 'Real market' }

/** An address inside a market, for a plain link that reloads the page into it. */
export const venueHref = (venue: VenueId, path = '/markets'): string => `/${venue}${path}`

/** The waiting-list form on the first page. */
export const WAITLIST_HREF = '/#waiting-list'
