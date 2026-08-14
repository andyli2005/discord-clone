/**
 * Generates a standalone HTML line chart from an Artillery JSON report.
 *
 * Usage:
 *   pnpm load:chart reports/stress.json          # writes reports/stress.html
 *   pnpm load:chart reports/stress.json out.html # custom output path
 *
 * 6 series: deliver avg/p95, search avg/p95, deliver failures, search failures.
 * Latency lines share the left Y-axis (ms); failure lines use the right Y-axis (count).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

interface HistSummary {
  count: number;
  mean: number;
  p95: number;
}

interface Bucket {
  period: string;
  counters?: Record<string, number>;
  histograms?: Record<string, HistSummary>;
  summaries?: Record<string, HistSummary>;
}

interface ArtilleryReport {
  aggregate: Bucket;
  intermediate: Bucket[];
}

const DELIVER_HIST = 'ws.message.delivery_ms';
const DELIVER_FAIL = 'errors.delivery_timeout';
const SEARCH_HIST_PREFIX = 'plugins.metrics-by-endpoint.response_time./api/search';
const SEARCH_FAIL_RE = /\.errors\.|\.codes\.[45]\d\d/;

const AUTH_FAIL_KEYS = [
  'errors.signin_exception',
  'errors.signin_failed',
  'errors.no_session_cookie',
  'errors.ws_ready_timeout',
] as const;
type AuthFailKey = typeof AUTH_FAIL_KEYS[number];

function hist(b: Bucket, key: string): HistSummary | undefined {
  return b.histograms?.[key] ?? b.summaries?.[key];
}

function searchHistKeys(b: Bucket): string[] {
  return Object.keys(b.histograms ?? b.summaries ?? {})
    .filter(k => k.startsWith(SEARCH_HIST_PREFIX));
}

function mergeSearch(b: Bucket): { avg: number | null; p95: number | null } {
  const keys = searchHistKeys(b);
  const src = b.histograms ?? b.summaries ?? {};
  let count = 0, sum = 0, maxP95 = 0;
  for (const k of keys) {
    const h = src[k];
    if (!h?.count) continue;
    count += h.count;
    sum += h.mean * h.count;
    if (h.p95 > maxP95) maxP95 = h.p95;
  }
  return count === 0 ? { avg: null, p95: null } : { avg: Math.round(sum / count), p95: maxP95 };
}

function searchFails(b: Bucket): number {
  let total = 0;
  for (const [k, v] of Object.entries(b.counters ?? {})) {
    if (k.startsWith('plugins.metrics-by-endpoint.') && k.includes('/api/search') && SEARCH_FAIL_RE.test(k)) {
      total += v;
    }
  }
  return total;
}

// ── CLI ───────────────────────────────────────────────────────────────────────

const [inputPath, customOut] = process.argv.slice(2);
if (!inputPath) {
  console.error('Usage: pnpm load:chart <report.json> [output.html]');
  process.exit(1);
}

const outputPath = customOut ?? (inputPath.endsWith('.json')
  ? inputPath.slice(0, -5) + '.html'
  : inputPath + '.html');

let report: ArtilleryReport;
try {
  report = JSON.parse(readFileSync(inputPath, 'utf8'));
} catch (err: any) {
  console.error(`Cannot read ${inputPath}: ${err.message}`);
  process.exit(1);
}

const buckets = report.intermediate ?? [];
if (buckets.length === 0) {
  console.error('No intermediate data found — run the test with --output first.');
  process.exit(1);
}

// ── Build series ──────────────────────────────────────────────────────────────

const labels: string[] = [];
const deliverAvg: (number | null)[] = [];
const deliverP95: (number | null)[] = [];
const searchAvg: (number | null)[] = [];
const searchP95: (number | null)[] = [];
const deliverFail: number[] = [];
const searchFail: number[] = [];
const authFails: Record<AuthFailKey, number[]> = {
  'errors.signin_exception': [],
  'errors.signin_failed': [],
  'errors.no_session_cookie': [],
  'errors.ws_ready_timeout': [],
};

for (const b of buckets) {
  labels.push(new Date(Number(b.period)).toISOString().slice(11, 19));

  const dh = hist(b, DELIVER_HIST);
  deliverAvg.push(dh ? Math.round(dh.mean) : null);
  deliverP95.push(dh?.p95 ?? null);

  const s = mergeSearch(b);
  searchAvg.push(s.avg);
  searchP95.push(s.p95);

  deliverFail.push(b.counters?.[DELIVER_FAIL] ?? 0);
  searchFail.push(searchFails(b));

  for (const k of AUTH_FAIL_KEYS) {
    authFails[k].push(b.counters?.[k] ?? 0);
  }
}

// ── Aggregate summary (header) ────────────────────────────────────────────────

const agg = report.aggregate;
const aggDel = hist(agg, DELIVER_HIST);
const aggSrc = mergeSearch(agg);
const startMs = Number(buckets[0].period);
const endMs = Number(buckets[buckets.length - 1].period);
const durationSec = Math.round((endMs - startMs) / 1000);
const duration = durationSec >= 60
  ? `${Math.floor(durationSec / 60)}m ${durationSec % 60}s`
  : `${durationSec}s`;

const totalAuthFails = AUTH_FAIL_KEYS.reduce((n, k) => n + (agg.counters?.[k] ?? 0), 0);

const summaryHtml = [
  `<b>Duration:</b> ${duration}`,
  `<b>Deliver avg/p95:</b> ${aggDel ? Math.round(aggDel.mean) : '—'}ms / ${aggDel?.p95 ?? '—'}ms`,
  `<b>Search avg/p95:</b> ${aggSrc.avg ?? '—'}ms / ${aggSrc.p95 ?? '—'}ms`,
  `<b>Deliver failures:</b> ${agg.counters?.[DELIVER_FAIL] ?? 0}`,
  `<b>Search failures:</b> ${searchFails(agg)}`,
  `<b>Auth failures:</b> ${totalAuthFails}`,
].join(' &nbsp;·&nbsp; ');

// ── HTML output ───────────────────────────────────────────────────────────────

const chartData = { labels, deliverAvg, deliverP95, searchAvg, searchP95, deliverFail, searchFail };
const authChartData = { labels, authFails };

const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Load Test — ${basename(inputPath)}</title>
  <script src="https://cdn.jsdelivr.net/npm/chart.js@4"></script>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; background: #0f0f13; color: #e0e0e0; }
    h1 { margin: 0 0 8px; font-size: 1.2rem; color: #fff; }
    h2 { margin: 32px 0 8px; font-size: 1rem; color: #ccc; font-weight: 600; }
    .summary { font-size: 0.82rem; color: #aaa; margin-bottom: 20px; }
    .chart-wrap { position: relative; max-width: 1200px; }
    canvas { background: #1a1a24; border-radius: 8px; padding: 8px; }
  </style>
</head>
<body>
  <h1>Load Test Report — ${basename(inputPath)}</h1>
  <div class="summary">${summaryHtml}</div>
  <div class="chart-wrap">
    <canvas id="chart"></canvas>
  </div>
  <h2>Authentication failures</h2>
  <div class="chart-wrap">
    <canvas id="authChart"></canvas>
  </div>
  <script>
    const d = ${JSON.stringify(chartData)};
    const ad = ${JSON.stringify(authChartData)};
    new Chart(document.getElementById('chart'), {
      type: 'line',
      data: {
        labels: d.labels,
        datasets: [
          { label: 'Deliver avg (ms)',  data: d.deliverAvg,  borderColor: '#4f9eff', backgroundColor: 'transparent', yAxisID: 'yLatency',  tension: 0.3, spanGaps: true },
          { label: 'Deliver p95 (ms)',  data: d.deliverP95,  borderColor: '#a78bfa', backgroundColor: 'transparent', yAxisID: 'yLatency',  tension: 0.3, spanGaps: true },
          { label: 'Search avg (ms)',   data: d.searchAvg,   borderColor: '#34d399', backgroundColor: 'transparent', yAxisID: 'yLatency',  tension: 0.3, spanGaps: true },
          { label: 'Search p95 (ms)',   data: d.searchP95,   borderColor: '#fbbf24', backgroundColor: 'transparent', yAxisID: 'yLatency',  tension: 0.3, spanGaps: true },
          { label: 'Deliver failures',  data: d.deliverFail, borderColor: '#f87171', backgroundColor: 'transparent', yAxisID: 'yFailures', tension: 0.2, borderDash: [6,3] },
          { label: 'Search failures',   data: d.searchFail,  borderColor: '#fb923c', backgroundColor: 'transparent', yAxisID: 'yFailures', tension: 0.2, borderDash: [6,3] },
        ],
      },
      options: {
        responsive: true,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { labels: { color: '#ccc', boxWidth: 18 } },
          tooltip: { backgroundColor: '#1e1e2e', titleColor: '#fff', bodyColor: '#ccc' },
        },
        scales: {
          x: { ticks: { color: '#888', maxRotation: 0 }, grid: { color: '#2a2a3a' } },
          yLatency: {
            type: 'linear', position: 'left',
            title: { display: true, text: 'Latency (ms)', color: '#aaa' },
            ticks: { color: '#888' }, grid: { color: '#2a2a3a' },
          },
          yFailures: {
            type: 'linear', position: 'right',
            title: { display: true, text: 'Failures', color: '#aaa' },
            ticks: { color: '#888' }, grid: { drawOnChartArea: false },
          },
        },
      },
    });
    new Chart(document.getElementById('authChart'), {
      type: 'line',
      data: {
        labels: ad.labels,
        datasets: [
          { label: 'signin_exception',  data: ad.authFails['errors.signin_exception'],  borderColor: '#f87171', backgroundColor: 'transparent', tension: 0.2, spanGaps: true },
          { label: 'signin_failed',     data: ad.authFails['errors.signin_failed'],     borderColor: '#fb923c', backgroundColor: 'transparent', tension: 0.2, spanGaps: true },
          { label: 'no_session_cookie', data: ad.authFails['errors.no_session_cookie'], borderColor: '#fbbf24', backgroundColor: 'transparent', tension: 0.2, spanGaps: true },
          { label: 'ws_ready_timeout',  data: ad.authFails['errors.ws_ready_timeout'],  borderColor: '#c084fc', backgroundColor: 'transparent', tension: 0.2, spanGaps: true },
        ],
      },
      options: {
        responsive: true,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { labels: { color: '#ccc', boxWidth: 18 } },
          tooltip: { backgroundColor: '#1e1e2e', titleColor: '#fff', bodyColor: '#ccc' },
        },
        scales: {
          x: { ticks: { color: '#888', maxRotation: 0 }, grid: { color: '#2a2a3a' } },
          y: {
            type: 'linear', position: 'left', min: 0,
            title: { display: true, text: 'Failures (count)', color: '#aaa' },
            ticks: { color: '#888', precision: 0 }, grid: { color: '#2a2a3a' },
          },
        },
      },
    });
  </script>
</body>
</html>`;

writeFileSync(outputPath, html);
console.log(`Chart written to ${outputPath}`);
