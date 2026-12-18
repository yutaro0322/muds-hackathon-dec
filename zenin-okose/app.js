// app.js — 画面の操作（スライド・会場・観客・直すところ）
(() => {
  'use strict';
  const M = window.ZenModel;
  const $ = id => document.getElementById(id);

  const MAX_W = 1600;          // 読み込んだ画像はこの横幅まで縮める（処理を軽くするため）
  const SEED = 20261216;       // 観客の並びを決める乱数の種
  const MAX_PT = 300;          // これより大きい文字は現実的ではないとみなす
  const MAX_OCR_LINES = 20;    // 自動検出で作る枠の上限（多すぎると重くなるため）
  const LOW_CF = 1.15;         // コントラスト係数がこれを超えたら「色が薄い」と伝える
  const OCR_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  const state = {
    src: null,            // スライド画像（canvas）
    sim: {},              // 色覚シミュレーション画像のキャッシュ
    isSample: false,
    slideSize: '16:9',
    glyph: 'jp',
    regions: [],          // 文字の枠
    selectedId: null,     // 選んだ枠（観客はその文字を読めない人だけ目立たせる）
    venueKey: 'hall',
    venue: null,
    audienceKey: 'student',
    base: M.DEFAULT_BASE,
    useContrast: true,
    cvdPreview: 'none',
    seats: [],
    zs: [],
    result: null,
    cant: [],             // cant[枠][人] = その人はその文字を読めない
    mRegions: [],         // 判定に使った枠（pt・高さ・コントラスト係数）
    ocrRunning: false,
  };
  let nextId = 1;

  // ---------- 換算のヘルパー ----------
  const slideWPt = () => M.SLIDE_WIDTH_PT[state.slideSize];
  const glyphRatio = () => M.GLYPH_RATIO[state.glyph];
  function conv() {
    const w = state.venue.screen;
    return {
      ptToH: pt => M.ptToHeightM(pt, w, slideWPt(), glyphRatio()),
      hToPt: h => M.heightMToPt(h, w, slideWPt(), glyphRatio()),
    };
  }
  // 元の文字の大きさ（サンプルは実際のpt、自分の画像は囲んだ高さから推定）
  function basePt(r) {
    if (r.fixedPt != null) return r.fixedPt;
    return M.pxToPt(r.hPx, state.src.width, slideWPt(), glyphRatio());
  }
  const effPt = r => basePt(r) * r.scale;
  const cfOf = r => (state.useContrast && r.colors ? M.contrastFactor(r.colors.ratio) : 1);
  const fmt1 = v => (Math.round(v * 10) / 10).toFixed(1);
  const fmtPt = v => Math.round(v);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const selIndex = () => state.regions.findIndex(r => r.id === state.selectedId);

  // ---------- 判定してすべて描き直す ----------
  function recompute() {
    if (!state.venue) return;
    const c = conv();
    const regions = state.regions.map(r => ({ id: r.id, name: r.name, pt: effPt(r), hM: c.ptToH(effPt(r)), cf: cfOf(r) }));
    const res = M.evaluate({ seats: state.seats, zs: state.zs, audience: M.AUDIENCES[state.audienceKey], regions, base: state.base });
    state.result = res;
    state.mRegions = regions;
    state.cant = regions.map(rg => res.persons.map(p => p.V < M.requiredAcuity(rg.hM, rg.cf, p.d, state.base)));
    if (selIndex() < 0) state.selectedId = null;
    updateAnimTargets(res);
    renderScore(res);
    renderChecks(res);
    renderFocus();
    renderSlide();
  }
  // スライダー操作中は、1フレームに1回だけ計算する
  let rafPending = false;
  function scheduleRecompute() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; recompute(); });
  }

  // ---------- 起きている人数 ----------
  let announceTimer = null;
  function renderScore(res) {
    $('awakeNum').textContent = res.awake;
    $('totalNum').textContent = res.total;
    // スクリーンリーダーへの読み上げは、操作が止まってから1回だけ
    clearTimeout(announceTimer);
    announceTimer = setTimeout(() => {
      $('announce').textContent = `${res.total}人中${res.awake}人が起きています`;
    }, 900);
  }

  // ---------- 直すところ ----------
  function renderChecks(res) {
    const ul = $('checks');
    const lead = $('checkLead');
    $('resetBtn').hidden = !state.regions.some(r => r.scale !== 1);
    if (!state.regions.length) {
      lead.textContent = 'スライドの文字を枠で囲むと、ここに判定が出ます。';
      ul.innerHTML = '';
      return;
    }
    const c = conv();
    const items = state.regions.map((r, i) => {
      const cant = res.total - res.regionReaders[i];
      return { r, i, cant };
    });
    // 直すと起きる人が多い順に並べる（上から順に直すと、その人数ずつ起きる）
    const plan = M.planFixes(res.persons, state.mRegions, state.base, c);
    // 1つだけ直しても起きない文字は、起きる人が出るところまで「一緒に直す組」にまとめる
    const groups = [];
    let cur = [];
    plan.forEach(s => {
      cur.push(s);
      if (s.gain > 0) { groups.push({ steps: cur, gain: s.gain }); cur = []; }
    });
    if (cur.length) groups.push({ steps: cur, gain: 0 });
    const order = new Map();
    let rank = 0;
    groups.forEach((g, gi) => g.steps.forEach(s => order.set(s.id, { rank: rank++, group: g, gi })));
    const bad = items.filter(x => x.cant > 0)
      .map(x => Object.assign(x, order.get(x.r.id) || { rank: 999, group: null, gi: 0 }))
      .sort((a, b) => a.rank - b.rank);
    const good = items.filter(x => x.cant === 0);
    lead.textContent = bad.length
      ? '上から順に直すと、寝ている人が起きていきます。カードを押すと、その文字を読めない人が会場で分かります。'
      : 'すべての文字が全員に読めています。';

    const card = ({ r, i, cant, group, gi }) => {
      const sel = r.id === state.selectedId ? ' selected' : '';
      const tag = `<span class="num">${i + 1}</span><span class="name">${esc(r.name)}</span>`;
      const del = `<button class="btn small ghost" type="button" data-del="${r.id}" aria-label="${i + 1}の枠を消す">消す</button>`;
      const undo = r.scale !== 1 ? `<button class="btn small ghost" type="button" data-undo="${r.id}">元に戻す</button>` : '';
      const cvd = M.cvdWarnings(r.colors).length
        ? '<p class="cvd">赤と緑のように、色覚によっては見分けにくい色の組み合わせです。</p>' : '';
      if (!cant) {
        return `<li class="item ok${sel}" data-id="${r.id}">
          <div class="row">${tag}<span class="badge ok">読める</span>${undo}${del}</div>${cvd}</li>`;
      }
      const cf = cfOf(r);
      const need = M.needPtAll(res.persons, cf, state.base, c);
      const pale = cf > LOW_CF;
      const why = pale ? '文字が小さく、色も薄い' : '文字が小さい';
      let fix;
      if (need <= MAX_PT) {
        fix = `<p class="fix">${fmtPt(effPt(r))}pt → <b>${need}pt</b> にすると全員読めます
          <button class="btn small primary" type="button" data-fix="${r.id}" data-pt="${need}">直す</button></p>`;
        if (pale) {
          const needDark = M.needPtAll(res.persons, 1, state.base, c);
          if (needDark < need) fix += `<p class="tip">文字を濃い色にすれば ${needDark}pt で足ります。</p>`;
        }
      } else {
        fix = '<p class="fix">文字を大きくするだけでは全員は読めません。スクリーンを大きくする、前の席に詰めてもらう、資料を配る、などの工夫が必要です。</p>';
      }
      // 直したときに起きる人数。0人なら、ほかの文字も読めないことを伝える
      let effect;
      if (group && group.gain > 0) {
        const others = group.steps.filter(s => s.id !== r.id).map(s => `「${esc(s.name)}」`);
        const after = gi > 0 ? '（上の文字を直したあと）' : '';
        effect = others.length
          ? `<p class="gain">${others.join('')}と一緒に直すと <b>+${group.gain}人</b> 起きます${after}</p>`
          : `<p class="gain">直すと <b>+${group.gain}人</b> 起きます${after}</p>`;
      } else {
        effect = '<p class="gain zero">これだけ直しても起きる人は増えません。</p>';
      }
      return `<li class="item ng${sel}" data-id="${r.id}">
        <div class="row">${tag}<span class="badge ng">${cant}人が読めない</span>${undo}${del}</div>
        <p class="why">原因：${why}</p>${fix}${effect}${cvd}</li>`;
    };
    ul.innerHTML = bad.map(card).join('') + good.map(card).join('');
  }

  $('checks').addEventListener('click', e => {
    const fixBtn = e.target.closest('[data-fix]');
    const delBtn = e.target.closest('[data-del]');
    const undoBtn = e.target.closest('[data-undo]');
    const find = id => state.regions.find(r => r.id === Number(id));
    if (fixBtn) {
      const r = find(fixBtn.dataset.fix);
      if (r) setPt(r, Number(fixBtn.dataset.pt));
    } else if (undoBtn) {
      const r = find(undoBtn.dataset.undo);
      if (r) setPt(r, basePt(r));
    } else if (delBtn) {
      const id = Number(delBtn.dataset.del);
      state.regions = state.regions.filter(r => r.id !== id);
      recompute();
    } else {
      const li = e.target.closest('li[data-id]');
      if (!li) return;
      const id = Number(li.dataset.id);
      state.selectedId = state.selectedId === id ? null : id;
      recompute();
    }
  });

  function setPt(r, pt) {
    r.scale = Math.max(4, Math.min(MAX_PT, pt)) / basePt(r);
    if (state.isSample) renderSample(false);
    recompute();
  }
  $('resetBtn').addEventListener('click', () => {
    state.regions.forEach(r => { r.scale = 1; });
    if (state.isSample) renderSample(false);
    recompute();
  });

  // 選んだ文字の説明（観客の下に出す）
  function renderFocus() {
    const note = $('focusNote');
    const k = selIndex();
    if (k < 0) { note.hidden = true; return; }
    const r = state.regions[k];
    const n = state.cant[k].filter(Boolean).length;
    note.hidden = false;
    note.innerHTML = n
      ? `「${esc(r.name)}」を読めない${n}人を表示中（それ以外は薄く表示） <button class="btn small ghost" type="button" id="unfocus">解除</button>`
      : `「${esc(r.name)}」は全員が読めます <button class="btn small ghost" type="button" id="unfocus">解除</button>`;
  }
  $('focusNote').addEventListener('click', e => {
    if (e.target.id !== 'unfocus') return;
    state.selectedId = null;
    recompute();
  });

  // ---------- スライドの読み込み ----------
  function setSource(canvas, isSample) {
    state.src = canvas;
    state.sim = {};
    state.isSample = isSample;
    $('slideEmpty').hidden = true;
    // サンプルは PowerPoint の 16:9 で描いているので、スライドの形は変えられないようにする
    $('slideSize').disabled = isSample;
  }

  function clearAll() {
    state.regions = [];
    state.selectedId = null;
    $('overflowWarn').hidden = true;
  }

  $('fileInput').addEventListener('change', e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      if (!img.naturalWidth || !img.naturalHeight) {
        $('status').textContent = 'この画像は使えません。PNG か JPEG にしてください。';
        return;
      }
      const s = Math.min(1, MAX_W / img.naturalWidth);
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * s));
      c.height = Math.max(1, Math.round(img.naturalHeight * s));
      c.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0, c.width, c.height);
      clearAll();
      setSource(c, false);
      // 縦横比から 16:9 か 4:3 かを推定（Google スライドの場合は設定で選び直す）
      const ar = c.width / c.height;
      state.slideSize = Math.abs(ar - 4 / 3) < Math.abs(ar - 16 / 9) ? '4:3' : '16:9';
      $('slideSize').value = state.slideSize;
      $('status').textContent = '文字の1行をドラッグで囲むか、「文字を自動で探す」を押してください。';
      recompute();
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      $('status').textContent = '画像を読み込めませんでした。PNG か JPEG の画像を選んでください。';
    };
    img.src = url;
  });

  // ---------- サンプルスライド ----------
  // 架空のデモ用データ。文字の大きさ（pt）が分かっているので、直すと実際に描き直される
  const SAMPLE_ITEMS = [
    { key: 'title', name: '見出し', text: 'スマホ利用時間と睡眠の関係', pt: 40, color: '#1f2937', bold: true, gap: 26 },
    { key: 'b1', name: '本文1', text: '・1日3時間以上使う人は、睡眠が平均42分短い', pt: 24, color: '#374151', gap: 10 },
    { key: 'b2', name: '本文2', text: '・特に、寝る前1時間の利用が大きく影響する', pt: 24, color: '#374151', gap: 18 },
    { chart: true, height: 200, gap: 12 },
    { key: 'cap', name: '図の説明', text: '図1 利用時間別の平均睡眠時間（n=120）', pt: 14, color: '#a8a8a8', gap: 20 },
    { key: 'warn', name: '注意書き', text: '要注意：寝る前の利用', pt: 20, color: '#e53935', bg: '#43a047', gap: 22 },
    { key: 'src', name: '出典', text: '出典：架空のデモ用データ', pt: 11, color: '#6b7280', gap: 0 },
  ];
  const FONT = '"Hiragino Sans","Hiragino Kaku Gothic ProN","Noto Sans JP","Yu Gothic",sans-serif';

  function drawSample() {
    const W = 1600, H = 900, pxPerPt = W / 960, margin = 110;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#2f5bea';
    ctx.fillRect(0, 0, W, 18);
    let y = 70;
    const boxes = {};
    SAMPLE_ITEMS.forEach(it => {
      if (it.chart) {
        // 簡単な棒グラフ（文字なし）
        const bars = [0.92, 0.85, 0.74, 0.6];
        const bw = 90, gapX = 50, x0 = margin + 20;
        ctx.strokeStyle = '#9ca3af';
        ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(x0 - 10, y); ctx.lineTo(x0 - 10, y + it.height); ctx.lineTo(x0 + bars.length * (bw + gapX), y + it.height); ctx.stroke();
        bars.forEach((v, i) => {
          ctx.fillStyle = ['#7aa2f7', '#6b8ff0', '#5a7be6', '#4766d9'][i];
          const bh = it.height * v;
          ctx.fillRect(x0 + i * (bw + gapX), y + it.height - bh, bw, bh);
        });
        y += it.height + it.gap;
        return;
      }
      const region = state.regions.find(r => r.sampleKey === it.key);
      const scale = region ? region.scale : 1;
      const fontPx = it.pt * scale * pxPerPt;
      ctx.font = `${it.bold ? '700 ' : ''}${fontPx}px ${FONT}`;
      ctx.textBaseline = 'alphabetic';
      const m = ctx.measureText(it.text);
      const asc = m.actualBoundingBoxAscent || fontPx * 0.88;
      const desc = m.actualBoundingBoxDescent || fontPx * 0.12;
      const pad = it.bg ? fontPx * 0.35 : 4;
      const baseline = y + pad + asc;
      const x0 = margin - (m.actualBoundingBoxLeft || 0);
      const x1 = margin + (m.actualBoundingBoxRight || m.width);
      if (it.bg) {
        ctx.fillStyle = it.bg;
        ctx.fillRect(x0 - pad, baseline - asc - pad, x1 - x0 + pad * 2, asc + desc + pad * 2);
      }
      ctx.fillStyle = it.color;
      ctx.fillText(it.text, margin, baseline);
      boxes[it.key] = { x: x0 - pad, y: baseline - asc - pad, w: x1 - x0 + pad * 2, h: asc + desc + pad * 2, inkH: asc + desc };
      y = baseline + desc + pad + it.gap;
    });
    return { canvas: c, boxes, bottom: y };
  }

  function renderSample(first) {
    const { canvas, boxes, bottom } = drawSample();
    setSource(canvas, true);
    if (first) {
      state.regions = SAMPLE_ITEMS.filter(it => it.key).map(it => {
        const b = boxes[it.key];
        return { id: nextId++, name: it.name, sampleKey: it.key, x: b.x, y: b.y, w: b.w, h: b.h, hPx: b.inkH, fixedPt: it.pt, scale: 1, colors: null };
      });
    } else {
      state.regions.forEach(r => {
        const b = r.sampleKey && boxes[r.sampleKey];
        if (b) Object.assign(r, { x: b.x, y: b.y, w: b.w, h: b.h, hPx: b.inkH });
      });
    }
    // 色は文字の大きさで変わらないので、最初に1回だけ調べる（はみ出した枠で測り直さないため）
    state.regions.forEach(r => { if (!r.colors) r.colors = analyzeRegion(r); });
    const over = bottom > canvas.height - 10;
    $('overflowWarn').hidden = !over;
    $('overflowWarn').textContent = over ? '文字を大きくしたので、スライドからはみ出しています。実際には、文字を減らすか2枚に分けてください。' : '';
  }

  $('sampleBtn').addEventListener('click', () => {
    clearAll();
    state.slideSize = '16:9';
    state.glyph = 'jp';
    $('slideSize').value = '16:9';
    $('glyph').value = 'jp';
    renderSample(true);
    $('status').textContent = '';
    recompute();
  });

  $('clearBtn').addEventListener('click', () => {
    clearAll();
    recompute();
  });

  // ---------- 枠の色を調べる ----------
  function analyzeRegion(r) {
    if (!state.src) return null;
    const x = Math.max(0, Math.floor(r.x)), y = Math.max(0, Math.floor(r.y));
    const w = Math.min(state.src.width - x, Math.ceil(r.w)), h = Math.min(state.src.height - y, Math.ceil(r.h));
    if (w < 2 || h < 2) return null;
    const data = state.src.getContext('2d', { willReadFrequently: true }).getImageData(x, y, w, h).data;
    return M.analyzeColors(data);
  }

  function addRegion(rect, name) {
    const r = {
      id: nextId++,
      name: name || `文字${state.regions.length + 1}`,
      x: rect.x, y: rect.y, w: rect.w, h: rect.h,
      hPx: rect.h, fixedPt: null, scale: 1, colors: null,
    };
    r.colors = analyzeRegion(r);
    state.regions.push(r);
    return r;
  }

  // ---------- スライドの描画とドラッグ ----------
  const slideCv = $('slideCanvas');
  let drag = null;

  function getSim(type) {
    if (!state.sim[type]) {
      const c = document.createElement('canvas');
      c.width = state.src.width; c.height = state.src.height;
      const ctx = c.getContext('2d');
      const img = state.src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height);
      ctx.putImageData(M.simulateImageData(img, type), 0, 0);
      state.sim[type] = c;
    }
    return state.sim[type];
  }

  const NG_COLOR = '#e4572e';   // 読めない人がいる枠（オレンジ寄りの赤）
  const OK_COLOR = '#2a9d8f';   // 全員読める枠（青緑）。赤と緑だけに頼らず、記号も付ける

  function renderSlide() {
    const ctx = slideCv.getContext('2d');
    if (!state.src) {
      if (slideCv.width !== 1600) { slideCv.width = 1600; slideCv.height = 900; }
      ctx.fillStyle = '#eceae4';
      ctx.fillRect(0, 0, 1600, 900);
      $('slideEmpty').hidden = false;
      return;
    }
    // 大きさが変わったときだけ canvas を作り直す（毎回だと重いため）
    if (slideCv.width !== state.src.width || slideCv.height !== state.src.height) {
      slideCv.width = state.src.width;
      slideCv.height = state.src.height;
    }
    const img = state.cvdPreview === 'none' ? state.src : getSim(state.cvdPreview);
    ctx.clearRect(0, 0, slideCv.width, slideCv.height);
    ctx.drawImage(img, 0, 0);
    const res = state.result;
    const lw = Math.max(2, slideCv.width / 500);
    const fs = Math.max(14, slideCv.width / 45);
    const ready = res && res.regionReaders.length === state.regions.length;
    state.regions.forEach((r, i) => {
      const ng = ready && res.regionReaders[i] < res.total;
      const color = ready ? (ng ? NG_COLOR : OK_COLOR) : '#2f5bea';
      const sel = r.id === state.selectedId;
      if (ng) {
        ctx.fillStyle = 'rgba(228,87,46,0.12)';
        ctx.fillRect(r.x, r.y, r.w, r.h);
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = sel ? lw * 2.5 : lw;
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      // 番号（直すところの番号と同じ）と記号
      const label = ready ? `${i + 1} ${ng ? '✕' : '✓'}` : `${i + 1}`;
      ctx.font = `700 ${fs}px ${FONT}`;
      const tw = ctx.measureText(label).width + 12;
      let lx, ly;
      if (r.x + r.w + tw + 8 <= slideCv.width) {
        lx = r.x + r.w + 6;
        ly = r.y + r.h / 2 - (fs + 8) / 2;
      } else {
        lx = Math.max(0, Math.min(r.x, slideCv.width - tw));
        ly = r.y - fs - 8 < 0 ? r.y + r.h + 2 : r.y - fs - 8;
      }
      ctx.fillStyle = color;
      ctx.fillRect(lx, ly, tw, fs + 8);
      ctx.fillStyle = '#fff';
      ctx.textBaseline = 'top';
      ctx.fillText(label, lx + 6, ly + 4);
    });
    if (drag && drag.moved) {
      ctx.setLineDash([lw * 3, lw * 2]);
      ctx.strokeStyle = '#2f5bea';
      ctx.lineWidth = lw;
      ctx.strokeRect(Math.min(drag.x0, drag.x1), Math.min(drag.y0, drag.y1), Math.abs(drag.x1 - drag.x0), Math.abs(drag.y1 - drag.y0));
      ctx.setLineDash([]);
    }
  }

  function toCanvasPoint(e) {
    const rect = slideCv.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) / rect.width * slideCv.width,
      y: (e.clientY - rect.top) / rect.height * slideCv.height,
    };
  }
  function hitRegion(p) {
    for (let i = state.regions.length - 1; i >= 0; i--) {
      const r = state.regions[i];
      if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return r;
    }
    return null;
  }

  // 「ドラッグで囲む」がオフのときは、スマホでスライドの上をスクロールできる
  const drawMode = $('drawMode');
  function updateDrawMode() { slideCv.classList.toggle('scroll-mode', !drawMode.checked); }
  drawMode.addEventListener('change', updateDrawMode);

  // ドラッグすると新しい枠、動かさずに押すと枠の選択
  slideCv.addEventListener('pointerdown', e => {
    if (!state.src || !drawMode.checked || state.ocrRunning) return;
    const p = toCanvasPoint(e);
    drag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y, moved: false };
    slideCv.setPointerCapture(e.pointerId);
  });
  slideCv.addEventListener('pointermove', e => {
    if (!drag) return;
    const p = toCanvasPoint(e);
    drag.x1 = Math.max(0, Math.min(slideCv.width, p.x));
    drag.y1 = Math.max(0, Math.min(slideCv.height, p.y));
    const tol = slideCv.width / 200;
    if (Math.abs(drag.x1 - drag.x0) > tol || Math.abs(drag.y1 - drag.y0) > tol) drag.moved = true;
    renderSlide();
  });
  function endDrag() {
    if (!drag) return;
    const d = drag;
    drag = null;
    const rect = {
      x: Math.min(d.x0, d.x1), y: Math.min(d.y0, d.y1),
      w: Math.abs(d.x1 - d.x0), h: Math.abs(d.y1 - d.y0),
    };
    if (d.moved && rect.w >= 4 && rect.h >= 4) {
      addRegion(rect);
      recompute();
    } else {
      const hit = hitRegion({ x: d.x0, y: d.y0 });
      state.selectedId = hit && hit.id !== state.selectedId ? hit.id : null;
      recompute();
    }
  }
  slideCv.addEventListener('pointerup', endDrag);
  slideCv.addEventListener('pointercancel', () => { drag = null; renderSlide(); });

  // ---------- 会場 ----------
  function setVenue(key) {
    state.venueKey = key;
    state.venue = Object.assign({}, M.VENUES[key]);
    state.seats = M.buildSeats(state.venue);
    state.zs = M.assignAcuityZ(state.seats.length, SEED);
    // 会場を切り替えたら、全員起きた状態から反応させる
    aud.anim = state.seats.map(() => ({ t: 0, target: 0, start: 0 }));
    document.querySelectorAll('[data-venue]').forEach(b => {
      const on = b.dataset.venue === key;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    $('screenW').value = state.venue.screen;
    $('depth').min = state.venue.front + 1;
    $('depth').value = state.venue.depth;
    updateSliderLabels();
    layoutAudience();
    recompute();
  }
  function updateSliderLabels() {
    $('screenOut').textContent = `${fmt1(state.venue.screen)}m`;
    $('depthOut').textContent = `${fmt1(state.venue.depth)}m`;
  }
  document.querySelectorAll('[data-venue]').forEach(b => b.addEventListener('click', () => setVenue(b.dataset.venue)));
  $('screenW').addEventListener('input', e => {
    state.venue.screen = Number(e.target.value);
    updateSliderLabels();
    scheduleRecompute();
  });
  $('depth').addEventListener('input', e => {
    state.venue.depth = Math.max(state.venue.front + 1, Number(e.target.value));
    state.seats = M.buildSeats(state.venue);
    updateSliderLabels();
    scheduleRecompute();
  });

  // 観客のタイプ
  const audSel = $('audience');
  Object.entries(M.AUDIENCES).forEach(([k, a]) => {
    const o = document.createElement('option');
    o.value = k; o.textContent = a.label;
    audSel.appendChild(o);
  });
  audSel.addEventListener('change', () => { state.audienceKey = audSel.value; recompute(); });

  $('useContrast').addEventListener('change', e => { state.useContrast = e.target.checked; recompute(); });
  $('cvdPreview').addEventListener('change', e => { state.cvdPreview = e.target.value; renderSlide(); });
  $('slideSize').addEventListener('change', e => { state.slideSize = e.target.value; recompute(); });
  $('glyph').addEventListener('change', e => { state.glyph = e.target.value; recompute(); });

  // ---------- 観客のアニメーション ----------
  const aud = { cv: $('audCanvas'), ctx: null, s: 20, ox: 0, oy: 0, cssW: 0, cssH: 0, anim: [], last: 0 };
  aud.ctx = aud.cv.getContext('2d');
  const LABEL_W = 40, TOP = 40;

  function layoutAudience() {
    if (!state.venue) return;
    const cssW = aud.cv.parentElement.clientWidth || 600;
    const { rows, cols } = state.venue;
    const s = Math.max(6, Math.min(46, (cssW - LABEL_W - 10) / cols));
    const cssH = Math.round(TOP + rows * s + 14);
    const dpr = window.devicePixelRatio || 1;
    aud.cv.style.height = `${cssH}px`;
    aud.cv.width = Math.round(cssW * dpr);
    aud.cv.height = Math.round(cssH * dpr);
    aud.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    aud.s = s;
    aud.cssW = cssW;
    aud.cssH = cssH;
    aud.ox = LABEL_W + (cssW - LABEL_W - 10 - s * cols) / 2;
    aud.oy = TOP;
  }
  window.addEventListener('resize', () => layoutAudience());

  function updateAnimTargets(res) {
    const now = performance.now();
    const rows = state.venue.rows;
    res.persons.forEach((p, i) => {
      const a = aud.anim[i] || (aud.anim[i] = { t: 0, target: 0, start: 0 });
      const tgt = p.awake ? 0 : 1;
      if (a.target !== tgt) {
        a.target = tgt;
        // 寝るときは後ろの列から順に、起きるときは一斉に
        a.start = now + (tgt === 1 ? (rows - 1 - p.row) * (rows > 10 ? 28 : 80) + Math.random() * 120 : Math.random() * 160);
      }
    });
  }

  const lerp = (a, b, t) => a + (b - a) * t;
  const mix = (c1, c2, t) => `rgb(${Math.round(lerp(c1[0], c2[0], t))},${Math.round(lerp(c1[1], c2[1], t))},${Math.round(lerp(c1[2], c2[2], t))})`;

  function drawAudience(now) {
    const dt = Math.min(0.1, (now - (aud.last || now)) / 1000);
    aud.last = now;
    const ctx = aud.ctx;
    ctx.clearRect(0, 0, aud.cssW, aud.cssH);
    if (state.venue && state.result) {
      const { rows, cols, pitchX } = state.venue;
      const s = aud.s;
      // スクリーン（部屋の幅に対する比率で描く）
      const seatW = s * cols;
      const roomW = cols * pitchX;
      const scrPx = Math.max(30, Math.min(seatW, state.venue.screen / roomW * seatW));
      const sx = aud.ox + (seatW - scrPx) / 2;
      ctx.fillStyle = '#1d2233';
      ctx.fillRect(sx, 8, scrPx, 8);
      ctx.fillStyle = '#5d6472';
      ctx.font = `12px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText('スクリーン', aud.ox + seatW / 2, 20);
      // 列の距離ラベル（前と後ろと、その間をいくつか）
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const every = Math.max(1, Math.ceil(30 / s));
      state.seats.forEach(seat => {
        if (seat.col !== 0) return;
        if (seat.row % every !== 0 && seat.row !== rows - 1) return;
        ctx.fillText(`${Math.round(seat.z)}m`, LABEL_W - 6, aud.oy + seat.row * s + s / 2);
      });
      ctx.textAlign = 'left';
      // 文字を選んでいるときは、その文字を読めない人だけを濃く描く
      const k = selIndex();
      const focus = k >= 0 ? state.cant[k] : null;
      const r = s * 0.3;
      const instant = reduceMotion.matches;
      state.result.persons.forEach((p, i) => {
        const a = aud.anim[i];
        if (!a) return;
        if (instant) a.t = a.target;
        else if (now >= a.start && a.t !== a.target) {
          const step = dt * 4;
          a.t = a.target > a.t ? Math.min(a.target, a.t + step) : Math.max(a.target, a.t - step);
        }
        const cx = aud.ox + p.col * s + s / 2;
        const cy = aud.oy + p.row * s + s * 0.42;
        ctx.globalAlpha = focus && !focus[i] ? 0.15 : 1;
        drawPerson(ctx, cx, cy, r, a.t, i, instant ? 0 : now, focus && focus[i]);
        ctx.globalAlpha = 1;
      });
    }
    requestAnimationFrame(drawAudience);
  }

  function drawPerson(ctx, cx, cy, r, t, idx, now, mark) {
    // 選んだ文字を読めない人は、輪で囲んで目立たせる
    if (mark && r >= 2) {
      ctx.strokeStyle = NG_COLOR;
      ctx.lineWidth = Math.max(1.5, r * 0.25);
      ctx.beginPath();
      ctx.arc(cx, cy + r * 0.4, r * 1.6, 0, Math.PI * 2);
      ctx.stroke();
    }
    // 体（肩）
    ctx.fillStyle = mix([92, 124, 250], [150, 156, 166], t);
    ctx.beginPath();
    ctx.ellipse(cx, cy + r * 1.55, r * 1.15, r * 0.75, 0, Math.PI, Math.PI * 2);
    ctx.fill();
    // 頭（寝ると少し傾く）
    const hx = cx + t * r * 0.25;
    const hy = cy + t * r * 0.3;
    ctx.fillStyle = mix([242, 181, 68], [184, 189, 196], t);
    ctx.beginPath();
    ctx.arc(hx, hy, r, 0, Math.PI * 2);
    ctx.fill();
    if (r >= 3.5) {
      ctx.strokeStyle = ctx.fillStyle = '#2b2f3a';
      ctx.lineWidth = Math.max(1, r * 0.16);
      if (t < 0.5) {
        ctx.beginPath(); ctx.arc(hx - r * 0.35, hy - r * 0.05, r * 0.13, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(hx + r * 0.35, hy - r * 0.05, r * 0.13, 0, Math.PI * 2); ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(hx - r * 0.55, hy); ctx.lineTo(hx - r * 0.15, hy);
        ctx.moveTo(hx + r * 0.15, hy); ctx.lineTo(hx + r * 0.55, hy);
        ctx.stroke();
      }
    }
    // 寝ている人の一部に「z」を浮かべる
    if (t > 0.9 && r >= 4 && idx % 3 === 0) {
      const ph = (now / 1400 + (idx % 7) / 7) % 1;
      const base = ctx.globalAlpha;
      ctx.globalAlpha = base * (1 - ph);
      ctx.fillStyle = '#5b6cff';
      ctx.font = `700 ${Math.max(9, r * 1.1)}px ${FONT}`;
      ctx.textBaseline = 'bottom';
      ctx.fillText('z', hx + r * 0.8, hy - r * 0.6 - ph * r * 1.4);
      ctx.globalAlpha = base;
    }
  }

  // ツールチップ：その人が読めない文字を出す（マウスは合わせるだけ、タッチはタップで出して少したつと消える）
  let tipTimer = null;
  function showTip(e) {
    const tip = $('tooltip');
    if (!state.result || !state.venue) return;
    const rect = aud.cv.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const col = Math.floor((x - aud.ox) / aud.s), row = Math.floor((y - aud.oy) / aud.s);
    const { rows, cols } = state.venue;
    if (col < 0 || row < 0 || col >= cols || row >= rows) { tip.hidden = true; return; }
    const idx = row * cols + col;
    const p = state.result.persons[idx];
    if (!p) { tip.hidden = true; return; }
    const names = state.regions.filter((r, k) => state.cant[k] && state.cant[k][idx]).map(r => `「${esc(r.name)}」`);
    let body;
    if (!state.regions.length) body = '文字の枠がまだありません';
    else if (!names.length) body = 'すべて読める → 起きている';
    else body = `読めない：${names.slice(0, 3).join('')}${names.length > 3 ? ` ほか${names.length - 3}つ` : ''} → 寝ている`;
    tip.innerHTML = `前から${row + 1}列目（${Math.round(p.d)}m）<br>${body}`;
    tip.style.left = `${Math.max(100, Math.min(rect.width - 100, x))}px`;
    tip.style.top = `${y}px`;
    tip.hidden = false;
    clearTimeout(tipTimer);
    if (e.pointerType === 'touch') tipTimer = setTimeout(() => { tip.hidden = true; }, 2500);
  }
  aud.cv.addEventListener('pointermove', e => { if (e.pointerType !== 'touch') showTip(e); });
  aud.cv.addEventListener('pointerdown', showTip);
  aud.cv.addEventListener('pointerleave', e => { if (e.pointerType !== 'touch') $('tooltip').hidden = true; });

  // ---------- 文字の自動検出（OCR） ----------
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.crossOrigin = 'anonymous';
      s.onload = resolve;
      s.onerror = () => reject(new Error('読み込み失敗'));
      document.head.appendChild(s);
    });
  }
  const imageButtons = ['ocrBtn', 'sampleBtn', 'clearBtn'];
  function setOcrRunning(on) {
    state.ocrRunning = on;
    imageButtons.forEach(id => { $(id).disabled = on; });
    $('fileInput').disabled = on;
  }
  $('ocrBtn').addEventListener('click', async () => {
    if (!state.src || state.ocrRunning) { if (!state.src) $('status').textContent = '先に画像を選んでください。'; return; }
    const src = state.src;   // 途中で画像が変わっていないか、あとで確かめる
    const status = $('status');
    setOcrRunning(true);
    let worker = null;
    try {
      if (!window.Tesseract) {
        status.textContent = '文字を探すプログラムを読み込んでいます…（画像は送信しません）';
        await loadScript(OCR_URL);
      }
      worker = await window.Tesseract.createWorker('jpn+eng', 1, {
        logger: m => { if (m.status) status.textContent = `文字を探しています… ${Math.round((m.progress || 0) * 100)}%`; },
      });
      const { data } = await worker.recognize(src);
      if (state.src !== src) { status.textContent = '画像が変わったので、結果は使いませんでした。'; return; }
      let lines = data.lines || [];
      if (!lines.length && data.blocks) lines = data.blocks.flatMap(b => b.paragraphs.flatMap(p => p.lines));
      const good = lines.filter(l => {
        const text = (l.text || '').replace(/\s+/g, '');
        const b = l.bbox;
        return text && b && b.y1 - b.y0 >= 6 && (l.confidence == null || l.confidence >= 40);
      });
      good.slice(0, MAX_OCR_LINES).forEach(l => {
        const b = l.bbox;
        addRegion({ x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 }, l.text.replace(/\s+/g, '').slice(0, 14));
      });
      status.textContent = good.length
        ? `${Math.min(good.length, MAX_OCR_LINES)}行見つけました。ずれている枠は消して、手で囲み直してください。`
        : '文字を見つけられませんでした。手で囲んでください。';
      recompute();
    } catch (err) {
      status.textContent = '文字を自動で探せませんでした（インターネット接続が必要です）。手で囲んでください。';
    } finally {
      if (worker) worker.terminate();
      setOcrRunning(false);
    }
  });

  // 動作確認用：URL に ?debug を付けたときだけ、開発者ツールから状態を見られるようにする
  if (new URLSearchParams(location.search).has('debug')) window.ZenApp = { state };

  // ---------- はじめに ----------
  updateDrawMode();
  setVenue('hall');
  renderSample(true);
  recompute();
  requestAnimationFrame(drawAudience);
})();
