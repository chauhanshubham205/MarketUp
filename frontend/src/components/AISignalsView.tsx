import { useState } from 'react';
import type {
  AIAnalysisResult,
  AISignal,
  AISourceType,
  AIStatus,
  PaperTrade,
  ScanResult,
} from '../services/api';

interface AISignalsViewProps {
  status: AIStatus | null;
  result: AIAnalysisResult | null;
  scanResult: ScanResult | null;
  trades: PaperTrade[];
  loading: boolean;
  analyzing: boolean;
  error: string | null;
  source: AISourceType;
  onSourceChange: (source: AISourceType) => void;
  onRunAnalysis: () => Promise<void>;
  onTrackSignal: (signal: AISignal) => Promise<void>;
  onViewSignalChart: (signal: AISignal) => void;
  onGoToScanner: () => void;
}

const priceFormatter = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function formatPrice(value: number): string {
  return `₹${priceFormatter.format(value)}`;
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata',
  }).format(date);
}

export function AISignalsView({
  status,
  result,
  scanResult,
  trades,
  loading,
  analyzing,
  error,
  source,
  onSourceChange,
  onRunAnalysis,
  onTrackSignal,
  onViewSignalChart,
  onGoToScanner,
}: AISignalsViewProps) {
  const [trackingTicker, setTrackingTicker] = useState<string | null>(null);
  const [trackError, setTrackError] = useState<string | null>(null);
  const [expandedNews, setExpandedNews] = useState<Record<string, boolean>>({});

  const qualifiedCount = scanResult?.candidates.length ?? 0;
  const nearMissCount = scanResult?.near_misses.length ?? 0;
  const selectedPoolCount = source === 'candidates' ? qualifiedCount : nearMissCount;

  const isAlreadyTracked = (sig: AISignal) =>
    trades.some(
      (t) =>
        t.ticker === sig.ticker &&
        t.created_at === sig.as_of_date &&
        t.status === 'ACTIVE'
    );

  const handleTrackClick = async (sig: AISignal) => {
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

  const toggleNews = (ticker: string) => {
    setExpandedNews((prev) => ({ ...prev, [ticker]: !prev[ticker] }));
  };

  return (
    <div className="trades-view">
      {/* Toolbar */}
      <section className="trades-toolbar">
        <div className="trades-toolbar-left">
          <div>
            <h2 className="trades-heading">Daily AI Signals</h2>
            <p className="scanner-subtitle">
              Gemini structured JSON analyst validating Phase 3 setups against recent news headlines
            </p>
          </div>
        </div>

        <div className="trades-toolbar-actions">
          {status && (
            <span className={`badge ${status.configured ? 'badge-live' : 'badge-warn'}`}>
              {status.configured ? `${status.model} · Key Ready` : `${status.model} · Key Missing`}
            </span>
          )}

          <div className="filter-group" role="group" aria-label="AI analyst input pool">
            <button
              type="button"
              className={`filter-btn ${source === 'candidates' ? 'is-active' : ''}`}
              onClick={() => onSourceChange('candidates')}
              disabled={analyzing}
              aria-pressed={source === 'candidates'}
            >
              Qualified ({qualifiedCount})
            </button>
            <button
              type="button"
              className={`filter-btn ${source === 'near_misses' ? 'is-active' : ''}`}
              onClick={() => onSourceChange('near_misses')}
              disabled={analyzing}
              aria-pressed={source === 'near_misses'}
            >
              Near-Miss ({nearMissCount})
            </button>
          </div>

          <button
            type="button"
            className="btn-primary"
            onClick={() => void onRunAnalysis()}
            disabled={analyzing || !status?.configured || !scanResult || selectedPoolCount === 0}
          >
            {analyzing ? 'Analyzing with Gemini…' : 'Run AI Analyst'}
          </button>
        </div>
      </section>

      {/* Setup notice when GEMINI_API_KEY is not configured yet */}
      {status && !status.configured && (
        <section className="ai-setup-card" role="note">
          <div className="ai-setup-title">Add your free-tier Gemini API key to activate Phase 4</div>
          <p className="overlay-sub">
            1. Copy <code>backend/.env.example</code> to <code>backend/.env</code> (gitignored).
            <br />
            2. Set <code>GEMINI_API_KEY=your_google_ai_studio_key</code> (optional:{' '}
            <code>GEMINI_MODEL=gemini-3.5-flash-lite</code>).
            <br />
            3. Refresh this tab — no code changes needed.
          </p>
        </section>
      )}

      {!scanResult && (
        <div className="eval-banner is-warning">
          No Strategy A scan results yet.{' '}
          <button type="button" className="btn-ghost-xs" onClick={onGoToScanner}>
            Open Scanner
          </button>{' '}
          and run a scan first so the AI analyst has shortlisted candidates to review.
        </div>
      )}

      {error && (
        <div className="inline-error" role="alert">
          {error}
        </div>
      )}

      {trackError && (
        <div className="inline-error" role="alert">
          {trackError}
        </div>
      )}

      {analyzing && (
        <div className="scan-progress" role="status">
          <div className="spinner" />
          <div>
            <strong>Validating {selectedPoolCount} setup(s) with Gemini…</strong>
            <p className="overlay-sub">
              Fetching 3–5 recent Yahoo Finance news headlines per ticker and enforcing the strict
              Pydantic JSON schema.
            </p>
          </div>
        </div>
      )}

      {/* Results meta strip */}
      {result && (
        <div className="ai-meta-bar">
          <span>
            <strong>{result.count}</strong> signal{result.count === 1 ? '' : 's'} ·{' '}
            {result.source === 'candidates' ? 'Qualified Strategy A' : 'Near-Miss Watch'} · Model{' '}
            <code>{result.model}</code>
          </span>
          <span>{formatTimestamp(result.analyzed_at)}</span>
        </div>
      )}

      {result && result.warnings.length > 0 && (
        <div className="eval-banner is-warning">
          <ul className="eval-errors">
            {result.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Signals Grid */}
      {loading ? (
        <div className="table-card">
          <div className="table-state" role="status">
            <div className="spinner" />
            <p className="overlay-sub">Loading Daily AI Signals…</p>
          </div>
        </div>
      ) : !result ? (
        <div className="table-card">
          <div className="table-state">
            <p className="overlay-title">No AI signals generated yet</p>
            <p className="overlay-sub">
              Once your Gemini API key is set in <code>backend/.env</code> and a Strategy A scan has
              completed, click &quot;Run AI Analyst&quot; to get structured BUY / WATCH / SKIP calls
              with 1-click paper-trade tracking.
            </p>
          </div>
        </div>
      ) : result.signals.length === 0 ? (
        <div className="table-card">
          <div className="table-state">
            <p className="overlay-title">Gemini returned 0 signals</p>
            <p className="overlay-sub">Try re-running the AI analyst after a fresh scan.</p>
          </div>
        </div>
      ) : (
        <section className="signals-grid" aria-label="Daily AI Signals cards">
          {result.signals.map((sig) => {
            const tracked = isAlreadyTracked(sig);
            const isTracking = trackingTicker === sig.ticker;
            const newsOpen = Boolean(expandedNews[sig.ticker]);
            const canTrack = sig.call !== 'SKIP';

            return (
              <article
                key={sig.ticker}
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
                    <strong>{sig.risk_reward !== null ? `${sig.risk_reward.toFixed(2)}x` : '—'}</strong>
                  </div>
                </div>

                <p className="signal-reason">{sig.reason}</p>

                {sig.news_headlines.length > 0 && (
                  <div className="signal-news">
                    <button
                      type="button"
                      className="news-toggle"
                      onClick={() => toggleNews(sig.ticker)}
                      aria-expanded={newsOpen}
                    >
                      {newsOpen ? 'Hide' : 'Show'} {sig.news_headlines.length} news headline
                      {sig.news_headlines.length === 1 ? '' : 's'} sent to Gemini
                    </button>
                    {newsOpen && (
                      <ul className="news-list">
                        {sig.news_headlines.map((headline) => (
                          <li key={headline}>{headline}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                <div className="signal-actions">
                  <button
                    type="button"
                    className="btn-secondary btn-compact"
                    onClick={() => onViewSignalChart(sig)}
                  >
                    View
                  </button>

                  {canTrack ? (
                    <button
                      type="button"
                      className={tracked ? 'btn-tracked btn-compact' : 'btn-primary btn-compact'}
                      onClick={() => void handleTrackClick(sig)}
                      disabled={tracked || isTracking}
                    >
                      {tracked
                        ? 'Tracked in Paper Trades ✓'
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
        </section>
      )}
    </div>
  );
}
