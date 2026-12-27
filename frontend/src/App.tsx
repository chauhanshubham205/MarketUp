import { useCallback, useEffect, useMemo, useState } from 'react';
import { AISignalsView } from './components/AISignalsView';
import { ScannerView } from './components/ScannerView';
import { StockChart } from './components/StockChart';
import { TradeTable, type TradeFormPrefill } from './components/TradeTable';
import {
  createTrade,
  deleteTrade,
  evaluateTrades,
  explainCandidate,
  explainSignal,
  fetchAISignals,
  fetchAIStatus,
  fetchCandles,
  fetchScannerResults,
  fetchStrategies,
  fetchTrades,
  fetchWatchlist,
  runAIAnalysis,
  runScanAnalyze,
  runTechnicalScan,
  type AIAnalysisResult,
  type AISignal,
  type AISourceType,
  type AIStatus,
  type Candle,
  type ChartPeriod,
  type PaperTrade,
  type PaperTradeCreateInput,
  type ScanCandidate,
  type ScanResult,
  type ScanUniverse,
  type StrategyInfo,
  type SwingExplanation,
  type TradeEvaluateResponse,
  type TradeSummary,
  type WatchlistItem,
} from './services/api';

type ActiveTab = 'chart' | 'scanner' | 'ai' | 'trades';

const AUTO_ANALYZE_STORAGE_KEY = 'marketup:autoAnalyze';

function readStoredAutoAnalyze(): boolean {
  try {
    const raw = window.localStorage.getItem(AUTO_ANALYZE_STORAGE_KEY);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
    // Ignore storage access errors in restricted browser contexts.
  }
  return true;
}

interface CachedExplanationEntry {
  explanation: SwingExplanation;
  cached: boolean;
  model: string;
}

function getCandidateExplainKey(candidate: ScanCandidate, strategyId: string): string {
  const entry = (candidate.entry_price || candidate.close).toFixed(2);
  const sl = candidate.stop_loss.toFixed(2);
  const target = (candidate.target_price ?? 0).toFixed(2);
  return `cand:${strategyId}:${candidate.ticker}:${candidate.as_of_date}:${entry}:${sl}:${target}`;
}

function getSignalExplainKey(signal: AISignal): string {
  if (signal.id && signal.id > 0) return `sig:${signal.id}`;
  return `sig-fallback:${signal.ticker}:${signal.as_of_date}:${signal.entry_price}:${signal.stop_loss}:${signal.target}`;
}

function computeTargetPct(entry: number, target: number | null): string | null {
  if (!target || entry <= 0) return null;
  const pct = ((target - entry) / entry) * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

const PERIOD_OPTIONS: { value: ChartPeriod; label: string }[] = [
  { value: '3mo', label: '3M' },
  { value: '6mo', label: '6M' },
  { value: '1y', label: '1Y' },
  { value: '2y', label: '2Y' },
];

const EMPTY_SUMMARY: TradeSummary = {
  total_count: 0,
  active_count: 0,
  win_count: 0,
  loss_count: 0,
  expired_count: 0,
  win_rate: null,
  avg_return: null,
};

const priceFormatter = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const volumeFormatter = new Intl.NumberFormat('en-IN', {
  notation: 'compact',
  maximumFractionDigits: 2,
});

function formatPrice(value: number): string {
  return `₹${priceFormatter.format(value)}`;
}

function formatVolume(value: number): string {
  return volumeFormatter.format(value);
}

function stripSuffix(ticker: string): string {
  return ticker.replace(/\.NS$/i, '');
}

function computeRiskReward(entry: number, stopLoss: number, target: number): string {
  const risk = entry - stopLoss;
  const reward = target - entry;
  if (risk <= 0 || reward <= 0) return '—';
  return `${(reward / risk).toFixed(2)}x`;
}

export function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('chart');

  const [watchlist, setWatchlist] = useState<WatchlistItem[]>([]);
  const [watchlistLoading, setWatchlistLoading] = useState(true);
  const [watchlistError, setWatchlistError] = useState<string | null>(null);
  const [watchlistRetryCount, setWatchlistRetryCount] = useState(0);

  const [selectedTicker, setSelectedTicker] = useState<string | null>(null);
  const [period, setPeriod] = useState<ChartPeriod>('1y');

  const [candles, setCandles] = useState<Candle[]>([]);
  const [candlesLoading, setCandlesLoading] = useState(false);
  const [candlesError, setCandlesError] = useState<string | null>(null);
  const [candlesRetryCount, setCandlesRetryCount] = useState(0);

  const [hoverInfo, setHoverInfo] = useState<{
    candle: Candle;
    prevClose: number | null;
  } | null>(null);

  // Paper Trades state (Phase 2)
  const [trades, setTrades] = useState<PaperTrade[]>([]);
  const [tradeSummary, setTradeSummary] = useState<TradeSummary>(EMPTY_SUMMARY);
  const [tradesLoading, setTradesLoading] = useState(true);
  const [tradesError, setTradesError] = useState<string | null>(null);
  const [tradesRetryCount, setTradesRetryCount] = useState(0);
  const [evaluating, setEvaluating] = useState(false);
  const [evaluateResult, setEvaluateResult] = useState<TradeEvaluateResponse | null>(null);
  const [selectedTrade, setSelectedTrade] = useState<PaperTrade | null>(null);
  const [formOpenRequestId, setFormOpenRequestId] = useState(0);
  const [prefillDraft, setPrefillDraft] = useState<TradeFormPrefill | null>(null);

  // Scanner state (Phase 3 + Strategy Registry + 2-Stage Control)
  const [strategies, setStrategies] = useState<StrategyInfo[]>([]);
  const [strategiesLoading, setStrategiesLoading] = useState(true);
  const [selectedStrategyId, setSelectedStrategyId] = useState('strategy_a');
  const [autoAnalyze, setAutoAnalyze] = useState<boolean>(readStoredAutoAnalyze);
  const [scanStepMessage, setScanStepMessage] = useState<string | null>(null);
  const [scanUniverse, setScanUniverse] = useState<ScanUniverse>('nifty200');
  const [scanResult, setScanResult] = useState<ScanResult | null>(null);
  const [scanLoading, setScanLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [selectedScanCandidate, setSelectedScanCandidate] = useState<ScanCandidate | null>(null);

  // Daily AI Signals state (Phase 4)
  const [aiStatus, setAiStatus] = useState<AIStatus | null>(null);
  const [aiResult, setAiResult] = useState<AIAnalysisResult | null>(null);
  const [aiSource, setAiSource] = useState<AISourceType>('candidates');
  const [aiLoading, setAiLoading] = useState(true);
  const [aiAnalyzing, setAiAnalyzing] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);

  // Signal / Candidate View + "Why this trade?" mini explanation cache
  const [selectedChartSignal, setSelectedChartSignal] = useState<AISignal | null>(null);
  const [chartReturnTab, setChartReturnTab] = useState<'scanner' | 'ai' | 'trades'>('trades');
  const [whyPanelOpen, setWhyPanelOpen] = useState(false);
  const [whyLoading, setWhyLoading] = useState(false);
  const [whyError, setWhyError] = useState<string | null>(null);
  const [explainCache, setExplainCache] = useState<Record<string, CachedExplanationEntry>>({});

  useEffect(() => {
    try {
      window.localStorage.setItem(AUTO_ANALYZE_STORAGE_KEY, String(autoAnalyze));
    } catch {
      // Ignore storage errors.
    }
  }, [autoAnalyze]);

  useEffect(() => {
    const controller = new AbortController();
    setStrategiesLoading(true);
    fetchStrategies(controller.signal)
      .then((list) => {
        setStrategies(list);
        setSelectedStrategyId((curr) => {
          const match = list.find((item) => item.id === curr && item.enabled);
          if (match) return curr;
          return list.find((item) => item.enabled)?.id ?? 'strategy_a';
        });
      })
      .catch(() => {
        // Fallback to Strategy A if /api/strategies is briefly unreachable.
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setStrategiesLoading(false);
        }
      });

    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setWatchlistLoading(true);
    setWatchlistError(null);

    fetchWatchlist(controller.signal)
      .then((items) => {
        setWatchlist(items);
        setSelectedTicker((current) => current ?? (items[0]?.ticker ?? null));
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : 'Unable to load watchlist.';
        setWatchlistError(message);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setWatchlistLoading(false);
        }
      });

    return () => controller.abort();
  }, [watchlistRetryCount]);

  useEffect(() => {
    const controller = new AbortController();
    setTradesLoading(true);
    setTradesError(null);

    fetchTrades(controller.signal)
      .then((data) => {
        setTrades(data.trades);
        setTradeSummary(data.summary);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : 'Unable to load paper trades.';
        setTradesError(message);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setTradesLoading(false);
        }
      });

    return () => controller.abort();
  }, [tradesRetryCount]);

  useEffect(() => {
    const controller = new AbortController();
    setScanLoading(true);
    setScanError(null);

    fetchScannerResults(controller.signal)
      .then((res) => {
        if (res.has_scan && res.result) {
          setScanResult(res.result);
          if (res.result.candidates.length === 0 && res.result.near_misses.length > 0) {
            setAiSource('near_misses');
          }
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : 'Unable to load last scan.';
        setScanError(message);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setScanLoading(false);
        }
      });

    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setAiLoading(true);
    setAiError(null);

    Promise.all([
      fetchAIStatus(controller.signal),
      fetchAISignals(controller.signal),
    ])
      .then(([statusRes, signalsRes]) => {
        setAiStatus(statusRes);
        if (signalsRes.has_signals && signalsRes.result) {
          setAiResult(signalsRes.result);
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : 'Unable to load AI analyst status.';
        setAiError(message);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setAiLoading(false);
        }
      });

    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!selectedTicker) return;

    const controller = new AbortController();
    setCandlesLoading(true);
    setCandlesError(null);
    setCandles([]);
    setHoverInfo(null);

    fetchCandles(selectedTicker, period, controller.signal)
      .then((data) => {
        setCandles(data);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : 'Failed to load candle data.';
        setCandlesError(message);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setCandlesLoading(false);
        }
      });

    return () => controller.abort();
  }, [selectedTicker, period, candlesRetryCount]);

  const handleCrosshairCandle = useCallback(
    (candle: Candle | null, prevClose: number | null) => {
      if (!candle) {
        setHoverInfo(null);
        return;
      }
      setHoverInfo({ candle, prevClose });
    },
    []
  );

  const handleWatchlistClick = useCallback((ticker: string) => {
    setSelectedTicker(ticker);
    setSelectedTrade((current) => (current && current.ticker === ticker ? current : null));
    setSelectedScanCandidate((current) => (current && current.ticker === ticker ? current : null));
    setSelectedChartSignal((current) => (current && current.ticker === ticker ? current : null));
    setWhyPanelOpen(false);
    setWhyError(null);
  }, []);

  const refreshTrades = useCallback(async () => {
    const data = await fetchTrades();
    setTrades(data.trades);
    setTradeSummary(data.summary);
    setSelectedTrade((current) =>
      current ? (data.trades.find((t) => t.id === current.id) ?? null) : null
    );
  }, []);

  const handleCreateTrade = useCallback(
    async (payload: PaperTradeCreateInput) => {
      await createTrade(payload);
      await refreshTrades();
    },
    [refreshTrades]
  );

  const handleEvaluateTrades = useCallback(async () => {
    setEvaluating(true);
    setTradesError(null);
    try {
      const result = await evaluateTrades();
      setEvaluateResult(result);
      await refreshTrades();
    } catch (err: unknown) {
      setTradesError(err instanceof Error ? err.message : 'Evaluation failed.');
    } finally {
      setEvaluating(false);
    }
  }, [refreshTrades]);

  const handleDeleteTrade = useCallback(
    async (tradeId: number) => {
      await deleteTrade(tradeId);
      setSelectedTrade((current) => (current?.id === tradeId ? null : current));
      await refreshTrades();
    },
    [refreshTrades]
  );

  const handleSelectTradeFromTable = useCallback((trade: PaperTrade) => {
    setSelectedScanCandidate(null);
    setSelectedChartSignal(null);
    setSelectedTrade(trade);
    setChartReturnTab('trades');
    setWhyPanelOpen(false);
    setWhyError(null);
    setSelectedTicker(trade.ticker);
    setActiveTab('chart');
  }, []);

  const handleLogTradeFromChart = useCallback(() => {
    setPrefillDraft(null);
    setActiveTab('trades');
    setFormOpenRequestId((id) => id + 1);
  }, []);

  const handleRunScan = useCallback(async () => {
    const universeLabel = scanUniverse === 'nifty200' ? 'Nifty 200' : 'Watchlist';
    setScanning(true);
    setScanError(null);
    setAiError(null);
    setScanStepMessage(`Step 1/2: Scanning ${universeLabel}…`);

    let techResult: ScanResult | null = null;
    try {
      techResult = await runTechnicalScan(scanUniverse, selectedStrategyId, 10);
      setScanResult(techResult);
      if (techResult.candidates.length > 0) {
        setAiSource('candidates');
      } else if (techResult.near_misses.length > 0) {
        setAiSource('near_misses');
      }
    } catch (err: unknown) {
      setScanError(err instanceof Error ? err.message : 'Scan failed.');
      setScanStepMessage(null);
      setScanning(false);
      return;
    } finally {
      setScanning(false);
    }

    if (!autoAnalyze || !techResult?.run_id) {
      setScanStepMessage(null);
      return;
    }

    const strictCount = techResult.candidates.length;
    const nearCount = techResult.near_misses.length;
    if (strictCount === 0 && nearCount === 0) {
      setScanStepMessage(null);
      return;
    }

    const effectiveSource: AISourceType = strictCount > 0 ? 'candidates' : 'near_misses';
    const targetCount = strictCount > 0 ? strictCount : nearCount;
    setAiAnalyzing(true);
    setScanStepMessage(
      strictCount > 0
        ? `Step 2/2: Analyzing ${targetCount} shortlisted stock${targetCount === 1 ? '' : 's'} with AI…`
        : `Step 2/2: 0 strict matches — analyzing ${targetCount} near-miss setup${targetCount === 1 ? '' : 's'} with AI…`
    );

    try {
      const stage2 = await runScanAnalyze(techResult.run_id, undefined, effectiveSource);
      setAiResult(stage2);
      setScanResult((curr) =>
        curr && curr.run_id === techResult?.run_id ? { ...curr, stage: 'complete' } : curr
      );
    } catch (err: unknown) {
      setAiError(err instanceof Error ? err.message : 'Stage 2 AI analysis failed.');
    } finally {
      setAiAnalyzing(false);
      setScanStepMessage(null);
    }
  }, [autoAnalyze, scanUniverse, selectedStrategyId]);

  const handleProceedToAI = useCallback(
    async (tickers: string[]) => {
      if (!scanResult?.run_id || tickers.length === 0) return;
      setAiAnalyzing(true);
      setAiError(null);
      setScanStepMessage(
        `Step 2/2: Analyzing ${tickers.length} selected stock${tickers.length === 1 ? '' : 's'} with AI…`
      );
      try {
        const stage2 = await runScanAnalyze(scanResult.run_id, tickers, 'auto');
        setAiResult(stage2);
        setAiSource(stage2.source);
        setScanResult((curr) =>
          curr && curr.run_id === scanResult.run_id ? { ...curr, stage: 'complete' } : curr
        );
      } catch (err: unknown) {
        setAiError(err instanceof Error ? err.message : 'AI analysis failed.');
      } finally {
        setAiAnalyzing(false);
        setScanStepMessage(null);
      }
    },
    [scanResult]
  );

  const handleRunAIAnalysis = useCallback(async () => {
    setAiAnalyzing(true);
    setAiError(null);
    try {
      const result = await runAIAnalysis(aiSource, 10);
      setAiResult(result);
    } catch (err: unknown) {
      setAiError(err instanceof Error ? err.message : 'AI analysis failed.');
    } finally {
      setAiAnalyzing(false);
    }
  }, [aiSource]);

  const handleTrackAISignal = useCallback(
    async (sig: AISignal) => {
      if (sig.call === 'SKIP') return;
      await createTrade({
        ticker: sig.ticker,
        strategy_name: sig.strategy_name || 'Support Bounce',
        call_type: sig.call,
        entry_price: sig.entry_price,
        stop_loss: sig.stop_loss,
        target_price: sig.target,
        created_at: sig.as_of_date,
        ai_reason: sig.reason,
      });
      await refreshTrades();
    },
    [refreshTrades]
  );

  const handleViewAISignalChart = useCallback(
    (sig: AISignal, returnTab: 'scanner' | 'ai' = 'ai') => {
      setSelectedScanCandidate(null);
      setSelectedChartSignal(sig);
      setChartReturnTab(returnTab);
      setWhyPanelOpen(false);
      setWhyError(null);

      if (sig.call === 'SKIP') {
        setSelectedTrade(null);
      } else {
        setSelectedTrade({
          id: -1,
          ticker: sig.ticker,
          strategy_name: sig.strategy_name || 'Support Bounce',
          call_type: sig.call,
          entry_price: sig.entry_price,
          stop_loss: sig.stop_loss,
          target_price: sig.target,
          status: 'ACTIVE',
          created_at: sig.as_of_date,
          closed_at: null,
          pnl_percent: null,
          ai_reason: sig.reason,
        });
      }
      setSelectedTicker(sig.ticker);
      setPeriod('1y');
      setActiveTab('chart');
    },
    []
  );

  const handleSelectCandidateChart = useCallback((candidate: ScanCandidate) => {
    setSelectedTrade(null);
    setSelectedChartSignal(null);
    setSelectedScanCandidate(candidate);
    setChartReturnTab('scanner');
    setWhyPanelOpen(false);
    setWhyError(null);
    setSelectedTicker(candidate.ticker);
    setPeriod('1y');
    setActiveTab('chart');
  }, []);

  const handleTrackCandidate = useCallback((candidate: ScanCandidate) => {
    setPrefillDraft({
      ticker: candidate.ticker,
      strategyName: candidate.strategy_name,
      entryPrice: candidate.entry_price,
      stopLoss: candidate.stop_loss,
      targetPrice: candidate.target_price,
      createdAt: candidate.as_of_date,
      reason: candidate.reason,
    });
    setActiveTab('trades');
    setFormOpenRequestId((id) => id + 1);
  }, []);

  const selectedItem = useMemo(
    () => watchlist.find((item) => item.ticker === selectedTicker) ?? null,
    [watchlist, selectedTicker]
  );

  const activeChartSignal = useMemo(() => {
    if (!selectedChartSignal || selectedChartSignal.ticker !== selectedTicker) return null;
    return selectedChartSignal;
  }, [selectedChartSignal, selectedTicker]);

  const activeChartTrade = useMemo(() => {
    if (!selectedTrade || selectedTrade.ticker !== selectedTicker) return null;
    return selectedTrade;
  }, [selectedTrade, selectedTicker]);

  const activeChartScan = useMemo(() => {
    if (activeChartTrade || activeChartSignal) return null;
    if (!selectedScanCandidate || selectedScanCandidate.ticker !== selectedTicker) return null;
    return selectedScanCandidate;
  }, [activeChartTrade, activeChartSignal, selectedScanCandidate, selectedTicker]);

  const currentExplainEntry = useMemo<CachedExplanationEntry | null>(() => {
    if (activeChartSignal) {
      if (activeChartSignal.swing_explanation) {
        return {
          explanation: activeChartSignal.swing_explanation,
          cached: true,
          model: aiResult?.model ?? '',
        };
      }
      return explainCache[getSignalExplainKey(activeChartSignal)] ?? null;
    }
    if (activeChartScan) {
      const stratId = scanResult?.strategy_id ?? selectedStrategyId;
      return explainCache[getCandidateExplainKey(activeChartScan, stratId)] ?? null;
    }
    return null;
  }, [activeChartSignal, activeChartScan, explainCache, aiResult?.model, scanResult?.strategy_id, selectedStrategyId]);

  const fetchWhyExplanation = useCallback(async () => {
    setWhyError(null);
    if (activeChartSignal) {
      const key = getSignalExplainKey(activeChartSignal);
      if (activeChartSignal.swing_explanation || explainCache[key]) {
        return;
      }
      if (!activeChartSignal.id || activeChartSignal.id <= 0) {
        setWhyError('This signal does not have a persisted database ID yet. Re-run Stage 2 AI analysis.');
        return;
      }
      setWhyLoading(true);
      try {
        const res = await explainSignal(activeChartSignal.id);
        setExplainCache((prev) => ({
          ...prev,
          [key]: {
            explanation: res.swing_explanation,
            cached: res.cached,
            model: res.model,
          },
        }));
        setSelectedChartSignal((curr) =>
          curr && curr.id === activeChartSignal.id
            ? { ...curr, swing_explanation: res.swing_explanation }
            : curr
        );
        setAiResult((curr) => {
          if (!curr) return curr;
          return {
            ...curr,
            signals: curr.signals.map((s) =>
              s.id === activeChartSignal.id
                ? { ...s, swing_explanation: res.swing_explanation }
                : s
            ),
          };
        });
      } catch (err: unknown) {
        setWhyError(err instanceof Error ? err.message : 'Unable to generate explanation.');
      } finally {
        setWhyLoading(false);
      }
      return;
    }

    if (activeChartScan) {
      const stratId = scanResult?.strategy_id ?? selectedStrategyId;
      const key = getCandidateExplainKey(activeChartScan, stratId);
      if (explainCache[key]) return;

      setWhyLoading(true);
      try {
        const res = await explainCandidate(activeChartScan, stratId);
        setExplainCache((prev) => ({
          ...prev,
          [key]: {
            explanation: res.swing_explanation,
            cached: res.cached,
            model: res.model,
          },
        }));
      } catch (err: unknown) {
        setWhyError(err instanceof Error ? err.message : 'Unable to generate explanation.');
      } finally {
        setWhyLoading(false);
      }
    }
  }, [activeChartSignal, activeChartScan, explainCache, scanResult?.strategy_id, selectedStrategyId]);

  const handleToggleWhyPanel = useCallback(() => {
    setWhyPanelOpen((prev) => {
      const next = !prev;
      if (next && !currentExplainEntry && !whyLoading) {
        void fetchWhyExplanation();
      }
      return next;
    });
  }, [currentExplainEntry, whyLoading, fetchWhyExplanation]);

  const latestSummary = useMemo(() => {
    if (candles.length === 0) return null;
    const latest = candles[candles.length - 1];
    const prev = candles.length > 1 ? candles[candles.length - 2] : null;
    const delta = prev ? latest.close - prev.close : latest.close - latest.open;
    const pct = prev && prev.close > 0 ? (delta / prev.close) * 100 : 0;
    return {
      latest,
      firstDate: candles[0].time,
      lastDate: latest.time,
      count: candles.length,
      delta,
      pct,
    };
  }, [candles]);

  const activeLegend = useMemo(() => {
    if (hoverInfo) {
      const { candle, prevClose } = hoverInfo;
      const base = prevClose ?? candle.open;
      const delta = candle.close - base;
      const pct = base > 0 ? (delta / base) * 100 : 0;
      return { candle, delta, pct, isHover: true };
    }
    if (!latestSummary) return null;
    return {
      candle: latestSummary.latest,
      delta: latestSummary.delta,
      pct: latestSummary.pct,
      isHover: false,
    };
  }, [hoverInfo, latestSummary]);

  const isPositive = (latestSummary?.delta ?? 0) >= 0;
  const isLegendPositive = (activeLegend?.delta ?? 0) >= 0;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <div className="brand-mark" aria-hidden="true">
              <span className="brand-bar brand-bar-sm" />
              <span className="brand-bar brand-bar-md" />
              <span className="brand-bar brand-bar-lg" />
            </div>
            <div>
              <h1 className="brand-title">MarketUp</h1>
              <p className="brand-subtitle">NSE Swing Scanner · Phase 4</p>
            </div>
          </div>

          <nav className="nav-tabs" aria-label="Primary views">
            <button
              type="button"
              className={`nav-tab ${activeTab === 'chart' ? 'is-active' : ''}`}
              onClick={() => setActiveTab('chart')}
              aria-pressed={activeTab === 'chart'}
            >
              Chart
            </button>
            <button
              type="button"
              className={`nav-tab ${activeTab === 'scanner' ? 'is-active' : ''}`}
              onClick={() => setActiveTab('scanner')}
              aria-pressed={activeTab === 'scanner'}
            >
              Scanner
              {scanResult && scanResult.candidates.length > 0 && (
                <span className="tab-count">{scanResult.candidates.length}</span>
              )}
            </button>
            <button
              type="button"
              className={`nav-tab ${activeTab === 'ai' ? 'is-active' : ''}`}
              onClick={() => setActiveTab('ai')}
              aria-pressed={activeTab === 'ai'}
            >
              Daily AI Signals
              {aiResult && aiResult.signals.length > 0 && (
                <span className="tab-count">{aiResult.signals.length}</span>
              )}
            </button>
            <button
              type="button"
              className={`nav-tab ${activeTab === 'trades' ? 'is-active' : ''}`}
              onClick={() => setActiveTab('trades')}
              aria-pressed={activeTab === 'trades'}
            >
              Paper Trades
              {tradeSummary.active_count > 0 && (
                <span className="tab-count">{tradeSummary.active_count}</span>
              )}
            </button>
          </nav>
        </div>

        <div className="topbar-meta">
          <span className="badge badge-live">EOD · Daily 1D</span>
          <span className="badge">Paper Only · ₹0 Stack</span>
        </div>
      </header>

      {activeTab === 'chart' ? (
        <div className="workspace">
          <aside className="sidebar" aria-label="NSE Watchlist">
            <div className="sidebar-header">
              <span className="sidebar-title">Watchlist</span>
              {!watchlistLoading && !watchlistError && (
                <span className="sidebar-count">{watchlist.length} NSE</span>
              )}
            </div>

            {watchlistLoading ? (
              <div className="sidebar-state" role="status">
                <div className="skeleton-item" />
                <div className="skeleton-item" />
                <div className="skeleton-item" />
                <div className="skeleton-item" />
                <div className="skeleton-item" />
              </div>
            ) : watchlistError ? (
              <div className="sidebar-error" role="alert">
                <p className="error-title">Could not load watchlist</p>
                <p className="error-text">{watchlistError}</p>
                <button
                  type="button"
                  className="btn-retry"
                  onClick={() => setWatchlistRetryCount((c) => c + 1)}
                >
                  Retry
                </button>
              </div>
            ) : (
              <ul className="watchlist">
                {watchlist.map((item) => {
                  const isActive = item.ticker === selectedTicker;
                  return (
                    <li key={item.ticker}>
                      <button
                        type="button"
                        className={`watchlist-item ${isActive ? 'is-active' : ''}`}
                        onClick={() => handleWatchlistClick(item.ticker)}
                        aria-pressed={isActive}
                      >
                        <div className="watchlist-item-top">
                          <span className="watchlist-symbol">{stripSuffix(item.ticker)}</span>
                          <span className="watchlist-exchange">NSE</span>
                        </div>
                        <span className="watchlist-name">{item.name}</span>
                        <span className="watchlist-sector">{item.sector}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="sidebar-footer">
              <p className="sidebar-note">
                Click any symbol to load daily OHLCV candles from FastAPI (yfinance).
              </p>
            </div>
          </aside>

          <main className="main-panel">
            <section className="chart-header">
              <div className="ticker-summary">
                <div className="ticker-title-row">
                  <h2 className="ticker-heading">
                    {selectedTicker ? stripSuffix(selectedTicker) : 'Select a stock'}
                  </h2>
                  {selectedTicker && <span className="ticker-raw">{selectedTicker}</span>}
                  {selectedItem && <span className="sector-pill">{selectedItem.sector}</span>}
                </div>

                <p className="ticker-company">
                  {selectedItem?.name ??
                    activeChartScan?.name ??
                    (selectedTicker
                      ? 'Custom NSE ticker opened from Scanner / Paper Trades'
                      : 'Choose an NSE equity from the watchlist')}
                </p>
              </div>

              <div className="ticker-stats-and-controls">
                {latestSummary && !candlesLoading && !candlesError && (
                  <div className="price-summary">
                    <span className="last-price">{formatPrice(latestSummary.latest.close)}</span>
                    <span className={`price-change ${isPositive ? 'is-up' : 'is-down'}`}>
                      {isPositive ? '+' : ''}
                      {priceFormatter.format(latestSummary.delta)} ({isPositive ? '+' : ''}
                      {latestSummary.pct.toFixed(2)}%)
                    </span>
                  </div>
                )}

                <div className="period-group" role="group" aria-label="Chart lookback period">
                  {PERIOD_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`period-btn ${period === opt.value ? 'is-active' : ''}`}
                      onClick={() => setPeriod(opt.value)}
                      aria-pressed={period === opt.value}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  className="btn-secondary btn-compact"
                  onClick={handleLogTradeFromChart}
                  disabled={!selectedTicker}
                >
                  + Paper Trade
                </button>
              </div>
            </section>

            {(activeChartTrade || activeChartSignal) && (
              <div className="trade-overlay-banner" role="region" aria-label="Active trade levels">
                <div className="trade-overlay-info">
                  <span
                    className={`call-badge call-${(activeChartSignal?.call ?? activeChartTrade?.call_type ?? 'WATCH').toLowerCase()}`}
                  >
                    {activeChartSignal?.call ?? activeChartTrade?.call_type}
                  </span>
                  {activeChartTrade && (
                    <span className={`status-badge status-${activeChartTrade.status.toLowerCase()}`}>
                      {activeChartTrade.status}
                    </span>
                  )}
                  <span className="overlay-level">
                    <span className="dot dot-entry" /> Entry{' '}
                    <strong>
                      {activeChartSignal
                        ? activeChartSignal.entry_zone
                        : formatPrice(activeChartTrade!.entry_price)}
                    </strong>
                  </span>
                  <span className="overlay-level">
                    <span className="dot dot-target" /> Target{' '}
                    <strong className="is-up">
                      {formatPrice(activeChartSignal?.target ?? activeChartTrade!.target_price)}
                    </strong>
                  </span>
                  <span className="overlay-level">
                    <span className="dot dot-sl" /> Stop-Loss{' '}
                    <strong className="is-down">
                      {formatPrice(activeChartSignal?.stop_loss ?? activeChartTrade!.stop_loss)}
                    </strong>
                  </span>
                  <span className="overlay-level">
                    R:R{' '}
                    <strong>
                      {activeChartSignal?.risk_reward != null
                        ? `${activeChartSignal.risk_reward.toFixed(2)}x`
                        : activeChartTrade
                          ? computeRiskReward(
                              activeChartTrade.entry_price,
                              activeChartTrade.stop_loss,
                              activeChartTrade.target_price
                            )
                          : '—'}
                    </strong>
                  </span>
                </div>

                <div className="trade-overlay-actions">
                  {activeChartSignal && (
                    <button
                      type="button"
                      className={`btn-why ${whyPanelOpen ? 'is-active' : ''}`}
                      onClick={handleToggleWhyPanel}
                      aria-expanded={whyPanelOpen}
                    >
                      Why this trade?
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-ghost-xs"
                    onClick={() =>
                      setActiveTab(activeChartSignal ? chartReturnTab : 'trades')
                    }
                  >
                    {activeChartSignal
                      ? chartReturnTab === 'scanner'
                        ? 'Back to Scanner'
                        : 'Back to Signals'
                      : 'Back to Log'}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost-xs"
                    onClick={() => {
                      setSelectedTrade(null);
                      setSelectedChartSignal(null);
                      setWhyPanelOpen(false);
                      setWhyError(null);
                    }}
                  >
                    Clear Lines
                  </button>
                </div>
              </div>
            )}

            {!activeChartTrade && !activeChartSignal && activeChartScan && (
              <div className="trade-overlay-banner" role="region" aria-label="Scanner setup levels">
                <div className="trade-overlay-info">
                  <span className="trend-badge trend-up">{activeChartScan.strategy_name}</span>
                  {activeChartScan.support_zone && (
                    <span className="overlay-level">
                      <span className="dot dot-support" /> Support{' '}
                      <strong>
                        {formatPrice(activeChartScan.support_zone.center)} (
                        {activeChartScan.support_zone.touches}x)
                      </strong>
                    </span>
                  )}
                  {activeChartScan.resistance_zone && (
                    <span className="overlay-level">
                      <span className="dot dot-resist" /> Resist{' '}
                      <strong>{formatPrice(activeChartScan.resistance_zone.center)}</strong>
                    </span>
                  )}
                  <span className="overlay-level">
                    <span className="dot dot-sl" /> SL{' '}
                    <strong className="is-down">{formatPrice(activeChartScan.stop_loss)}</strong>
                  </span>
                  {activeChartScan.target_price !== null && (
                    <span className="overlay-level">
                      <span className="dot dot-target" /> Target{' '}
                      <strong className="is-up">{formatPrice(activeChartScan.target_price)}</strong>
                    </span>
                  )}
                  {activeChartScan.risk_reward !== null && (
                    <span className="overlay-level">
                      R:R <strong>{activeChartScan.risk_reward.toFixed(2)}x</strong>
                    </span>
                  )}
                </div>

                <div className="trade-overlay-actions">
                  <button
                    type="button"
                    className={`btn-why ${whyPanelOpen ? 'is-active' : ''}`}
                    onClick={handleToggleWhyPanel}
                    aria-expanded={whyPanelOpen}
                  >
                    Why this trade?
                  </button>
                  <button
                    type="button"
                    className="btn-primary-xs"
                    onClick={() => handleTrackCandidate(activeChartScan)}
                  >
                    Track Trade
                  </button>
                  <button
                    type="button"
                    className="btn-ghost-xs"
                    onClick={() => setActiveTab('scanner')}
                  >
                    Back to Scanner
                  </button>
                  <button
                    type="button"
                    className="btn-ghost-xs"
                    onClick={() => {
                      setSelectedScanCandidate(null);
                      setWhyPanelOpen(false);
                      setWhyError(null);
                    }}
                  >
                    Clear Lines
                  </button>
                </div>
              </div>
            )}

            {whyPanelOpen && (activeChartSignal || activeChartScan) && (
              <section className="why-trade-panel" aria-label="Why this swing trade explanation">
                <div className="why-trade-header">
                  <div className="why-trade-title-row">
                    <span className="why-trade-title">Why This Swing Trade?</span>
                    <span className="why-trade-ticker">
                      {activeChartSignal?.ticker ?? activeChartScan?.ticker}
                    </span>
                    {currentExplainEntry && (
                      <span className="why-cache-pill">
                        {currentExplainEntry.cached ? 'Cached' : 'Generated'}
                        {currentExplainEntry.model ? ` · ${currentExplainEntry.model}` : ''}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn-ghost-xs"
                    onClick={() => setWhyPanelOpen(false)}
                    aria-label="Close explanation panel"
                  >
                    Hide
                  </button>
                </div>

                {whyLoading ? (
                  <div className="why-trade-loading" role="status">
                    <div className="spinner spinner-sm" />
                    <span>Generating concise 5-point explanation from computed levels &amp; news…</span>
                  </div>
                ) : whyError ? (
                  <div className="why-trade-error" role="alert">
                    <span>{whyError}</span>
                    <button
                      type="button"
                      className="btn-ghost-xs"
                      onClick={() => void fetchWhyExplanation()}
                    >
                      Retry
                    </button>
                  </div>
                ) : currentExplainEntry ? (
                  <ul className="why-trade-list">
                    <li>
                      <span className="why-key why-key-call">
                        Call ({activeChartSignal?.call ?? (activeChartScan?.passed_all ? 'PASS' : 'WATCH')})
                      </span>
                      <span className="why-val">{currentExplainEntry.explanation.call_reason}</span>
                    </li>
                    <li>
                      <span className="why-key why-key-entry">Entry</span>
                      <span className="why-val">{currentExplainEntry.explanation.entry_reason}</span>
                    </li>
                    <li>
                      <span className="why-key why-key-sl">Stop-Loss</span>
                      <span className="why-val">{currentExplainEntry.explanation.stop_loss_reason}</span>
                    </li>
                    <li>
                      <span className="why-key why-key-target">
                        Target
                        {(() => {
                          const entryVal =
                            activeChartSignal?.entry_price ?? activeChartScan?.entry_price ?? 0;
                          const targetVal =
                            activeChartSignal?.target ?? activeChartScan?.target_price ?? null;
                          const rrVal =
                            activeChartSignal?.risk_reward ?? activeChartScan?.risk_reward ?? null;
                          const pctStr = computeTargetPct(entryVal, targetVal);
                          const bits = [pctStr, rrVal !== null ? `R:R ${rrVal.toFixed(2)}x` : null].filter(
                            Boolean
                          );
                          return bits.length > 0 ? ` (${bits.join(' · ')})` : '';
                        })()}
                      </span>
                      <span className="why-val">{currentExplainEntry.explanation.target_reason}</span>
                    </li>
                    <li>
                      <span className="why-key why-key-risk">Key Risk</span>
                      <span className="why-val">{currentExplainEntry.explanation.key_risk}</span>
                    </li>
                  </ul>
                ) : null}
              </section>
            )}

            <section className="chart-card" aria-label="Candlestick chart">
              <div className="ohlc-legend">
                {activeLegend ? (
                  <>
                    <span className="legend-date">
                      {activeLegend.candle.time}
                      {!activeLegend.isHover && ' · Latest'}
                    </span>
                    <span className="legend-pair">
                      <span className="legend-key">O</span>
                      <span className="legend-val">{formatPrice(activeLegend.candle.open)}</span>
                    </span>
                    <span className="legend-pair">
                      <span className="legend-key">H</span>
                      <span className="legend-val">{formatPrice(activeLegend.candle.high)}</span>
                    </span>
                    <span className="legend-pair">
                      <span className="legend-key">L</span>
                      <span className="legend-val">{formatPrice(activeLegend.candle.low)}</span>
                    </span>
                    <span className="legend-pair">
                      <span className="legend-key">C</span>
                      <span className={`legend-val ${isLegendPositive ? 'is-up' : 'is-down'}`}>
                        {formatPrice(activeLegend.candle.close)}
                      </span>
                    </span>
                    <span className="legend-pair">
                      <span className="legend-key">Chg</span>
                      <span className={`legend-val ${isLegendPositive ? 'is-up' : 'is-down'}`}>
                        {isLegendPositive ? '+' : ''}
                        {activeLegend.pct.toFixed(2)}%
                      </span>
                    </span>
                    <span className="legend-pair">
                      <span className="legend-key">Vol</span>
                      <span className="legend-val">{formatVolume(activeLegend.candle.volume)}</span>
                    </span>
                  </>
                ) : (
                  <span className="legend-placeholder">
                    {candlesLoading
                      ? `Loading ${selectedTicker ?? ''} candles…`
                      : candlesError
                        ? 'Chart data unavailable'
                        : 'Hover over chart to inspect OHLCV values'}
                  </span>
                )}
              </div>

              <div className="chart-viewport">
                <StockChart
                  candles={candles}
                  activeTrade={activeChartTrade}
                  scanCandidate={activeChartScan}
                  onCrosshairCandle={handleCrosshairCandle}
                />

                {candlesLoading && (
                  <div className="chart-overlay" role="status" aria-live="polite">
                    <div className="spinner" />
                    <p className="overlay-title">
                      Loading {selectedTicker} ({period.toUpperCase()})
                    </p>
                    <p className="overlay-sub">Fetching daily OHLCV candles from FastAPI…</p>
                  </div>
                )}

                {!candlesLoading && candlesError && (
                  <div className="chart-overlay chart-overlay-error" role="alert">
                    <div className="error-icon" aria-hidden="true">
                      !
                    </div>
                    <p className="overlay-title">Failed to load {selectedTicker}</p>
                    <p className="overlay-sub">{candlesError}</p>
                    <button
                      type="button"
                      className="btn-retry"
                      onClick={() => setCandlesRetryCount((c) => c + 1)}
                    >
                      Try Again
                    </button>
                  </div>
                )}
              </div>

              <div className="chart-footer">
                <span>
                  {latestSummary
                    ? `${latestSummary.count} daily candles · ${latestSummary.firstDate} to ${latestSummary.lastDate}`
                    : 'TradingView Lightweight Charts v5 (CandlestickSeries + Volume Histogram)'}
                </span>
                <span>Educational use only · No live broker execution</span>
              </div>
            </section>
          </main>
        </div>
      ) : activeTab === 'scanner' ? (
        <main className="trades-panel">
          <ScannerView
            strategies={strategies}
            strategiesLoading={strategiesLoading}
            selectedStrategyId={selectedStrategyId}
            onStrategyChange={setSelectedStrategyId}
            autoAnalyze={autoAnalyze}
            onAutoAnalyzeChange={setAutoAnalyze}
            scanStepMessage={scanStepMessage}
            result={scanResult}
            aiResult={aiResult}
            aiStatus={aiStatus}
            trades={trades}
            loading={scanLoading}
            scanning={scanning}
            analyzing={aiAnalyzing}
            error={scanError}
            aiError={aiError}
            universe={scanUniverse}
            onUniverseChange={setScanUniverse}
            onRunScan={handleRunScan}
            onProceedToAI={handleProceedToAI}
            onSelectCandidateChart={handleSelectCandidateChart}
            onTrackCandidate={handleTrackCandidate}
            onViewSignalChart={handleViewAISignalChart}
            onTrackSignal={handleTrackAISignal}
            onOpenAITab={() => setActiveTab('ai')}
          />
        </main>
      ) : activeTab === 'ai' ? (
        <main className="trades-panel">
          <AISignalsView
            status={aiStatus}
            result={aiResult}
            scanResult={scanResult}
            trades={trades}
            loading={aiLoading}
            analyzing={aiAnalyzing}
            error={aiError}
            source={aiSource}
            onSourceChange={setAiSource}
            onRunAnalysis={handleRunAIAnalysis}
            onTrackSignal={handleTrackAISignal}
            onViewSignalChart={handleViewAISignalChart}
            onGoToScanner={() => setActiveTab('scanner')}
          />
        </main>
      ) : (
        <main className="trades-panel">
          <TradeTable
            trades={trades}
            summary={tradeSummary}
            watchlist={watchlist}
            loading={tradesLoading}
            error={tradesError}
            selectedTradeId={selectedTrade?.id ?? null}
            evaluating={evaluating}
            evaluateResult={evaluateResult}
            prefillTicker={selectedTicker}
            prefillPrice={latestSummary?.latest.close ?? null}
            prefillDraft={prefillDraft}
            formOpenRequestId={formOpenRequestId}
            onRetry={() => setTradesRetryCount((c) => c + 1)}
            onCreateTrade={handleCreateTrade}
            onEvaluateTrades={handleEvaluateTrades}
            onDeleteTrade={handleDeleteTrade}
            onSelectTrade={handleSelectTradeFromTable}
          />
        </main>
      )}
    </div>
  );
}

export default App;
