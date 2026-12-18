'use strict';
// グラフのタブ。ライブラリは使わず、HTML と CSS だけで棒グラフを描く
// （app.js より先に読み込む。h() や S などは app.js にあり、実行時に参照する）
//
// 作り方の方針
//  ・棒は1色（青）。不足だけ赤にし、色だけに頼らず「不足2」の文字と凡例も付ける
//  ・数値は棒の横や吹き出し、そして「表で見る」でも確認できるようにする
//  ・棒にカーソルを合わせる（またはキーボードで選ぶ）と、詳しい数値の吹き出しを出す

// ---------- 吹き出し（ツールチップ） ----------

function tipEl() {
  let tip = $('#tip');
  if (!tip) {
    tip = h('div', { id: 'tip', role: 'tooltip', hidden: true });
    document.body.append(tip);
    window.addEventListener('scroll', () => { tip.hidden = true; }, true);
  }
  return tip;
}

// el にカーソルを合わせたら、title と rows（[値, 説明, 色のキー]）を吹き出しで出す
function bindTip(el, title, rows) {
  const tip = tipEl();
  const fill = () => tip.replaceChildren(
    h('div', { class: 'tip-title' }, title),
    ...rows.map(([value, label, key]) => h('div', { class: 'tip-row' }, key ? h('i', { class: key }) : null, h('b', {}, value), h('span', {}, label))));
  const place = (x, y) => {
    tip.hidden = false;
    const r = tip.getBoundingClientRect();
    const left = Math.min(Math.max(8, x + 14), window.innerWidth - r.width - 8);
    let top = y + 16;
    if (top + r.height > window.innerHeight - 8) top = y - r.height - 12;
    tip.style.left = left + 'px';
    tip.style.top = Math.max(8, top) + 'px';
  };
  el.addEventListener('pointerenter', e => { fill(); place(e.clientX, e.clientY); });
  el.addEventListener('pointermove', e => place(e.clientX, e.clientY));
  el.addEventListener('pointerleave', () => { tip.hidden = true; });
  el.addEventListener('focus', () => { fill(); const r = el.getBoundingClientRect(); place(r.left + r.width / 2 - 14, r.bottom - 8); });
  el.addEventListener('blur', () => { tip.hidden = true; });
}

// ---------- グラフの部品 ----------

// グラフ1つ分の枠。タイトル・凡例・グラフ本体・「表で見る」をまとめる
function chartCard(title, sub, legend, body, head, rows) {
  return h('figure', { class: 'card chart' },
    h('figcaption', {}, h('h3', {}, title), sub ? h('p', { class: 'sub small' }, sub) : null),
    legend,
    body,
    h('details', { class: 'table-view' },
      h('summary', {}, '表で見る'),
      h('div', { class: 'table-wrap' }, h('table', { class: 'grid' },
        h('thead', {}, h('tr', {}, head.map((t, i) => h('th', { class: i ? 'num' : null }, t)))),
        h('tbody', {}, rows.map(r => h('tr', {}, r.map((c, i) => h('td', { class: i ? 'num' : null }, c)))))))));
}

// 横棒グラフ。items = [{ label, value, cap（上限の印。なければ null）, tip }]
function hbars(items, fmt) {
  const max = Math.max(1, ...items.map(it => Math.max(it.value, it.cap || 0)));
  return h('div', { class: 'hbars' }, items.map(it => {
    const row = h('div', { class: 'hbar-row', tabindex: 0, role: 'img', 'aria-label': `${it.label} ${fmt(it.value)}` },
      h('span', { class: 'hbar-name' }, it.label),
      h('span', { class: 'hbar-track' },
        h('span', { class: 'hbar-fill', style: `width:${it.value / max * 100}%` }),
        it.cap ? h('span', { class: 'hbar-cap', style: `left:${it.cap / max * 100}%` }) : null),
      h('span', { class: 'hbar-val' }, fmt(it.value)));
    bindTip(row, it.label, it.tip);
    return row;
  }));
}

// 目盛りの最大値を、きりのよい偶数にする（中間の目盛りが整数になるように）
function niceMax(v) {
  for (const n of [2, 4, 6, 8, 10, 12, 16, 20, 30, 40, 50, 60, 80, 100, 150, 200]) if (v <= n) return n;
  return Math.ceil(v / 100) * 100;
}

// 縦棒グラフ（日別の人数）。days = [{ date, have, short, need }]
function dayColumns(days) {
  const max = niceMax(Math.max(1, ...days.map(d => d.need)));
  const H = 150; // グラフ部分の高さ（px）
  return h('div', { class: 'cols' },
    h('div', { class: 'cols-plot', style: `height:${H}px` },
      [0, max / 2, max].map(t => h('div', { class: 'gridline' + (t === 0 ? ' base' : ''), style: `bottom:${t / max * 100}%` }, h('span', {}, t))),
      h('div', { class: 'cols-bars' }, days.map(d => {
        const col = h('div', {
          class: 'col', tabindex: 0, role: 'img',
          'aria-label': `${fmtDay(d.date)} 必要${d.need}人、割り当て済み${d.have}人、不足${d.short}人`,
        },
          d.short ? h('span', { class: 'col-label' }, `不足${d.short}`) : null,
          d.short ? h('span', { class: 'seg short', style: `height:${Math.max(3, d.short / max * H - 2)}px` }) : null,
          d.have ? h('span', { class: 'seg have' + (d.short ? '' : ' top'), style: `height:${d.have / max * H}px` }) : null);
        bindTip(col, fmtDay(d.date), [[`${d.have}人`, '割り当て済み', 'k1'], [`${d.short}人`, '不足', 'k2'], [`${d.need}人`, '必要人数']]);
        return col;
      }))),
    h('div', { class: 'cols-x' }, days.map(d => h('span', { class: dayClass(d.date).trim() || null }, `${parseDate(d.date).getDate()}(${WD[parseDate(d.date).getDay()]})`))));
}

const statTile = (value, text) => h('div', { class: 'stat' }, h('b', {}, value), h('span', {}, text));

// ---------- グラフの画面 ----------

async function viewCharts() {
  return isAdmin() ? chartsAdmin() : chartsStaff();
}

// 管理者：表示中の週の全体の状況
async function chartsAdmin() {
  const W = await loadWeek();
  const { d, active, byTask, hours, cost, dates, label } = W;

  if (!d.slots.length) {
    return [weekNav(label), h('div', { class: 'card' }, h('p', { class: 'sub' }, 'シフト枠を登録すると、ここにグラフが表示されます。'))];
  }

  // 日別：必要人数に対して、何人入っていて何人足りないか（人数だけを数える）
  const days = dates.map(date => {
    const w = parseDate(date).getDay();
    let have = 0;
    let need = 0;
    for (const slot of d.slots) {
      if (!slot.weekdays.includes(w)) continue;
      need += slot.required;
      have += Math.min(slot.required, (byTask.get(date + '|' + slot.id) || []).length);
    }
    return { date, have, need, short: need - have };
  });
  const need = days.reduce((s, x) => s + x.need, 0);
  const have = days.reduce((s, x) => s + x.have, 0);
  const totalHours = [...hours.values()].reduce((s, x) => s + x, 0);

  const tiles = h('div', { class: 'summary' },
    statTile(need ? `${Math.round(have / need * 100)}%` : '－', '充足率（入っている人数 ÷ 必要人数）'),
    statTile(`${need - have} 人分`, '不足している人数'),
    statTile(`${totalHours} 時間`, '割り当てた合計時間'),
    statTile(yen(cost), '人件費の見込み'));

  const dayCard = chartCard('日別の人数', '必要人数に対する割り当て。スキルの不足は「シフト作成」で確認できます。',
    h('div', { class: 'legend' },
      h('span', { class: 'key' }, h('i', { class: 'sw k1' }), '割り当て済み'),
      h('span', { class: 'key' }, h('i', { class: 'sw k2' }), '不足（必要人数に足りない分）')),
    dayColumns(days),
    ['日付', '必要人数', '割り当て済み', '不足'],
    days.map(x => [fmtDay(x.date), `${x.need}人`, `${x.have}人`, `${x.short}人`]));

  // スタッフ別の時間（多い順）。黒い縦線は週の上限
  const staff = active.map(u => ({ u, value: hours.get(u.id) || 0 })).sort((a, b) => b.value - a.value || a.u.id - b.u.id);
  const hoursCard = chartCard('スタッフ別の勤務時間', '多い順に並べています。偏りの確認に使えます。',
    h('div', { class: 'legend' }, h('span', { class: 'key' }, h('i', { class: 'capkey' }), '週の上限時間')),
    hbars(staff.map(({ u, value }) => ({
      label: u.name, value, cap: u.max_hours_week,
      tip: [[`${value}時間`, '今週の勤務時間'], [u.max_hours_week === null ? 'なし' : `${u.max_hours_week}時間`, '週の上限'], [yen(value * u.wage), '給与の見込み']],
    })), v => `${v}h`),
    ['名前', '時間', '週の上限', '給与の見込み'],
    staff.map(({ u, value }) => [u.name, `${value}h`, u.max_hours_week === null ? '－' : `${u.max_hours_week}h`, yen(value * u.wage)]));

  // 雇用形態別の人件費（多い順）
  const groups = new Map();
  for (const u of active) {
    const key = u.employment || '未設定';
    if (!groups.has(key)) groups.set(key, { label: key, people: 0, hours: 0, value: 0 });
    const g = groups.get(key);
    const hh = hours.get(u.id) || 0;
    g.people++;
    g.hours += hh;
    g.value += hh * u.wage;
  }
  const emp = [...groups.values()].sort((a, b) => b.value - a.value);
  const costCard = chartCard('雇用形態別の人件費', '「時給 × 時間」の概算です。',
    null,
    hbars(emp.map(g => ({
      label: g.label, value: g.value, cap: null,
      tip: [[yen(g.value), '人件費の見込み'], [`${g.hours}時間`, '合計時間'], [`${g.people}人`, '人数']],
    })), yen),
    ['雇用形態', '人件費の見込み', '合計時間', '人数'],
    emp.map(g => [g.label, yen(g.value), `${g.hours}h`, `${g.people}人`]));

  return [weekNav(label), tiles, h('div', { class: 'charts' }, dayCard, hoursCard, costCard)];
}

// 利用者：表示中の月の、自分の確定シフト
async function chartsStaff() {
  const from = S.month;
  const to = monthEnd(from);
  const d = await get('my_shifts', { from, to });
  const total = d.items.reduce((sum, it) => sum + slotHours(it), 0);
  const tiles = h('div', { class: 'summary' },
    statTile(`${d.items.length} 回`, '確定したシフト'),
    statTile(`${total} 時間`, '合計時間'),
    statTile(yen(total * d.wage), '給与の見込み'));
  if (!d.items.length) {
    return [monthNav(), tiles, h('div', { class: 'card' }, h('p', { class: 'sub' }, 'この月の確定したシフトはまだありません。'))];
  }

  // 週（月曜始まり）ごとにまとめる
  const weeks = new Map();
  for (const it of d.items) {
    const mon = mondayOf(it.date);
    if (!weeks.has(mon)) weeks.set(mon, { mon, value: 0, count: 0 });
    const wk = weeks.get(mon);
    wk.value += slotHours(it);
    wk.count++;
  }
  const list = [...weeks.values()].sort((a, b) => a.mon.localeCompare(b.mon));
  const weekLabel = wk => `${fmtDay(wk.mon)}の週`;
  const card = chartCard('週ごとの勤務時間', '月曜から日曜までの合計です。',
    null,
    hbars(list.map(wk => ({
      label: weekLabel(wk), value: wk.value, cap: null,
      tip: [[`${wk.value}時間`, '勤務時間'], [`${wk.count}回`, 'シフトの回数'], [yen(wk.value * d.wage), '給与の見込み']],
    })), v => `${v}h`),
    ['週', '時間', '回数', '給与の見込み'],
    list.map(wk => [weekLabel(wk), `${wk.value}h`, `${wk.count}回`, yen(wk.value * d.wage)]));

  return [monthNav(), tiles, h('div', { class: 'charts' }, card),
    h('p', { class: 'sub small' }, '給与の見込みは「時給 × 時間」の概算です。交通費や各種手当、控除は含みません。')];
}
