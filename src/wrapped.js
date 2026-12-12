/**
 * token-wrapped：把一年的本地用量讲成一段可读的"年度报告"。
 * 纯本地聚合（复用 events 表），不出网；--json 给机器可读形状。
 */
import { dayKey } from './timeRange.js';
import { iterate } from './collectors/sqlite.js';

export function buildWrapped(db, year) {
  const start = new Date(year, 0, 1).getTime();
  const end = new Date(year + 1, 0, 1).getTime();
  // 按本地时区过滤年份；逐行汇总，避免截断高用量年份。
  const rows = iterate(db, `
    SELECT ts, tool, model, session_id, project, total_tokens FROM events
    WHERE ts >= ? AND ts < ?`, start, end);

  let total = 0, events = 0;
  const byTool = new Map(), byModel = new Map(), byProject = new Map();
  const bySession = new Map(), byMonth = new Array(12).fill(0), byHour = new Array(24).fill(0);
  const dayTotals = new Map();

  for (const r of rows) {
    const d = new Date(r.ts);
    total += r.total_tokens; events++;
    byTool.set(r.tool, (byTool.get(r.tool) || 0) + r.total_tokens);
    if (r.model) byModel.set(r.model, (byModel.get(r.model) || 0) + r.total_tokens);
    if (r.project) byProject.set(r.project, (byProject.get(r.project) || 0) + r.total_tokens);
    if (r.session_id) {
      const key = JSON.stringify([r.tool, r.session_id]);
      const s = bySession.get(key) ?? { session_id: r.session_id, tool: r.tool, tokens: 0 };
      s.tokens += r.total_tokens;
      bySession.set(key, s);
    }
    byMonth[d.getMonth()] += r.total_tokens;
    byHour[d.getHours()] += r.total_tokens;
    const k = dayKey(d);
    dayTotals.set(k, (dayTotals.get(k) || 0) + r.total_tokens);
  }

  // 最长连续使用天数（自然日）
  const days = [...dayTotals.keys()].sort();
  let longest = 0, run = 0, prev = null, busiest = null;
  for (const k of days) {
    // 日期已按本地日分好组。只比较日历日期，夏令时切换的日长可能是 23 或 25 小时。
    const ordinal = Date.parse(k) / 86_400_000;
    run = prev !== null && ordinal === prev + 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = ordinal;
    const tokens = dayTotals.get(k);
    if (!busiest || tokens > busiest.tokens) busiest = { day: k, tokens };
  }

  const top = (m, n = 5) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  const peakHour = byHour.reduce((best, v, i) => (v > (byHour[best] || 0) ? i : best), 0);
  const biggest = [...bySession.values()].sort((a, b) => b.tokens - a.tokens)[0] ?? null;

  return {
    year,
    total_tokens: total,
    events,
    active_days: days.length,
    longest_streak_days: longest,
    first_day: days[0] ?? null,
    last_day: days.at(-1) ?? null,
    busiest_day: busiest,
    peak_hour: total > 0 ? peakHour : null,
    top_tools: top(byTool).map(([tool, tokens]) => ({ tool, tokens })),
    top_models: top(byModel).map(([model, tokens]) => ({ model, tokens })),
    top_projects: top(byProject).map(([project, tokens]) => ({ project, tokens })),
    biggest_session: biggest,
    by_month: byMonth,
    by_hour: byHour,
  };
}

const fmt = (n) => {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
};

/** 人类可读报告（等宽对齐，emoji 只做行首标记，管道重定向时不依赖颜色） */
export function renderWrapped(w) {
  const L = [];
  L.push(`┌─ Token Watcher · ${w.year} 年度报告 ─────────────────`);
  if (!w.events) {
    L.push('│  这一年没有本地用量数据。');
    L.push('└──────────────────────────────');
    return L.join('\n');
  }
  const span = w.first_day === w.last_day ? w.first_day : `${w.first_day} → ${w.last_day}`;
  L.push(`│ 全年 ${fmt(w.total_tokens)} tokens / ${w.events.toLocaleString('en-US')} 次请求`);
  L.push(`│ 活跃 ${w.active_days} 天（最长连续 ${w.longest_streak_days} 天）· ${span}`);
  if (w.busiest_day) L.push(`│ 最猛的一天 ${w.busiest_day.day}：${fmt(w.busiest_day.tokens)} tokens`);
  if (w.peak_hour != null) L.push(`│ 高产时段 ${String(w.peak_hour).padStart(2, '0')}:00 前后`);
  L.push('│');
  const bar = (v, max) => '█'.repeat(Math.max(1, Math.round((v / (max || 1)) * 20)));
  for (const t of w.top_tools.slice(0, 3)) {
    L.push(`│ ${t.tool.padEnd(12)} ${fmt(t.tokens).padStart(7)}  ${bar(t.tokens, w.top_tools[0].tokens)}`);
  }
  if (w.top_models.length) L.push(`│ 最常用模型  ${w.top_models[0].model}（${fmt(w.top_models[0].tokens)}）`);
  if (w.biggest_session) L.push(`│ 最大会话    ${w.biggest_session.tool} · ${fmt(w.biggest_session.tokens)} tokens`);
  if (w.top_projects.length) {
    L.push('│ 项目 Top 3');
    for (const p of w.top_projects.slice(0, 3)) L.push(`│   ${p.project.padEnd(20)} ${fmt(p.tokens)}`);
  }
  L.push('│ 月度分布');
  for (let m = 0; m < 12; m++) {
    if (!w.by_month[m]) continue; // 零值月份不显示
    L.push(`│   ${String(m + 1).padStart(2)}月 ${bar(w.by_month[m], Math.max(...w.by_month))} ${fmt(w.by_month[m])}`);
  }
  L.push('└──────────────────────────────');
  return L.join('\n');
}
