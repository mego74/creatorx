import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import { fmtBps, fmtInt, fmtUsd, plural } from '@shared/format'
import type { OrderResult, OrderType, SecurityDetail, Side } from '@shared/types'
import { api, newKey, type OrderDraft } from '@/lib/api'
import { useQuote } from '@/lib/live'
import { useBook, usePlaceOrder, usePortfolio } from '@/lib/queries'
import { useSession } from '@/lib/session'
import { cn, useDebounced } from '@/lib/util'
import { Line, Stamp } from './ui'

const digits = (s: string) => s.replace(/[^\d]/g, '').slice(0, 7)
const money = (s: string) => {
  const cleaned = s.replace(/[^\d.]/g, '')
  const [a, ...rest] = cleaned.split('.')
  return rest.length ? `${a.slice(0, 6)}.${rest.join('').slice(0, 2)}` : a.slice(0, 6)
}

function Receipt({ result, onAgain }: { result: OrderResult; onAgain: () => void }) {
  const { order, fills } = result
  const filled = order.filledQuantity
  const notional = fills.reduce((a, f) => a + f.priceCents * f.quantity, 0)
  const fee = fills.reduce((a, f) => a + f.feeCents, 0)
  const buy = order.side === 'buy'
  const verdict =
    order.status === 'filled'
      ? { label: 'Filled', tone: 'up' as const }
      : order.status === 'partial'
        ? { label: 'Part filled · rest is working', tone: 'accent' as const }
        : order.status === 'open'
          ? { label: 'Working on the book', tone: 'accent' as const }
          : filled > 0
            ? { label: 'Part filled · rest cancelled', tone: 'ink' as const }
            : { label: 'Not filled', tone: 'down' as const }
  return (
    <div className="pop">
      <div className="flex items-center justify-between">
        <div className="kicker">Confirmation</div>
        <Stamp tone={verdict.tone} tilt={-2}>
          {verdict.label}
        </Stamp>
      </div>
      <div className="serif mt-3 text-[22px] leading-tight">
        {filled > 0 ? (
          <>
            {buy ? 'Bought' : 'Sold'} {fmtInt(filled)} {order.ticker}
          </>
        ) : order.status === 'open' ? (
          <>
            {buy ? 'Bid' : 'Offer'} for {fmtInt(order.quantity)} {order.ticker} is resting
          </>
        ) : (
          <>Nothing traded</>
        )}
      </div>
      <div className="mt-3 space-y-1.5">
        {filled > 0 && <Line label="Average price" value={fmtUsd(Math.round(notional / filled))} />}
        {filled > 0 && <Line label={`Fee`} value={fmtUsd(fee)} />}
        {filled > 0 && <Line label={buy ? 'Total paid' : 'You received'} value={fmtUsd(buy ? notional + fee : notional - fee)} strong />}
        {order.status !== 'filled' && order.type === 'limit' && (
          <Line label={`Resting at ${fmtUsd(order.limitPriceCents)}`} value={plural(order.quantity - filled, 'share')} />
        )}
        {order.status === 'cancelled' && order.quantity - filled > 0 && (
          <p className="pt-1 text-[12px] leading-snug text-ink-2">
            {plural(order.quantity - filled, 'share')} could not be filled near the market price and {order.quantity - filled === 1 ? 'was' : 'were'} cancelled. A limit order
            will wait for a counterparty instead.
          </p>
        )}
      </div>
      <button className="btn mt-4 w-full" onClick={onAgain}>
        New order
      </button>
    </div>
  )
}

export function OrderTicket({ sec, pickedPrice }: { sec: SecurityDetail; pickedPrice?: { cents: number; n: number } | null }) {
  const { user, session, openSignIn } = useSession()
  const quote = useQuote(sec.ticker, sec.priceCents)
  const { data: book } = useBook(sec.ticker)
  const { data: pf } = usePortfolio()
  const place = usePlaceOrder()

  const [side, setSide] = useState<Side>('buy')
  const [type, setType] = useState<OrderType>('market')
  const [qty, setQty] = useState('10')
  const [limit, setLimit] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [receipt, setReceipt] = useState<OrderResult | null>(null)
  const attempt = useRef<{ signature: string; key: string } | null>(null)

  const buy = side === 'buy'
  const bestAsk = book?.asks[0]?.priceCents ?? null
  const bestBid = book?.bids[0]?.priceCents ?? null
  const touch = (buy ? bestAsk : bestBid) ?? quote.price
  const quantity = Number(qty) || 0
  const limitCents = Math.round((Number(limit) || 0) * 100)
  const free = sec.position ? sec.position.quantity - sec.position.reserved : 0
  const buyingPower = pf?.buyingPowerCents ?? 0
  const feeBps = session.fees.takerBps

  // Clicking a price in the book loads it into a limit order.
  useEffect(() => {
    if (!pickedPrice) return
    setType('limit')
    setLimit((pickedPrice.cents / 100).toFixed(2))
    setReceipt(null)
  }, [pickedPrice])

  const chooseType = (t: OrderType) => {
    setType(t)
    if (t === 'limit' && !limit) setLimit((touch / 100).toFixed(2))
  }

  const draft = useMemo<OrderDraft | null>(() => {
    if (quantity < 1) return null
    if (type === 'limit' && limitCents < 1) return null
    return { ticker: sec.ticker, side, type, quantity, limitPriceCents: type === 'limit' ? limitCents : undefined }
  }, [sec.ticker, side, type, quantity, limitCents])
  const settled = useDebounced(draft, 220)

  const preview = useQuery({
    queryKey: ['preview', settled],
    queryFn: () => api.previewOrder(settled!),
    enabled: user !== null && settled !== null,
    staleTime: 800,
    refetchInterval: 2500,
    placeholderData: (prev) => prev,
    retry: false,
  })
  const p = draft && settled && JSON.stringify(draft) === JSON.stringify(settled) ? preview.data : undefined

  const estNotional = p ? p.notionalCents : quantity * (type === 'limit' && limitCents ? limitCents : touch)
  const estFee = p ? p.feeCents : Math.round((estNotional * feeBps) / 10_000)
  const estTotal = p ? p.totalCents : buy ? estNotional + estFee : estNotional - estFee
  const nextPayout = sec.valuation?.projectedPerShare[0] ?? null

  const problem = !user
    ? null
    : quantity < 1
      ? 'Enter how many shares.'
      : type === 'limit' && limitCents < 1
        ? 'Enter a limit price.'
        : buy && estTotal > buyingPower
          ? `That is more than your ${fmtUsd(buyingPower)} of buying power.`
          : buy && p && p.holdCents > buyingPower
            ? type === 'market'
              ? `A market order sets aside up to ${fmtUsd(p.holdCents)} while it fills (${fmtBps(session.fees.collarBps, { decimals: 0 })} above the best offer). You have ${fmtUsd(buyingPower)}: go a little smaller, or use a limit order.`
              : `This order sets aside ${fmtUsd(p.holdCents)}; you have ${fmtUsd(buyingPower)} of buying power.`
          : !buy && quantity > free
            ? free === 0
              ? `You have no ${sec.ticker} free to sell.`
              : `You have ${plural(free, 'share')} free to sell.`
            : type === 'market' && p && p.fillable === 0
              ? `Nobody is ${buy ? 'selling' : 'buying'} right now. Use a limit order.`
              : null

  const submit = () => {
    if (!user) return openSignIn(`Paper money to trade ${sec.ticker}`)
    if (!draft || problem) return
    setError(null)
    // One key per distinct order: retrying the same order after a dropped connection can never place it twice.
    const signature = JSON.stringify(draft)
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: newKey() }
    place.mutate(
      { draft, key: attempt.current.key },
      {
        onSuccess: (result) => {
          attempt.current = null
          setReceipt(result)
        },
        onError: (err) => setError(err instanceof Error ? err.message : 'The order was not placed.'),
      },
    )
  }

  // A market buy reserves cash at its price collar, so size against that, not the touch.
  const reservePrice = buy && type === 'market' ? touch * (1 + session.fees.collarBps / 10_000) : type === 'limit' && limitCents > 0 ? limitCents : touch
  const setDollars = (cents: number) => setQty(String(Math.max(1, Math.floor(cents / (Math.ceil(reservePrice) * (1 + feeBps / 10_000) + 0.01)))))

  if (sec.status !== 'trading') {
    return (
      <div className="card-ink p-5">
        <div className="kicker">Trading closed</div>
        <p className="serif mt-2 text-[18px] leading-snug">This contract has matured. It has made its final payout and no longer trades.</p>
      </div>
    )
  }

  return (
    <div className="ticket-wrap">
      <div className="ticket">
        {receipt ? (
          <Receipt result={receipt} onAgain={() => setReceipt(null)} />
        ) : (
          <>
            <div className="flex items-center justify-between">
              <div className="kicker">Order ticket</div>
              <div className="num text-[12px] font-semibold tracking-wide">{sec.ticker}</div>
            </div>

            <div className="mt-3 grid grid-cols-2 overflow-hidden rounded-[3px] border-[1.5px] border-ink">
              {(['buy', 'sell'] as const).map((s) => (
                <button
                  key={s}
                  aria-pressed={side === s}
                  onClick={() => setSide(s)}
                  className={cn(
                    'h-10 text-[13.5px] font-semibold capitalize transition-colors',
                    s === 'sell' && 'border-l-[1.5px] border-ink',
                    side === s ? (s === 'buy' ? 'bg-up text-[color:var(--on-signal)]' : 'bg-down text-[color:var(--on-signal)]') : 'text-ink-2 hover:bg-paper-2',
                  )}
                >
                  {s}
                </button>
              ))}
            </div>

            <div className="mt-3 flex items-center justify-between">
              <div className="flex gap-1">
                {(['market', 'limit'] as const).map((t) => (
                  <button key={t} className="chip capitalize" aria-pressed={type === t} onClick={() => chooseType(t)}>
                    {t}
                  </button>
                ))}
              </div>
              <span className="num text-[11.5px] text-ink-3">
                {bestBid && bestAsk ? (
                  <>
                    {fmtUsd(bestBid)} <span className="text-ink-3">×</span> {fmtUsd(bestAsk)}
                  </>
                ) : (
                  fmtUsd(quote.price)
                )}
              </span>
            </div>

            <div className={cn('mt-3 grid gap-2.5', type === 'limit' ? 'grid-cols-2' : 'grid-cols-1')}>
              <label className="block">
                <span className="kicker">Shares</span>
                <input className="field num mt-1 text-[17px]" inputMode="numeric" value={qty} onChange={(e) => setQty(digits(e.target.value))} aria-label="Shares" />
              </label>
              {type === 'limit' && (
                <label className="block">
                  <span className="kicker">Limit price</span>
                  <div className="relative mt-1">
                    <span className="num pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-3">$</span>
                    <input className="field num pl-6 text-[17px]" inputMode="decimal" value={limit} onChange={(e) => setLimit(money(e.target.value))} aria-label="Limit price" />
                  </div>
                </label>
              )}
            </div>

            <div className="mt-2 flex flex-wrap gap-1">
              {buy
                ? [
                    ['$100', 10_000],
                    ['$500', 50_000],
                    ['$1,000', 100_000],
                  ].map(([label, cents]) => (
                    <button
                      key={label}
                      className="chip h-6 px-2 text-[11px]"
                      onClick={() => setQty(String(Math.max(1, Math.floor((cents as number) / (touch * (1 + feeBps / 10_000))))))}
                    >
                      {label}
                    </button>
                  ))
                : [
                    ['25%', 0.25],
                    ['50%', 0.5],
                    ['All', 1],
                  ].map(([label, f]) => (
                    <button key={label} className="chip h-6 px-2 text-[11px]" disabled={free === 0} onClick={() => setQty(String(Math.max(1, Math.floor(free * (f as number)))))}>
                      {label}
                    </button>
                  ))}
              {buy && user && (
                <button className="chip h-6 px-2 text-[11px]" onClick={() => setDollars(buyingPower)}>
                  Max
                </button>
              )}
            </div>

            <div className="tear" />

            <div className="space-y-1.5">
              {type === 'market' ? (
                <Line label={p?.avgPriceCents ? 'Estimated price' : buy ? 'Best offer' : 'Best bid'} value={fmtUsd(p?.avgPriceCents ?? touch)} />
              ) : (
                <Line
                  label={p && p.fillable > 0 ? `Fills now` : 'Waits on the book'}
                  value={p && p.fillable > 0 ? `${fmtInt(p.fillable)} @ ${fmtUsd(p.avgPriceCents ?? limitCents)}` : `${fmtInt(quantity)} @ ${fmtUsd(limitCents)}`}
                />
              )}
              <Line label={`Fee · ${fmtBps(feeBps, { decimals: 1 })}`} value={fmtUsd(estFee)} />
              <Line label={buy ? (type === 'limit' ? 'Most it can cost' : 'Estimated total') : 'Estimated proceeds'} value={fmtUsd(Math.max(0, estTotal))} strong />
              {buy && nextPayout !== null && quantity > 0 && (
                <Line label="Est. monthly payout" value={<span className="text-up">{fmtUsd(nextPayout * quantity, { decimals: 2 })}</span>} />
              )}
            </div>

            {type === 'market' && p && p.unfilled > 0 && p.fillable > 0 && (
              <p className="mt-2.5 rounded-sm bg-paper-2 px-2.5 py-2 text-[11.5px] leading-snug text-ink-2">
                Only {plural(p.fillable, 'share')} {p.fillable === 1 ? 'is' : 'are'} on offer within {fmtBps(session.fees.collarBps, { decimals: 0 })} of the best price. The
                other {fmtInt(p.unfilled)} will be cancelled — use a limit order to wait for them.
              </p>
            )}
            {(error ?? problem) && <p className="mt-2.5 text-[12.5px] leading-snug text-down">{error ?? problem}</p>}

            <button className={cn('btn btn-lg mt-3.5 w-full', buy ? 'btn-buy' : 'btn-sell')} disabled={place.isPending || (user !== null && (!draft || problem !== null))} onClick={submit}>
              {!user ? (session.demoMode ? 'Get play money to trade' : 'Sign in to trade') : place.isPending ? 'Sending…' : `${buy ? 'Buy' : 'Sell'} ${quantity > 0 ? fmtInt(quantity) : ''} ${sec.ticker}`}
            </button>
            <div className="mt-2.5 flex justify-between text-[11.5px] text-ink-3">
              <span>{user ? `Buying power ${fmtUsd(buyingPower)}` : session.realTime ? 'Paper money · real creators' : 'Play money · simulated market'}</span>
              {user && <span>{fmtInt(free)} sh. free</span>}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
