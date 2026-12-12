// 单独运行 node test/heatmap.mjs。直接驱动面板的按钮、custom series 和悬浮框，
// 避免仅覆盖聚合函数，却漏掉切换绘图方式后渲染路径不再调用它的回归。
import { fileURLToPath } from 'node:url';
import { createHeatmap } from '../web/lib/heatmap.js';
import { HEAT_COLORS, HEAT_EMPTY } from '../web/lib/theme.js';

export function testHeatmap(ok) {
  const today = new Date(2026, 11, 9, 12); // 周三，上次有记录是昨天。可视起点 2025-12-10 也在周三。
  const sample = [
    { d: '2025-10-15', total: 3 }, { d: '2025-12-08', total: 5 },
    { d: '2026-12-06', total: 7 }, { d: '2026-12-07', total: 10 }, { d: '2026-12-08', total: 20 },
  ];
  const element = () => ({
    style: {}, clientWidth: 1024, classList: { toggle() {} },
    addEventListener(type, cb) { this[type] = cb; },
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
  });
  const host = element(), legend = element();
  const buttons = { d: element(), w: element(), c: element() };
  let option, tip, hover, changeSize, light = true, renders = 0, tipCount = 0;
  host.ownerDocument = {
    createElement: element,
    body: { appendChild(el) { tip = el; tipCount++; } },
    defaultView: {
      innerWidth: 1024,
      ResizeObserver: class { constructor(cb) { changeSize = cb; } observe() {} },
    },
  };
  const chart = {
    getDom: () => host,
    resize() {}, setOption(o) { option = o; renders++; },
    convertFromPixel: () => Date.parse(hover + 'T00:00:00'),
    convertToPixel: (_, key) => key === hover ? [50, 50] : null,
  };
  const render = createHeatmap(chart, {
    buttons, legend, now: () => today.getTime(), theme: () => ({ light, labelColor: '#777' }),
    setEmpty(empty) { if (empty) option = null; },
  });
  render(sample);

  const cells = (mode, label, expected) => {
    buttons[mode].click();
    const actual = new Map(option.series[0].data);
    // 可视首周保留窗外的周一，空周、周日、周一、周二、无新记录的今天各查一格。
    const dates = ['2025-12-10', '2026-01-01', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09'];
    const values = dates.map(d => actual.get(d));
    ok('热图格子 ' + label, values.every((v, i) => v === expected[i]), JSON.stringify(values));
    const tips = dates.map(d => {
      hover = d;
      host.mousemove({ clientX: 50, clientY: 50 });
      return tip.style.display === 'block' ? tip.innerHTML : '';
    });
    ok('热图悬浮 ' + label, tips.every((t, i) => t === dates[i] + '<br>' +
      (expected[i] ? label + ' ' + expected[i] + ' tokens' : '无用量')), JSON.stringify(tips));
  };
  const color = value => option.series[0].renderItem({}, {
    coord: () => [0, 0], value: i => i ? value : 0,
  }).style.fill;
  ok('热图固定最近 365 个本地日，含今天', option.series[0].data.length === 365 &&
    option.calendar.range.join() === '2025-12-10,2026-12-09');
  cells('d', '当日', [0, 0, 7, 10, 20, 0]);
  ok('浅色主题空格和最大值使用图例两端', color(0) === '#ebedf0' && color(20) === '#216e39');
  cells('w', '所在周', [5, 0, 7, 30, 30, 30]);
  light = false;
  cells('c', '累计至当日', [8, 8, 15, 25, 45, 45]);
  ok('深色主题空格和最大值使用图例两端', color(0) === HEAT_EMPTY && color(45) === HEAT_COLORS.at(-1));
  const before = renders;
  host.clientWidth = 544;
  changeSize();
  changeSize(); // 调整高度后宽度没变，不应触发下一次绘制
  ok('热图按宽度重排一次，保留累计模式和唯一的悬浮框', renders === before + 1 && tipCount === 1 &&
    option.calendar.cellSize.join() === '10,10' && host.style.height === '102px' && option.series[0].data.at(-1)[1] === 45);
  host.mousemove({ clientX: 50, clientY: 50 });
  render([]);
  host.mousemove({ clientX: 50, clientY: 50 });
  ok('切换到无数据设备后清空热图、图例及旧提示', !option && !legend.innerHTML && tip.style.display === 'none');
  render([{ d: '2026-12-08', total: 42 }]);
  host.mousemove({ clientX: 50, clientY: 50 });
  ok('切换回有数据设备时提示与格子只读新值', tip.style.display === 'block' &&
    tip.innerHTML === '2026-12-09<br>累计至当日 42 tokens' && option.series[0].data.at(-1)[1] === 42);
  host.mousemove({ clientX: 80, clientY: 80 });
  ok('标签和空白区不会误命中反查到的格子', tip.style.display === 'none');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  testHeatmap((name, passed, detail = '') => {
    console.log(passed ? 'PASS' : 'FAIL', name, passed ? '' : detail);
    if (!passed) process.exitCode = 1;
  });
}
