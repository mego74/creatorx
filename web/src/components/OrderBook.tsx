import { fmtBps, fmtInt, fmtUsd } from '@shared/format'
import type { BookLevel, OrderView } from '@shared/types'
import { useBook, useCancelOrder, useOrders } from '@/lib/queries'
import { useToast } from '@/lib/toast'
import { cn } from '@/lib/util'
import { Skeleton } from './ui'

function Level({ level, side, max, onPick }: { level: BookLevel; side: 'bid' | 'ask'; max: number; onPick?: (cents: number) => void }) {
  return (
    <button
      className="group relative grid w-full grid-cols-[1fr_1fr] items-center px-2 py-[5px] text-left text-[12.5px] hover:bg-paper-2"
      onClick={() => onPick?.(level.priceCents)}
      title="Use this price"
    >
      <span
        className={cn('absolute inset-y-0.5 right-0 rounded-l-sm', side === 'bid' ? 'bg-up-soft' : 'bg-down-soft')}
        style={{ width: `${Math.max(3, (level.shares / max) * 100)}%` }}
      />
      <span className={cn('num relative font-medium', side === 'bid' ? 'text-up' : 'text-down')}>{fmtUsd(level.priceCents)}</span>
      <span className="num relative text-right">{fmtInt(level.shares)}</span>
    </button>
  )
}

/** The order book as a ladder: offers above, bids below, the spread between. Click a price to use it. */
export function OrderBook({ ticker, onPick }: { ticker: string; onPick?: (cents: number) => void }) {
  const { data } = useBook(ticker)
  if (!data) return <Skeleton className="h-64" />
  const asks = data.asks.slice(0, 6).reverse()
  const bids = data.bids.slice(0, 6)
  const max = Math.max(1, ...asks.map((l) => l.shares), ...bids.map((l) => l.shares))
  const bestAsk = data.asks[0]?.priceCents
  const bestBid = data.bids[0]?.priceCents
  const spread = bestAsk && bestBid ? bestAsk - bestBid : null

  return (
    <div>
      <div className="kicker flex justify-between border-b-[1.5px] border-ink px-2 pb-1.5">
        <span>Price</span>
        <span>Shares</span>
      </div>
      {asks.length === 0 && <div className="px-2 py-3 text-[12px] text-ink-3">No offers.</div>}
      {asks.map((l) => (
        <Level key={`a${l.priceCents}`} level={l} side="ask" max={max} onPick={onPick} />
      ))}
      <div className="num my-0.5 flex items-center justify-between border-y border-rule px-2 py-1.5 text-[11.5px] text-ink-2">
        <span>Last {fmtUsd(data.lastPriceCents)}</span>
        <span>{spread !== null && bestBid ? `Spread ${fmtUsd(spread)} · ${fmtBps(Math.round((spread / bestBid) * 10_000))}` : 'One-sided'}</span>
      </div>
      {bids.map((l) => (
        <Level key={`b${l.priceCents}`} level={l} side="bid" max={max} onPick={onPick} />
      ))}
      {bids.length === 0 && <div className="px-2 py-3 text-[12px] text-ink-3">No bids.</div>}
    </div>
  )
}

/** Recent prints for one security. */
export function Prints({ ticker }: { ticker: string }) {
  const { data } = useBook(ticker)
  if (!data) return <Skeleton className="h-40" />
  if (data.trades.length === 0) return <p className="px-2 py-3 text-[12px] text-ink-3">No trades yet.</p>
  return (
    <div>
      <div className="kicker grid grid-cols-3 border-b-[1.5px] border-ink px-2 pb-1.5">
        <span>Price</span>
        <span className="text-right">Shares</span>
        <span className="text-right">Value</span>
      </div>
      <div className="max-h-56 overflow-y-auto">
        {data.trades.slice(0, 18).map((t) => (
          <div key={t.id} className="num grid grid-cols-3 px-2 py-[5px] text-[12.5px]">
            <span className={t.side === 'buy' ? 'text-up' : 'text-down'}>{fmtUsd(t.priceCents)}</span>
            <span className="text-right">{fmtInt(t.quantity)}</span>
            <span className="text-right text-ink-3">{fmtUsd(t.priceCents * t.quantity, { compact: true })}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

export function OpenOrders({ ticker, className }: { ticker?: string; className?: string }) {
  const { data } = useOrders('open')
  const cancel = useCancelOrder()
  const toast = useToast()
  const orders: OrderView[] = (data ?? []).filter((o) => !ticker || o.ticker === ticker)
  if (orders.length === 0) return null
  return (
    <div className={className}>
      <div className="kicker border-b-[1.5px] border-ink pb-1.5">Your working orders</div>
      {orders.map((o) => (
        <div key={o.id} className="flex items-center justify-between gap-3 border-b border-rule py-2 text-[13px]">
          <div className="min-w-0">
            <span className={cn('font-semibold capitalize', o.side === 'buy' ? 'text-up' : 'text-down')}>{o.side}</span>{' '}
            <span className="num">
              {fmtInt(o.quantity - o.filledQuantity)} {o.ticker} @ {fmtUsd(o.limitPriceCents)}
            </span>
            {o.filledQuantity > 0 && <span className="ml-1.5 text-[11.5px] text-ink-3">({fmtInt(o.filledQuantity)} filled)</span>}
          </div>
          <button
            className="btn btn-sm h-7"
            disabled={cancel.isPending}
            onClick={() =>
              cancel.mutate(o.id, {
                onSuccess: () => toast({ title: 'Order cancelled', body: 'What it had reserved is free again.' }),
                onError: (err) => toast({ title: 'Could not cancel', body: err instanceof Error ? err.message : undefined, tone: 'error' }),
              })
            }
          >
            Cancel
          </button>
        </div>
      ))}
    </div>
  )
}
