import { fmtBps, fmtInt, fmtUsd } from '@shared/format'
import { hashString } from '@shared/prng'
import { periodLabel } from '@shared/time'
import type { CreatorCard } from '@shared/types'
import { SOURCE_LABEL, type Source } from '@shared/valuation'
import { cn } from '@/lib/util'
import { Seal } from './Seal'
import { Stamp } from './ui'

export interface CertificateTerms {
  ticker: string
  creator: CreatorCard
  revenueShareBps: number
  totalShares: number
  termMonths: number
  remainingMonths: number
  endPeriod: string | null
  eligibleSources: Source[]
  paidPerShareCents: number
}

/** What one share earns: its fraction of every eligible dollar, as a percentage. */
export function sharePercent(revenueShareBps: number, totalShares: number): string {
  const pct = revenueShareBps / 100 / totalShares
  return `${pct.toPrecision(3)}%`
}

/** Cents paid to one share for every $10,000 of eligible revenue. */
export function centsPerTenThousand(revenueShareBps: number, totalShares: number): number {
  return (100 * revenueShareBps) / totalShares
}

export function sourceList(sources: Source[]): string {
  if (sources.length === 4) return 'all revenue: ads, sponsorships, merchandise and memberships'
  const names = sources.map((s) => SOURCE_LABEL[s].toLowerCase())
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/**
 * The answer to "what is one share?", drawn as the thing itself: a share
 * certificate that spells out exactly what the holder is entitled to.
 */
export function Certificate({ terms, compact = false, className }: { terms: CertificateTerms; compact?: boolean; className?: string }) {
  const serial = String(hashString(`cert:${terms.ticker}`) % 1_000_000).padStart(6, '0')
  const per10k = centsPerTenThousand(terms.revenueShareBps, terms.totalShares)
  return (
    <div className={cn('cert', className)}>
      <div className={cn('cert-inner text-center', compact ? 'px-4 py-5' : 'px-5 py-7 md:px-10')}>
        <div className="kicker flex items-center justify-between">
          <span>No. {serial}</span>
          <span>Creator revenue share</span>
          <span className="num">{terms.ticker}</span>
        </div>

        <div className={cn('mx-auto', compact ? 'mt-3' : 'mt-5')}>
          <Seal ticker={terms.ticker} hue={terms.creator.hue} size={compact ? 96 : 132} spin className="mx-auto" />
        </div>

        <div className={cn('display', compact ? 'mt-3 text-[28px]' : 'mt-4 text-[38px] md:text-[46px]')}>{terms.creator.name}</div>
        <p className={cn('serif mx-auto mt-2 max-w-md text-ink-2 italic', compact ? 'text-[13.5px]' : 'text-[15.5px]')}>
          This certifies that the holder of one share is entitled to
        </p>
        <div className={cn('figure', compact ? 'mt-1.5 text-[34px]' : 'mt-2 text-[52px] md:text-[60px]')}>
          <span className="mark">{sharePercent(terms.revenueShareBps, terms.totalShares)}</span>
        </div>
        <p className={cn('serif mx-auto mt-2 max-w-md leading-snug text-ink-2', compact ? 'text-[13.5px]' : 'text-[15.5px]')}>
          of {sourceList(terms.eligibleSources)}, paid every month
          {terms.endPeriod ? (
            <>
              {' '}
              through <span className="text-ink not-italic">{periodLabel(terms.endPeriod)}</span>
            </>
          ) : (
            <> for {terms.termMonths} months</>
          )}
          .
        </p>

        {!compact && (
          <>
            <div className="mx-auto mt-6 grid max-w-lg grid-cols-2 gap-x-6 gap-y-3 border-y border-rule-2 py-4 text-left sm:grid-cols-4">
              <div>
                <div className="kicker">Revenue shared</div>
                <div className="num mt-0.5 text-[15px]">{fmtBps(terms.revenueShareBps, { decimals: terms.revenueShareBps % 100 ? 1 : 0 })}</div>
              </div>
              <div>
                <div className="kicker">Shares</div>
                <div className="num mt-0.5 text-[15px]">{fmtInt(terms.totalShares)}</div>
              </div>
              <div>
                <div className="kicker">Term</div>
                <div className="num mt-0.5 text-[15px]">
                  {terms.remainingMonths}/{terms.termMonths} mo
                </div>
              </div>
              <div>
                <div className="kicker">Paid so far</div>
                <div className="num mt-0.5 text-[15px]">{fmtUsd(terms.paidPerShareCents, { decimals: 2 })}</div>
              </div>
            </div>
            <p className="mx-auto mt-4 max-w-md text-[12.5px] leading-relaxed text-ink-2">
              In plain terms: for every <span className="num text-ink">$10,000</span> {terms.creator.name} earns from those sources, each share is paid{' '}
              <span className="num text-ink">{per10k >= 100 ? fmtUsd(per10k) : `${per10k.toFixed(2)}¢`}</span>. It is a claim on revenue, not ownership of the
              creator or their business, and it ends when the term does.
            </p>
          </>
        )}
        <div className={cn('flex justify-center', compact ? 'mt-3' : 'mt-5')}>
          <Stamp tone="down" tilt={-2}>
            Paper · not a security
          </Stamp>
        </div>
      </div>
    </div>
  )
}
