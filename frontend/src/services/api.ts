export interface WatchlistItem {
  ticker: string;
  name: string;
  sector: string;
}

export interface Candle {
  time: string; // YYYY-MM-DD
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type ChartPeriod = '3mo' | '6mo' | '1y' | '2y';

export type TradeCallType = 'BUY' | 'WATCH';
export type TradeStatus = 'ACTIVE' | 'WIN' | 'LOSS' | 'EXPIRED';

export interface PaperTrade {
  id: number;
  ticker: string;
  strategy_name: string;
  call_type: TradeCallType;
  entry_price: number;
  stop_loss: number;
  target_price: number;
  status: TradeStatus;
  created_at: string;
  closed_at: string | null;
  pnl_percent: number | null;
  ai_reason: string;
}

export interface PaperTradeCreateInput {
  ticker: string;
  strategy_name: string;
  call_type: TradeCallType;
  entry_price: number;
  stop_loss: number;
  target_price: number;
  created_at?: string;
  ai_reason?: string;
}

export interface TradeSummary {
  total_count: number;
  active_count: number;
  win_count: number;
  loss_count: number;
  expired_count: number;
  win_rate: number | null;
  avg_return: number | null;
}

export interface TradeListResponse {
  trades: PaperTrade[];
  summary: TradeSummary;
}

export interface TradeEvaluateResponse {
  evaluated_count: number;
  updated_count: number;
  wins: number;
  losses: number;
  still_active: number;
  errors: string[];
  updated_trades: PaperTrade[];
  summary: TradeSummary;
}

export interface PriceZone {
  kind: 'support' | 'resistance';
  low: number;
  high: number;
  center: number;
  touches: number;
}

export interface ScanRuleCheck {
  trend: boolean;
  location: boolean;
  confirmation: boolean;
  green_candle: boolean;
  rsi_curl: boolean;
  volume_ok: boolean;
  rr_gate: boolean;
}

export interface ScanCandidate {
  ticker: string;
  name: string;
  sector: string;
  strategy_name: string;
  as_of_date: string;
  close: number;
  open: number;
  ema50: number;
  ema200: number;
  trend_regime: 'above_ema200' | 'sideways_range' | 'below_ema200';
  rsi_prev: number;
  rsi_curr: number;
  volume: number;
  volume_avg20: number;
  volume_ratio: number;
  support_zone: PriceZone | null;
  resistance_zone: PriceZone | null;
  distance_from_support_pct: number | null;
  entry_price: number;
  stop_loss: number;
  target_price: number | null;
  upside_pct: number | null;
  downside_pct: number | null;
  risk_reward: number | null;
  score: number;
  passed_all: boolean;
  rules: ScanRuleCheck;
  failed_rules: string[];
  reason: string;
}

export interface ScanFunnel {
  universe_count: number;
  fetched_count: number;
  passed_trend: number;
  passed_location: number;
  passed_confirmation: number;
  passed_rr_gate: number;
  returned_count: number;
}

export interface StrategyInfo {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
}

export interface SwingExplanation {
  call_reason: string;
  entry_reason: string;
  stop_loss_reason: string;
  target_reason: string;
  key_risk: string;
}

export type ScanStage = 'technical_done' | 'complete';

export type ScanUniverse = 'nifty200' | 'watchlist';

export interface ScanResult {
  run_id?: string;
  strategy_id?: string;
  stage?: ScanStage;
  scanned_at: string;
  universe: ScanUniverse;
  strategy_name: string;
  duration_seconds: number;
  funnel: ScanFunnel;
  candidates: ScanCandidate[];
  near_misses: ScanCandidate[];
  errors: string[];
}

export interface ScanLatestResponse {
  has_scan: boolean;
  result: ScanResult | null;
}

const DEFAULT_API_BASE_URL = import.meta.env.DEV
  ? 'http://127.0.0.1:8000'
  : 'https://marketup-vz8r.onrender.com';

const API_BASE_URL = (import.meta.env.VITE_API_URL || DEFAULT_API_BASE_URL).replace(/\/$/, '');

async function extractErrorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { detail?: unknown };
    if (typeof body.detail === 'string' && body.detail.trim()) {
      return body.detail;
    }
    if (Array.isArray(body.detail) && body.detail.length > 0) {
      const first = body.detail[0] as { msg?: string; loc?: unknown[] };
      if (typeof first?.msg === 'string') {
        return first.msg;
      }
    }
  } catch {
    // Fall through to status text when response body isn't JSON.
  }
  return `Request failed (${response.status} ${response.statusText || 'Error'})`;
}

export async function fetchWatchlist(signal?: AbortSignal): Promise<WatchlistItem[]> {
  const response = await fetch(`${API_BASE_URL}/api/watchlist`, { signal });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as WatchlistItem[];
}

export async function fetchCandles(
  ticker: string,
  period: ChartPeriod = '1y',
  signal?: AbortSignal
): Promise<Candle[]> {
  const encodedTicker = encodeURIComponent(ticker);
  const url = `${API_BASE_URL}/api/candles/${encodedTicker}?period=${encodeURIComponent(period)}`;
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as Candle[];
}

export async function fetchTrades(signal?: AbortSignal): Promise<TradeListResponse> {
  const response = await fetch(`${API_BASE_URL}/api/trades`, { signal });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as TradeListResponse;
}

export async function createTrade(payload: PaperTradeCreateInput): Promise<PaperTrade> {
  const response = await fetch(`${API_BASE_URL}/api/trades`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as PaperTrade;
}

export async function evaluateTrades(): Promise<TradeEvaluateResponse> {
  const response = await fetch(`${API_BASE_URL}/api/trades/evaluate`, {
    method: 'POST',
  });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as TradeEvaluateResponse;
}

export async function deleteTrade(tradeId: number): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/trades/${tradeId}`, {
    method: 'DELETE',
  });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
}

export async function fetchStrategies(signal?: AbortSignal): Promise<StrategyInfo[]> {
  const response = await fetch(`${API_BASE_URL}/api/strategies`, { signal });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as StrategyInfo[];
}

export async function fetchScannerResults(signal?: AbortSignal): Promise<ScanLatestResponse> {
  const response = await fetch(`${API_BASE_URL}/api/scanner/results`, { signal });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as ScanLatestResponse;
}

export async function runTechnicalScan(
  universe: ScanUniverse = 'nifty200',
  strategyId = 'strategy_a',
  maxCandidates = 10
): Promise<ScanResult> {
  const response = await fetch(`${API_BASE_URL}/api/scan/technical`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      universe,
      strategy_id: strategyId,
      max_candidates: maxCandidates,
    }),
  });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as ScanResult;
}

export async function runScanner(
  universe: ScanUniverse = 'nifty200',
  maxCandidates = 10,
  strategyId = 'strategy_a'
): Promise<ScanResult> {
  const response = await fetch(`${API_BASE_URL}/api/scanner/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      universe,
      strategy_id: strategyId,
      max_candidates: maxCandidates,
    }),
  });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as ScanResult;
}

export type AICallType = 'BUY' | 'WATCH' | 'SKIP';
export type AISourceType = 'candidates' | 'near_misses';

export interface AIStatus {
  configured: boolean;
  model: string;
  env_file_exists: boolean;
}

export interface AISignal {
  id?: number;
  run_id?: string;
  strategy_id?: string;
  ticker: string;
  call: AICallType;
  entry_zone: string;
  stop_loss: number;
  target: number;
  confidence: number;
  reason: string;
  swing_explanation?: SwingExplanation | null;
  name: string;
  sector: string;
  strategy_name: string;
  as_of_date: string;
  current_price: number;
  entry_price: number;
  upside_pct?: number | null;
  downside_pct?: number | null;
  risk_reward: number | null;
  volume_ratio: number | null;
  rsi_curr: number | null;
  news_headlines: string[];
}

export interface AIAnalysisResult {
  run_id?: string;
  strategy_id?: string;
  stage?: ScanStage;
  analyzed_at: string;
  model: string;
  source: AISourceType;
  count: number;
  signals: AISignal[];
  warnings: string[];
}

export interface AISignalsLatestResponse {
  has_signals: boolean;
  result: AIAnalysisResult | null;
}

export interface ExplainResponse {
  signal_id?: number;
  ticker: string;
  swing_explanation: SwingExplanation;
  cached: boolean;
  model: string;
  warnings?: string[];
}

export async function runScanAnalyze(
  runId: string,
  tickers?: string[],
  source: 'auto' | AISourceType = 'auto'
): Promise<AIAnalysisResult> {
  const body: { run_id: string; tickers?: string[]; source: 'auto' | AISourceType } = {
    run_id: runId,
    source,
  };
  if (tickers !== undefined) {
    body.tickers = tickers;
  }
  const response = await fetch(`${API_BASE_URL}/api/scan/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as AIAnalysisResult;
}

export async function explainSignal(signalId: number): Promise<ExplainResponse> {
  const response = await fetch(`${API_BASE_URL}/api/signals/${signalId}/explain`, {
    method: 'POST',
  });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as ExplainResponse;
}

export async function explainCandidate(
  candidate: ScanCandidate,
  strategyId = 'strategy_a'
): Promise<ExplainResponse> {
  const response = await fetch(`${API_BASE_URL}/api/explain`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticker: candidate.ticker,
      strategy_id: strategyId,
      strategy_name: candidate.strategy_name,
      as_of_date: candidate.as_of_date,
      name: candidate.name,
      sector: candidate.sector,
      close: candidate.close,
      entry_price: candidate.entry_price,
      stop_loss: candidate.stop_loss,
      target_price: candidate.target_price,
      upside_pct: candidate.upside_pct,
      downside_pct: candidate.downside_pct,
      risk_reward: candidate.risk_reward,
      rsi_prev: candidate.rsi_prev,
      rsi_curr: candidate.rsi_curr,
      ema50: candidate.ema50,
      ema200: candidate.ema200,
      trend_regime: candidate.trend_regime,
      volume_ratio: candidate.volume_ratio,
      support_zone: candidate.support_zone,
      resistance_zone: candidate.resistance_zone,
      distance_from_support_pct: candidate.distance_from_support_pct,
      passed_all: candidate.passed_all,
      failed_rules: candidate.failed_rules,
      reason: candidate.reason,
    }),
  });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as ExplainResponse;
}

export async function fetchAIStatus(signal?: AbortSignal): Promise<AIStatus> {
  const response = await fetch(`${API_BASE_URL}/api/ai/status`, { signal });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as AIStatus;
}

export async function fetchAISignals(signal?: AbortSignal): Promise<AISignalsLatestResponse> {
  const response = await fetch(`${API_BASE_URL}/api/ai/signals`, { signal });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as AISignalsLatestResponse;
}

export async function runAIAnalysis(
  source: AISourceType = 'candidates',
  maxItems = 10
): Promise<AIAnalysisResult> {
  const response = await fetch(`${API_BASE_URL}/api/ai/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, max_items: maxItems }),
  });
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response));
  }
  return (await response.json()) as AIAnalysisResult;
}
