import assert from 'node:assert/strict';
import test from 'node:test';
import {
  KeybindingsManager, stripTerminalSequences, TUI_KEYBINDINGS, visibleWidth,
} from '@earendil-works/pi-tui';
import { messages } from '../src/i18n.js';
import { choose } from '../src/menu-view.js';

const text = { move: '移动', select: '选择', back: '返回', close: '关闭' };
const first = Symbol('first');
const entries = [
  { id: first, label: '一', description: 'First', group: '分组', hint: '第一项' },
  { id: 'two', label: 'Second', description: 'Second value', group: '分组', hint: '第二项' },
  { id: 'three', label: '开关', description: '[ On ]', group: '设置', tone: 'success' },
];

function prompt(items = entries, options = {}, bindings = {}, copy = text) {
  const tones = new Set();
  const theme = {
    fg(tone, value) { tones.add(tone); return `\x1b[36m${value}\x1b[39m`; },
    bg(tone, value) { tones.add(tone); return `\x1b[44m${value}\x1b[49m`; },
    bold: value => `\x1b[1m${value}\x1b[22m`,
  };
  const tui = { terminal: { rows: 24 }, renders: 0, requestRender() { this.renders++; } };
  const keys = new KeybindingsManager(TUI_KEYBINDINGS, bindings);
  let panel, blocked;
  const ui = { theme, custom(factory, config) {
    blocked = config.blocked;
    return new Promise(done => { panel = factory(tui, theme, keys, done); });
  } };
  const result = choose({ ui, mode: 'tui' }, copy, '面板', items, options);
  const render = (width = 64) => panel.render(width).map(stripTerminalSequences);
  return { panel, render, result, tui, tones, blocked };
}

test('plain selection keeps home labels and maps even colliding suffixes to exact IDs', async () => {
  const items = [first, 'two', 'three', 'four'].map((id, i) => ({
    id, label: i === 2 ? 'Name (2)' : 'Name', description: 'extra',
  }));
  for (const [index, item] of items.entries()) {
    const ui = { theme: {}, custom: assert.fail, select(title, labels) {
      assert.equal(title, 'Menu\nCount: 4');
      assert.equal(new Set(labels).size, items.length);
      assert.equal(labels[0], 'Name');
      assert.equal(labels[2], 'Name (2)');
      assert.ok(labels.every(label => !label.includes('extra')));
      return labels[index];
    } };
    const id = await choose({ mode: 'rpc', ui }, text, 'Menu', items, { home: true, details: () => [['Count', 4]] });
    assert.equal(id, item.id);
  }
});

test('missing theme or custom falls back with plain descriptions, current mark and cancellation', async () => {
  for (const ui of [{ custom: assert.fail }, { theme: {} }]) {
    ui.select = (title, labels) => {
      assert.equal(title, 'Menu\nState: ready');
      assert.deepEqual(labels, ['一 — First  ✓', 'Second — Second value', '开关 — [ On ]']);
      return ui.theme ? undefined : labels[0];
    };
    const details = [['State', '\x1b[33mready\x1b[0m', 'warning']];
    const id = await choose({ mode: 'tui', ui }, text, 'Menu', entries, { current: first, details });
    assert.equal(id, ui.theme ? undefined : first);
  }
});

test('plain menus disclose manual and automatic ipwho.is lookups in both languages', async () => {
  for (const copy of [messages('en'), messages('zh')]) {
    const refresh = { id: first, label: copy.refresh, hint: copy.lookupHint, disclose: true };
    const zone = { id: 'zone', label: copy.followZone, description: copy.off, hint: copy.zoneHint, disclose: true };
    for (const [item, label] of [[refresh, copy.refresh], [zone, `${copy.followZone} — ${copy.off}`]]) {
      const ui = { select(title, labels) {
        assert.deepEqual(labels, [`${label} — ${item.hint}`, copy.back]);
        assert.match(labels[0], /ipwho\.is/);
        return labels[0];
      } };
      const items = [item, { id: 'back', label: copy.back, hint: copy.testHint }];
      assert.equal(await choose({ ui, mode: 'rpc' }, copy, copy.title, items, { home: item === zone }), item.id);
    }
  }
});

test('themed panel aligns values and actions and separates focus from the checked ID', async () => {
  const details = [['值', 'READY', 'warning'], ['Count', 42]];
  const { panel, render, tones, blocked, result } = prompt(entries, { details, focus: 'two', current: first, home: true });
  assert.deepEqual(blocked, { kind: 'question', message: '面板' });
  assert.equal(panel.capturesViewportInput, true);
  const lines = render();
  const offset = value => visibleWidth(lines.find(line => line.includes(value)).split(value)[0]);
  assert.equal(offset('READY'), offset('42'));
  assert.equal(offset('First'), offset('Second value'));
  assert.equal(offset('READY'), offset('First'));
  assert.equal(offset('First'), offset('[ On ]'));
  assert.equal(lines.filter(line => line.includes('分组')).length, 1);
  assert.match(lines.join('\n'), /分组.*─.*\n.*一 ✓.*\n→ Second.*\n\s*设置.*─/);
  for (const line of lines.filter(line => line.includes('─'))) {
    assert.equal(visibleWidth(line.split('─')[0]), offset('READY'));
    assert.equal(visibleWidth(line), 64);
  }
  assert.ok(tones.has('warning') && tones.has('selectedBg'));
  assert.doesNotMatch(lines.join('\n'), /第一项|第二项/);
  assert.match(lines.at(-1), /移动.*选择.*关闭/);
  panel.handleInput('\r');
  assert.equal(await result, 'two');
});

test('arrows and j/k move focus without changing the height or footer', async () => {
  const { panel, render, result, tui } = prompt(entries, { current: 'three' });
  const initial = render();
  assert.match(initial.join('\n'), /→ 开关 ✓/);
  for (const [key, expected] of [['\x1b[B', '一'], ['j', 'Second'], ['k', '一'], ['\x1b[A', '开关 ✓']]) {
    panel.handleInput(key);
    const lines = render();
    assert.equal(lines.length, initial.length);
    assert.equal(lines.at(-1), initial.at(-1));
    assert.ok(lines.some(line => line.startsWith(`→ ${expected}`)));
    assert.doesNotMatch(lines.join('\n'), /第一项|第二项/);
  }
  panel.handleInput('j');
  panel.handleInput('x');
  assert.equal(tui.renders, 5);
  assert.match(render().at(-1), /返回/);
  panel.handleInput('\r');
  assert.equal(await result, first);
});

test('the dashboard shares columns across groups, local clocks, mixed-width text and toggles on resize', async () => {
  for (const lang of ['zh', 'en']) {
    const copy = messages(lang);
    const items = [
      { id: 'bind', label: copy.bind, group: copy.providerGroup, description: copy.switchHint },
      { id: 'add', label: copy.add, group: copy.proxyGroup, description: copy.addHint },
      { id: 'zone', label: copy.followZone, group: copy.settings, description: copy.on },
    ];
    const details = [[copy.provider, 'openai-codex'], [copy.profile, '办公室 · Office '.repeat(8)],
      [copy.piZone, 'Asia/Shanghai'], [copy.piTime, '2026-12-16 14:20:01'],
      [copy.proxyZone, 'America/Los_Angeles (UTC-8)'], [copy.proxyTime, '2026-12-15 22:20:01']];
    const { panel, render, result } = prompt(items, { home: true, details }, {}, copy);
    for (const width of [96, 80, 64, 96]) {
      const lines = render(width);
      const offset = value => {
        const line = lines.find(line => line.includes(value));
        assert.ok(line, `missing ${value} at width ${width}`);
        return visibleWidth(line.slice(0, line.indexOf(value)));
      };
      for (const label of [copy.provider, copy.bind, copy.add, copy.followZone]) assert.equal(offset(label), 2);
      for (const value of ['办公室', 'Asia/Shanghai', 'America/Los_Angeles', copy.addHint, copy.on, '─']) {
        assert.equal(offset(value), offset('openai-codex'));
      }
      assert.equal(offset('2026-12-16'), offset('2026-12-15'));
      assert.equal(offset('2026-12-16') === offset('openai-codex'), width === 64);
      assert.ok(lines.every(line => visibleWidth(line) <= width));
      panel.handleInput('j');
    }
    panel.handleInput('\x1b');
    assert.equal(await result, undefined);
  }
});

test('injected bindings override defaults and j/k, including confirm and cancel', async () => {
  const bindings = { 'tui.select.down': 'n', 'tui.select.confirm': 'j', 'tui.select.cancel': 'q' };
  const { panel, render, result } = prompt(entries, {}, bindings);
  assert.match(render().at(-1), /n 移动.*j 选择.*q 返回/);
  for (const key of ['\x1b[B', '\r', '\x1b', 'n', 'j']) panel.handleInput(key);
  assert.equal(await result, 'two');
  const cancel = prompt(entries, {}, bindings);
  cancel.panel.handleInput('q');
  assert.equal(await cancel.result, undefined);
});

test('paging counts visible actions and keeps the focused row visible on short terminals', async () => {
  const items = Array.from({ length: 30 }, (_, i) => ({ id: String(i), label: `Item ${i}`, group: `G${i >> 1}` }));
  const { tui, render, panel, result } = prompt(items, {}, { 'tui.select.pageDown': 'f' });
  tui.terminal.rows = 10;
  const count = render().filter(line => line.includes('Item')).length;
  assert.ok(count > 1 && count < 10);
  panel.handleInput('f');
  assert.ok(render().some(line => line.trim() === `→ Item ${count}`));
  panel.handleInput('\x1b[5~');
  assert.ok(render().some(line => line.trim() === '→ Item 0'));
  for (let i = 0; i < items.length; i++) panel.handleInput('f');
  for (const rows of [1, 2, 3, 4, 8, 12]) {
    tui.terminal.rows = rows;
    assert.ok(render().length <= rows);
    assert.ok(render().some(line => line.trim() === '→ Item 29'));
  }
  panel.handleInput('\r');
  assert.equal(await result, '29');
});

test('long Unicode entries stay on one line and scrolling grouped items keeps the footer fixed', async () => {
  const label = '超长名称e\u0301'.repeat(4);
  const description = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const items = [{ id: first, label, description, hint: '说明', group: '组'.repeat(40) }, ...entries.slice(1),
    { id: 'short', label: '短项', group: '设置' }, { id: 'last', label: '末项', group: '其他' }];
  const { panel, render, result, tui } = prompt(items, { details: [['长'.repeat(50), '值'.repeat(100)]], current: first });
  for (const rows of [10, 24]) {
    tui.terminal.rows = rows;
    for (const width of [0, 1, 2, 3, 6, 10, 19, 24, 35, 36, 40, 64, 120]) {
      panel.invalidate();
      const initial = render(width);
      for (const _item of items) {
        panel.handleInput('j');
        const frame = render(width);
        assert.equal(frame.length, initial.length, `${width}x${rows}`);
        assert.equal(frame.at(-1), initial.at(-1));
        assert.ok(frame.every(line => visibleWidth(line) <= width));
        assert.doesNotMatch(frame.join('\n'), /说明|第二项/);
      }
    }
  }
  assert.match(render(19).at(-1), /返回/);
  panel.handleInput('\r');
  assert.equal(await result, first);
});

test('profile names, addresses and usage have independent columns and a compact heading', async () => {
  const items = [
    { id: first, label: '办公室', address: 'https://example.test:8443', description: '1 个服务商使用' },
    { id: 'two', label: '西海岸 · Home', address: 'socks5h://127.0.0.1:1080', description: '未使用' },
  ];
  const { panel, render, result } = prompt(items);
  const [title, one, two] = render(88);
  assert.ok(title.startsWith('  面板  ─'));
  const column = (line, value) => visibleWidth(line.slice(0, line.indexOf(value)));
  assert.equal(column(one, 'https://'), column(two, 'socks5h://'));
  assert.equal(column(one, '1 个服务商使用'), column(two, '未使用'));
  assert.match(one, /https:\/\/example.test:8443 +1 个服务商使用/);
  assert.match(two, /socks5h:\/\/127.0.0.1:1080 +未使用/);
  panel.handleInput('\x1b');
  assert.equal(await result, undefined);
});

test('a long profile stacks the whole list and ellipses never interrupt the selected background', async () => {
  const name = 'Office · 共享线路 · 工作环境 · 长名称测试 · California · 节点 A';
  const items = [
    { id: 'new', label: '添加代理' },
    { id: first, label: name, address: 'https://proxy-long.example.test:8443', description: '1 个服务商使用' },
    { id: 'two', label: '第二条线路', address: 'socks5h://127.0.0.1:1080', description: '未使用' },
  ];
  const { panel, render, result } = prompt(items, { focus: first });
  const full = render(96);
  assert.ok(full[2].includes(name) && full[3].includes(items[1].address));
  assert.ok(full[4].includes(items[2].label) && full[5].includes(items[2].address));
  for (const width of [96, 48, 30]) {
    for (const key of ['j', 'k']) {
      panel.handleInput(key);
      const frame = panel.render(width);
      assert.equal(frame.length, full.length);
      const selected = frame.filter(line => line.includes('\x1b[44m'));
      assert.equal(selected.length, 2);
      for (const line of selected) {
        assert.equal(visibleWidth(line), width);
        assert.doesNotMatch(line, /\x1b\[0m/);
        assert.ok(line.endsWith('\x1b[49m'));
      }
    }
    if (width < 96) {
      assert.match(render(width)[2], /….*节点 A/);
      assert.match(render(width)[3], /….*:8443/);
    }
  }
  panel.handleInput('\r');
  assert.equal(await result, first);
});

test('scrolling a grouped route list never splits a selected profile or changes panel height', async () => {
  const routes = Array.from({ length: 8 }, (_, id) => ({ id, label: `西海岸线路 ${id}`, group: '我的代理',
    address: `https://proxy-${id}.example.test:8080` }));
  const items = [{ id: 'direct', label: '直连' }, ...routes, { id: 'add', label: '添加代理' }];
  const { tui, panel, render, result } = prompt(items, { current: 3, details: [['服务商', 'sample']] });
  for (const rows of [10, 12, 16, 30]) {
    tui.terminal.rows = rows;
    const size = render(42).length;
    for (const item of items) {
      const lines = render(42);
      assert.equal(lines.length, size);
      const index = lines.findIndex(line => line.startsWith('→ '));
      assert.ok(index >= 0);
      const id = lines[index].match(/线路 (\d+)/)?.[1];
      if (id) assert.ok(lines[index + 1].includes(`proxy-${id}.example.test`));
      panel.handleInput('j');
    }
  }
  panel.handleInput('\x1b[6~');
  panel.handleInput('\r');
  assert.equal(await result, 'add');
});

test('short result panels page full bilingual details while keeping both actions visible', async () => {
  const compact = value => value.replace(/\s/g, '');
  const endpoint = `https://example.test/${'long-path/'.repeat(14)}end`;
  for (const [language, verdict] of [['en', '407 · Proxy authentication required'], ['zh', '407 · 代理要求身份验证']]) {
    const copy = messages(language);
    const items = [{ id: 'retry', label: copy.retry }, { id: 'back', label: copy.back }];
    const details = [[copy.status, verdict, 'warning'], [copy.latency, '31 ms'],
      [copy.explanation, copy.proxyAuth], [copy.endpoint, endpoint]];
    for (const [width, rows] of [[30, 10], [50, 12]]) {
      const options = { result: true, details: width === 30 ? details : () => details };
      const { panel, render, tui, result } = prompt(items, options, {}, copy);
      tui.terminal.rows = rows;
      const initial = render(width);
      assert.match(initial[1], /407/);
      assert.ok(compact(initial.join('')).includes(compact(verdict)));
      assert.ok(initial.join(' ').includes('31 ms'));
      assert.match(initial.at(-1), /PgUp\/PgDn/);
      const pages = Number(initial.at(-1).match(/1\/(\d+)/)[1]);
      assert.ok(pages > 1);
      let content = '';
      for (let i = 0; i < pages; i++) {
        const lines = render(width);
        assert.ok(lines.length <= rows && lines.every(line => visibleWidth(line) <= width));
        assert.equal(lines.at(-3).trim(), `→ ${copy.retry}`);
        assert.equal(lines.at(-2).trim(), copy.back);
        content += lines.slice(1, -3).join('');
        panel.handleInput('\x1b[6~');
      }
      assert.ok(compact(content).includes(compact(copy.proxyAuth)));
      assert.ok(content.includes(endpoint));
      for (let i = 0; i < pages; i++) panel.handleInput('\x1b[5~');
      assert.deepEqual(render(width), initial);
      panel.handleInput('\x1b[B');
      panel.handleInput('\x1b[6~');
      panel.handleInput('\r');
      assert.equal(await result, 'back');
    }
  }
});

test('results respect custom paging keys, resize, tiny frames and cancellation', async () => {
  const items = [{ id: first, label: '重试' }, { id: 'back', label: '返回' }];
  const options = { result: true, details: [['结果', '测试失败'], ['说明', '详情'.repeat(50)]] };
  const { panel, render, tui, result } = prompt(items, options, { 'tui.select.pageDown': 'f' });
  tui.terminal.rows = 10;
  assert.match(render(30).at(-1), /PgUp\/f 1\//);
  panel.handleInput('f');
  assert.match(render(30).at(-1), /PgUp\/f 2\//);
  tui.terminal.rows = 24;
  assert.match(render()[1], /测试失败/);
  assert.doesNotMatch(render().at(-1), /PgUp/);
  for (const rows of [0, 1, 2, 3, 4, 5, 6]) {
    tui.terminal.rows = rows;
    for (const width of [0, 1, 2, 5, 12]) {
      const lines = render(width);
      assert.ok(lines.length <= rows && lines.every(line => visibleWidth(line) <= width));
    }
  }
  panel.handleInput('\x1b');
  assert.equal(await result, undefined);
});

test('live summaries refresh every second and stop after disposal or completion', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let state = 'waiting';
  for (const disposeFirst of [true, false]) {
    const { panel, render, tui, result } = prompt(entries, { live: true, details: () => [['State', state]] });
    assert.match(render().join('\n'), /waiting/);
    state = 'done';
    t.mock.timers.tick(999);
    assert.equal(tui.renders, 0);
    t.mock.timers.tick(1);
    assert.equal(tui.renders, 1);
    assert.match(render().join('\n'), /done/);
    if (disposeFirst) {
      panel.dispose();
      t.mock.timers.tick(1000);
      assert.equal(tui.renders, 1);
    }
    panel.handleInput('\x1b');
    assert.equal(await result, undefined);
    t.mock.timers.tick(2000);
    assert.equal(tui.renders, 1);
    state = 'waiting';
  }
});
