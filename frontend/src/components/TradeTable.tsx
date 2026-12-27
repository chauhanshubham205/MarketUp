import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  type PaperTrade,
  type PaperTradeCreateInput,
  type TradeCallType,
  type TradeEvaluateResponse,
  type TradeStatus,
  type TradeSummary,
  type WatchlistItem,
} from '../services/api';

export interface TradeFormPrefill {
  ticker: string;
  strategyName?: string;
  entryPrice?: number | null;
  stopLoss?: number | null;
  targetPrice?: number | null;
  createdAt?: string;
  reason?: string;
}

interface TradeTableProps {
  trades: PaperTrade[];
  summary: TradeSummary;
  watchlist: WatchlistItem[];
  loading: boolean;
  error: string | null;
  selectedTradeId: number | null;
  evaluating: boolean;
  evaluateResult: TradeEvaluateResponse | null;
  prefillTicker: string | null;
  prefillPrice: number | null;
  prefillDraft: TradeFormPrefill | null;
  formOpenRequestId: number;
  onRetry: () => void;
  onCreateTrade: (payload: PaperTradeCreateInput) => Promise<void>;
  onEvaluateTrades: () => Promise<void>;
  onDeleteTrade: (tradeId: number) => Promise<void>;
  onSelectTrade: (trade: PaperTrade) => void;
}

const priceFormatter = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function formatPrice(value: number): string {
  return `₹${priceFormatter.format(value)}`;
}

function getTodayIst(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

function computeRiskReward(entry: number, stopLoss: number, target: number): number | null {
  const risk = entry - stopLoss;
  const reward = target - entry;
  if (risk <= 0 || reward <= 0) return null;
  return reward / risk;
}

const STATUS_FILTERS: Array<'ALL' | TradeStatus> = ['ALL', 'ACTIVE', 'WIN', 'LOSS', 'EXPIRED'];

export function TradeTable({
  trades,
  summary,
  watchlist,
  loading,
  error,
  selectedTradeId,
  evaluating,
  evaluateResult,
  prefillTicker,
  prefillPrice,
  prefillDraft,
  formOpenRequestId,
  onRetry,
  onCreateTrade,
  onEvaluateTrades,
  onDeleteTrade,
  onSelectTrade,
}: TradeTableProps) {
  const [statusFilter, setStatusFilter] = useState<'ALL' | TradeStatus>('ALL');
  const [showForm, setShowForm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [ticker, setTicker] = useState(prefillTicker ?? watchlist[0]?.ticker ?? 'RELIANCE.NS');
  const [strategyName, setStrategyName] = useState('Support Bounce');
  const [callType, setCallType] = useState<TradeCallType>('BUY');
  const [entryPrice, setEntryPrice] = useState('');
  const [stopLoss, setStopLoss] = useState('');
  const [targetPrice, setTargetPrice] = useState('');
  const [createdAt, setCreatedAt] = useState(getTodayIst);
  const [aiReason, setAiReason] = useState('');

  // Open pre-filled form when user clicks "+ Paper Trade" from Chart or "Track" from Scanner.
  useEffect(() => {
    if (formOpenRequestId === 0) return;
    const nextTicker = prefillDraft?.ticker ?? prefillTicker ?? watchlist[0]?.ticker ?? 'RELIANCE.NS';
    setTicker(nextTicker);
    setStrategyName(prefillDraft?.strategyName ?? 'Support Bounce');
    setCallType('BUY');
    setCreatedAt(prefillDraft?.createdAt ?? getTodayIst());
    setAiReason(prefillDraft?.reason ?? '');
    setFormError(null);

    const draftEntry = prefillDraft?.entryPrice ?? prefillPrice;
    if (draftEntry && draftEntry > 0) {
      setEntryPrice(draftEntry.toFixed(2));
      setStopLoss((prefillDraft?.stopLoss ?? draftEntry * 0.97).toFixed(2));
      setTargetPrice((prefillDraft?.targetPrice ?? draftEntry * 1.09).toFixed(2));
    } else {
      setEntryPrice('');
      setStopLoss('');
      setTargetPrice('');
    }
    setShowForm(true);
  }, [formOpenRequestId, prefillDraft, prefillTicker, prefillPrice, watchlist]);

  const filteredTrades = useMemo(() => {
    if (statusFilter === 'ALL') return trades;
    return trades.filter((t) => t.status === statusFilter);
  }, [trades, statusFilter]);

  const previewStats = useMemo(() => {
    const e = Number(entryPrice);
    const s = Number(stopLoss);
    const t = Number(targetPrice);
    if (!Number.isFinite(e) || !Number.isFinite(s) || !Number.isFinite(t) || e <= 0 || s <= 0 || t <= 0) {
      return null;
    }
    const riskPct = ((e - s) / e) * 100;
    const rewardPct = ((t - e) / e) * 100;
    const rr = computeRiskReward(e, s, t);
    return { riskPct, rewardPct, rr };
  }, [entryPrice, stopLoss, targetPrice]);

  const closedTotal = summary.win_count + summary.loss_count + summary.expired_count;

  const handleToggleForm = () => {
    setFormError(null);
    setShowForm((prev) => {
      const next = !prev;
      if (next && !entryPrice && prefillTicker) {
        setTicker(prefillTicker);
        if (prefillPrice && prefillPrice > 0) {
          setEntryPrice(prefillPrice.toFixed(2));
          setStopLoss((prefillPrice * 0.97).toFixed(2));
          setTargetPrice((prefillPrice * 1.09).toFixed(2));
        }
      }
      return next;
    });
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);

    const cleanTicker = ticker.trim().toUpperCase();
    const cleanStrategy = strategyName.trim();
    const e = Number(entryPrice);
    const s = Number(stopLoss);
    const t = Number(targetPrice);

    if (!cleanTicker) {
      setFormError('Ticker is required (for example RELIANCE.NS).');
      return;
    }
    if (!cleanStrategy) {
      setFormError('Strategy name is required.');
      return;
    }
    if (!Number.isFinite(e) || !Number.isFinite(s) || !Number.isFinite(t) || e <= 0 || s <= 0 || t <= 0) {
      setFormError('Entry, Stop-Loss, and Target prices must be positive numbers.');
      return;
    }
    if (!(s < e && e < t)) {
      setFormError('Stop-Loss must be below Entry Price, and Target must be above Entry Price.');
      return;
    }

    setSubmitting(true);
    try {
      await onCreateTrade({
        ticker: cleanTicker,
        strategy_name: cleanStrategy,
        call_type: callType,
        entry_price: e,
        stop_loss: s,
        target_price: t,
        created_at: createdAt || undefined,
        ai_reason: aiReason.trim(),
      });
      setEntryPrice('');
      setStopLoss('');
      setTargetPrice('');
      setAiReason('');
      setShowForm(false);
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : 'Failed to create paper trade.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (tradeId: number) => {
    setActionError(null);
    setDeletingId(tradeId);
    try {
      await onDeleteTrade(tradeId);
      setConfirmDeleteId(null);
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'Failed to delete trade.');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="trades-view">
      {/* KPI Summary Cards */}
      <section className="kpi-grid" aria-label="Paper trade summary metrics">
        <div className="kpi-card">
          <span className="kpi-label">Win Rate</span>
          <span className="kpi-value">
            {summary.win_rate !== null ? `${summary.win_rate.toFixed(1)}%` : '—'}
          </span>
          <span className="kpi-sub">
            {summary.win_count}W / {summary.loss_count}L decided
          </span>
        </div>

        <div className="kpi-card">
          <span className="kpi-label">Active Trades</span>
          <span className="kpi-value kpi-accent">{summary.active_count}</span>
          <span className="kpi-sub">{summary.total_count} total logged</span>
        </div>

        <div className="kpi-card">
          <span className="kpi-label">Avg Return</span>
          <span
            className={`kpi-value ${
              summary.avg_return === null
                ? ''
                : summary.avg_return >= 0
                  ? 'is-up'
                  : 'is-down'
            }`}
          >
            {summary.avg_return !== null
              ? `${summary.avg_return >= 0 ? '+' : ''}${summary.avg_return.toFixed(2)}%`
              : '—'}
          </span>
          <span className="kpi-sub">Across closed trades</span>
        </div>

        <div className="kpi-card">
          <span className="kpi-label">Closed Outcomes</span>
          <span className="kpi-value">{closedTotal}</span>
          <span className="kpi-sub">
            {summary.win_count} Win · {summary.loss_count} Loss
            {summary.expired_count > 0 ? ` · ${summary.expired_count} Expired` : ''}
          </span>
        </div>
      </section>

      {/* Toolbar */}
      <section className="trades-toolbar">
        <div className="trades-toolbar-left">
          <h2 className="trades-heading">Paper-Trade Log</h2>
          <div className="filter-group" role="group" aria-label="Filter trades by status">
            {STATUS_FILTERS.map((status) => (
              <button
                key={status}
                type="button"
                className={`filter-btn ${statusFilter === status ? 'is-active' : ''}`}
                onClick={() => setStatusFilter(status)}
                aria-pressed={statusFilter === status}
              >
                {status}
              </button>
            ))}
          </div>
        </div>

        <div className="trades-toolbar-actions">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => void onEvaluateTrades()}
            disabled={evaluating || loading || summary.active_count === 0}
            title={
              summary.active_count === 0
                ? 'No active trades to evaluate'
                : 'Fetch daily High/Low candles and evaluate all active trades'
            }
          >
            {evaluating ? 'Evaluating…' : 'Evaluate Active Trades'}
          </button>

          <button type="button" className="btn-primary" onClick={handleToggleForm}>
            {showForm ? 'Close Form' : '+ Log Paper Trade'}
          </button>
        </div>
      </section>

      {/* Evaluation feedback banner */}
      {evaluateResult && (
        <div
          className={`eval-banner ${evaluateResult.errors.length > 0 ? 'is-warning' : ''}`}
          role="status"
        >
          <span>
            Evaluated <strong>{evaluateResult.evaluated_count}</strong> active trade
            {evaluateResult.evaluated_count === 1 ? '' : 's'}:{' '}
            <strong className="is-up">{evaluateResult.wins} WIN</strong>,{' '}
            <strong className="is-down">{evaluateResult.losses} LOSS</strong>,{' '}
            <strong>{evaluateResult.still_active}</strong> still active.
          </span>
          {evaluateResult.errors.length > 0 && (
            <ul className="eval-errors">
              {evaluateResult.errors.map((msg) => (
                <li key={msg}>{msg}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {actionError && (
        <div className="inline-error" role="alert">
          {actionError}
        </div>
      )}

      {/* New Paper Trade Form */}
      {showForm && (
        <form className="trade-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="trade-form-header">
            <h3>Log Virtual Swing Trade</h3>
            {previewStats && (
              <div className="form-preview">
                <span className="is-down">Risk −{previewStats.riskPct.toFixed(2)}%</span>
                <span className="is-up">Reward +{previewStats.rewardPct.toFixed(2)}%</span>
                <span
                  className={
                    previewStats.rr !== null && previewStats.rr >= 2 ? 'is-up' : 'rr-warn'
                  }
                >
                  R:R {previewStats.rr !== null ? `${previewStats.rr.toFixed(2)}x` : 'Invalid'}
                </span>
              </div>
            )}
          </div>

          <div className="form-grid">
            <label className="form-field">
              <span>Ticker</span>
              <input
                type="text"
                list="nse-tickers"
                value={ticker}
                onChange={(e) => setTicker(e.target.value.toUpperCase())}
                placeholder="RELIANCE.NS"
                required
              />
              <datalist id="nse-tickers">
                {watchlist.map((item) => (
                  <option key={item.ticker} value={item.ticker}>
                    {item.name}
                  </option>
                ))}
                <option value="TMCV.NS">Tata Motors Limited (Commercial Vehicles)</option>
              </datalist>
            </label>

            <label className="form-field">
              <span>Strategy</span>
              <input
                type="text"
                value={strategyName}
                onChange={(e) => setStrategyName(e.target.value)}
                placeholder="Support Bounce"
                required
              />
            </label>

            <label className="form-field">
              <span>Call Type</span>
              <select
                value={callType}
                onChange={(e) => setCallType(e.target.value as TradeCallType)}
              >
                <option value="BUY">BUY</option>
                <option value="WATCH">WATCH</option>
              </select>
            </label>

            <label className="form-field">
              <span>Entry Date</span>
              <input
                type="date"
                value={createdAt}
                onChange={(e) => setCreatedAt(e.target.value)}
                required
              />
            </label>

            <label className="form-field">
              <span>Entry Price (₹)</span>
              <input
                type="number"
                step="0.05"
                min="0.05"
                value={entryPrice}
                onChange={(e) => setEntryPrice(e.target.value)}
                placeholder="1225.00"
                required
              />
            </label>

            <label className="form-field">
              <span>Stop-Loss (₹)</span>
              <input
                type="number"
                step="0.05"
                min="0.05"
                value={stopLoss}
                onChange={(e) => setStopLoss(e.target.value)}
                placeholder="1188.00"
                required
              />
            </label>

            <label className="form-field">
              <span>Target Price (₹)</span>
              <input
                type="number"
                step="0.05"
                min="0.05"
                value={targetPrice}
                onChange={(e) => setTargetPrice(e.target.value)}
                placeholder="1335.00"
                required
              />
            </label>

            <label className="form-field form-field-wide">
              <span>Reason / Notes</span>
              <input
                type="text"
                value={aiReason}
                onChange={(e) => setAiReason(e.target.value)}
                placeholder="Bouncing off 3-month support with expanding volume."
                maxLength={1000}
              />
            </label>
          </div>

          {formError && (
            <p className="inline-error" role="alert">
              {formError}
            </p>
          )}

          <div className="trade-form-actions">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setShowForm(false);
                setFormError(null);
              }}
              disabled={submitting}
            >
              Cancel
            </button>
            <button type="submit" className="btn-primary" disabled={submitting}>
              {submitting ? 'Saving…' : 'Save Paper Trade'}
            </button>
          </div>
        </form>
      )}

      {/* Table Card */}
      <section className="table-card" aria-label="Paper trades table">
        {loading ? (
          <div className="table-state" role="status">
            <div className="spinner" />
            <p className="overlay-sub">Loading paper trades from SQLite…</p>
          </div>
        ) : error ? (
          <div className="table-state" role="alert">
            <div className="error-icon" aria-hidden="true">
              !
            </div>
            <p className="overlay-title">Failed to load paper trades</p>
            <p className="overlay-sub">{error}</p>
            <button type="button" className="btn-retry" onClick={onRetry}>
              Retry
            </button>
          </div>
        ) : filteredTrades.length === 0 ? (
          <div className="table-state">
            <p className="overlay-title">
              {trades.length === 0
                ? 'No paper trades logged yet'
                : `No ${statusFilter} trades found`}
            </p>
            <p className="overlay-sub">
              {trades.length === 0
                ? 'Click "+ Log Paper Trade" above (or from any chart) to track entry, target, and stop-loss levels.'
                : 'Try switching the status filter above to view other trades.'}
            </p>
          </div>
        ) : (
          <div className="table-scroll">
            <table className="trades-table">
              <thead>
                <tr>
                  <th>Ticker / Strategy</th>
                  <th>Call</th>
                  <th className="num">Entry</th>
                  <th className="num">Stop-Loss</th>
                  <th className="num">Target</th>
                  <th className="num">R:R</th>
                  <th>Status</th>
                  <th>Opened</th>
                  <th>Closed</th>
                  <th className="num">PnL %</th>
                  <th className="actions-col">Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredTrades.map((trade) => {
                  const rr = computeRiskReward(
                    trade.entry_price,
                    trade.stop_loss,
                    trade.target_price
                  );
                  const isSelected = trade.id === selectedTradeId;
                  const isConfirming = confirmDeleteId === trade.id;

                  return (
                    <tr
                      key={trade.id}
                      className={`trade-row ${isSelected ? 'is-selected' : ''}`}
                      onClick={() => onSelectTrade(trade)}
                      title="Click to open chart with Entry, Target, and Stop-Loss lines"
                    >
                      <td>
                        <div className="trade-ticker-cell">
                          <span className="trade-symbol">{trade.ticker}</span>
                          <span className="trade-strategy">{trade.strategy_name}</span>
                        </div>
                        {trade.ai_reason && (
                          <span className="trade-reason" title={trade.ai_reason}>
                            {trade.ai_reason}
                          </span>
                        )}
                      </td>
                      <td>
                        <span className={`call-badge call-${trade.call_type.toLowerCase()}`}>
                          {trade.call_type}
                        </span>
                      </td>
                      <td className="num">{formatPrice(trade.entry_price)}</td>
                      <td className="num is-down">{formatPrice(trade.stop_loss)}</td>
                      <td className="num is-up">{formatPrice(trade.target_price)}</td>
                      <td className="num">{rr !== null ? `${rr.toFixed(2)}x` : '—'}</td>
                      <td>
                        <span className={`status-badge status-${trade.status.toLowerCase()}`}>
                          {trade.status}
                        </span>
                      </td>
                      <td className="date-cell">{trade.created_at}</td>
                      <td className="date-cell">{trade.closed_at ?? '—'}</td>
                      <td
                        className={`num ${
                          trade.pnl_percent === null
                            ? ''
                            : trade.pnl_percent >= 0
                              ? 'is-up'
                              : 'is-down'
                        }`}
                      >
                        {trade.pnl_percent !== null
                          ? `${trade.pnl_percent >= 0 ? '+' : ''}${trade.pnl_percent.toFixed(2)}%`
                          : '—'}
                      </td>
                      <td className="actions-col" onClick={(e) => e.stopPropagation()}>
                        {isConfirming ? (
                          <div className="delete-confirm">
                            <button
                              type="button"
                              className="btn-danger-xs"
                              onClick={() => void handleDelete(trade.id)}
                              disabled={deletingId === trade.id}
                            >
                              {deletingId === trade.id ? '…' : 'Yes'}
                            </button>
                            <button
                              type="button"
                              className="btn-ghost-xs"
                              onClick={() => setConfirmDeleteId(null)}
                              disabled={deletingId === trade.id}
                            >
                              No
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="btn-ghost-xs"
                            onClick={() => setConfirmDeleteId(trade.id)}
                            aria-label={`Delete trade ${trade.id} (${trade.ticker})`}
                          >
                            Delete
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="chart-footer">
          <span>
            Click any trade row to open its candlestick chart with Entry, Target &amp; Stop-Loss
            price lines.
          </span>
          <span>Evaluation runs strictly on trading days after entry date (SL checked first).</span>
        </div>
      </section>
    </div>
  );
}
