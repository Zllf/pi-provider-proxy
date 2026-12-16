import {
  getKeybindings, matchesKey, replaceControlCharacters, sliceByColumn, stripTerminalSequences,
  truncateToWidth, visibleWidth, wrapTextWithAnsi,
} from '@earendil-works/pi-tui';

const plain = value => replaceControlCharacters(stripTerminalSequences(String(value ?? '')));
const clip = (value, width) => truncateToWidth(value, Math.max(0, width), '…');
// truncateToWidth inserts SGR resets around an ellipsis. Strip them from
// plain cells before applying the theme so selection spans the whole row.
const cell = (value, width) => stripTerminalSequences(clip(value, width));
// Keep the distinguishing suffix of a long proxy name or host:port visible.
function proxyCell(value, width) {
  const size = visibleWidth(value);
  if (size <= width || width < 14) return cell(value, width);
  const tail = Math.floor(width / 3);
  return cell(value, width - tail) + sliceByColumn(value, size - tail, tail, true);
}

const widest = values => values.reduce((max, value) => Math.max(max, visibleWidth(value)), 0);
const spaces = width => ' '.repeat(Math.max(0, width));

function summary(details) {
  const rows = typeof details === 'function' ? details() : details;
  return (rows ?? []).map(([name, value, tone]) => [plain(name), plain(value), tone]);
}

async function selectPlain(ui, title, entries, { details, home, current }) {
  const heading = [title, ...summary(details).map(([name, value]) => `${name}: ${value}`)];
  const labels = entries.map(({ id, label, address, description, hint, disclose }) => {
    if (address) description = [description, address].filter(Boolean).join('  ·  ');
    if (description && (!home || /^\[.*\]$/.test(description))) label += ` — ${description}`;
    if (id === current) label += '  ✓';
    return disclose && hint ? `${label} — ${hint}` : label;
  });
  // Pi returns a string. Generated suffixes must also avoid real labels like “Name (2)”.
  const reserved = new Set(labels);
  const choices = new Map();
  labels.forEach((label, index) => {
    let key = label;
    if (choices.has(key)) {
      let n = 2;
      do { key = `${label} (${n++})`; } while (reserved.has(key) || choices.has(key));
    }
    choices.set(key, entries[index].id);
  });
  return choices.get(await ui.select(heading.join('\n'), [...choices.keys()]));
}

function footer(keys, text, home, width, pager) {
  const key = (action, fallback) => keys.getKeys?.(`tui.select.${action}`)?.[0] ?? fallback;
  const move = key('up', 'up').replace(/^up$/, '↑') + key('down', 'down').replace(/^down$/, '↓');
  const select = key('confirm', 'enter');
  const cancel = key('cancel', 'escape').replace(/^escape$/, 'esc');
  const escape = `${cancel} ${home ? text.close : text.back}`;
  const items = [`${move} ${text.move}`, `${select} ${text.select}`, escape];
  let prefix = '';
  if (pager.pages > 1) {
    const up = key('pageUp', 'pageUp').replace(/^pageUp$/, 'PgUp');
    const down = key('pageDown', 'pageDown').replace(/^pageDown$/, 'PgDn');
    prefix = `${up}/${down} ${pager.page + 1}/${pager.pages}  `;
    width -= visibleWidth(prefix);
  }
  if (visibleWidth(items.join('  ·  ')) <= width) return prefix + items.join('  ·  ');
  if (visibleWidth(items.join(' ')) <= width) return prefix + items.join(' ');
  return prefix + `${move}  ${select === 'enter' ? '↵' : select}  ${escape}`;
}

// Budget terminal rows, but page and move by selectable items.
function visibleRange(entries, selected, height, stacked) {
  const lines = entry => stacked && entry.address ? 2 : 1;
  function cost(entry, neighbor) {
    if (!entry) return Infinity;
    return lines(entry) + (entry.group && entry.group !== neighbor.group ? 1 : 0);
  }
  let start = selected, end = selected + 1;
  let remaining = height - lines(entries[selected]) - (entries[selected].group ? 1 : 0);
  while (remaining > 0) {
    const before = cost(entries[start - 1], entries[start]);
    const after = cost(entries[end], entries[end - 1]);
    if (before <= remaining && (after > remaining || selected - start < end - selected)) {
      start--;
      remaining -= before;
    } else if (after <= remaining) {
      end++;
      remaining -= after;
    } else break;
  }
  return { start, end };
}

function section(label, theme, width, valueStart, count = '') {
  const suffix = count ? `  ${theme.fg('dim', count)}` : '';
  const room = width - visibleWidth(suffix);
  const name = clip(`  ${theme.fg('accent', theme.bold?.(label) ?? label)}`, room);
  const start = Math.min(room, Math.max(visibleWidth(name) + 2, valueStart));
  const rule = '─'.repeat(Math.max(0, room - start));
  return name + spaces(start - visibleWidth(name)) + theme.fg('border', rule) + suffix;
}

// Keep both clocks in a third column when they fit. On smaller screens
// retain the original labeled time rows instead of clipping either clock.
function alignClocks(rows, text, available) {
  const pi = rows.findIndex(([key]) => key === text.piZone);
  const proxy = rows.findIndex(([key]) => key === text.proxyZone);
  if (pi < 0 || proxy < 0 || rows[pi + 1]?.[0] !== text.piTime || rows[proxy + 1]?.[0] !== text.proxyTime) return rows;
  const timeStart = widest([rows[pi][1], rows[proxy][1]]) + 4;
  if (timeStart + widest([rows[pi + 1][1], rows[proxy + 1][1]]) > available) return rows;
  return rows.flatMap(([key, value, tone], index) => {
    if (index === pi + 1 || index === proxy + 1) return [];
    if (index === pi || index === proxy) value += spaces(timeStart - visibleWidth(value)) + rows[index + 1][1];
    return [[key, value, tone]];
  });
}

function renderSummary(details, theme, width, column) {
  // Results wrap over multiple pages. Other views share the action cursor gutter
  // and value column, even as a live lookup changes the number of rows.
  const wrap = column === undefined;
  const keyWidth = column ?? Math.min(widest(details.map(([key]) => key)), Math.floor(width / 3));
  return details.flatMap(([key, value, tone]) => {
    const keyText = wrap ? key : clip(key, keyWidth);
    const name = (wrap ? '' : '  ') + keyText + spaces(keyWidth - visibleWidth(keyText));
    const line = theme.fg('muted', name) + '  ' + theme.fg(tone ?? 'text', value);
    return wrap ? wrapTextWithAnsi(line, width) : line;
  });
}

function resultPage(menu, theme, width, height) {
  const { options, entries, pager } = menu;
  const size = Math.max(0, height - entries.length);
  const lines = size ? renderSummary(summary(options.details), theme, width) : [];
  pager.pages = size ? Math.max(1, Math.ceil(lines.length / size)) : 1;
  pager.page = Math.min(pager.page, pager.pages - 1);
  const start = pager.page * size;
  const page = lines.slice(start, start + size);
  // Keep the actions in place on a short last page.
  if (pager.pages > 1) {
    while (page.length < size) page.push('');
  }
  return page;
}

function renderPanel(menu, theme, keys, selected, width, height) {
  const { title, entries, text, options } = menu;
  const fg = (tone, value) => theme.fg(tone, value);
  const bold = value => theme.bold?.(value) ?? value;
  const rows = options.result ? [] : summary(options.details);
  const preferred = Math.max(menu.labelWidth, widest(rows.map(([key]) => key)));
  const column = Math.min(preferred, Math.floor(width * 0.6), Math.max(0, width - 12));
  const valueStart = column + 4; // Cursor gutter, label, two spaces.
  const showHelp = height >= (options.result ? 4 : 2);
  const showTitle = height >= (options.result ? 5 : 3);
  const bodyHeight = height - Number(showTitle) - Number(showHelp);
  const summaryRows = options.home ? alignClocks(rows, text, width - valueStart) : rows;
  const details = options.result ? resultPage(menu, theme, width, bodyHeight)
    : renderSummary(summaryRows.slice(0, Math.max(0, bodyHeight - 3)), theme, width, column);
  const indent = width >= 36 ? '  ' : '';
  const help = showHelp ? [indent + fg('dim', footer(keys, text, options.home, width - indent.length, menu.pager))] : [];

  const listHeight = bodyHeight - details.length;
  const { profiles } = menu;
  // Decide once for the entire list, independent of the cursor and scroll position.
  const stacked = listHeight >= 2 && profiles.count > 0 && profiles.width > width;
  const { start, end } = visibleRange(entries, selected, listHeight, stacked);
  const count = end - start < entries.length && width > 10 ? `${selected + 1}/${entries.length}` : '';
  const ruleStart = options.home ? valueStart : 0;
  const header = showTitle ? [section(title, theme, width, ruleStart, count)] : [];
  header.push(...details);
  const itemHeight = entries.length + (stacked ? profiles.count : 0);
  const separateGroups = listHeight >= itemHeight + menu.groupCount * 2;
  const actions = [];
  for (let i = start; i < end; i++) {
    const entry = entries[i];
    const twoLines = stacked && entry.address;
    if (listHeight > (twoLines ? 2 : 1) && entry.group && (i === start || entry.group !== entries[i - 1].group)) {
      if (separateGroups && (details.length || actions.length)) actions.push('');
      actions.push(section(entry.group, theme, width, ruleStart));
    }
    const focused = i === selected;
    const cursor = focused ? fg('accent', '→ ') : '  ';
    const showValue = !entry.address && entry.description && (width >= 30 || (entry.toggle && width >= 16));
    const labelWidth = (showValue ? column : width - 2) - (entry.id === options.current ? 2 : 0);
    const label = entry.address ? proxyCell(entry.label, labelWidth) : cell(entry.label, labelWidth);
    const mark = entry.id === options.current ? fg('success', ' ✓') : '';
    let row = cursor + fg(entry.tone ?? (focused ? 'accent' : 'text'), focused ? bold(label) : label) + mark;
    const append = line => actions.push(focused && theme.bg
      ? theme.bg('selectedBg', line + spaces(width - visibleWidth(line))) : line);
    if (entry.address && (twoLines || profiles.width <= width)) {
      if (twoLines) { append(row); row = '  '; }
      const addressStart = twoLines ? 2 : profiles.addressStart;
      const showUsage = entry.description && (!twoLines || width - profiles.usageWidth - addressStart >= 18);
      const addressEnd = showUsage ? width - profiles.usageWidth - 2 : width;
      row += spaces(addressStart - visibleWidth(row)) + fg('muted', proxyCell(entry.address, addressEnd - addressStart));
      if (showUsage) row += spaces(width - profiles.usageWidth - visibleWidth(row)) + fg('muted', entry.description);
    } else if (showValue) {
      const description = cell(entry.description, width - valueStart);
      row += spaces(valueStart - visibleWidth(row)) + fg(entry.descriptionTone ?? entry.tone ?? 'muted', description);
    }
    append(row);
  }
  // A group heading can leave a single unused row at a scroll boundary.
  // Keep the keyboard footer anchored while the visible window moves.
  if (end - start < entries.length) {
    while (actions.length < listHeight) actions.push('');
  }
  const lines = [...header, ...actions, ...help];
  return { lines: lines.map(line => clip(line, width)), pageSize: end - start };
}

export async function choose(ctx, text, title, entries, options = {}) {
  if (!entries.length) return;
  title = plain(title);
  entries = entries.map(entry => ({
    ...entry, label: plain(entry.label), group: plain(entry.group), address: plain(entry.address),
    description: plain(entry.description), hint: plain(entry.hint),
  }));
  const { ui } = ctx;
  if (ctx.mode !== 'tui' || !ui.theme || typeof ui.custom !== 'function') return selectPlain(ui, title, entries, options);

  const measuredLabel = entry => entry.label + (entry.id === options.current ? ' ✓' : '');
  const labelWidth = widest(entries.filter(entry => !entry.address && entry.description).map(measuredLabel));
  const pager = { page: 0, pages: 1 };
  const groupCount = entries.filter((item, i) => item.group && item.group !== entries[i - 1]?.group).length;
  const proxies = entries.filter(entry => entry.address);
  const addressStart = 4 + widest(proxies.map(measuredLabel));
  const usageWidth = widest(proxies.map(entry => entry.description));
  const profiles = { count: proxies.length, addressStart, usageWidth,
    width: addressStart + widest(proxies.map(entry => entry.address)) + (usageWidth ? 2 + usageWidth : 0) };
  const menu = { entries, title, text, options, labelWidth, groupCount, profiles, pager };
  let selected = entries.findIndex(entry => entry.id === options.focus);
  if (selected < 0) selected = Math.max(0, entries.findIndex(entry => entry.id === options.current));
  let pageSize = 1;
  let timer;
  const dispose = () => clearInterval(timer);
  try {
    return await ui.custom((tui, theme, keys = getKeybindings(), done) => {
      if (options.live) timer = setInterval(() => tui.requestRender(), 1000);
      return {
        capturesViewportInput: true,
        invalidate() {},
        dispose,
        render(width) {
          const rows = tui.terminal?.rows ?? 24;
          // Even at 10 rows Pi keeps a transcript line and two footer rows.
          const height = Math.max(1, rows - Math.min(4, Math.ceil(rows / 4)));
          if (width < 1 || rows < 1) return [];
          const frame = renderPanel(menu, theme, keys, selected, Math.min(96, width), height);
          pageSize = frame.pageSize;
          return frame.lines;
        },
        handleInput(data) {
          const matches = action => keys.matches(data, `tui.select.${action}`);
          if (matches('confirm')) return done(entries[selected].id);
          if (matches('cancel')) return done(undefined);
          if (matches('pageUp')) {
            if (pager.pages > 1) pager.page = Math.max(0, pager.page - 1);
            else selected = Math.max(0, selected - pageSize);
          } else if (matches('pageDown')) {
            if (pager.pages > 1) pager.page = Math.min(pager.pages - 1, pager.page + 1);
            else selected = Math.min(entries.length - 1, selected + pageSize);
          } else if (matches('up')) selected--;
          else if (matches('down')) selected++;
          else if (matchesKey(data, 'k')) selected--;
          else if (matchesKey(data, 'j')) selected++;
          else return;
          selected = (selected + entries.length) % entries.length;
          tui.requestRender();
        },
      };
    }, { blocked: { kind: 'question', message: title } });
  } finally {
    dispose();
  }
}
