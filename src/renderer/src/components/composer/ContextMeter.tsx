import { useEffect, useMemo, useState } from 'react'
import { RefreshCw, Scissors } from 'lucide-react'
import type { AssistantMessage, Chat, ContextBreakdown, ContextCategory, ModelInfo, ProviderConfig } from '@shared/types'
import { api } from '../../lib/bridge'
import { formatTokens } from '../../lib/format'
import { useApp } from '../../store/app'
import { Button, cx, IconButton, Popover, Tooltip, usePopoverState } from '../ui'

// Category metadata: label + short explanation + bar color token.
const CATEGORIES: { key: ContextCategory; label: string; hint: string; tone: string }[] = [
	{ key: 'system', label: 'System prompt', hint: 'Prism\'s built-in instructions (or your custom one if set).', tone: 'ctx-system' },
	{ key: 'tools', label: 'Tool definitions', hint: 'JSON schemas for every tool the model can call.', tone: 'ctx-tools' },
	{ key: 'context_reminders', label: 'Workspace reminders', hint: 'Folders, mode, shell and custom instructions sent inside user turns.', tone: 'ctx-reminders' },
	{ key: 'messages', label: 'Your messages', hint: 'Text you have sent.', tone: 'ctx-user' },
	{ key: 'assistant', label: 'Replies & tool calls', hint: 'Prior assistant text and the arguments it passed to tools.', tone: 'ctx-assistant' },
	{ key: 'tool_results', label: 'Tool results', hint: 'Everything tools returned to the model.', tone: 'ctx-tool-results' },
	{ key: 'attachments', label: 'Attachments', hint: 'Files you attached (text inline, images and PDFs as base64).', tone: 'ctx-attachments' },
	{ key: 'reasoning', label: 'Reasoning / replay', hint: 'Thinking blocks (opaque to Prism) replayed back to the provider.', tone: 'ctx-reasoning' },
	{ key: 'skills', label: 'Skills', hint: 'Skill files attached to the chat.', tone: 'ctx-skills' }
]

type Status = 'idle' | 'loading' | 'ready' | 'error'

// Ring geometry
const RING_SIZE = 22
const RING_STROKE = 3.25
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2
const RING_CIRC = 2 * Math.PI * RING_RADIUS

const WARN_PCT = 0.6
const DANGER_PCT = 0.85

/** Context-usage ring in the composer footer. Click opens the breakdown popover. */
export function ContextMeter() {
	const pop = usePopoverState<HTMLButtonElement>()
	const chatId = useApp((s) => s.activeChatId)
	const chatMessages = useApp((s) => s.activeChat?.messages.length ?? 0)
	const busy = useApp((s) => (s.activeChatId ? !!s.busy[s.activeChatId] : false))
	const modelId = useApp((s) => s.activeChat?.modelId)
	const chat = useApp((s) => s.activeChat)
	const providers = useApp((s) => s.providers)
	const [data, setData] = useState<ContextBreakdown | null>(null)
	const [status, setStatus] = useState<Status>('idle')
	const [error, setError] = useState<string | null>(null)
	const [compacting, setCompacting] = useState(false)
	const autoCompactEnabled = useApp((s) => !!s.settings?.agent.autoCompact.enabled)
	const autoCompactPercent = useApp((s) => s.settings?.agent.autoCompact.thresholdPercent ?? 85)

	const cost = useMemo(() => computeCost(chat, providers), [chat, providers])

	const load = async () => {
		if (!chatId) {
			setData(null)
			setStatus('idle')
			return
		}
		if (typeof api.chats.contextUsage !== 'function') {
			setStatus('error')
			setError('Context usage needs a restart to activate (preload bridge was updated).')
			return
		}
		setStatus((s) => (s === 'ready' ? 'ready' : 'loading'))
		try {
			const b = await api.chats.contextUsage(chatId)
			setData(b)
			setStatus('ready')
			setError(null)
		} catch (err) {
			setStatus('error')
			setError(err instanceof Error ? err.message : String(err))
		}
	}

	useEffect(() => {
		if (!chatId) {
			setData(null)
			setStatus('idle')
			return
		}
		void load()
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [chatId, chatMessages, busy, modelId, pop.open])

	const total = data?.estimated ?? 0
	const window = data?.contextWindow
	const ratio = window && window > 0 ? Math.min(1, total / window) : 0
	const pct = Math.round(ratio * 100)
	const tone: 'ok' | 'warn' | 'danger' = ratio >= DANGER_PCT ? 'danger' : ratio >= WARN_PCT ? 'warn' : 'ok'
	const dash = Math.max(RING_CIRC * 0.001, RING_CIRC * ratio)
	const tooltip = window
		? `Context ${formatTokens(total)} / ${formatTokens(window)} (${pct}%)`
		: data
			? `Context ${formatTokens(total)}`
			: 'Context usage'

	return (
		<>
			<Tooltip content={tooltip} describe={false}>
				<button
					ref={pop.anchorRef}
					type="button"
					className={cx('ctx-ring-btn', `is-${tone}`)}
					aria-label={`${tooltip}. Open details.`}
					aria-haspopup="dialog"
					aria-expanded={pop.open}
					onClick={pop.toggle}
					data-ratio={ratio.toFixed(3)}
				>
					<svg
						className="ctx-ring"
						viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
						width={RING_SIZE}
						height={RING_SIZE}
						aria-hidden
					>
						<circle className="ctx-ring__track" cx={RING_SIZE / 2} cy={RING_SIZE / 2} r={RING_RADIUS} />
						<circle
							className="ctx-ring__fill"
							cx={RING_SIZE / 2}
							cy={RING_SIZE / 2}
							r={RING_RADIUS}
							strokeDasharray={`${dash} ${RING_CIRC}`}
							// start the arc at 12 o'clock and sweep clockwise
							transform={`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`}
						/>
					</svg>
				</button>
			</Tooltip>
			<Popover
				open={pop.open}
				onClose={pop.close}
				anchorRef={pop.anchorRef}
				placement="top"
				align="end"
				offset={8}
				minWidth={360}
				initialFocus="container"
				aria-label="Context usage"
				className="composer-pop ctx-pop"
			>
				<ContextDetails
					status={status}
					error={error}
					data={data}
					cost={cost}
					onReload={() => void load()}
					chatId={chatId}
					busy={busy}
					compacting={compacting}
					autoCompactEnabled={autoCompactEnabled}
					autoCompactPercent={autoCompactPercent}
					onCompact={async () => {
						if (!chatId || compacting || busy) return
						setCompacting(true)
						try {
							await useApp.getState().compactChat(chatId)
							// context breakdown reflects the fresh chat after the active chat settles
							await load()
							pop.close()
						} finally {
							setCompacting(false)
						}
					}}
				/>
			</Popover>
		</>
	)
}

interface ContextDetailsProps {
	status: Status
	error: string | null
	data: ContextBreakdown | null
	cost: CostSummary
	onReload: () => void
	chatId: string | null
	busy: boolean
	compacting: boolean
	autoCompactEnabled: boolean
	autoCompactPercent: number
	onCompact: () => void
}

function ContextDetails({ status, error, data, cost, onReload, chatId, busy, compacting, autoCompactEnabled, autoCompactPercent, onCompact }: ContextDetailsProps) {
	const window = data?.contextWindow
	const total = data?.estimated ?? 0
	const pct = window && window > 0 ? Math.min(100, (total / window) * 100) : null
	const modelName = data?.model.label ?? data?.model.id ?? '—'
	const barMax = useMemo(() => {
		if (!data) return 0
		return Math.max(1, ...Object.values(data.totals))
	}, [data])

	return (
		<div className="ctx-detail">
			<header className="ctx-detail__head">
				<div className="ctx-detail__title">
					<span className="t-h3">Context</span>
					<span className="mono-id t-meta">{modelName}</span>
				</div>
				<IconButton icon={RefreshCw} size="sm" label="Refresh" tooltip="Recompute" onClick={onReload} />
			</header>

			{status === 'loading' && !data && <p className="ctx-detail__state t-meta">Measuring…</p>}
			{status === 'error' && <p className="ctx-detail__state is-error">{error}</p>}

			{data && (
				<>
					<section className="ctx-summary">
						<div className="ctx-summary__row">
							<span className="t-meta">Estimated next request</span>
							<span className="mono-id">
								{formatTokens(total)}
								{window ? ` / ${formatTokens(window)}` : ''}
								{pct !== null ? ` (${pct.toFixed(1)}%)` : ''}
							</span>
						</div>
						{data.lastTurn && (
							<div className="ctx-summary__row">
								<span className="t-meta">Last turn (provider report)</span>
								<span className="mono-id">
									in {formatTokens(data.lastTurn.inputTokens ?? 0)} · out {formatTokens(data.lastTurn.outputTokens ?? 0)}
									{data.lastTurn.cacheReadTokens ? ` · cache ${formatTokens(data.lastTurn.cacheReadTokens)}` : ''}
								</span>
							</div>
						)}
						{window && (
							<div className="ctx-summary__meter" aria-hidden>
								<span className="ctx-summary__meter-fill" style={{ width: `${pct ?? 0}%` }} />
							</div>
						)}
						<div className="ctx-summary__actions">
							<span className="t-meta ctx-summary__auto">
								{autoCompactEnabled
									? `Auto-compact at ~${autoCompactPercent}% of the window`
									: 'Auto-compact is off'}
							</span>
							<Button
								size="sm"
								variant="ghost"
								icon={Scissors}
								loading={compacting}
								disabled={!chatId || busy}
								onClick={onCompact}
								title={
									busy
										? 'Stop the current reply first'
										: 'Summarize the chat so far into one message and continue from the summary.'
								}
							>
								{compacting ? 'Compacting…' : 'Compact now'}
							</Button>
						</div>
					</section>

					<CostSection cost={cost} />

					<section className="ctx-section">
						<div className="ctx-section__label t-label">By category</div>
						<ul className="ctx-bars">
							{CATEGORIES.map((c) => {
								const value = data.totals[c.key] ?? 0
								if (value <= 0) return null
								const pctOfTotal = total > 0 ? (value / total) * 100 : 0
								const w = Math.max(2, (value / barMax) * 100)
								return (
									<li key={c.key} className="ctx-bar" title={c.hint}>
										<div className="ctx-bar__head">
											<span className={`ctx-bar__swatch ctx-bar__swatch--${c.tone}`} aria-hidden />
											<span className="ctx-bar__label">{c.label}</span>
											<span className="ctx-bar__value mono-id">{formatTokens(value)}</span>
											<span className="ctx-bar__pct t-meta">{pctOfTotal.toFixed(1)}%</span>
										</div>
										<div className="ctx-bar__track" aria-hidden>
											<span className={`ctx-bar__fill ctx-bar__fill--${c.tone}`} style={{ width: `${w}%` }} />
										</div>
									</li>
								)
							})}
						</ul>
					</section>

					{data.items.length > 0 && (
						<section className="ctx-section">
							<div className="ctx-section__label t-label">Biggest items</div>
							<ul className="ctx-items">
								{data.items.map((it, idx) => (
									<li key={`${it.category}-${idx}-${it.label}`} className="ctx-item">
										<span className="ctx-item__label truncate">{it.label}</span>
										{it.detail && <span className="ctx-item__detail t-meta truncate">{it.detail}</span>}
										<span className="ctx-item__tokens mono-id">{formatTokens(it.tokens)}</span>
									</li>
								))}
							</ul>
						</section>
					)}

					<footer className="ctx-detail__foot t-meta">
						Estimates round every chunk at ~4 chars/token. Provider totals in the summary row above are exact.
					</footer>
				</>
			)}
		</div>
	)
}

// Cost reporting --------------------------------------------------------------

/** What the Cost section renders, computed from the chat's assistant usage × model pricing. */
interface CostSummary {
	/** Total USD spent across every assistant turn in this chat. */
	chat: number
	/** USD for the most recent assistant turn. */
	lastTurn: number | null
	/** Model pricing in USD per 1M tokens, when the provider gave it. */
	pricing: { input?: number; output?: number } | null
	/** How many turns were missing pricing (shown as a "partial" note). */
	missingPricing: number
}

/** Sum the per-turn cost for the chat's assistant messages that carry usage. */
function computeCost(chat: Chat | null, providers: ProviderConfig[]): CostSummary {
	if (!chat) return emptyCost()
	let total = 0
	let missing = 0
	let last: number | null = null
	let lastModelPricing: CostSummary['pricing'] = null

	for (const m of chat.messages) {
		if (m.role !== 'assistant') continue
		if (!m.usage) continue
		const info = findModelInfo(providers, m.providerId, m.model)
		const price = info ? modelPrice(info) : null
		if (!price) {
			missing++
			last = 0
			continue
		}
		const turn = turnCost(m, price)
		total += turn
		last = turn
		lastModelPricing = price
	}

	// Chat's declared model pricing (overrides lastModelPricing when known) so the
	// rate card matches "what the next turn will cost."
	const info = findModelInfo(providers, chat.providerId, chat.modelId)
	const pricing = (info ? modelPrice(info) : null) ?? lastModelPricing

	return { chat: total, lastTurn: last, pricing, missingPricing: missing }
}

function emptyCost(): CostSummary {
	return { chat: 0, lastTurn: null, pricing: null, missingPricing: 0 }
}

function findModelInfo(providers: ProviderConfig[], providerId?: string, modelId?: string): ModelInfo | undefined {
	if (!providerId || !modelId) return undefined
	return providers.find((p) => p.id === providerId)?.models.find((m) => m.id === modelId)
}

function modelPrice(info: ModelInfo): { input?: number; output?: number } | null {
	if (info.inputPricePerM === undefined && info.outputPricePerM === undefined) return null
	return { input: info.inputPricePerM, output: info.outputPricePerM }
}

function turnCost(m: AssistantMessage, price: { input?: number; output?: number }): number {
	const u = m.usage!
	const inTok = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0)
	const outTok = u.outputTokens ?? 0
	const inCost = price.input !== undefined ? (inTok * price.input) / 1_000_000 : 0
	const outCost = price.output !== undefined ? (outTok * price.output) / 1_000_000 : 0
	return inCost + outCost
}

/** USD with enough precision for a single call ($0.0004), rounded at 4 sig figs. */
function formatUSD(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return '$0.00'
	if (n < 0.01) return `$${n.toFixed(4)}`
	if (n < 1) return `$${n.toFixed(3)}`
	if (n < 100) return `$${n.toFixed(2)}`
	return `$${n.toFixed(2)}`
}

function formatRate(n: number | undefined): string {
	if (n === undefined) return '—'
	if (n < 1) return `$${n.toFixed(3)} / 1M`
	return `$${n.toFixed(2)} / 1M`
}

function CostSection({ cost }: { cost: CostSummary }) {
	const unknown = cost.chat === 0 && cost.lastTurn === null && !cost.pricing
	return (
		<section className="ctx-section ctx-cost">
			<div className="ctx-section__label t-label">Cost</div>
			{unknown ? (
				<p className="ctx-cost__empty t-meta">
					No pricing on file for this model. Add <span className="mono-id">inputPricePerM</span>/<span className="mono-id">outputPricePerM</span> to the model entry in Settings &gt; Providers to see costs here.
				</p>
			) : (
				<>
					<div className="ctx-cost__row">
						<span className="t-meta">This chat</span>
						<span className="mono-id ctx-cost__value">{formatUSD(cost.chat)}</span>
					</div>
					{cost.lastTurn !== null && (
						<div className="ctx-cost__row">
							<span className="t-meta">Last turn</span>
							<span className="mono-id">{formatUSD(cost.lastTurn)}</span>
						</div>
					)}
					{cost.pricing && (
						<div className="ctx-cost__row">
							<span className="t-meta">Rate</span>
							<span className="mono-id ctx-cost__rate">
								in {formatRate(cost.pricing.input)} · out {formatRate(cost.pricing.output)}
							</span>
						</div>
					)}
					{cost.missingPricing > 0 && (
						<p className="ctx-cost__note t-meta">
							{cost.missingPricing} earlier turn{cost.missingPricing === 1 ? '' : 's'} had no price on file and are not counted.
						</p>
					)}
				</>
			)}
		</section>
	)
}

