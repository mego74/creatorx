/**
 * The parts of gatekeeping that are pure arithmetic and wording, shared by the
 * server (which enforces them) and the browser (which shows them).
 */
import { fmtInt, fmtPct, fmtUsd } from './format'
import { periodLabel } from './time'
import type { StatementFigures, StatementFlag } from './types'
import type { Source } from './valuation'

/** What an applicant claimed up front, to hold their statements against. */
export interface PitchFigures {
  monthlyRevenueCents: number
  growthAnnualBps: number
  subscribers: number
}

const total = (m: StatementFigures): number => m.ads + m.sponsors + m.merch + m.memberships
const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

/**
 * Things in a set of monthly statements a reviewer should look into before
 * confirming them. Flags inform the decision; they do not make it.
 */
export function statementFlags(statements: StatementFigures[], pitch: PitchFigures): StatementFlag[] {
  const rows = [...statements].sort((a, b) => (a.period < b.period ? -1 : 1))
  const flags: StatementFlag[] = []
  if (rows.length === 0) return flags
  const recent = mean(rows.slice(-3).map(total))

  if (pitch.monthlyRevenueCents > 0 && recent < pitch.monthlyRevenueCents * 0.85) {
    flags.push({
      code: 'below_pitch',
      message: `The last three months average ${fmtUsd(recent, { decimals: 0 })} a month, ${fmtPct(1 - recent / pitch.monthlyRevenueCents, { decimals: 0 })} below the ${fmtUsd(pitch.monthlyRevenueCents, { decimals: 0 })} in the application.`,
    })
  }

  for (let i = 0; i < rows.length; i++) {
    const now = total(rows[i])
    if (now === 0) {
      flags.push({ code: 'gap', message: `No revenue at all is stated for ${periodLabel(rows[i].period)}.` })
      continue
    }
    const before = i > 0 ? total(rows[i - 1]) : 0
    if (before > 0 && now > before * 3) {
      flags.push({
        code: 'jump',
        message: `Revenue more than tripled from ${periodLabel(rows[i - 1].period)} to ${periodLabel(rows[i].period)} (${fmtUsd(before, { decimals: 0 })} to ${fmtUsd(now, { decimals: 0 })}).`,
      })
    }
  }

  const early = mean(rows.slice(0, 3).map(total))
  if (rows.length >= 6 && early > 0) {
    // Growth between the first and last quarter of the record, put on a yearly footing.
    const grown = Math.pow(recent / early, 12 / (rows.length - 3)) - 1
    const claimed = pitch.growthAnnualBps / 10_000
    if (claimed - grown > 0.3) {
      flags.push({
        code: 'growth_overstated',
        message: `The application expects ${fmtPct(claimed, { sign: true, decimals: 0 })} a year; these months grew at about ${fmtPct(grown, { sign: true, decimals: 0 })}.`,
      })
    }
  }

  if (pitch.subscribers > 0) {
    const perSubscriber = recent / pitch.subscribers // cents per subscriber per month
    if (perSubscriber > 300 || perSubscriber < 0.2) {
      flags.push({
        code: 'per_subscriber',
        message: `That is ${fmtUsd(perSubscriber, { decimals: perSubscriber < 100 ? 3 : 2 })} a month per subscriber, far from what channels usually earn.`,
      })
    }
  }
  return flags
}

// --------------------------------------------------------- the agreement ----

export interface AgreementTerms {
  creatorName: string
  handle: string
  ticker: string
  revenueShareBps: number
  termMonths: number
  eligibleSources: Source[]
  shares: number
  priceCents: number
  minShares: number
  placementFeeBps: number
}

const SOURCE_WORDS: Record<Source, string> = {
  ads: 'advertising',
  sponsors: 'sponsorships',
  merch: 'merchandise',
  memberships: 'memberships',
}

const listOf = (words: string[]): string =>
  words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`

const percent = (bps: number): string => `${Number((bps / 100).toFixed(2))}%`

/**
 * The revenue-share agreement for a set of terms. The same terms always give
 * the same words, so what a creator signed can be fingerprinted and checked.
 */
export function agreementText(t: AgreementTerms): string {
  const sources = listOf((['ads', 'sponsors', 'merch', 'memberships'] as Source[]).filter((s) => t.eligibleSources.includes(s)).map((s) => SOURCE_WORDS[s]))
  const handle = `@${t.handle.replace(/^@/, '')}`
  return [
    `REVENUE SHARE AGREEMENT · ${t.ticker}`,
    '',
    `Between ${t.creatorName} (${handle}), "the Creator", and CreatorX, "the Exchange", for the benefit of whoever holds ${t.ticker} shares, "the Investors".`,
    '',
    `1. What is shared. The Creator shares ${percent(t.revenueShareBps)} of revenue from ${sources} ("Eligible Revenue") earned in each calendar month of the Term.`,
    `2. Term. ${t.termMonths} months, beginning with the month in which the offering settles. After the last month the Investors are owed nothing further and all revenue is the Creator's again.`,
    `3. The offering. ${fmtInt(t.shares)} shares at ${fmtUsd(t.priceCents)} each, to raise up to ${fmtUsd(t.shares * t.priceCents, { decimals: 0 })}. If fewer than ${fmtInt(t.minShares)} shares are subscribed by the close, the offering is cancelled and every subscriber is refunded in full.`,
    `4. Fees. The Exchange keeps ${percent(t.placementFeeBps)} of the capital raised. Nothing else is deducted from what the Creator receives.`,
    '5. Statements. Within ten days of the end of each month the Creator states that month\'s revenue by source and gives the Exchange the means to confirm it, by access to the platform\'s own figures or by statements.',
    `6. Collection. The Creator authorises the Exchange to collect the Investors' share of each month's Eligible Revenue through the collection arrangement the Creator has set up, and to pay it to the Investors in proportion to their shares.`,
    '7. No fixed amount. Payments rise and fall with Eligible Revenue. In a month with no Eligible Revenue nothing is owed. This is not a loan and there is no principal to repay.',
    '8. Honesty. The Creator confirms that the channel is theirs, that every figure they give is true and complete, and that they will not move Eligible Revenue out of the sources named here to avoid sharing it.',
    `9. Not ownership. The Investors acquire no ownership of the Creator's channel, content, name or business, and no say in how it is run.`,
    `10. If things go wrong. If statements are late or false, or collection fails, the Exchange may suspend trading in ${t.ticker}, say so publicly, and recover what is owed to the Investors.`,
    '',
    'Template wording for a paper-money market. Have it reviewed by counsel before any use with real money.',
  ].join('\n')
}
