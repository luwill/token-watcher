import { fmt, ymd } from './format.js';
import { HEAT_COLORS, HEAT_EMPTY } from './theme.js';

const LIGHT = ['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39'];
const DARK = [HEAT_EMPTY, ...HEAT_COLORS];
const LABELS = { d: '当日', w: '所在周', c: '累计至当日' };

/** 日历热力图只画最近 365 个本地日。累计值包含更早的历史，首周从周一算起。 */
function heatData(byDayAll, mode, now) {
  const date = new Date(now);
  date.setHours(12, 0, 0, 0); // 按本地日历递进，跨夏令时也不多画或漏画一天
  const end = ymd(date);
  date.setDate(date.getDate() - 364);
  const start = ymd(date);
  const keyOf = mode === 'w' ? d => {
    const monday = new Date(d + 'T12:00:00');
    monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7);
    return ymd(monday);
  } : d => d;
  const first = keyOf(start);
  const totals = new Map();
  let cumulative = 0;
  for (const { d, total } of byDayAll) {
    if (d > end) continue;
    if (d < first) {
      if (mode === 'c') cumulative += total;
      continue;
    }
    const key = keyOf(d);
    totals.set(key, (totals.get(key) || 0) + total);
  }
  const data = [];
  for (let i = 0; i < 365; i++, date.setDate(date.getDate() + 1)) {
    const d = ymd(date);
    const value = totals.get(keyOf(d)) || 0;
    if (mode === 'c') cumulative += value;
    data.push([d, mode === 'c' ? cumulative : value]);
  }
  return data;
}

function calendarOption(data, cell, stops, labelColor) {
  const gap = Math.max(2, Math.round(cell * 0.2));
  const max = Math.max(...data.map(x => x[1]), 1);
  const colorOf = (v) => {
    if (v <= 0) return stops[0];
    const r = v / max;
    const idx = r <= 0.15 ? 1 : r <= 0.35 ? 2 : r <= 0.6 ? 3 : r <= 0.85 ? 4 : 5;
    return stops[Math.min(idx, stops.length - 1)];
  };

  return {
    animation: false,
    calendar: {
      range: [data[0][0], data.at(-1)[0]],
      left: 14, top: 6, bottom: 26,
      cellSize: [cell, cell],           // 配合容器高度精确对齐，横竖步长一致
      splitLine: { show: false },
      itemStyle: { color: 'rgba(0,0,0,0)', borderWidth: 0 }, // 底格透明，统一由 custom 绘制
      yearLabel: { show: false },
      monthLabel: { position: 'end', color: labelColor, fontSize: 11, nameMap: 'cn',
        formatter: (p) => p.nameMap || `${p.MM}月` },
      dayLabel: { show: false, firstDay: 1 },
    },
    series: [{
      type: 'custom',
      coordinateSystem: 'calendar',
      renderItem: (params, api) => {
        const p = api.coord(api.value(0)); // 单元格中心
        const s = cell - gap;             // 可见正方形边长
        // 此 ECharts 构建的 custom renderItem 不支持 roundRect（抛空错误），用 rect
        return {
          type: 'rect',
          shape: { x: p[0] - s / 2, y: p[1] - s / 2, width: s, height: s },
          style: { fill: colorOf(api.value(1)) },
        };
      },
      data,
    }],
  };
}

// custom series 的鼠标命中检测不可靠。反查日期并验算格子中心，排除标签和空白区。
function hoverDay(chart, x, y, cell) {
  try {
    const axis = { calendarIndex: 0 };
    const ts = chart.convertFromPixel(axis, [x, y]);
    if (!Number.isFinite(ts)) return null;
    const day = ymd(ts);
    const center = chart.convertToPixel(axis, day);
    if (center && Math.abs(center[0] - x) <= cell / 2 && Math.abs(center[1] - y) <= cell / 2) return day;
  } catch { /* 图表未就绪 */ }
  return null;
}

/** 每个图表只绑定一次按钮、宽度监听和悬浮框。返回的渲染函数接收当前设备的全历史日表。 */
export function createHeatmap(chart, { buttons, legend, theme, setEmpty, now = Date.now }) {
  const host = chart.getDom();
  const doc = host.ownerDocument;
  const view = doc.defaultView;
  const tip = doc.createElement('div');
  tip.className = 'heat-tip';
  doc.body.appendChild(tip);
  let mode = 'd', rows, width, cell;
  let values = new Map();

  const hide = () => { tip.style.display = 'none'; };
  host.addEventListener('mouseleave', hide);
  host.addEventListener('mousemove', e => {
    if (!values.size) return hide();
    const rect = host.getBoundingClientRect();
    const d = hoverDay(chart, e.clientX - rect.left, e.clientY - rect.top, cell);
    if (!values.has(d)) return hide();
    const v = values.get(d);
    tip.innerHTML = `${d}<br>${v > 0 ? LABELS[mode] + ' ' + fmt(v) + ' tokens' : '无用量'}`;
    tip.style.display = 'block';
    let tx = e.clientX + 12, ty = e.clientY - tip.offsetHeight - 10;
    if (tx + tip.offsetWidth > view.innerWidth - 8) tx = e.clientX - tip.offsetWidth - 12;
    if (ty < 8) ty = e.clientY + 14;
    tip.style.left = tx + 'px';
    tip.style.top = ty + 'px';
  });

  function render(byDayAll) {
    rows = byDayAll;
    hide();
    setEmpty(!rows?.length);
    if (!rows?.length) {
      values.clear();
      legend.innerHTML = '';
      return;
    }
    const data = heatData(rows, mode, now());
    values = new Map(data);
    width = host.clientWidth;
    const nWeeks = Math.ceil(data.length / 7);
    cell = Math.max(8, Math.min(18, Math.floor(((width || 900) - 14) / nWeeks)));
    // top(6) + 7 行 × cell + bottom(26)。ECharts 会把多余高度均摊到行距。
    host.style.height = (cell * 7 + 32) + 'px';
    chart.resize();
    const { light, labelColor } = theme();
    const stops = light ? LIGHT : DARK;
    chart.setOption(calendarOption(data, cell, stops, labelColor), true);
    legend.innerHTML = '<span>少</span>' + stops.map(c => `<i style="background:${c}"></i>`).join('') + '<span>多</span>';
  }

  for (const [key, button] of Object.entries(buttons)) {
    button.addEventListener('click', () => {
      if (mode === key) return;
      mode = key;
      for (const [id, el] of Object.entries(buttons)) el.classList.toggle('on', id === mode);
      if (rows?.length) render(rows);
    });
  }
  // 只响应宽度变化，避免设置高度时自触发。侧栏拖动与窗口缩放共用此入口。
  new view.ResizeObserver(() => {
    if (rows?.length && host.clientWidth && host.clientWidth !== width) render(rows);
  }).observe(host);
  return render;
}
