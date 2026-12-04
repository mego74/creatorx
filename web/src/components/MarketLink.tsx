import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { VENUE, venueHref } from '@/lib/venue'

/**
 * A link to a page inside a market. Within a market it is an ordinary route
 * change. On the first page, which belongs to neither, it loads the demo:
 * that is the market the first page shows.
 */
export function MarketLink({
  to,
  className,
  children,
  'aria-label': ariaLabel,
}: {
  to: string
  className?: string
  children: ReactNode
  'aria-label'?: string
}) {
  return VENUE ? (
    <Link to={to} className={className} aria-label={ariaLabel}>
      {children}
    </Link>
  ) : (
    <a href={venueHref('demo', to)} className={className} aria-label={ariaLabel}>
      {children}
    </a>
  )
}
