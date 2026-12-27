import { useEffect, useMemo, useState } from 'react';
import type {
  AIAnalysisResult,
  AISignal,
  AIStatus,
  PaperTrade,
  ScanCandidate,
  ScanResult,
  ScanUniverse,
  StrategyInfo,
} from '../services/api';

interface ScannerViewProps {
  strategies: StrategyInfo[];
  strategiesLoading: boolean;
  selectedStrategyId: string;
  onStrategyChange: (strategyId: string) => void;
  autoAnalyze: boolean;
  onAutoAnalyzeChange: (enabled: boolean) => void;
  scanStepMessage: string | null;
  result: ScanResult | null;
  aiResult: AIAnalysisResult | null;
  aiStatus: AIStatus | null;
  trades: PaperTrade[];
  loading: boolean;
  scanning: boolean;
  analyzing: boolean;
  error: string | null;
  aiError: string | null;
  universe: ScanUniverse;
  onUniverseChange: (universe: ScanUniverse) => void;
  onRunScan: () => Promise<void>;
  onProceedToAI: (tickers: string[]) => Promise<void>;
  onSelectCandidateChart: (candidate: ScanCandidate) => void;
  onTrackCandidate: (candidate: ScanCandidate) => void;
  onViewSignalChart: (signal: AISignal, returnTab?: 'scanner' | 'ai') => void;
  onTrackSignal: (signal: AISignal) => Promise<void>;
  onOpenAITab: () => void;
}

const priceFormatter = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function formatPrice(value: number | null): string {
  if (value === null) return '—';
  return `₹${priceFormatter.format(value)}`;
}

function formatScanTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(date);
}

function TrendBadge({ regime }: { regime: ScanCandidate['trend_regime'] }) {
  if (regime === 'above_ema200') {
    return <span className="trend-badge trend-up">&gt; EMA200</span>;
  }
  if (regime === 'sideways_range') {
    return <span className="trend-badge trend-flat">Sideways</span>;
  }
  return <span className="trend-badge trend-down">&lt; EMA200</span>;
}

function RuleChips({ candidate }: { candidate: ScanCandidate }) {
  const items = [
    { key: 'T', label: 'Trend (EMA200 / Sideways)', ok: candidate.rules.trend },
    { key: 'L', label: 'Near Support (1%–3%)', ok: candidate.rules.location },
    { key: 'G', label: 'Green Candle', ok: candidate.rules.green_candle },
    { key: 'R', label: 'RSI Curl (35–50)', ok: candidate.rules.rsi_curl },
    { key: 'V', label: 'Volume ≥ 1.2x', ok: candidate.rules.volume_ok },
    { key: 'RR', label: 'R:R ≥ 2.0 & 7–15% upside', ok: candidate.rules.rr_gate },
  ];
  return (
    <div className="rule-chips">
      {items.map((item) => (
        <span
          key={item.key}
          className={`rule-chip ${item.ok ? 'is-pass' : 'is-fail'}`}
          title={item.label}
        >
          {item.key}
        </span>
      ))}
    </div>
  );
}

export function ScannerView({
  strategies,
  strategiesLoading,
  selectedStrategyId,
  onStrategyChange,
  autoAnalyze,
  onAutoAnalyzeChange,
  scanStepMessage,
  result,
  aiResult,
  aiStatus,
  trades,
  loading,
  scanning,
  analyzing,
  error,
  aiError,
  universe,
  onUniverseChange,
  onRunScan,
  onProceedToAI,
  onSelectCandidateChart,
  onTrackCandidate,
  onViewSignalChart,
  onTrackSignal,
  onOpenAITab,
}: ScannerViewProps) {
  const isBusy = scanning || analyzing;
  const funnel = result?.funnel ?? null;

  const selectedStrategy = useMemo(
    () => strategies.find((s) => s.id === selectedStrategyId) ?? null,
    [strategies, selectedStrategyId]
  );

  // Stage 1 selectable list: qualified candidates if available, else near-misses (labeled clearly).
  const usingNearMissFallback = Boolean(
    result && result.candidates.length === 0 && result.near_misses.length > 0
  );
  const stage1Items: ScanCandidate[] = useMemo(() => {
    if (!result) return [];
    return result.candidates.length > 0 ? result.candidates : result.near_misses;
  }, [result]);

  const [selectedTickers, setSelectedTickers] = useState<string[]>([]);
  const [trackingTicker, setTrackingTicker] = useState<string | null>(null);
  const [trackError, setTrackError] = useState<string | null>(null);

  const stage1ResetKey = `${result?.run_id ?? ''}|${result?.scanned_at ?? ''}|${stage1Items.map((i) => i.ticker).join(',')}`;

  // Default every Stage 1 candidate checkbox to checked when a new scan arrives,
  // preserving custom checkbox selections across stage transitions of the same run.
  useEffect(() => {
    setSelectedTickers(stage1Items.map((item) => item.ticker));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage1ResetKey]);

  const selectedSet = useMemo(() => new Set(selectedTickers), [selectedTickers]);
  const allChecked = stage1Items.length > 0 && selectedTickers.length === stage1Items.length;

  const toggleAll = () => {
    if (allChecked) {
      setSelectedTickers([]);
    } else {
      setSelectedTickers(stage1Items.map((item) => item.ticker));
    }
  };

  const toggleTicker = (ticker: string) => {
    setSelectedTickers((prev) =>
      prev.includes(ticker) ? prev.filter((t) => t !== ticker) : [...prev, ticker]
    );
  };

  // Show the final AI signals list inside Scanner when it corresponds to this scan run.
  const matchingRunAI = useMemo(() => {
    if (!result || !aiResult) return null;
    if (result.run_id && aiResult.run_id && result.run_id === aiResult.run_id) {
      return aiResult;
    }
    if (result.stage === 'complete' && aiResult.signals.length > 0) {
      return aiResult;
    }
    return null;
  }, [result, aiResult]);

  const isAlreadyTracked = (sig: AISignal) =>
    trades.some(
      (t) =>
        t.ticker === sig.ticker &&
        t.created_at === sig.as_of_date &&
        t.status === 'ACTIVE'
    );

  const handleTrackSignalClick = async (sig: AISignal) => {
    setTrackError(null);
    setTrackingTicker(sig.ticker);
    try {
      await onTrackSignal(sig);
    } catch (err: unknown) {
      setTrackError(err instanceof Error ? err.message : 'Failed to log paper trade.');
    } finally {
      setTrackingTicker(null);
    }
  };

  const runButtonLabel = isBusy
    ? scanStepMessage || (analyzing ? 'Analyzing with AI…' : 'Scanning…')
    : autoAnalyze
      ? 'Run Scan & AI Analysis'
      : 'Run Python Scan';

  const canProceedToAI = Boolean(
    result?.run_id &&
      selectedTickers.length > 0 &&
      !isBusy &&
      (aiStatus?.configured ?? false)
  );

  const headerTitle = selectedStrategy?.name ?? 'Strategy A — Support Bounce';
  const headerSubtitle =
    selectedStrategy?.description ??
    'Deterministic rules: scipy S/R zones · 200-EMA trend · 1–3% above support · green candle + RSI(14) curl + vol ≥ 1.2x · R:R ≥ 2.0';

  return (
    <div className="trades-view">
      {/* Toolbar */}
      <section className="trades-toolbar scanner-toolbar">
        <div className="trades-toolbar-left">
          <div>
            <h2 className="trades-heading">{headerTitle}</h2>
            <p className="scanner-subtitle">{headerSubtitle}</p>
          </div>
        </div>

        <div className="scanner-controls">
          <div className="filter-group" role="group" aria-label="Scanner universe">
            <button
              type="button"
              className={`filter-btn ${universe === 'nifty200' ? 'is-active' : ''}`}
              onClick={() => onUniverseChange('nifty200')}
              disabled={isBusy}
              aria-pressed={universe === 'nifty200'}
            >
              Nifty 200
            </button>
            <button
              type="button"
              className={`filter-btn ${universe === 'watchlist' ? 'is-active' : ''}`}
              onClick={() => onUniverseChange('watchlist')}
              disabled={isBusy}
              aria-pressed={universe === 'watchlist'}
            >
              Watchlist (5)
            </button>
          </div>

          <label className="strategy-select-wrap" aria-label="Select scanning strategy">
            <span className="strategy-select-label">Strategy</span>
            <select
              className="strategy-select"
              value={selectedStrategyId}
              onChange={(e) => onStrategyChange(e.target.value)}
              disabled={isBusy || strategiesLoading}
            >
              {strategies.length === 0 ? (
                <option value="strategy_a">Strategy A — Support Bounce</option>
              ) : (
                strategies.map((s) => (
                  <option key={s.id} value={s.id} disabled={!s.enabled}>
                    {s.enabled ? s.name : `${s.name} (Coming soon)`}
                  </option>
                ))
              )}
            </select>
          </label>

          <button
            type="button"
            role="switch"
            aria-checked={autoAnalyze}
            className={`auto-toggle ${autoAnalyze ? 'is-on' : ''}`}
            onClick={() => onAutoAnalyzeChange(!autoAnalyze)}
            disabled={isBusy}
            title={
              autoAnalyze
                ? 'ON: Run Stage 1 technical scan and immediately run Stage 2 AI analysis'
                : 'OFF: Run Stage 1 only, review shortlisted candidates, and choose which to analyze'
            }
          >
            <span className="auto-toggle-track" aria-hidden="true">
              <span className="auto-toggle-thumb" />
            </span>
            <span className="auto-toggle-text">Auto Analyze</span>
          </button>

          <button
            type="button"
            className="btn-primary"
            onClick={() => void onRunScan()}
            disabled={isBusy || (selectedStrategy !== null && !selectedStrategy.enabled)}
          >
            {runButtonLabel}
          </button>
        </div>
      </section>

      {error && (
        <div className="inline-error" role="alert">
          {error}
        </div>
      )}

      {aiError && (
        <div className="inline-error" role="alert">
          {aiError}
        </div>
      )}

      {trackError && (
        <div className="inline-error" role="alert">
          {trackError}
        </div>
      )}

      {isBusy && (
        <div className="scan-progress" role="status" aria-live="polite">
          <div className="spinner" />
          <div>
            <strong>
              {scanStepMessage ||
                (analyzing
                  ? 'Step 2/2: Analyzing shortlisted stocks with AI…'
                  : `Step 1/2: Scanning ${universe === 'nifty200' ? 'Nifty 200' : 'Watchlist'}…`)}
            </strong>
            <p className="overlay-sub">
              {analyzing
                ? 'Fetching recent Yahoo Finance headlines and validating setups via Gemini structured output.'
                : 'Fetching 2 years of daily OHLCV candles via yfinance and clustering swing highs/lows with SciPy.'}
            </p>
          </div>
        </div>
      )}

      {/* Rule Funnel */}
      {funnel && (
        <section className="funnel-card" aria-label="Rule engine funnel counts">
          <div className="funnel-header">
            <div className="funnel-header-left">
              <span className="sidebar-title">Hybrid Funnel Stage Counts</span>
              <span
                className={`stage-pill ${
                  result?.stage === 'complete' ? 'stage-complete' : 'stage-technical'
                }`}
              >
                {result?.stage === 'complete' ? 'Stage 2 · Complete' : 'Stage 1 · Technical Done'}
              </span>
            </div>
            <span className="funnel-meta">
              {result?.strategy_name} ·{' '}
              {result?.universe === 'nifty200' ? 'Nifty 200 CSV' : 'Dev Watchlist'} ·{' '}
              {result ? formatScanTimestamp(result.scanned_at) : ''} · {result?.duration_seconds}s
            </span>
          </div>
          <div className="funnel-grid">
            <div className="funnel-step">
              <span className="funnel-label">Universe</span>
              <span className="funnel-value">{funnel.universe_count}</span>
            </div>
            <div className="funnel-step">
              <span className="funnel-label">Fetched (≥210d)</span>
              <span className="funnel-value">{funnel.fetched_count}</span>
            </div>
            <div className="funnel-step">
              <span className="funnel-label">Trend OK</span>
              <span className="funnel-value">{funnel.passed_trend}</span>
            </div>
            <div className="funnel-step">
              <span className="funnel-label">Near Support</span>
              <span className="funnel-value">{funnel.passed_location}</span>
            </div>
            <div className="funnel-step">
              <span className="funnel-label">Confirmed</span>
              <span className="funnel-value">{funnel.passed_confirmation}</span>
            </div>
            <div className="funnel-step is-highlight">
              <span className="funnel-label">R:R ≥ 2.0</span>
              <span className="funnel-value">{funnel.passed_rr_gate}</span>
            </div>
          </div>
          {result && result.errors.length > 0 && (
            <ul className="eval-errors scanner-warnings">
              {result.errors.map((errMsg) => (
                <li key={errMsg}>{errMsg}</li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* Final AI Signals (shown inline once Stage 2 finishes for this scan) */}
      {matchingRunAI && matchingRunAI.signals.length > 0 && (
        <section className="table-card" aria-label="Final AI signals">
          <div className="section-bar">
            <div className="stage-bar-left">
              <h3 className="section-title">
                Final AI Signals · {matchingRunAI.signals.length}
              </h3>
              <span className="stage-pill stage-complete">
                {matchingRunAI.source === 'candidates' ? 'Qualified Setups' : 'Near-Miss Setups'} ·{' '}
                {matchingRunAI.model}
              </span>
            </div>
            <button type="button" className="btn-ghost-xs" onClick={onOpenAITab}>
              Open Daily AI Signals Tab
            </button>
          </div>

          {matchingRunAI.warnings.length > 0 && (
            <div className="eval-banner is-warning scanner-inline-warning">
              <ul className="eval-errors">
                {matchingRunAI.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="scanner-ai-grid">
            {matchingRunAI.signals.map((sig) => {
              const tracked = isAlreadyTracked(sig);
              const isTracking = trackingTicker === sig.ticker;
              const canTrack = sig.call !== 'SKIP';

              return (
                <article
                  key={`${sig.id ?? sig.ticker}`}
                  className={`signal-card signal-${sig.call.toLowerCase()}`}
                >
                  <div className="signal-card-top">
                    <div>
                      <div className="trade-ticker-cell">
                        <span className="signal-ticker">{sig.ticker}</span>
                        <span className={`call-badge call-${sig.call.toLowerCase()}`}>
                          {sig.call}
                        </span>
                      </div>
                      <span className="signal-company">
                        {sig.name}
                        {sig.sector ? ` · ${sig.sector}` : ''}
                      </span>
                    </div>

                    <div className="confidence-box">
                      <span className="confidence-label">Confidence</span>
                      <span className="confidence-value">{sig.confidence}/10</span>
                      <div className="confidence-track" aria-hidden="true">
                        <div
                          className={`confidence-fill call-fill-${sig.call.toLowerCase()}`}
                          style={{ width: `${Math.min(100, sig.confidence * 10)}%` }}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="signal-levels">
                    <div className="signal-level">
                      <span className="kpi-label">Entry Zone</span>
                      <strong>{sig.entry_zone}</strong>
                    </div>
                    <div className="signal-level">
                      <span className="kpi-label">Stop-Loss</span>
                      <strong className="is-down">{formatPrice(sig.stop_loss)}</strong>
                    </div>
                    <div className="signal-level">
                      <span className="kpi-label">Target</span>
                      <strong className="is-up">{formatPrice(sig.target)}</strong>
                    </div>
                    <div className="signal-level">
                      <span className="kpi-label">R:R</span>
                      <strong>
                        {sig.risk_reward !== null ? `${sig.risk_reward.toFixed(2)}x` : '—'}
                      </strong>
                    </div>
                  </div>

                  <p className="signal-reason">{sig.reason}</p>

                  <div className="signal-actions">
                    <button
                      type="button"
                      className="btn-secondary btn-compact"
                      onClick={() => onViewSignalChart(sig, 'scanner')}
                    >
                      View
                    </button>

                    {canTrack ? (
                      <button
                        type="button"
                        className={tracked ? 'btn-tracked btn-compact' : 'btn-primary btn-compact'}
                        onClick={() => void handleTrackSignalClick(sig)}
                        disabled={tracked || isTracking}
                      >
                        {tracked
                          ? 'Tracked ✓'
                          : isTracking
                            ? 'Logging…'
                            : 'Track as Paper Trade'}
                      </button>
                    ) : (
                      <span className="skip-note">Skipped by AI Analyst</span>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* Stage 1 — Shortlisted Candidates with selection checkboxes */}
      <section className="table-card" aria-label="Stage 1 shortlisted candidates">
        <div className="section-bar">
          <div className="stage-bar-left">
            <h3 className="section-title">
              Stage 1 — Shortlisted Candidates
              {result ? ` · ${stage1Items.length}` : ''}
            </h3>
            {usingNearMissFallback && (
              <span className="badge badge-warn">
                0 strict matches — showing Near-Miss Watch (3/4 rules)
              </span>
            )}
          </div>

          <div className="stage-bar-actions">
            {stage1Items.length > 0 && (
              <button
                type="button"
                className="btn-primary btn-compact"
                onClick={() => void onProceedToAI(selectedTickers)}
                disabled={!canProceedToAI}
                title={
                  !(aiStatus?.configured ?? false)
                    ? 'Configure GEMINI_API_KEY in backend/.env to run Stage 2'
                    : selectedTickers.length === 0
                      ? 'Select at least one stock'
                      : 'Run Gemini Stage 2 analysis on selected stocks only'
                }
              >
                {analyzing
                  ? `Analyzing ${selectedTickers.length} selected…`
                  : `Proceed to AI Analysis (${selectedTickers.length} selected)`}
              </button>
            )}
          </div>
        </div>

        {loading ? (
          <div className="table-state" role="status">
            <div className="spinner" />
            <p className="overlay-sub">Loading last scan result…</p>
          </div>
        ) : !result ? (
          <div className="table-state">
            <p className="overlay-title">No scan run yet</p>
            <p className="overlay-sub">
              Pick a strategy and click &quot;{autoAnalyze ? 'Run Scan & AI Analysis' : 'Run Python Scan'}
              &quot; above to scan the Nifty 200 CSV or dev watchlist.
            </p>
          </div>
        ) : stage1Items.length === 0 ? (
          <div className="table-state">
            <p className="overlay-title">0 stocks shortlisted in this scan</p>
            <p className="overlay-sub">
              Strict EOD filtering intentionally rejects noisy markets. Re-run after market close
              (post 3:30 PM IST) or try the other universe option.
            </p>
          </div>
        ) : (
          <div className="table-scroll">
            <table className="trades-table">
              <thead>
                <tr>
                  <th className="check-col">
                    <input
                      type="checkbox"
                      aria-label="Select all shortlisted candidates"
                      checked={allChecked}
                      onChange={toggleAll}
                      disabled={isBusy}
                    />
                  </th>
                  <th>Ticker / Sector</th>
                  {usingNearMissFallback && <th>Rules</th>}
                  <th>Trend</th>
                  <th className="num">Price</th>
                  <th>Support</th>
                  <th>Resistance</th>
                  <th className="num">RSI(14)</th>
                  <th className="num">Vol</th>
                  <th className="num">R:R</th>
                  <th className="actions-col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {stage1Items.map((cand) => {
                  const checked = selectedSet.has(cand.ticker);
                  return (
                    <tr
                      key={cand.ticker}
                      className={`trade-row ${checked ? 'is-checked' : ''}`}
                      onClick={() => onSelectCandidateChart(cand)}
                    >
                      <td className="check-col" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${cand.ticker} for AI analysis`}
                          checked={checked}
                          onChange={() => toggleTicker(cand.ticker)}
                          disabled={isBusy}
                        />
                      </td>
                      <td>
                        <div className="trade-ticker-cell">
                          <span className="trade-symbol">{cand.ticker}</span>
                          <span className="trade-strategy">{cand.sector}</span>
                        </div>
                        <span className="trade-reason" title={cand.name}>
                          {cand.name}
                        </span>
                        {usingNearMissFallback && cand.failed_rules.length > 0 && (
                          <span className="miss-inline">{cand.failed_rules.join(' · ')}</span>
                        )}
                      </td>
                      {usingNearMissFallback && (
                        <td>
                          <RuleChips candidate={cand} />
                        </td>
                      )}
                      <td>
                        <TrendBadge regime={cand.trend_regime} />
                      </td>
                      <td className="num">{formatPrice(cand.close)}</td>
                      <td className="date-cell">
                        {cand.support_zone
                          ? `₹${cand.support_zone.low.toFixed(0)}–${cand.support_zone.high.toFixed(0)} (${cand.support_zone.touches}x${cand.distance_from_support_pct !== null ? `, +${cand.distance_from_support_pct.toFixed(1)}%` : ''})`
                          : '—'}
                      </td>
                      <td className="date-cell">
                        {cand.resistance_zone
                          ? `₹${cand.resistance_zone.low.toFixed(0)}–${cand.resistance_zone.high.toFixed(0)} (${cand.resistance_zone.touches}x)`
                          : '—'}
                      </td>
                      <td className="num">
                        {cand.rsi_prev.toFixed(1)}→{cand.rsi_curr.toFixed(1)}
                      </td>
                      <td className={`num ${cand.rules.volume_ok ? 'is-up' : ''}`}>
                        {cand.volume_ratio.toFixed(2)}x
                      </td>
                      <td className={`num ${cand.rules.rr_gate ? 'is-up' : ''}`}>
                        {cand.risk_reward !== null ? `${cand.risk_reward.toFixed(2)}x` : '—'}
                      </td>
                      <td className="actions-col" onClick={(e) => e.stopPropagation()}>
                        <div className="delete-confirm">
                          <button
                            type="button"
                            className="btn-ghost-xs"
                            onClick={() => onSelectCandidateChart(cand)}
                          >
                            View
                          </button>
                          <button
                            type="button"
                            className="btn-primary-xs"
                            onClick={() => onTrackCandidate(cand)}
                          >
                            Track
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Diagnostic Near-Miss table when strict qualified candidates already exist */}
      {result && result.candidates.length > 0 && result.near_misses.length > 0 && (
        <section className="table-card" aria-label="Near-miss setups">
          <div className="section-bar">
            <h3 className="section-title">
              Near-Miss Watch (3 of 4 Rule Groups Passed) · {result.near_misses.length}
            </h3>
            <span className="section-hint">Diagnostic view — not qualified BUY signals</span>
          </div>
          <div className="table-scroll">
            <table className="trades-table">
              <thead>
                <tr>
                  <th>Ticker / Name</th>
                  <th>Rules</th>
                  <th>Trend</th>
                  <th className="num">Close</th>
                  <th>Support Zone</th>
                  <th className="num">RSI(14)</th>
                  <th className="num">Vol</th>
                  <th>Missing Condition(s)</th>
                  <th className="actions-col">View</th>
                </tr>
              </thead>
              <tbody>
                {result.near_misses.map((cand) => (
                  <tr
                    key={cand.ticker}
                    className="trade-row"
                    onClick={() => onSelectCandidateChart(cand)}
                  >
                    <td>
                      <div className="trade-ticker-cell">
                        <span className="trade-symbol">{cand.ticker}</span>
                      </div>
                      <span className="trade-reason" title={cand.name}>
                        {cand.name}
                      </span>
                    </td>
                    <td>
                      <RuleChips candidate={cand} />
                    </td>
                    <td>
                      <TrendBadge regime={cand.trend_regime} />
                    </td>
                    <td className="num">{formatPrice(cand.close)}</td>
                    <td className="date-cell">
                      {cand.support_zone
                        ? `₹${cand.support_zone.low.toFixed(0)}–${cand.support_zone.high.toFixed(0)} (${cand.support_zone.touches}x)`
                        : '—'}
                    </td>
                    <td className="num">
                      {cand.rsi_prev.toFixed(1)}→{cand.rsi_curr.toFixed(1)}
                    </td>
                    <td className={`num ${cand.rules.volume_ok ? 'is-up' : ''}`}>
                      {cand.volume_ratio.toFixed(2)}x
                    </td>
                    <td className="miss-reason">{cand.failed_rules.join(' · ')}</td>
                    <td className="actions-col" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="btn-ghost-xs"
                        onClick={() => onSelectCandidateChart(cand)}
                      >
                        View
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
