import { useEffect, useRef } from 'react';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineStyle,
  createChart,
  type AutoscaleInfo,
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type MouseEventParams,
  type Time,
} from 'lightweight-charts';
import type { Candle, PaperTrade, ScanCandidate } from '../services/api';

interface StockChartProps {
  candles: Candle[];
  activeTrade?: PaperTrade | null;
  scanCandidate?: ScanCandidate | null;
  onCrosshairCandle?: (candle: Candle | null, prevClose: number | null) => void;
}

const UP_COLOR = '#22c55e';
const DOWN_COLOR = '#ef4444';
const UP_VOLUME_COLOR = 'rgba(34, 197, 94, 0.30)';
const DOWN_VOLUME_COLOR = 'rgba(239, 68, 68, 0.30)';

const ENTRY_LINE_COLOR = '#3b82f6';
const TARGET_LINE_COLOR = '#22c55e';
const STOP_LOSS_LINE_COLOR = '#ef4444';
const SUPPORT_LINE_COLOR = '#f59e0b';
const RESISTANCE_LINE_COLOR = '#a855f7';

const axisPriceFormatter = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function formatCrosshairTime(time: Time | undefined): string | null {
  if (typeof time === 'string') {
    return time;
  }
  if (time && typeof time === 'object' && 'year' in time && 'month' in time && 'day' in time) {
    const month = String(time.month).padStart(2, '0');
    const day = String(time.day).padStart(2, '0');
    return `${time.year}-${month}-${day}`;
  }
  return null;
}

export function StockChart({
  candles,
  activeTrade = null,
  scanCandidate = null,
  onCrosshairCandle,
}: StockChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const activeTradeRef = useRef<PaperTrade | null>(activeTrade);
  const scanCandidateRef = useRef<ScanCandidate | null>(scanCandidate);
  const candlesByTimeRef = useRef<Map<string, { candle: Candle; prevClose: number | null }>>(
    new Map()
  );
  const candleCountRef = useRef(0);
  const userInteractedRef = useRef(false);
  const callbackRef = useRef(onCrosshairCandle);

  useEffect(() => {
    callbackRef.current = onCrosshairCandle;
  }, [onCrosshairCandle]);

  useEffect(() => {
    activeTradeRef.current = activeTrade;
  }, [activeTrade]);

  useEffect(() => {
    scanCandidateRef.current = scanCandidate;
  }, [scanCandidate]);

  // Create chart instance once using Lightweight Charts v5 API.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const chart = createChart(container, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: '#0d1117' },
        textColor: '#8b949e',
        fontFamily:
          'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, sans-serif',
        fontSize: 12,
      },
      grid: {
        vertLines: { color: 'rgba(139, 148, 158, 0.08)' },
        horzLines: { color: 'rgba(139, 148, 158, 0.08)' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: 'rgba(148, 163, 184, 0.45)',
          labelBackgroundColor: '#1f2937',
        },
        horzLine: {
          color: 'rgba(148, 163, 184, 0.45)',
          labelBackgroundColor: '#1f2937',
        },
      },
      rightPriceScale: {
        borderColor: '#1f2937',
        minimumWidth: 84,
      },
      timeScale: {
        borderColor: '#1f2937',
        rightOffset: 6,
        barSpacing: 8,
        minBarSpacing: 2,
      },
      handleScale: {
        axisPressedMouseMove: true,
      },
      localization: {
        priceFormatter: (price: number) => `₹${axisPriceFormatter.format(price)}`,
      },
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: UP_COLOR,
      downColor: DOWN_COLOR,
      borderVisible: false,
      wickUpColor: UP_COLOR,
      wickDownColor: DOWN_COLOR,
      priceFormat: {
        type: 'price',
        precision: 2,
        minMove: 0.05,
      },
      autoscaleInfoProvider: (original: () => AutoscaleInfo | null): AutoscaleInfo | null => {
        const info = original();
        const trade = activeTradeRef.current;
        const scan = scanCandidateRef.current;
        if (!info || !info.priceRange || candleCountRef.current === 0) {
          return info;
        }
        let minValue = info.priceRange.minValue;
        let maxValue = info.priceRange.maxValue;
        if (trade) {
          minValue = Math.min(minValue, trade.stop_loss, trade.entry_price);
          maxValue = Math.max(maxValue, trade.target_price, trade.entry_price);
        } else if (scan) {
          minValue = Math.min(minValue, scan.stop_loss, scan.entry_price);
          if (scan.support_zone) minValue = Math.min(minValue, scan.support_zone.low);
          if (scan.target_price !== null) maxValue = Math.max(maxValue, scan.target_price);
          if (scan.resistance_zone) maxValue = Math.max(maxValue, scan.resistance_zone.high);
        }
        return {
          ...info,
          priceRange: { minValue, maxValue },
        };
      },
    });

    candleSeries.priceScale().applyOptions({
      scaleMargins: {
        top: 0.08,
        bottom: 0.24,
      },
    });

    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: 'volume',
      lastValueVisible: false,
      priceLineVisible: false,
    });

    chart.priceScale('volume').applyOptions({
      scaleMargins: {
        top: 0.8,
        bottom: 0,
      },
    });

    const handleCrosshairMove = (param: MouseEventParams<Time>) => {
      const cb = callbackRef.current;
      if (!cb) return;

      if (
        !param.point ||
        !param.time ||
        param.point.x < 0 ||
        param.point.y < 0 ||
        param.point.x > container.clientWidth ||
        param.point.y > container.clientHeight
      ) {
        cb(null, null);
        return;
      }

      const key = formatCrosshairTime(param.time);
      if (!key) {
        cb(null, null);
        return;
      }

      const entry = candlesByTimeRef.current.get(key);
      if (entry) {
        cb(entry.candle, entry.prevClose);
      } else {
        cb(null, null);
      }
    };

    const markUserInteraction = () => {
      userInteractedRef.current = true;
    };

    container.addEventListener('pointerdown', markUserInteraction, { passive: true });
    container.addEventListener('wheel', markUserInteraction, { passive: true });
    container.addEventListener('touchstart', markUserInteraction, { passive: true });

    let lastWidth = container.clientWidth;
    let resizeRafId: number | null = null;
    const resizeObserver = new ResizeObserver((entries) => {
      const nextWidth = entries[0]?.contentRect.width ?? container.clientWidth;
      if (nextWidth <= 0 || Math.abs(nextWidth - lastWidth) < 1) return;
      lastWidth = nextWidth;

      if (candleCountRef.current === 0 || userInteractedRef.current) return;

      if (resizeRafId !== null) {
        cancelAnimationFrame(resizeRafId);
      }
      resizeRafId = requestAnimationFrame(() => {
        resizeRafId = null;
        chart.timeScale().fitContent();
      });
    });
    resizeObserver.observe(container);

    chart.subscribeCrosshairMove(handleCrosshairMove);

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    volumeSeriesRef.current = volumeSeries;

    return () => {
      if (resizeRafId !== null) {
        cancelAnimationFrame(resizeRafId);
      }
      resizeObserver.disconnect();
      container.removeEventListener('pointerdown', markUserInteraction);
      container.removeEventListener('wheel', markUserInteraction);
      container.removeEventListener('touchstart', markUserInteraction);
      chart.unsubscribeCrosshairMove(handleCrosshairMove);
      priceLinesRef.current = [];
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
    };
  }, []);

  // Update series data whenever candles change without recreating the chart.
  useEffect(() => {
    const chart = chartRef.current;
    const candleSeries = candleSeriesRef.current;
    const volumeSeries = volumeSeriesRef.current;
    if (!chart || !candleSeries || !volumeSeries) return;

    const lookup = new Map<string, { candle: Candle; prevClose: number | null }>();
    const candlestickData: CandlestickData<Time>[] = [];
    const volumeData: HistogramData<Time>[] = [];

    for (let i = 0; i < candles.length; i += 1) {
      const bar = candles[i];
      const prevClose = i > 0 ? candles[i - 1].close : null;
      lookup.set(bar.time, { candle: bar, prevClose });

      candlestickData.push({
        time: bar.time as Time,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
      });

      volumeData.push({
        time: bar.time as Time,
        value: bar.volume,
        color: bar.close >= bar.open ? UP_VOLUME_COLOR : DOWN_VOLUME_COLOR,
      });
    }

    candlesByTimeRef.current = lookup;
    candleCountRef.current = candlestickData.length;
    userInteractedRef.current = false;
    candleSeries.setData(candlestickData);
    volumeSeries.setData(volumeData);
    callbackRef.current?.(null, null);

    if (candlestickData.length > 0) {
      candleSeries.priceScale().applyOptions({ autoScale: true });
      chart.timeScale().fitContent();
    }
  }, [candles]);

  // Plot horizontal trade or scanner zone lines via series.createPriceLine().
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    if (!candleSeries) return;

    for (const line of priceLinesRef.current) {
      candleSeries.removePriceLine(line);
    }
    priceLinesRef.current = [];

    const nextLines: IPriceLine[] = [];
    if (activeTrade && candles.length > 0) {
      nextLines.push(
        candleSeries.createPriceLine({
          price: activeTrade.entry_price,
          color: ENTRY_LINE_COLOR,
          lineWidth: 2,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: 'ENTRY',
        }),
        candleSeries.createPriceLine({
          price: activeTrade.target_price,
          color: TARGET_LINE_COLOR,
          lineWidth: 2,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: 'TARGET',
        }),
        candleSeries.createPriceLine({
          price: activeTrade.stop_loss,
          color: STOP_LOSS_LINE_COLOR,
          lineWidth: 2,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: 'STOP LOSS',
        })
      );
    } else if (scanCandidate && candles.length > 0) {
      if (scanCandidate.support_zone) {
        nextLines.push(
          candleSeries.createPriceLine({
            price: scanCandidate.support_zone.center,
            color: SUPPORT_LINE_COLOR,
            lineWidth: 2,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: true,
            title: `SUPPORT (${scanCandidate.support_zone.touches}x)`,
          })
        );
      }
      if (scanCandidate.resistance_zone) {
        nextLines.push(
          candleSeries.createPriceLine({
            price: scanCandidate.resistance_zone.center,
            color: RESISTANCE_LINE_COLOR,
            lineWidth: 2,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: true,
            title: `RESIST (${scanCandidate.resistance_zone.touches}x)`,
          })
        );
      }
      nextLines.push(
        candleSeries.createPriceLine({
          price: scanCandidate.stop_loss,
          color: STOP_LOSS_LINE_COLOR,
          lineWidth: 2,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: 'SL',
        })
      );
      if (scanCandidate.target_price !== null) {
        nextLines.push(
          candleSeries.createPriceLine({
            price: scanCandidate.target_price,
            color: TARGET_LINE_COLOR,
            lineWidth: 2,
            lineStyle: LineStyle.Solid,
            axisLabelVisible: true,
            title: 'TARGET',
          })
        );
      }
    }

    priceLinesRef.current = nextLines;

    if (candles.length > 0) {
      candleSeries.priceScale().applyOptions({ autoScale: true });
    }
  }, [activeTrade, scanCandidate, candles]);

  return <div ref={containerRef} className="chart-canvas" />;
}
