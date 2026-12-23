// Bar and line charts, injected only when the page has a <claude-chart>.
// <claude-chart type="bar" title="Count" unit=" items">{"labels":["A","B"],"series":[{"name":"This month","values":[3,5]}]}</claude-chart>
addEventListener('DOMContentLoaded', () => {
  const NS = 'http://www.w3.org/2000/svg';
  // An order in which neighbors stay distinguishable across color vision differences (for light background, for dark background). Do not change the order
  const COLORS = [['#257de0', '#338ced'], ['#f47230', '#e76624'], ['#00b894', '#00a888'], ['#f2a600', '#d28e05'], ['#ee7fac', '#e24d8b'], ['#008a17', '#0aac23'], ['#6a4ce2', '#9887ef'], ['#ec4647', '#eb6263']];
  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    node.append(...children);
    return node;
  };
  const svg = (tag, attrs, text) => {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const style = el('style');
  style.textContent = `claude-chart{display:block;max-width:760px;margin:0 0 20px;position:relative}
claude-chart .cc-title{font-weight:600;margin-bottom:6px}
claude-chart .cc-legend{display:flex;flex-wrap:wrap;gap:4px 16px;margin-bottom:6px}
claude-chart .cc-legend i,.cc-tip i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px}
claude-chart .cc-bars{display:grid;grid-template-columns:fit-content(40%) minmax(40px,1fr) max-content;gap:2px 10px;align-items:center}
claude-chart .cc-group{display:contents}
claude-chart .cc-label{overflow-wrap:anywhere}
claude-chart .cc-group:not(:first-child)>.cc-first{margin-top:8px}
claude-chart .cc-bar{height:16px;min-width:1px;border-radius:0 4px 4px 0;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--vscode-foreground,#333) 30%,transparent)}
claude-chart .cc-value{text-align:right;font-variant-numeric:tabular-nums}
claude-chart svg{display:block;width:100%;overflow:visible}
claude-chart svg text{fill:var(--vscode-descriptionForeground,#777);font-size:11px}
claude-chart details{margin-top:6px;color:var(--vscode-descriptionForeground,#777)}
claude-chart table{border-collapse:collapse}
claude-chart td,claude-chart th{padding:2px 12px 2px 0;text-align:right}
claude-chart th:first-child{text-align:left}
.cc-tip{position:fixed;z-index:9;pointer-events:none;padding:6px 10px;border-radius:4px;background:var(--vscode-editorHoverWidget-background,#252526);color:var(--vscode-editorHoverWidget-foreground,inherit);border:1px solid var(--vscode-editorHoverWidget-border,#8886)}`;
  document.head.append(style);

  const isDark = () => {
    const channels = getComputedStyle(document.documentElement).getPropertyValue('--vscode-editor-background').match(/[0-9a-f]{2}/gi);
    return !channels || channels.slice(0, 3).reduce((a, c) => a + parseInt(c, 16), 0) < 384;
  };
  let dark = isDark();
  const color = (i) => COLORS[i][dark ? 1 : 0];

  /** Keep values smaller than 1 from rounding to 0 */
  const number = (v) => v.toLocaleString(undefined, Math.abs(v) < 1 ? { maximumSignificantDigits: 4 } : { maximumFractionDigits: 3 });
  const ruler = document.createElement('canvas').getContext('2d');
  const widest = (texts) => {
    ruler.font = `11px ${getComputedStyle(document.body).fontFamily}`;
    return Math.max(0, ...texts.map((x) => ruler.measureText(x).width));
  };

  const tip = el('div', { class: 'cc-tip', hidden: '' });
  document.body.append(tip);
  const showTip = (e, title, rows) => {
    tip.replaceChildren(el('div', {}, title), ...rows.map(([c, text]) => el('div', {}, el('i', { style: `background:${c}` }), text)));
    tip.hidden = false;
    tip.style.left = `${Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 4)}px`;
    tip.style.top = `${Math.min(e.clientY + 12, innerHeight - tip.offsetHeight - 4)}px`;
  };
  const hideTip = () => { tip.hidden = true; };

  /** Make the tick interval a multiple of 1, 2 or 5 */
  function ticks(min, max) {
    const raw = (max - min || 1) / 4;
    const base = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 5, 10].find((m) => m * base >= raw) * base;
    const list = [];
    for (let i = Math.floor(min / step); i <= Math.ceil(max / step); i++) list.push(Number((i * step).toPrecision(12)));
    return list;
  }

  /** So bar lengths can be compared, draw every row in a column of the same width and align the values in the right column */
  function bars(labels, series, text) {
    const max = Math.max(...series.flatMap((s) => s.values), 0) || 1;
    const root = el('div', { class: 'cc-bars' });
    labels.forEach((label, i) => {
      const group = el('div', { class: 'cc-group' }, el('div', { class: 'cc-label cc-first', style: `grid-row:span ${series.length}` }, label));
      series.forEach((s, n) => {
        const first = n === 0 ? ' cc-first' : '';
        const track = el('div', { class: `cc-track${first}` });
        if (s.values[i] !== null) track.append(el('div', { class: 'cc-bar', style: `background:${color(n)};width:${(s.values[i] / max) * 100}%` }));
        group.append(track, el('div', { class: `cc-value${first}` }, text(s.values[i])));
      });
      group.onmousemove = (e) => showTip(e, label, tipRows(series, i, text));
      group.onmouseleave = hideTip;
      root.append(group);
    });
    return root;
  }

  const tipRows = (series, i, text) => series.map((s, n) => [color(n), `${s.name ? `${s.name}: ` : ''}${text(s.values[i])}`]);

  /** W is the on-screen width. Drawn without scaling, so text size stays the same even in a narrow pane */
  function lines(labels, series, text, W) {
    const values = series.flatMap((s) => s.values).filter((v) => v !== null);
    const marks = ticks(Math.min(0, ...values), Math.max(0, ...values));
    const [H, L, R, T, B] = [240, Math.ceil(widest(marks.map(number))) + 12, 16, 10, 24];
    const [low, high] = [marks[0], marks.at(-1)];
    const x = (i) => L + (labels.length < 2 ? 0.5 : i / (labels.length - 1)) * (W - L - R);
    const y = (v) => H - B - ((v - low) / (high - low || 1)) * (H - T - B);
    const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img' });
    for (const m of marks) {
      root.append(svg('line', { x1: L, x2: W - R, y1: y(m), y2: y(m), stroke: 'currentColor', 'stroke-opacity': m === 0 ? 0.4 : 0.12 }));
      root.append(svg('text', { x: L - 8, y: y(m) + 4, 'text-anchor': 'end' }, number(m)));
    }
    const fits = Math.max(1, Math.floor((W - L - R) / (widest(labels) + 12)));
    const every = Math.ceil(labels.length / Math.min(8, fits));
    labels.forEach((label, i) => {
      if (i % every) return;
      const half = widest([label]) / 2; // Keep long names at the edges from spilling outside the frame
      root.append(svg('text', { x: Math.max(half, Math.min(W - half, x(i))), y: H - 6, 'text-anchor': 'middle' }, label));
    });
    const cursor = svg('line', { y1: T, y2: H - B, stroke: 'currentColor', 'stroke-opacity': 0 });
    root.append(cursor);
    series.forEach((s, n) => {
      let pen = 'M';
      let d = '';
      s.values.forEach((v, i) => { // Break the line where there is no value
        if (v !== null) d += `${pen}${x(i)} ${y(v)}`;
        pen = v === null ? 'M' : 'L';
      });
      root.append(svg('path', { d, fill: 'none', stroke: color(n), 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
      s.values.forEach((v, i) => {
        if (v === null || (labels.length > 12 && i < labels.length - 1)) return;
        root.append(svg('circle', { cx: x(i), cy: y(v), r: 5, fill: color(n), stroke: 'var(--vscode-editor-background,#1e1e1e)', 'stroke-width': 2 }));
      });
    });
    root.append(svg('rect', { x: 0, y: 0, width: W, height: H, fill: 'transparent' })); // Respond to the mouse even where there is no line
    root.onmousemove = (e) => {
      const box = root.getBoundingClientRect();
      const at = ((e.clientX - box.left) / box.width) * W;
      const i = Math.max(0, Math.min(labels.length - 1, Math.round(((at - L) / (W - L - R)) * (labels.length - 1))));
      cursor.setAttribute('x1', x(i));
      cursor.setAttribute('x2', x(i));
      cursor.setAttribute('stroke-opacity', 0.4);
      showTip(e, labels[i], tipRows(series, i, text));
    };
    root.onmouseleave = () => {
      hideTip();
      cursor.setAttribute('stroke-opacity', 0);
    };
    return root;
  }

  function draw(chart) {
    const data = JSON.parse(chart.textContent);
    const labels = data.labels.map(String);
    const series = data.series.map((s) => ({
      name: s.name ?? '',
      values: labels.map((_, i) => (Number.isFinite(s.values[i]) ? s.values[i] : null)),
    }));
    if (!labels.length || !series.length) throw new Error('no data');
    if (series.length > COLORS.length) throw new Error(`at most ${COLORS.length} series`);
    const type = chart.getAttribute('type') ?? 'bar';
    if (type === 'bar' && series.some((s) => s.values.some((v) => v < 0))) throw new Error('bar needs values of 0 or more; use line');
    const unit = chart.getAttribute('unit') ?? '';
    const text = (v) => (v === null ? '-' : `${number(v)}${unit}`);
    const nodes = [];
    const title = chart.getAttribute('title');
    chart.removeAttribute('title'); // Do not show the browser's built-in tooltip
    if (title) nodes.push(el('div', { class: 'cc-title' }, title));
    if (series.length > 1) {
      nodes.push(el('div', { class: 'cc-legend' }, ...series.map((s, n) => el('span', {}, el('i', { style: `background:${color(n)}` }), s.name))));
    }
    const plot = el('div');
    nodes.push(plot);
    let drawn; // Width when last drawn
    const redraw = () => {
      const width = Math.max(200, Math.round(plot.clientWidth));
      if (type !== 'line') plot.replaceChildren(bars(labels, series, text));
      else if (plot.clientWidth) plot.replaceChildren(lines(labels, series, text, width));
      drawn = plot.clientWidth;
    };
    if (type === 'line') new ResizeObserver(() => { if (plot.clientWidth !== drawn) redraw(); }).observe(plot);
    if (type === 'line') { // Bar charts already show every value
      const table = el('table', {}, el('tr', {}, el('th'), ...series.map((s) => el('th', {}, s.name))));
      labels.forEach((l, i) => table.append(el('tr', {}, el('th', {}, l), ...series.map((s) => el('td', {}, text(s.values[i]))))));
      const summary = navigator.language.startsWith('ja') ? '表で見る' : 'Show as table';
      nodes.push(el('details', {}, el('summary', {}, summary), table));
    }
    chart.replaceChildren(...nodes);
    redraw();
    addEventListener('side-panel-theme', () => {
      dark = isDark();
      for (const [n, i] of chart.querySelectorAll('.cc-legend i').entries()) i.style.background = color(n);
      redraw();
    });
  }

  for (const chart of document.querySelectorAll('claude-chart')) {
    try {
      draw(chart);
    } catch (e) {
      chart.replaceChildren(`claude-chart: ${e.message}`);
    }
  }
});
