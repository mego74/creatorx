/**
 * The API contract. The server returns exactly these shapes and the web app
 * consumes exactly these shapes; change one side and the type-checker points
 * at the other. Money is integer cents unless a field says otherwise.
 */
import type { RiskProfile, Scores, Source, SourceMix } from './valuation'

export type Role = 'investor' | 'admin'
export type Side = 'buy' | 'sell'
export type OrderType = 'limit' | 'market'
export type OrderStatus = 'open' | 'partial' | 'filled' | 'cancelled'
export type SecurityStatus = 'offering' | 'trading' | 'matured' | 'cancelled'
export type OfferingStatus = 'in_review' | 'upcoming' | 'live' | 'funded' | 'failed' | 'rejected'

export interface ClockState {
  simTime: string
  secondsPerDay: number
  paused: boolean
}

export interface Me {
  id: string
  displayName: string
  email: string | null
  role: Role
  isGuest: boolean
}

/** The site runs two markets: the demo (play money, invented creators) and the real one. */
export type VenueId = 'demo' | 'real'

/** What the first page needs to know about the site as a whole. */
export interface SiteInfo {
  /** The markets people can go into. The real market is left out until it opens, even while it takes the waiting list. */
  venues: VenueId[]
  /** The market the first page shows prices from. */
  showcase: VenueId
  /** The first page can take a waiting list. Only where there is a real market to keep it with. */
  waitlist: boolean
  /** What a new account starts with, in the demo and in the real market alike. */
  startingCashCents: number
}

export interface SessionInfo {
  user: Me | null
  /** Which market this is; null when the server runs a single unnamed one. */
  venue: VenueId | null
  /** People can open accounts and sign in here. False for the real market until it opens: only its staff sign in. */
  open: boolean
  /** Changes when the demo market is rebuilt: everything the page knew about the old one is gone. */
  world: string
  /** The market clock is the wall clock (no fast-forward, no simulated traders). */
  realTime: boolean
  /** People can add paper money beyond their starting stake. */
  topUps: boolean
  /** One-click sign-in to the demo's operations desk is on. */
  demoOps: boolean
  demoMode: boolean
  /** Creators need an invitation from staff to apply. */
  inviteOnly: boolean
  clock: ClockState
  fees: { takerBps: number; placementBps: number; collarBps: number }
  startingCashCents: number
  unread: number
}

export interface CreatorCard {
  slug: string
  name: string
  handle: string
  category: string
  tagline: string
  hue: number
  verified: boolean
}

export interface SecuritySummary {
  ticker: string
  creator: CreatorCard
  status: SecurityStatus
  priceCents: number
  prevCloseCents: number
  fairValueCents: number | null
  marketCapCents: number
  issuedShares: number
  revenueShareBps: number
  termMonths: number
  remainingMonths: number
  offerPriceCents: number
  listedDay: string | null
  /** Payouts per share over the last 12 months ÷ price. */
  yieldTtmBps: number | null
  /** Annualised return implied by today's price if the model's projection holds. */
  irrBps: number | null
  /** (price + payouts received per share − offer price) ÷ offer price. */
  totalReturnBps: number | null
  change30dBps: number | null
  /** Cumulative payouts per share since listing, in fractional cents. */
  paidPerShareCents: number
  volumeToday: number
  /** Latest month of eligible revenue. */
  monthlyRevenueCents: number
  growthAnnualBps: number
  subscribers: number
  score: number
  grade: string
  /** Last 30 daily closes. */
  spark: number[]
}

export interface StoredValuationView {
  asOf: string
  remainingMonths: number
  runRateCents: number
  growthAnnual: number
  discountRate: number
  risk: RiskProfile
  scenarios: { bear: number; base: number; bull: number }
  scores: Scores
  mix: SourceMix
  projectedPerShare: number[]
}

export interface PositionView {
  ticker: string
  creator: CreatorCard
  status: SecurityStatus
  quantity: number
  reserved: number
  costBasisCents: number
  avgCostCents: number
  priceCents: number
  prevCloseCents: number
  valueCents: number
  unrealizedCents: number
  realizedCents: number
  incomeCents: number
  /** Estimated next monthly payout, from the model's projection. */
  estNextPayoutCents: number | null
}

export interface SecurityDetail extends SecuritySummary {
  bio: string
  platforms: { platform: string; share: number }[]
  eligibleSources: Source[]
  totalShares: number
  startPeriod: string | null
  endPeriod: string | null
  periodsPaid: number
  totalDistributedCents: number
  raisedCents: number
  holders: number
  useOfFunds: string
  valuation: StoredValuationView | null
  nextPayout: { period: string; payDay: string; estPerShareCents: number } | null
  watching: boolean
  position: PositionView | null
  offeringId: string | null
  /** How the listing was checked before it was allowed to open. */
  verification: VerificationSummary
  /** A month that has ended and is not paid yet because the creator's statement for it is not confirmed. */
  awaitingStatement: string | null
}

export interface Candle {
  day: string
  o: number
  h: number
  l: number
  c: number
  v: number
  fv: number | null
}

export interface RevenuePoint {
  period: string
  ads: number
  sponsors: number
  merch: number
  memberships: number
  total: number
  eligible: number
  subscribers: number
  views: number
  engagementBps: number
  uploads: number
}

export interface DistributionPoint {
  period: string
  poolCents: number
  eligibleCents: number
  /** Fractional cents. */
  perShareCents: number
  holders: number
  paidAt: string
}

export interface Fundamentals {
  revenue: RevenuePoint[]
  distributions: DistributionPoint[]
}

export interface BookLevel {
  priceCents: number
  shares: number
  orders: number
}

export interface TradePrint {
  id: string
  priceCents: number
  quantity: number
  side: Side
  simTime: string
}

export interface BookView {
  bids: BookLevel[]
  asks: BookLevel[]
  trades: TradePrint[]
  lastPriceCents: number
}

export interface NewsItem {
  type: string
  ticker: string | null
  title: string
  body: string
  simTime: string
}

export interface IndexPoint {
  day: string
  value: number
}

export interface MarketOverview {
  clock: ClockState
  period: string
  securities: SecuritySummary[]
  index: IndexPoint[]
  stats: {
    listed: number
    marketCapCents: number
    volumeTodayCents: number
    paidAllTimeCents: number
    raisedAllTimeCents: number
    investors: number
  }
  news: NewsItem[]
}

export interface OrderView {
  id: string
  ticker: string
  creatorName: string
  side: Side
  type: OrderType
  status: OrderStatus
  quantity: number
  filledQuantity: number
  limitPriceCents: number
  avgPriceCents: number | null
  feeCents: number
  simTime: string
}

export interface OrderResult {
  order: OrderView
  fills: { priceCents: number; quantity: number; feeCents: number }[]
  replayed: boolean
}

export interface OrderPreview {
  fillable: number
  unfilled: number
  avgPriceCents: number | null
  notionalCents: number
  feeCents: number
  totalCents: number
  bestPriceCents: number | null
  worstPriceCents: number | null
  /** Cash a buy reserves while it works (a market order reserves at its price collar). */
  holdCents: number
}

export interface PendingSubscription {
  offeringId: string
  ticker: string
  creatorName: string
  shares: number
  amountCents: number
  closesAt: string | null
}

export interface Portfolio {
  cashCents: number
  heldCents: number
  buyingPowerCents: number
  escrowCents: number
  investedCents: number
  equityCents: number
  /** Change in holdings value since the previous close. */
  dayChangeCents: number
  costBasisCents: number
  unrealizedCents: number
  realizedCents: number
  incomeCents: number
  depositsCents: number
  /** Equity − deposits: everything earned or lost, payouts included. */
  totalReturnCents: number
  totalReturnBps: number | null
  positions: PositionView[]
  matured: PositionView[]
  pending: PendingSubscription[]
  nextPayout: { payDay: string; estCents: number } | null
}

export interface EquityPoint {
  day: string
  equityCents: number
}

export interface IncomePoint {
  period: string
  amountCents: number
}

export interface ActivityItem {
  id: string
  kind: string
  title: string
  detail: string
  amountCents: number
  ticker: string | null
  simTime: string
}

export interface NotificationView {
  seq: number
  type: string
  title: string
  body: string
  ticker: string | null
  simTime: string
  read: boolean
}

export interface WalletView {
  cashCents: number
  heldCents: number
  buyingPowerCents: number
  escrowCents: number
  depositedCents: number
  depositLimitCents: number
  statement: {
    id: number
    kind: string
    memo: string
    amountCents: number
    balanceAfterCents: number
    simTime: string
  }[]
}

export interface OfferingView {
  id: string
  ticker: string
  creator: CreatorCard & { bio: string; platforms: { platform: string; share: number }[] }
  status: OfferingStatus
  priceCents: number
  sharesOffered: number
  sharesSubscribed: number
  minShares: number
  targetCents: number
  raisedCents: number
  investors: number
  opensAt: string | null
  closesAt: string | null
  revenueShareBps: number
  termMonths: number
  eligibleSources: Source[]
  useOfFunds: string
  placementFeeBps: number
  fairValueCents: number | null
  monthlyRevenueCents: number
  growthAnnualBps: number
  subscribers: number
  score: number
  grade: string
  /** Annualised return at the offer price if the model's projection holds. */
  irrBps: number | null
  valuation: StoredValuationView | null
  mySubscribedShares: number
  maxSharesPerInvestor: number
  reviewNote: string | null
  mine: boolean
  /** How the listing was checked, or is being checked. */
  verification: VerificationSummary
}

// ------------------------------------------------------------ gatekeeping --

export type ChannelStatus = 'pending' | 'claimed' | 'verified' | 'failed'
export type RevenueStatus = 'pending' | 'submitted' | 'verified' | 'rejected'
export type AgreementStatus = 'pending' | 'signed'
export type CollectionStatus = 'pending' | 'authorized'
/** How a channel was shown to be the applicant's. `demo` means nothing was actually checked. */
export type ChannelMethod = 'youtube_api' | 'staff' | 'demo'
/** How revenue was confirmed: staff saw it on the platform itself, staff read documents, or it was pulled directly. */
export type RevenueMethod = 'platform_access' | 'documents' | 'connected' | 'demo'
export type CollectionMethod = 'payout_routing' | 'direct_debit' | 'demo'

/** The four things an application must pass before its offering may open. */
export interface Gates {
  channel: ChannelStatus
  revenue: RevenueStatus
  agreement: AgreementStatus
  collection: CollectionStatus
}

/** One month of revenue as stated by the creator, in cents. */
export interface StatementFigures {
  period: string
  ads: number
  sponsors: number
  merch: number
  memberships: number
}

export interface StatementView extends StatementFigures {
  status: 'submitted' | 'confirmed' | 'rejected'
}

/** Something in a set of statements a reviewer should look at before confirming. */
export interface StatementFlag {
  code: string
  message: string
}

/** What anyone may know about how a listing was checked. */
export interface VerificationSummary {
  gates: Gates
  /** Every gate has passed. */
  verified: boolean
  /** The checks were simulated: this is one of the demo's invented creators. */
  simulated: boolean
  channelMethod: ChannelMethod | null
  channelAt: string | null
  revenueMethod: RevenueMethod | null
  revenueAt: string | null
  /** Months of revenue on the confirmed record. */
  revenueMonths: number
  agreementAt: string | null
  agreementHash: string | null
  collectionMethod: CollectionMethod | null
  collectionAt: string | null
}

/** What the applicant and staff see while an application is being checked. */
export interface VerificationView {
  offeringId: string
  gates: Gates
  /** Every gate has passed: the application may be approved. */
  ready: boolean
  /** The creator has done their part; the rest is for staff. */
  awaitingReview: boolean
  simulated: boolean
  channel: {
    code: string
    handle: string
    url: string
    status: ChannelStatus
    method: ChannelMethod | null
    note: string | null
    at: string | null
    evidence: Record<string, unknown>
  }
  revenue: {
    status: RevenueStatus
    method: RevenueMethod | null
    /** Where the creator says the proof can be seen. */
    evidence: string
    note: string | null
    at: string | null
    /** The track record was generated for an invented creator, who therefore has no figures of their own to enter. */
    generated: boolean
    /** The months a track record must cover, oldest first. */
    periods: string[]
    statements: StatementView[]
    flags: StatementFlag[]
  }
  agreement: { status: AgreementStatus; hash: string | null; signedName: string | null; signedAt: string | null }
  collection: { status: CollectionStatus; method: CollectionMethod | null; at: string | null }
}

export interface StudioApplication {
  name: string
  handle: string
  category: string
  tagline: string
  bio: string
  subscribers: number
  monthlyRevenueCents: number
  growthAnnualBps: number
  /** Percentages summing to 100. */
  mix: Record<Source, number>
  eligibleSources: Source[]
  ticker: string
  revenueShareBps: number
  termMonths: number
  raiseCents: number
  useOfFunds: string
  /** The invitation the creator was given, if any. Required while the Studio is invitation-only. */
  inviteCode?: string
}

/** The revenue-share agreement behind an offering. The signer's name is only given to the creator and to staff. */
export interface AgreementView {
  text: string
  /** SHA-256 of the signed text; null until it is signed. */
  hash: string | null
  signedAt: string | null
  signedName?: string | null
}

/** An application waiting on staff, with everything a reviewer needs to decide it. */
export interface ReviewItem {
  offering: OfferingView
  verification: VerificationView
  /** What the applicant claimed up front. */
  pitch: { monthlyRevenueCents: number; growthAnnualBps: number; subscribers: number }
}

/** An invitation staff have issued to a creator they recruited. */
export interface InviteView {
  code: string
  note: string
  status: 'open' | 'used' | 'revoked'
  createdAt: string
  usedBy: string | null
  /** The listing it was used for. */
  ticker: string | null
}

/** The month a listed creator has to state next, and where that statement stands. */
export interface StatementDue {
  period: string
  /** `due`: nothing stated yet. `submitted`: with a reviewer. `rejected`: sent back. */
  status: 'due' | 'submitted' | 'rejected'
  note: string | null
}

/** A stated month waiting for staff to confirm it. Confirming it pays the creator's investors. */
export interface PendingStatement {
  creatorId: string
  creatorName: string
  ticker: string
  period: string
  ads: number
  sponsors: number
  merch: number
  memberships: number
  totalCents: number
  /** The part of it the contract shares. */
  eligibleCents: number
  /** What investors will be paid when it is confirmed. */
  poolCents: number
  evidence: string
}

export interface StudioListing {
  offering: OfferingView
  /** The checks on this listing, with the working details only its owner and staff see. */
  verification: VerificationView
  /** For a listed creator who states their own revenue: the month now owed. */
  statementDue: StatementDue | null
  securityStatus: SecurityStatus
  /** Capital received, net of the placement fee. */
  proceedsCents: number
  paidToInvestorsCents: number
  /** Revenue collected through the platform. */
  revenueCents: number
  priceCents: number | null
  periodsPaid: number
}

export interface StudioView {
  listings: StudioListing[]
  categories: string[]
}

export interface ReconcileCheck {
  name: string
  ok: boolean
  detail: string
}

export interface OpsOverview {
  clock: ClockState
  db: 'embedded' | 'postgres'
  clients: number
  engine: { commands: number; queued: number }
  people: number
  guests: number
  aumCents: number
  cashCents: number
  feesCents: number
  volumeTodayCents: number
  tradesToday: number
  tradesAllTime: number
  journalEntries: number
  listed: number
  offeringsLive: number
  reconciliation: { ok: boolean; ranAt: string; checks: ReconcileCheck[] } | null
  trialBalance: { type: string; accounts: number; balanceCents: number }[]
  reviewQueue: ReviewItem[]
  /** Monthly statements from listed creators, waiting to be confirmed. */
  statements: PendingStatement[]
  /** Invitations issued to recruited creators, newest first. */
  invites: InviteView[]
  /** People who signed up on the first page to be told when they can list or invest. */
  waitlist: WaitlistView
}

export type WaitlistRole = 'creator' | 'investor'

export interface WaitlistEntry {
  role: WaitlistRole
  email: string
  name: string
  /** Creators: the channel they said is theirs. Not checked. */
  channel: string
  joinedAt: string
}

export interface WaitlistView {
  creators: number
  investors: number
  /** False where the operations desk is open to anyone (a demo): addresses are then withheld. */
  readable: boolean
  /** Newest first; the full list is in the download. */
  entries: WaitlistEntry[]
}

export interface JournalEntryView {
  seq: number
  id: string
  kind: string
  memo: string
  simTime: string
  lines: { accountId: string; amountCents: number }[]
}

export interface AuditEntry {
  seq: number
  actor: string | null
  action: string
  target: string | null
  data: Record<string, unknown>
  at: string
}

export type StreamMessage =
  | { type: 'hello'; clock: ClockState }
  | { type: 'tick'; prices: Record<string, number>; trades: { t: string; p: number; q: number; s: Side }[] }
  | { type: 'news'; item: NewsItem }
  | { type: 'market' }
  | { type: 'offering'; ids: string[] }
  | { type: 'account'; notifications: { type: string; title: string; body: string }[] }
  | { type: 'clock'; clock: ClockState }

export interface ApiError {
  error: { code: string; message: string }
}

export const CATEGORIES = [
  'Art & Design',
  'Autos',
  'Comedy',
  'DIY & Making',
  'Education',
  'Fashion',
  'Finance',
  'Fitness',
  'Food',
  'Gaming',
  'Music',
  'Science',
  'Sports',
  'Tech',
  'Travel',
] as const
