'use strict';
// シフト調整アプリの画面側のプログラム
// サーバー（api.php）からデータを受け取り、画面を組み立てる

// ========== 小さな道具 ==========

const $ = (sel, el = document) => el.querySelector(sel);

// 要素を作る関数。文字は必ずテキストとして入れる（HTML として解釈させないことで XSS を防ぐ）
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  let value;
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'value') value = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'disabled') el[k] = true;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  if (value !== undefined) el.value = value; // select は option を入れた後に値を設定する
  return el;
}

// 日付は 'YYYY-MM-DD' の文字列で扱う
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDate = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parseDate(s); d.setDate(d.getDate() + n); return ymd(d); };
const mondayOf = s => { const d = parseDate(s); d.setDate(d.getDate() - (d.getDay() + 6) % 7); return ymd(d); };
const monthStart = s => s.slice(0, 8) + '01';
const monthEnd = s => { const d = parseDate(monthStart(s)); d.setMonth(d.getMonth() + 1); d.setDate(0); return ymd(d); };
const addMonths = (s, n) => { const d = parseDate(monthStart(s)); d.setMonth(d.getMonth() + n); return ymd(d); };
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const fmtDay = s => { const d = parseDate(s); return `${d.getMonth() + 1}/${d.getDate()}(${WD[d.getDay()]})`; };
const tmin = t => { const [a, b] = t.split(':').map(Number); return a * 60 + b; };
const shortTime = t => t.replace(/^0/, '');
const slotHours = s => (tmin(s.end_time) - tmin(s.start_time)) / 60;
const yen = n => '¥' + Math.round(n).toLocaleString('ja-JP');
const TODAY = ymd(new Date());

// ========== 状態 ==========

const S = {
  user: null, csrf: '', health: null, tab: '',
  skills: [], employment: [], slots: [], users: [], mySkills: [],
  unread: null, week: mondayOf(addDays(TODAY, 7)), month: monthStart(TODAY),
  sched: 'day', day: null, // シフト作成の表示方法（day = 日別タイムライン / week = 週の一覧）と表示中の日
};

// ========== サーバーとの通信 ==========

async function call(action, { params, body } = {}) {
  const qs = new URLSearchParams({ action, ...(params || {}) });
  const opt = { credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    opt.method = 'POST';
    opt.headers['Content-Type'] = 'application/json';
    opt.headers['X-CSRF-Token'] = S.csrf;
    opt.body = JSON.stringify(body);
  }
  let res, data;
  try {
    res = await fetch('api.php?' + qs, opt);
  } catch (e) {
    throw new Error('サーバーに接続できません。通信状況を確認してください');
  }
  try {
    data = await res.json();
  } catch (e) {
    throw new Error('サーバーから正しい応答がありません（PHP が動いていない可能性があります）');
  }
  if (res.status === 401 && S.user) {
    S.user = null;
    boot();
  }
  if (!res.ok || data.error) throw new Error(data.error || 'エラーが起きました');
  return data;
}
const get = (action, params) => call(action, { params });
const post = (action, body) => call(action, { body: body || {} });

// ========== メッセージとダイアログ ==========

let toastTimer;
function toast(msg, isError) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, isError ? 5000 : 3000);
}

// 処理を実行し、失敗したらエラーを画面下に表示する
async function run(fn) {
  try {
    return await fn();
  } catch (e) {
    toast(e.message || 'エラーが起きました', true);
  }
}

function openDialog(title, body, buttons, onClose) {
  const dlg = $('#dlg');
  dlg.replaceChildren(h('div', { class: 'dlg-box' },
    h('h2', {}, title),
    h('div', { class: 'dlg-body' }, body),
    h('div', { class: 'dlg-actions' }, buttons)));
  dlg.onclose = onClose || null;
  if (!dlg.open) dlg.showModal();
}
const closeDialog = () => $('#dlg').close();
$('#dlg').addEventListener('click', e => { if (e.target === $('#dlg')) closeDialog(); });
// 閉じたら中身を消す（入力したパスワードなどを画面の裏に残さないため）
$('#dlg').addEventListener('close', () => $('#dlg').replaceChildren());

function confirmDialog(title, text, okLabel, onOk) {
  openDialog(title, h('p', {}, text), [
    h('button', { class: 'btn', type: 'button', onclick: closeDialog }, 'やめる'),
    h('button', { class: 'btn primary', type: 'button', onclick: () => { closeDialog(); run(onOk); } }, okLabel),
  ]);
}

const field = (label, input) => h('label', { class: 'field' }, label, input);

// ========== 起動・ログイン ==========

async function boot() {
  const app = $('#app');
  let st;
  try {
    st = await get('state');
  } catch (e) {
    app.replaceChildren(h('div', { class: 'auth' }, h('div', { class: 'card' }, h('h2', {}, '起動できませんでした'), h('p', {}, e.message))));
    return;
  }
  S.csrf = st.csrf;
  S.user = st.user;
  S.health = st.health;
  S.demo = st.demo;
  if (st.setup_needed) return renderSetup();
  if (!S.user) return renderLogin();
  await loadBase();
  const tabs = tabList().map(t => t[0]);
  const hash = location.hash.slice(1);
  S.tab = tabs.includes(hash) ? hash : tabs[0];
  renderApp();
  pollNotices();
}

async function loadBase() {
  const d = await get('bootstrap');
  S.skills = d.skills;
  S.employment = d.employment_types;
  S.slots = d.slots;
  S.users = d.users || [];
  S.mySkills = d.my_skills || [];
}

const PRIVACY_TEXT = 'このアプリは、名前・ログインID・パスワード（元に戻せない形に変換したもの）・時給・希望シフトを、このサーバーのデータベースに保存します。外部のサービスには送りません。スマホ通知を有効にした場合だけ、通知の合図が Apple や Google などの通知サービスを通ります（お知らせの本文は通りません）。';

function renderSetup() {
  const name = h('input', { type: 'text', autocomplete: 'name', maxlength: 40 });
  const login = h('input', { type: 'text', autocomplete: 'username', maxlength: 32 });
  const pw = h('input', { type: 'password', autocomplete: 'new-password' });
  const hl = S.health || {};
  const problems = [];
  if (hl.writable === false) problems.push('data フォルダに書き込めません。フォルダの権限（パーミッション）を確認してください。');
  if (hl.https === false) problems.push('HTTPS ではないため、スマホへのプッシュ通知は使えません（アプリ内のお知らせは使えます）。');
  if (hl.openssl === false || hl.curl === false) problems.push('サーバーに openssl または curl がないため、スマホへのプッシュ通知は使えません。');
  $('#app').replaceChildren(h('div', { class: 'auth stack' },
    h('div', {}, h('h1', {}, 'シフト調整'), h('p', { class: 'sub' }, '最初に管理者のアカウントを作ります')),
    h('form', {
      class: 'card', onsubmit: e => {
        e.preventDefault();
        run(async () => {
          await post('setup', { name: name.value, login_id: login.value, password: pw.value });
          await boot();
        });
      },
    },
      field('名前', name),
      field('ログインID（半角英数字3文字以上）', login),
      field('パスワード（8文字以上）', pw),
      h('button', { class: 'btn primary', type: 'submit' }, '管理者アカウントを作る')),
    problems.length ? h('div', { class: 'note warn' }, problems.map(p => h('p', {}, p))) : null,
    h('p', { class: 'note' }, PRIVACY_TEXT)));
}

function renderLogin() {
  const login = h('input', { type: 'text', autocomplete: 'username', maxlength: 32 });
  const pw = h('input', { type: 'password', autocomplete: 'current-password' });
  $('#app').replaceChildren(h('div', { class: 'auth stack' },
    h('div', {}, h('h1', {}, 'シフト調整'), h('p', { class: 'sub' }, 'ログインIDとパスワードを入力してください')),
    h('form', {
      class: 'card', onsubmit: e => {
        e.preventDefault();
        run(async () => {
          await post('login', { login_id: login.value, password: pw.value });
          await boot();
        });
      },
    },
      field('ログインID', login),
      field('パスワード', pw),
      h('button', { class: 'btn primary', type: 'submit' }, 'ログイン')),
    h('p', { class: 'sub small' }, 'ログインIDが分からないときは、管理者に確認してください。'),
    S.demo ? h('p', { class: 'note warn' }, 'デモデータで動いています（手元の PC での確認用）。ログインIDとパスワードは tools/seed_demo.php の先頭に書いてあります。') : null));
}

// ========== 全体の枠（ヘッダーとタブ） ==========

const isAdmin = () => S.user && S.user.role === 'admin';

function tabList() {
  if (isAdmin()) {
    return [['schedule', 'シフト作成'], ['charts', 'グラフ'], ['staff', 'スタッフ'], ['setup', '枠・タグ'],
      ['avail', '希望入力'], ['mine', '自分のシフト'], ['notices', 'お知らせ'], ['account', '設定']];
  }
  return [['avail', '希望入力'], ['mine', 'シフト'], ['charts', 'グラフ'], ['notices', 'お知らせ'], ['account', '設定']];
}

const VIEWS = {
  schedule: viewSchedule, charts: viewCharts, staff: viewStaff, setup: viewSetup,
  avail: viewAvail, mine: viewMine, notices: viewNotices, account: viewAccount,
};

function go(tab) {
  S.tab = tab;
  history.replaceState(null, '', '#' + tab);
  renderApp();
}

function renderApp() {
  const tipBox = $('#tip');
  if (tipBox) tipBox.hidden = true;
  const bell = h('button', { class: 'tb-btn bell', type: 'button', onclick: () => go('notices'), 'aria-label': 'お知らせを開く' }, 'お知らせ',
    S.unread ? h('span', { class: 'badge' }, S.unread > 99 ? '99+' : S.unread) : null);
  const main = h('main', { class: 'stack' }, h('p', { class: 'loading' }, '読み込み中…'));
  $('#app').replaceChildren(
    h('header', { class: 'top' },
      h('div', { class: 'titlebar' }, h('div', { class: 'titlebar-in' },
        h('h1', {}, 'シフト調整'),
        h('span', { class: 'who' }, S.user.name, isAdmin() ? '（管理者）' : ''),
        bell,
        h('button', { class: 'tb-btn', type: 'button', onclick: () => run(logout) }, 'ログアウト'))),
      h('div', { class: 'tabs-wrap' }, h('nav', { class: 'tabs', 'aria-label': 'メニュー' },
        tabList().map(([id, label]) => h('button', {
          class: 'tab', type: 'button', 'aria-current': S.tab === id ? 'page' : null, onclick: () => go(id),
        }, label))))),
    main);
  const view = VIEWS[S.tab];
  const tab = S.tab;
  run(async () => {
    const nodes = await view();
    if (S.tab === tab) main.replaceChildren(...[nodes].flat(Infinity).filter(Boolean));
  });
}

async function logout() {
  await post('logout');
  S.user = null;
  S.unread = null;
  clearInterval(pollTimer);
  history.replaceState(null, '', location.pathname + location.search);
  await boot();
}

// 今の画面を作り直す（データを変更したあとに呼ぶ）。お知らせの未読数もすぐ確認する
const refresh = () => { renderApp(); checkNotices(); };

// お知らせの未読数を定期的に確認する
let pollTimer;
async function checkNotices() {
  if (!S.user || document.hidden || S.tab === 'notices') return;
  try {
    const d = await get('notifications');
    if (S.unread !== null && d.unread > S.unread && d.items[0]) toast('新しいお知らせ：' + d.items[0].title);
    const changed = d.unread !== S.unread;
    S.unread = d.unread;
    if (changed) updateBadge();
  } catch (e) { /* 通信エラーは次回に持ち越す */ }
}
function pollNotices() {
  clearInterval(pollTimer);
  checkNotices();
  pollTimer = setInterval(checkNotices, 60000);
}

function updateBadge() {
  const bell = $('.bell');
  if (!bell) return;
  const old = $('.badge', bell);
  if (old) old.remove();
  if (S.unread) bell.append(h('span', { class: 'badge' }, S.unread > 99 ? '99+' : S.unread));
}

// ========== 管理者：シフト作成 ==========

function availLabel(av, slot) {
  if (!av) return ['未提出', 'gray', 3];
  if (av.kind === 'ng') return ['不可', 'danger', 4];
  if (av.kind === 'all') return ['終日可', '', 0];
  const covers = tmin(av.start_time) <= tmin(slot.start_time) && tmin(av.end_time) >= tmin(slot.end_time);
  const label = `${shortTime(av.start_time)}-${shortTime(av.end_time)}`;
  return covers ? [label + ' 可', '', 0] : [label + '（時間が合わない）', 'warn', 2];
}

// 表示中の週のデータを読み、画面で使いやすい形にまとめる（シフト作成とグラフで共通）
async function loadWeek() {
  const from = S.week;
  const to = addDays(from, 6);
  const d = await get('schedule', { from, to });
  S.slots = d.slots;
  const active = S.users.filter(u => u.active);
  const uById = new Map(S.users.map(u => [u.id, u]));
  const slotById = new Map(d.slots.map(s => [s.id, s]));
  const avail = new Map(d.availability.map(a => [a.user_id + '|' + a.date, a]));
  const byTask = new Map(); // "日付|枠ID" => その枠に入っている人
  const byCell = new Map(); // "スタッフID|日付" => その人のその日のシフト
  const hours = new Map();  // スタッフID => 週の合計時間
  const push = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
  let cost = 0;
  for (const a of d.assignments) {
    const s = slotById.get(a.slot_id);
    const u = uById.get(a.user_id);
    if (!s || !u) continue;
    push(byTask, a.date + '|' + a.slot_id, a);
    push(byCell, a.user_id + '|' + a.date, a);
    hours.set(u.id, (hours.get(u.id) || 0) + slotHours(s));
    cost += slotHours(s) * u.wage;
  }
  const dates = Array.from({ length: 7 }, (_, i) => addDays(from, i));
  return { from, to, d, active, uById, slotById, avail, byTask, byCell, hours, cost, dates, label: `${fmtDay(from)}〜${fmtDay(to)}` };
}

const weekNav = label => h('div', { class: 'row between' },
  h('div', { class: 'row' },
    h('button', { class: 'btn sm', type: 'button', onclick: () => { S.week = addDays(S.week, -7); if (S.day) S.day = addDays(S.day, -7); refresh(); } }, '← 前の週'),
    h('button', { class: 'btn sm', type: 'button', onclick: () => { S.week = addDays(S.week, 7); if (S.day) S.day = addDays(S.day, 7); refresh(); } }, '次の週 →')),
  h('h2', {}, label));

const dayClass = date => { const w = parseDate(date).getDay(); return w === 6 ? ' sat' : w === 0 ? ' sun' : ''; };

async function viewSchedule() {
  const W = await loadWeek();
  const { from, to, d, active, slotById, avail, byTask, byCell, hours, cost, dates, label } = W;
  const shortBy = new Map(d.shortages.map(s => [s.date + '|' + s.slot_id, s]));
  const drafts = d.assignments.filter(a => a.status === 'draft').length;
  const submitted = new Set(d.availability.map(a => a.user_id));
  const staffOnly = active.filter(u => u.role === 'staff');
  const submittedCount = staffOnly.filter(u => submitted.has(u.id)).length;
  const range = { from, to };

  const actions = h('div', { class: 'row' },
    h('button', { class: 'btn primary', type: 'button', disabled: !d.slots.length, onclick: () => autoAssignDialog(range, label) }, '自動で割り当てる'),
    h('button', {
      class: 'btn', type: 'button', disabled: !drafts,
      onclick: () => confirmDialog('シフトを確定しますか？', `${label} の下書き ${drafts} 件を確定し、本人に通知します。`, '確定して通知', async () => {
        const r = await post('publish', range);
        toast(`${r.people} 人に確定の通知を送りました`);
        refresh();
      }),
    }, '確定して通知'),
    h('button', {
      class: 'btn', type: 'button', disabled: !d.shortages.length,
      onclick: () => confirmDialog('不足を知らせますか？', `人手が足りない ${d.shortages.length} 件の枠を、スタッフ全員に通知します。`, '全員に通知', async () => {
        const r = await post('notify_shortage', range);
        toast(`${r.people} 人に通知しました`);
      }),
    }, '不足を全員に通知'),
    h('button', {
      class: 'btn', type: 'button', disabled: submittedCount >= staffOnly.length,
      onclick: () => confirmDialog('提出を催促しますか？', `${label} の希望をまだ出していない人に通知します。`, '催促する', async () => {
        const r = await post('remind', range);
        toast(`${r.people} 人に催促しました`);
      }),
    }, '未提出者に催促'));

  const stat = (value, text) => h('div', { class: 'stat' }, h('b', {}, value), h('span', {}, text));
  const summary = h('div', { class: 'summary' },
    stat(`${submittedCount} / ${staffOnly.length} 人`, '希望を提出した人'),
    stat(`${drafts} 件`, '未確定の下書き'),
    stat(`${d.shortages.length} 件`, '人手が足りない枠'),
    stat(yen(cost), '人件費の見込み'));

  if (!d.slots.length) {
    return [weekNav(label), actions, summary, h('div', { class: 'card' },
      h('h3', {}, 'シフト枠がまだありません'),
      h('p', { class: 'sub' }, '「早番 9:00〜13:00、必要人数2人」のような枠を先に登録してください。'),
      h('button', { class: 'btn primary', type: 'button', onclick: () => go('setup') }, '枠・タグを設定する'))];
  }

  // スタッフ × 日付 のセル。割り当てがあればその枠を、なければ希望を薄い字で表示する
  const staffCell = (u, date) => {
    const list = (byCell.get(u.id + '|' + date) || []).slice()
      .sort((a, b) => tmin(slotById.get(a.slot_id).start_time) - tmin(slotById.get(b.slot_id).start_time));
    const av = avail.get(u.id + '|' + date);
    let kids;
    let say;
    if (list.length) {
      kids = list.map(a => {
        const s = slotById.get(a.slot_id);
        return h('span', { class: 'asg ' + a.status }, s.name, h('small', {}, ` ${shortTime(s.start_time)}-${shortTime(s.end_time)}`));
      });
      say = list.map(a => slotById.get(a.slot_id).name + (a.status === 'draft' ? '（下書き）' : '（確定）')).join('、');
    } else if (av) {
      const text = av.kind === 'all' ? '○ 終日可' : av.kind === 'ng' ? '× 不可' : `○ ${shortTime(av.start_time)}-${shortTime(av.end_time)}`;
      kids = h('span', { class: 'hint' }, text);
      say = '希望 ' + text;
    } else {
      kids = null;
      say = '希望なし';
    }
    return h('td', { class: 'c' + (av && av.kind === 'ng' && !list.length ? ' ng' : '') },
      h('button', {
        class: 'cellbtn', type: 'button', 'aria-label': `${u.name} ${fmtDay(date)} ${say}。編集する`,
        onclick: () => personDayDialog(u, date, W),
      }, kids));
  };

  // 枠 × 日付 のセル。「入っている人数 / 必要人数」と不足の内容を表示する
  const fillCell = (slot, date) => {
    if (!slot.weekdays.includes(parseDate(date).getDay())) return h('td', { class: 'off' }, '－');
    const list = byTask.get(date + '|' + slot.id) || [];
    const sh = shortBy.get(date + '|' + slot.id);
    return h('td', { class: 'c fill' + (sh ? ' short' : '') },
      h('button', {
        class: 'cellbtn', type: 'button', 'aria-label': `${fmtDay(date)} ${slot.name} ${list.length}/${slot.required}人。メンバーを編集する`,
        onclick: () => pickDialog(date, slot, list, avail, hours),
      },
        h('b', {}, `${list.length} / ${slot.required}人`),
        sh && sh.missing > 0 ? h('span', {}, `あと${sh.missing}人`) : null,
        sh ? sh.missing_skills.map(ms => h('span', {}, `${ms.name}が不足`)) : null));
  };

  const table = h('div', { class: 'table-wrap' }, h('table', { class: 'grid shift' },
    h('thead', {}, h('tr', {},
      h('th', { class: 'stick' }, 'スタッフ'),
      dates.map(date => h('th', { class: 'day' + dayClass(date) }, `${parseDate(date).getMonth() + 1}/${parseDate(date).getDate()}`, h('small', {}, `(${WD[parseDate(date).getDay()]})`))),
      h('th', { class: 'num' }, '時間'), h('th', { class: 'num' }, '上限'), h('th', { class: 'num' }, '給与見込み'))),
    h('tbody', {}, active.map(u => h('tr', {},
      h('th', { class: 'stick rowname' }, u.name,
        h('small', {}, [u.employment, u.role === 'staff' && !submitted.has(u.id) ? '希望未提出' : null].filter(Boolean).join('・'))),
      dates.map(date => staffCell(u, date)),
      h('td', { class: 'num' }, `${hours.get(u.id) || 0}h`),
      h('td', { class: 'num' }, u.max_hours_week === null ? '－' : `${u.max_hours_week}h`),
      h('td', { class: 'num' }, yen((hours.get(u.id) || 0) * u.wage))))),
    h('tbody', {},
      h('tr', { class: 'section' }, h('th', { class: 'stick' }, '枠ごとの人数'), h('th', { colspan: 10 }, '入っている人数 / 必要人数（押すとメンバーを編集できます）')),
      d.slots.map(slot => h('tr', {},
        h('th', { class: 'stick rowname' }, slot.name, h('small', {}, `${shortTime(slot.start_time)}-${shortTime(slot.end_time)}`)),
        dates.map(date => fillCell(slot, date)),
        h('td', { colspan: 3 }))))));

  const legend = h('div', { class: 'legend' },
    h('span', { class: 'asg published' }, '確定'),
    h('span', { class: 'asg draft' }, '下書き（未確定）'),
    h('span', { class: 'hint' }, '○ 9:00-17:00 ＝ 希望あり・未割り当て'),
    h('span', { class: 'tag danger' }, '人手が不足'),
    h('span', {}, 'セルを押すと編集できます'));

  // シートタブ（Excel の下に並ぶタブと同じ役割）。日付ごとのタイムラインと、週の一覧を切り替える
  if (!dates.includes(S.day)) S.day = dates.includes(TODAY) ? TODAY : dates[0];
  const shortDays = new Set(d.shortages.map(x => x.date));
  const sheetTab = (selected, onclick, ...kids) => h('button', { class: 'sheet', type: 'button', role: 'tab', 'aria-selected': selected ? 'true' : 'false', onclick }, kids);
  const sheets = h('div', { class: 'sheets', role: 'tablist', 'aria-label': '表示する日' },
    dates.map(date => sheetTab(S.sched === 'day' && S.day === date, () => { S.sched = 'day'; S.day = date; refresh(); },
      h('span', { class: dayClass(date).trim() || null }, `${parseDate(date).getDate()}(${WD[parseDate(date).getDay()]})`),
      shortDays.has(date) ? h('span', { class: 'mark', title: '人手が足りない枠があります' }, '不足') : null)),
    sheetTab(S.sched === 'week', () => { S.sched = 'week'; refresh(); }, '週の一覧'));
  const sheet = S.sched === 'week' ? [table, legend] : dayTimeline(W, S.day, shortBy);

  return [weekNav(label), actions, summary, h('div', { class: 'sheet-area' }, sheets, sheet)];
}

// 日別のタイムライン表（Excel でよく作る、横が時間・縦がスタッフのシフト表）
//  ・1時間を2マス（30分刻み）に分け、シフトが入っている時間を赤く塗る
//  ・確定は赤の塗りつぶし、下書きは赤の斜線、希望が出ている時間は薄い緑
//  ・行を押すと、その人のその日のシフトを編集できる
function dayTimeline(W, date, shortBy) {
  const { d, active, slotById, avail, byTask, byCell, hours } = W;
  const day = parseDate(date);
  const slots = d.slots.filter(s => s.weekdays.includes(day.getDay()));

  // 表示する時間の範囲：登録されている枠の一番早い時刻〜一番遅い時刻（前後に1時間の余白）
  const h0 = Math.max(0, Math.floor(Math.min(...d.slots.map(s => tmin(s.start_time))) / 60) - 1);
  const h1 = Math.min(24, Math.ceil(Math.max(...d.slots.map(s => tmin(s.end_time))) / 60) + 1);
  const hourList = Array.from({ length: h1 - h0 }, (_, i) => h0 + i);
  const STEP = 30; // 1マスの長さ（分）。60 を割り切れる数にする（15 なら15分刻み）
  const perHour = 60 / STEP;
  const quarters = hourList.flatMap(hh => Array.from({ length: perHour }, (_, i) => hh * 60 + i * STEP)); // 各マスの開始時刻（分）
  const inside = (q, start, end) => tmin(start) <= q && q < tmin(end);
  const qClass = q => 'q' + (q % 60 === 60 - STEP ? ' he' : ''); // 1時間の最後のマスは右の線を濃くする

  const need = quarters.map(q => slots.reduce((n, s) => n + (inside(q, s.start_time, s.end_time) ? s.required : 0), 0));
  const count = quarters.map(() => 0);

  const rows = active.map((u, i) => {
    const list = (byCell.get(u.id + '|' + date) || []).map(a => ({ a, s: slotById.get(a.slot_id) }));
    const av = avail.get(u.id + '|' + date);
    const cells = quarters.map((q, qi) => {
      const hit = list.find(x => inside(q, x.s.start_time, x.s.end_time));
      let cls = qClass(q);
      let label = null;
      if (hit) {
        count[qi]++;
        cls += hit.a.status === 'draft' ? ' draft' : ' on';
        // 帯の先頭のマスに枠の名前を出す
        if (qi === 0 || quarters[qi - 1] < tmin(hit.s.start_time)) label = h('span', { class: 'lbl' }, hit.s.name);
      } else if (av && av.kind === 'ng') {
        cls += ' ng';
      } else if (av && (av.kind === 'all' || inside(q, av.start_time, av.end_time))) {
        cls += ' wish';
      }
      return h('td', { class: cls }, label);
    });
    const say = list.length
      ? list.map(x => `${x.s.name} ${shortTime(x.s.start_time)}-${shortTime(x.s.end_time)}${x.a.status === 'draft' ? '（下書き）' : '（確定）'}`).join('、')
      : 'シフトなし';
    return h('tr', { onclick: () => personDayDialog(u, date, W) },
      h('td', { class: 'no' }, i + 1),
      h('th', { class: 'name' }, h('button', { class: 'namebtn', type: 'button', 'aria-label': `${u.name} ${fmtDay(date)} ${say}。編集する` }, u.name)),
      cells);
  });

  const table = h('div', { class: 'table-wrap' }, h('table', { class: 'tl' },
    h('colgroup', {}, h('col', { class: 'c-no' }), h('col', { class: 'c-name' }), quarters.map(() => h('col', { class: 'c-q' }))),
    h('thead', {}, h('tr', {},
      h('th', { class: 'corner', colspan: 2 }, h('div', { class: 'corner-in' },
        h('b', {}, day.getDate()),
        h('span', {}, h('small', {}, `${day.getFullYear()}/${day.getMonth() + 1}/${day.getDate()}`), h('small', { class: dayClass(date).trim() || null }, WD[day.getDay()])))),
      hourList.map(hh => h('th', { class: 'hour', colspan: perHour }, `${hh}時`)))),
    h('tbody', {}, rows),
    h('tfoot', {},
      h('tr', {}, h('td', { class: 'no' }), h('th', { class: 'name' }, '人数'),
        quarters.map((q, qi) => h('td', { class: qClass(q) + (need[qi] > count[qi] ? ' lack' : '') }, need[qi] || count[qi] ? count[qi] : null))),
      h('tr', {}, h('td', { class: 'no' }), h('th', { class: 'name' }, '必要人数'),
        quarters.map((q, qi) => h('td', { class: qClass(q) }, need[qi] || null))))));

  // その日の枠ごとの人数。押すとメンバーをまとめて編集できる
  const slotBar = h('div', { class: 'row' },
    h('span', { class: 'sub small' }, '枠ごとの人数：'),
    slots.length ? slots.map(slot => {
      const list = byTask.get(date + '|' + slot.id) || [];
      const sh = shortBy.get(date + '|' + slot.id);
      const notes = sh ? [sh.missing > 0 ? `あと${sh.missing}人` : null, ...sh.missing_skills.map(ms => `${ms.name}が不足`)].filter(Boolean).join('・') : '';
      return h('button', {
        class: 'btn sm' + (sh ? ' lack' : ''), type: 'button',
        onclick: () => pickDialog(date, slot, list, avail, hours),
      }, `${slot.name} ${shortTime(slot.start_time)}-${shortTime(slot.end_time)}　${list.length}/${slot.required}人`, notes ? `（${notes}）` : null);
    }) : h('span', { class: 'sub small' }, 'この曜日の枠はありません'));

  const legend = h('div', { class: 'legend' },
    h('span', { class: 'key' }, h('i', { class: 'sw on' }), '確定'),
    h('span', { class: 'key' }, h('i', { class: 'sw draft' }), '下書き（未確定）'),
    h('span', { class: 'key' }, h('i', { class: 'sw wish' }), '希望が出ている時間'),
    h('span', { class: 'key' }, h('i', { class: 'sw ng' }), '不可の日'),
    h('span', {}, '行を押すと編集できます'));

  return [table, slotBar, legend];
}

// 1人の1日分を編集する（その日にある枠を並べ、入れる・外すを切り替える）
function personDayDialog(u, date, W) {
  const w = parseDate(date).getDay();
  const slots = W.d.slots.filter(s => s.weekdays.includes(w));
  const av = W.avail.get(u.id + '|' + date);
  const mine = new Map((W.byCell.get(u.id + '|' + date) || []).map(a => [a.slot_id, a.status]));
  const wish = !av ? '未提出' : av.kind === 'all' ? '終日可' : av.kind === 'ng' ? '不可' : `${shortTime(av.start_time)}-${shortTime(av.end_time)}`;

  const body = slots.length ? h('div', {}, slots.map(slot => {
    const [label, cls] = availLabel(av, slot);
    const count = (W.byTask.get(date + '|' + slot.id) || []).length;
    const btn = h('button', { class: 'btn sm', type: 'button' });
    const paint = () => {
      const on = mine.has(slot.id);
      btn.textContent = on ? '外す' : '入れる';
      btn.className = 'btn sm' + (on ? ' danger' : ' primary');
    };
    paint();
    btn.addEventListener('click', () => run(async () => {
      const on = !mine.has(slot.id);
      btn.disabled = true;
      try {
        await post('assign_set', { date, slot_id: slot.id, user_id: u.id, on });
        if (on) mine.set(slot.id, 'draft'); else mine.delete(slot.id);
      } finally {
        btn.disabled = false;
        paint();
      }
    }));
    return h('div', { class: 'pick' },
      h('div', { class: 'grow' },
        h('div', {}, h('b', {}, slot.name), ` ${shortTime(slot.start_time)}-${shortTime(slot.end_time)}`),
        h('div', { class: 'row', style: 'gap:4px;margin-top:2px' },
          h('span', { class: 'tag ' + cls }, label),
          h('span', { class: 'sub small' }, `現在 ${count} / ${slot.required}人`))),
      btn);
  })) : h('p', { class: 'sub' }, 'この曜日のシフト枠はありません。');

  openDialog(`${u.name}　${fmtDay(date)}`, [
    h('p', { class: 'sub small' }, `希望：${wish}${av && av.note ? `（メモ：${av.note}）` : ''}　今週 ${W.hours.get(u.id) || 0}h${u.max_hours_week === null ? '' : ` / 上限 ${u.max_hours_week}h`}`),
    body,
    h('p', { class: 'sub small' }, '確定済みのシフトを外すと、本人に取り消しの通知が届きます。'),
  ], [h('button', { class: 'btn primary', type: 'button', onclick: closeDialog }, '閉じる')], refresh);
}

function autoAssignDialog(range, label) {
  const fair = h('input', { type: 'radio', name: 'prio', value: 'fair', checked: true });
  const cost = h('input', { type: 'radio', name: 'prio', value: 'cost' });
  const rebuild = h('input', { type: 'checkbox', checked: true });
  openDialog('自動で割り当てる', [
    h('p', {}, `${label} のシフトを、提出された希望から自動で組みます。`),
    h('div', {}, h('p', { class: 'sub small' }, '優先すること'),
      h('div', { class: 'checks' },
        h('label', {}, fair, '公平に分ける（時間が少ない人を優先）'),
        h('label', {}, cost, '人件費を抑える（時給が低い人を優先）'))),
    h('div', { class: 'checks' }, h('label', {}, rebuild, '今ある下書きを消して作り直す')),
    h('p', { class: 'note' }, '必要人数・必要スキル・週の上限時間を守って割り当てます。確定済みのシフトは変更しません。結果は下書きとして入るので、確認してから「確定して通知」を押してください。'),
  ], [
    h('button', { class: 'btn', type: 'button', onclick: closeDialog }, 'やめる'),
    h('button', {
      class: 'btn primary', type: 'button', onclick: () => {
        closeDialog();
        run(async () => {
          const r = await post('auto_assign', { ...range, priority: cost.checked ? 'cost' : 'fair', rebuild: rebuild.checked });
          toast(`${r.created} 件を割り当てました` + (r.shortages.length ? `（不足 ${r.shortages.length} 件）` : ''));
          refresh();
        });
      },
    }, '割り当てる'),
  ]);
}

// 1つの枠に入れる人を手動で選ぶ
function pickDialog(date, slot, list, avail, hours) {
  const assigned = new Map(list.map(a => [a.user_id, a.status]));
  const skillName = new Map(S.skills.map(s => [s.id, s.name]));
  const rows = S.users.filter(u => u.active).map(u => {
    const [label, cls, rank] = availLabel(avail.get(u.id + '|' + date), slot);
    return { u, label, cls, rank: assigned.has(u.id) ? -1 : rank };
  }).sort((a, b) => a.rank - b.rank || a.u.id - b.u.id);

  const body = h('div', {}, rows.map(({ u, label, cls }) => {
    const btn = h('button', { class: 'btn sm', type: 'button' });
    const paint = () => {
      const on = assigned.has(u.id);
      btn.textContent = on ? '外す' : '入れる';
      btn.className = 'btn sm' + (on ? ' danger' : ' primary');
    };
    paint();
    btn.addEventListener('click', () => run(async () => {
      const on = !assigned.has(u.id);
      btn.disabled = true;
      try {
        await post('assign_set', { date, slot_id: slot.id, user_id: u.id, on });
        if (on) assigned.set(u.id, 'draft'); else assigned.delete(u.id);
      } finally {
        btn.disabled = false;
        paint();
      }
    }));
    return h('div', { class: 'pick' },
      h('div', { class: 'grow' },
        h('div', {}, u.name, ' ', u.employment ? h('span', { class: 'tag gray' }, u.employment) : null),
        h('div', { class: 'row', style: 'gap:4px;margin-top:2px' },
          h('span', { class: 'tag ' + cls }, label),
          u.skills.map(id => skillName.has(id) ? h('span', { class: 'tag gray' }, skillName.get(id)) : null),
          h('span', { class: 'sub small' }, `今週 ${hours.get(u.id) || 0}h`))),
      btn);
  }));

  openDialog(`${fmtDay(date)} ${slot.name} ${shortTime(slot.start_time)}-${shortTime(slot.end_time)}`, [
    h('p', { class: 'sub small' }, `必要人数 ${slot.required} 人。確定済みの人を外すと、本人に取り消しの通知が届きます。`),
    body,
  ], [h('button', { class: 'btn primary', type: 'button', onclick: closeDialog }, '閉じる')], refresh);
}

// ========== 管理者：スタッフ ==========

async function viewStaff() {
  await loadBase();
  const skillName = new Map(S.skills.map(s => [s.id, s.name]));
  return [
    h('div', { class: 'row between' },
      h('h2', {}, `スタッフ（${S.users.filter(u => u.active).length}人）`),
      h('button', { class: 'btn primary', type: 'button', onclick: () => staffDialog(null) }, 'スタッフを追加')),
    h('div', { class: 'table-wrap' }, h('table', { class: 'grid' },
      h('thead', {}, h('tr', {},
        h('th', { class: 'stick' }, '名前'), h('th', {}, '権限'), h('th', {}, '雇用形態'), h('th', { class: 'num' }, '時給'),
        h('th', { class: 'num' }, '週の上限'), h('th', {}, 'できること'), h('th', {}, 'ログインID'), h('th', {}, ''))),
      h('tbody', {}, S.users.map(u => h('tr', {},
        h('th', { class: 'stick' }, u.name, u.active ? null : h('span', { class: 'tag danger', style: 'margin-left:6px' }, '無効')),
        h('td', {}, u.role === 'admin' ? '管理者' : '利用者'),
        h('td', {}, u.employment || '－'),
        h('td', { class: 'num' }, yen(u.wage)),
        h('td', { class: 'num' }, u.max_hours_week === null ? '－' : `${u.max_hours_week}h`),
        h('td', {}, h('div', { class: 'row', style: 'gap:4px;flex-wrap:nowrap' },
          u.skills.length ? u.skills.map(id => skillName.has(id) ? h('span', { class: 'tag gray' }, skillName.get(id)) : null) : '－')),
        h('td', {}, u.login_id),
        h('td', {}, h('button', { class: 'btn sm', type: 'button', 'aria-label': `${u.name} を編集`, onclick: () => staffDialog(u) }, '編集'))))))),
    h('p', { class: 'sub small' }, '雇用形態・時給・できること（スキル）が役職タグです。自動割り当てと人件費の計算に使います。'),
  ];
}

function staffDialog(u) {
  const isNew = !u;
  u = u || { id: 0, name: '', login_id: '', role: 'staff', employment: S.employment[0] || '', wage: 1100, max_hours_week: null, active: 1, skills: [] };
  const name = h('input', { type: 'text', maxlength: 40, value: u.name });
  const login = h('input', { type: 'text', maxlength: 32, value: u.login_id, autocomplete: 'off' });
  const pw = h('input', { type: 'password', autocomplete: 'new-password' });
  const role = h('select', { value: u.role }, h('option', { value: 'staff' }, '利用者'), h('option', { value: 'admin' }, '管理者'));
  const types = S.employment.includes(u.employment) || !u.employment ? S.employment : [...S.employment, u.employment];
  const employment = h('select', { value: u.employment }, h('option', { value: '' }, '未設定'), types.map(t => h('option', { value: t }, t)));
  const wage = h('input', { type: 'number', min: 0, max: 100000, step: 10, inputmode: 'numeric', value: u.wage });
  const max = h('input', { type: 'number', min: 0, max: 168, step: 0.5, inputmode: 'decimal', value: u.max_hours_week === null ? '' : u.max_hours_week, placeholder: '上限なし' });
  const active = h('input', { type: 'checkbox', checked: !!u.active });
  const skillBoxes = S.skills.map(s => [s.id, h('input', { type: 'checkbox', checked: u.skills.includes(s.id) })]);

  openDialog(isNew ? 'スタッフを追加' : `${u.name} を編集`, h('div', { class: 'form-grid' },
    field('名前', name),
    field('ログインID（半角英数字）', login),
    field(isNew ? '初期パスワード（8文字以上）' : 'パスワードを変更する場合のみ入力', pw),
    field('権限', role),
    field('雇用形態', employment),
    field('時給（円）', wage),
    field('週の上限時間', max),
    h('div', { class: 'full' }, h('p', { class: 'sub small' }, 'できること'),
      h('div', { class: 'checks' }, S.skills.length
        ? skillBoxes.map(([id, box]) => h('label', {}, box, S.skills.find(s => s.id === id).name))
        : h('span', { class: 'sub small' }, '「枠・タグ」でスキルを登録すると選べます'))),
    isNew ? null : h('div', { class: 'full checks' }, h('label', {}, active, '在籍中（外すとログインできなくなり、今日以降のシフトから外れます）'))), [
    h('button', { class: 'btn', type: 'button', onclick: closeDialog }, 'やめる'),
    h('button', {
      class: 'btn primary', type: 'button', onclick: () => run(async () => {
        await post('users_save', {
          id: u.id, name: name.value, login_id: login.value, password: pw.value, role: role.value,
          employment: employment.value, wage: Number(wage.value || 0), max_hours_week: max.value === '' ? null : Number(max.value),
          active: active.checked, skills: skillBoxes.filter(([, box]) => box.checked).map(([id]) => id),
        });
        closeDialog();
        toast('保存しました');
        refresh();
      }),
    }, '保存'),
  ]);
}

// ========== 管理者：シフト枠とタグ ==========

async function viewSetup() {
  await loadBase();
  const skillName = new Map(S.skills.map(s => [s.id, s.name]));

  const slotsCard = h('div', { class: 'card' },
    h('div', { class: 'row between' }, h('h2', {}, 'シフト枠'),
      h('button', { class: 'btn primary sm', type: 'button', onclick: () => slotDialog(null) }, '枠を追加')),
    h('p', { class: 'sub small' }, '時間帯ごとに、必要な人数と必要なスキルを決めます。自動割り当てはこの枠を埋めるように動きます。'),
    S.slots.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'grid' },
      h('thead', {}, h('tr', {}, h('th', {}, '名前'), h('th', {}, '時間'), h('th', {}, '曜日'), h('th', { class: 'num' }, '人数'), h('th', {}, '必要スキル'), h('th', {}, ''))),
      h('tbody', {}, S.slots.map(s => h('tr', {},
        h('td', {}, s.name),
        h('td', {}, `${shortTime(s.start_time)}-${shortTime(s.end_time)}`),
        h('td', {}, s.weekdays.length === 7 ? '毎日' : [1, 2, 3, 4, 5, 6, 0].filter(w => s.weekdays.includes(w)).map(w => WD[w]).join('')),
        h('td', { class: 'num' }, s.required),
        h('td', {}, Object.entries(s.skill_reqs).map(([id, n]) => skillName.has(Number(id)) ? h('span', { class: 'tag', style: 'margin-right:4px' }, `${skillName.get(Number(id))} ${n}人`) : null)),
        h('td', {}, h('button', { class: 'btn sm', type: 'button', onclick: () => slotDialog(s) }, '編集'))))))) : h('p', { class: 'sub' }, 'まだ枠がありません。'));

  const skillInput = h('input', { type: 'text', maxlength: 20, placeholder: '例：レジ', 'aria-label': '追加するスキル名' });
  const skillsCard = h('div', { class: 'card' },
    h('h2', {}, 'できること（スキル）'),
    h('p', { class: 'sub small' }, 'スタッフに付けるタグです。枠の「必要スキル」にも使います。'),
    h('div', { class: 'row', style: 'gap:6px' }, S.skills.length ? S.skills.map(s => h('span', { class: 'tag' }, s.name,
      h('button', {
        type: 'button', 'aria-label': `${s.name} を削除`,
        onclick: () => confirmDialog('スキルを削除しますか？', `「${s.name}」を削除します。スタッフと枠の設定からも外れます。`, '削除', async () => {
          await post('skills_delete', { id: s.id });
          refresh();
        }),
      }, '×'))) : h('span', { class: 'sub small' }, 'まだありません')),
    h('form', {
      class: 'row', onsubmit: e => {
        e.preventDefault();
        run(async () => { await post('skills_save', { name: skillInput.value }); refresh(); });
      },
    }, h('div', { class: 'grow' }, skillInput), h('button', { class: 'btn', type: 'submit' }, '追加')));

  const saveTypes = types => run(async () => { await post('employment_save', { types }); refresh(); });
  const typeInput = h('input', { type: 'text', maxlength: 20, placeholder: '例：契約社員', 'aria-label': '追加する雇用形態' });
  const typesCard = h('div', { class: 'card' },
    h('h2', {}, '雇用形態'),
    h('p', { class: 'sub small' }, '社員・パート・アルバイトなど、スタッフに付ける役職タグです。'),
    h('div', { class: 'row', style: 'gap:6px' }, S.employment.map(t => h('span', { class: 'tag gray' }, t,
      S.employment.length > 1 ? h('button', { type: 'button', 'aria-label': `${t} を削除`, onclick: () => saveTypes(S.employment.filter(x => x !== t)) }, '×') : null))),
    h('form', {
      class: 'row', onsubmit: e => {
        e.preventDefault();
        if (typeInput.value.trim()) saveTypes([...S.employment, typeInput.value.trim()]);
      },
    }, h('div', { class: 'grow' }, typeInput), h('button', { class: 'btn', type: 'submit' }, '追加')));

  return [slotsCard, skillsCard, typesCard];
}

function slotDialog(s) {
  const isNew = !s;
  s = s || { id: 0, name: '', start_time: '09:00', end_time: '13:00', required: 2, weekdays: [0, 1, 2, 3, 4, 5, 6], skill_reqs: {} };
  const name = h('input', { type: 'text', maxlength: 20, value: s.name, placeholder: '例：早番' });
  const start = h('input', { type: 'time', value: s.start_time });
  const end = h('input', { type: 'time', value: s.end_time });
  const required = h('input', { type: 'number', min: 1, max: 50, inputmode: 'numeric', value: s.required });
  const wdBoxes = [1, 2, 3, 4, 5, 6, 0].map(w => [w, h('input', { type: 'checkbox', checked: s.weekdays.includes(w) })]);
  const reqInputs = S.skills.map(sk => [sk, h('input', { type: 'number', min: 0, max: 50, inputmode: 'numeric', value: s.skill_reqs[sk.id] || 0, style: 'width:72px', 'aria-label': `${sk.name} が必要な人数` })]);

  openDialog(isNew ? 'シフト枠を追加' : `${s.name} を編集`, h('div', { class: 'form-grid' },
    h('div', { class: 'full' }, field('枠の名前', name)),
    field('開始', start),
    field('終了', end),
    field('必要人数', required),
    h('div', { class: 'full' }, h('p', { class: 'sub small' }, '曜日'),
      h('div', { class: 'checks' }, wdBoxes.map(([w, box]) => h('label', {}, box, WD[w])))),
    h('div', { class: 'full' }, h('p', { class: 'sub small' }, '必要スキル（その作業ができる人が最低何人必要か。0 は指定なし）'),
      reqInputs.length ? h('div', { class: 'checks' }, reqInputs.map(([sk, input]) => h('label', {}, sk.name, input, '人')))
        : h('span', { class: 'sub small' }, 'スキルを登録すると指定できます'))), [
    isNew ? null : h('button', {
      class: 'btn danger', type: 'button',
      onclick: () => confirmDialog('枠を削除しますか？', `「${s.name}」を削除します。今日以降のこの枠のシフトも消えます。`, '削除', async () => {
        await post('slots_delete', { id: s.id });
        refresh();
      }),
    }, '削除'),
    h('button', { class: 'btn', type: 'button', onclick: closeDialog }, 'やめる'),
    h('button', {
      class: 'btn primary', type: 'button', onclick: () => run(async () => {
        const reqs = {};
        for (const [sk, input] of reqInputs) if (Number(input.value) > 0) reqs[sk.id] = Number(input.value);
        await post('slots_save', {
          id: s.id, name: name.value, start_time: start.value, end_time: end.value, required: Number(required.value),
          weekdays: wdBoxes.filter(([, box]) => box.checked).map(([w]) => w), skill_reqs: reqs,
        });
        closeDialog();
        toast('保存しました');
        refresh();
      }),
    }, '保存'),
  ]);
}

// ========== 利用者：希望入力 ==========

const monthNav = () => h('div', { class: 'row between' },
  h('div', { class: 'row' },
    h('button', { class: 'btn sm', type: 'button', onclick: () => { S.month = addMonths(S.month, -1); refresh(); } }, '← 前の月'),
    h('button', { class: 'btn sm', type: 'button', onclick: () => { S.month = addMonths(S.month, 1); refresh(); } }, '次の月 →')),
  h('h2', {}, `${parseDate(S.month).getFullYear()}年${parseDate(S.month).getMonth() + 1}月`));

async function viewAvail() {
  const from = S.month;
  const to = monthEnd(from);
  const d = await get('availability', { from, to });
  const map = new Map(d.items.map(a => [a.date, a]));

  const cells = ['月', '火', '水', '木', '金', '土', '日'].map(w => h('div', { class: 'cal-head' }, w));
  const lead = (parseDate(from).getDay() + 6) % 7;
  for (let i = 0; i < lead; i++) cells.push(h('div', { class: 'cal-blank' }));
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const av = map.get(date);
    let text = '－';
    let cls = '';
    if (av) {
      cls = av.kind;
      text = av.kind === 'all' ? '終日' : av.kind === 'ng' ? '不可' : `${shortTime(av.start_time)}-\u200b${shortTime(av.end_time)}`;
    }
    cells.push(h('button', {
      class: `cal-cell ${cls}${date === TODAY ? ' today' : ''}`, type: 'button', disabled: date < TODAY,
      'aria-label': `${fmtDay(date)} ${text === '－' ? '未入力' : text.replace('\u200b', '')}`,
      onclick: () => availDialog(date, av),
    }, h('span', { class: 'd' }, parseDate(date).getDate()), h('span', { class: 'v' }, text)));
  }

  return [
    monthNav(),
    h('p', { class: 'sub' }, '日付を押して、入れる時間を入力してください。未入力の日はシフトに入りません。'),
    h('div', { class: 'cal' }, cells),
    h('div', { class: 'row' },
      h('button', {
        class: 'btn', type: 'button',
        onclick: () => confirmDialog('まとめて入力しますか？', 'この月の未入力の日を、すべて「終日可」にします。入力済みの日は変わりません。', 'まとめて入力', async () => {
          const r = await post('availability_bulk', { from, to });
          toast(`${r.count} 日を「終日可」にしました`);
          refresh();
        }),
      }, '未入力の日をすべて終日可にする')),
  ];
}

function availDialog(date, av) {
  av = av || { kind: 'all', start_time: '09:00', end_time: '17:00', note: '' };
  const kinds = [['all', '終日入れる'], ['range', '時間を指定する'], ['ng', '入れない']];
  const radios = kinds.map(([k]) => h('input', { type: 'radio', name: 'kind', value: k, checked: av.kind === k }));
  const start = h('input', { type: 'time', value: av.start_time || '09:00' });
  const end = h('input', { type: 'time', value: av.end_time || '17:00' });
  const times = h('div', { class: 'form-grid' }, field('開始', start), field('終了', end));
  const note = h('input', { type: 'text', maxlength: 100, value: av.note || '', placeholder: '例：試験期間のため早めに上がりたい' });
  const sync = () => { times.hidden = !radios[1].checked; };
  radios.forEach(r => r.addEventListener('change', sync));
  sync();
  const save = body => run(async () => {
    await post('availability_set', { date, ...body });
    closeDialog();
    refresh();
  });
  openDialog(`${fmtDay(date)} の希望`, [
    h('div', { class: 'checks', style: 'flex-direction:column;gap:2px' }, kinds.map(([, label], i) => h('label', {}, radios[i], label))),
    times,
    field('メモ（任意）', note),
  ], [
    h('button', { class: 'btn', type: 'button', onclick: () => save({ kind: 'clear' }) }, '未入力に戻す'),
    h('button', {
      class: 'btn primary', type: 'button',
      onclick: () => save({ kind: radios.find(r => r.checked).value, start_time: start.value, end_time: end.value, note: note.value }),
    }, '保存'),
  ]);
}

// ========== 利用者：自分のシフト ==========

async function viewMine() {
  const from = S.month;
  const to = monthEnd(from);
  const d = await get('my_shifts', { from, to });
  const total = d.items.reduce((sum, it) => sum + slotHours(it), 0);
  return [
    monthNav(),
    h('div', { class: 'summary' },
      h('div', { class: 'stat' }, h('b', {}, `${d.items.length} 回`), h('span', {}, '確定したシフト')),
      h('div', { class: 'stat' }, h('b', {}, `${total} 時間`), h('span', {}, '合計時間')),
      h('div', { class: 'stat' }, h('b', {}, yen(total * d.wage)), h('span', {}, '給与の見込み'))),
    h('p', { class: 'sub small' }, '給与の見込みは「時給 × 時間」の概算です。交通費や各種手当、控除は含みません。'),
    d.items.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'grid' },
      h('thead', {}, h('tr', {}, h('th', { class: 'stick' }, '日付'), h('th', {}, '枠'), h('th', {}, '時間'), h('th', { class: 'num' }, '時間数'), h('th', {}, '一緒に入る人'))),
      h('tbody', {}, d.items.map(it => h('tr', {},
        h('th', { class: 'stick' + dayClass(it.date) }, fmtDay(it.date), it.date === TODAY ? h('span', { class: 'tag', style: 'margin-left:6px' }, '今日') : null),
        h('td', { style: 'white-space:nowrap' }, it.slot_name),
        h('td', { style: 'white-space:nowrap' }, `${shortTime(it.start_time)}-${shortTime(it.end_time)}`),
        h('td', { class: 'num' }, `${slotHours(it)}h`),
        h('td', {}, it.coworkers.length ? it.coworkers.join('、') : '－'))))))
      : h('div', { class: 'card' }, h('p', { class: 'sub' }, 'この月の確定したシフトはまだありません。確定するとお知らせが届きます。')),
  ];
}

// ========== お知らせ ==========

async function viewNotices() {
  const d = await get('notifications');
  if (d.unread) {
    await post('notifications_read');
    S.unread = 0;
    updateBadge();
  }
  return [
    h('h2', {}, 'お知らせ'),
    await pushCard(),
    d.items.length ? d.items.map(n => h('div', { class: 'card notice' + (n.read_at ? '' : ' unread') },
      h('div', { class: 'row between' }, h('h3', {}, n.title), h('span', { class: 'sub small' }, n.created_at.slice(5, 16).replace('-', '/'))),
      n.body ? h('pre', {}, n.body) : null))
      : h('div', { class: 'card' }, h('p', { class: 'sub' }, 'お知らせはまだありません。シフトが確定したときや、人手が足りないときに届きます。')),
  ];
}

// ========== スマホ通知（プッシュ通知） ==========

async function pushStatus() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = reg && await reg.pushManager.getSubscription();
  return sub ? 'on' : 'off';
}

function keyToBytes(key) {
  const b64 = (key + '='.repeat((4 - key.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

async function enablePush() {
  const { key } = await get('push_key');
  if (!key) throw new Error('このサーバーはプッシュ通知に対応していません（アプリ内のお知らせは使えます）');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('通知が許可されませんでした。ブラウザの設定から通知を許可してください');
  const reg = await navigator.serviceWorker.register('sw.js');
  await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyToBytes(key) });
  await post('push_subscribe', sub.toJSON());
}

async function disablePush() {
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = reg && await reg.pushManager.getSubscription();
  if (sub) {
    await post('push_unsubscribe', { endpoint: sub.endpoint });
    await sub.unsubscribe();
  }
}

async function pushCard() {
  const status = await pushStatus();
  const purpose = h('p', { class: 'sub small' }, 'シフトの確定や人手不足のお知らせを、アプリを閉じていてもスマホで受け取るための機能です。');
  if (status === 'unsupported') {
    return h('div', { class: 'card' }, h('h3', {}, 'スマホに通知を送る'), purpose,
      h('p', { class: 'note' }, 'iPhone の場合：Safari の共有ボタンから「ホーム画面に追加」を選び、ホーム画面にできたアイコンからこのアプリを開くと、通知を有効にできます（iOS 16.4 以降）。それ以外でこの表示が出る場合は、ブラウザが通知に対応していません。'));
  }
  if (status === 'denied') {
    return h('div', { class: 'card' }, h('h3', {}, 'スマホに通知を送る'), purpose,
      h('p', { class: 'note warn' }, '通知がブロックされています。ブラウザ（または端末）の設定で、このサイトの通知を許可してください。'));
  }
  if (status === 'on') {
    return h('div', { class: 'card' },
      h('div', { class: 'row between' }, h('h3', {}, 'スマホに通知を送る'), h('span', { class: 'tag' }, '有効')),
      h('div', { class: 'row' },
        h('button', { class: 'btn sm', type: 'button', onclick: () => run(async () => { await post('notify_test'); toast('テスト通知を送りました'); }) }, 'テスト通知を送る'),
        h('button', { class: 'btn sm', type: 'button', onclick: () => run(async () => { await disablePush(); toast('通知を止めました'); refresh(); }) }, '通知を止める')));
  }
  return h('div', { class: 'card' }, h('h3', {}, 'スマホに通知を送る'), purpose,
    h('button', { class: 'btn primary', type: 'button', onclick: () => run(async () => { await enablePush(); toast('通知を有効にしました'); refresh(); }) }, 'この端末で通知を受け取る'));
}

// ========== 設定 ==========

async function viewAccount() {
  const skillName = new Map(S.skills.map(s => [s.id, s.name]));
  const cur = h('input', { type: 'password', autocomplete: 'current-password' });
  const next = h('input', { type: 'password', autocomplete: 'new-password' });
  const hl = S.health;
  const yesno = v => v ? '使えます' : '使えません';
  return [
    h('div', { class: 'card' },
      h('h2', {}, S.user.name),
      h('div', { class: 'row', style: 'gap:4px' },
        h('span', { class: 'tag' }, isAdmin() ? '管理者' : '利用者'),
        S.user.employment ? h('span', { class: 'tag gray' }, S.user.employment) : null,
        S.mySkills.map(id => skillName.has(id) ? h('span', { class: 'tag gray' }, skillName.get(id)) : null)),
      h('p', { class: 'sub' }, `時給 ${yen(S.user.wage)}　ログインID ${S.user.login_id}`),
      h('p', { class: 'sub small' }, '役職タグや時給の変更は、管理者に依頼してください。')),
    await pushCard(),
    h('form', {
      class: 'card', onsubmit: e => {
        e.preventDefault();
        run(async () => {
          await post('change_password', { current: cur.value, new: next.value });
          cur.value = next.value = '';
          toast('パスワードを変更しました');
        });
      },
    },
      h('h3', {}, 'パスワードの変更'),
      field('現在のパスワード', cur),
      field('新しいパスワード（8文字以上）', next),
      h('button', { class: 'btn', type: 'submit' }, '変更する')),
    isAdmin() && hl ? h('div', { class: 'card' },
      h('h3', {}, 'サーバーの状態'),
      h('p', { class: 'sub small' }, `PHP ${hl.php}　HTTPS：${hl.https ? '有効' : '無効'}　プッシュ通知の送信：${yesno(hl.https && hl.openssl && hl.curl)}　データの保存：${yesno(hl.writable)}`)) : null,
    h('p', { class: 'note' }, PRIVACY_TEXT),
    h('div', {}, h('button', { class: 'btn danger', type: 'button', onclick: () => run(logout) }, 'ログアウト')),
  ];
}

window.addEventListener('hashchange', () => {
  const tab = location.hash.slice(1);
  if (S.user && tab !== S.tab && tabList().some(t => t[0] === tab)) go(tab);
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.user) pollNotices(); });
boot();
