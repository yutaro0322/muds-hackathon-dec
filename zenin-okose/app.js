// app.js — 画面の操作（スライド・会場・観客・提案・ゲーム・補正）
(() => {
  'use strict';
  const M = window.ZenModel;
  const $ = id => document.getElementById(id);

  const MAX_W = 1600;          // 読み込んだ画像はこの横幅まで縮める（処理を軽くするため）
  const SEED = 20261216;       // 観客の並びを決める乱数の種
  const MAX_PT = 300;          // 入力できる文字サイズの上限
  const MAX_OCR_LINES = 20;    // OCR で作る範囲の上限（多すぎると重くなるため）
  const OCR_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  const state = {
    src: null,            // スライド画像（canvas）
    sim: {},              // 色覚シミュレーション画像のキャッシュ
    isSample: false,
    slideSize: '16:9',
    glyph: 'jp',
    regions: [],          // 文字の範囲
    selectedId: null,
    venueKey: 'hall',
    venue: null,
    audienceKey: 'student',
    base: M.DEFAULT_BASE,
    baseFromDemo: false,  // 架空のデモ用データで補正したか
    useContrast: true,
    heatmap: true,
    cvdPreview: 'none',
    fixes: 0,
    before: null,
    measurements: [],
    seats: [],
    zs: [],
    result: null,
    mRegions: [],
    ocrRunning: false,
  };
  let nextId = 1;

  // ---------- 換算のヘルパー ----------
  const slideWPt = () => M.SLIDE_WIDTH_PT[state.slideSize];
  const glyphRatio = () => M.GLYPH_RATIO[state.glyph];
  function conv(screenW) {
    const w = screenW == null ? state.venue.screen : screenW;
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
  const fmtPt = v => (v >= 100 ? Math.round(v) : Math.round(v * 10) / 10);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function modelRegions() {
    const c = conv();
    return state.regions.map(r => ({ id: r.id, name: r.name, pt: effPt(r), hM: c.ptToH(effPt(r)), cf: cfOf(r) }));
  }

  // ---------- 判定してすべて描き直す ----------
  function recompute() {
    if (!state.venue) return;
    const regions = modelRegions();
    const res = M.evaluate({ seats: state.seats, zs: state.zs, audience: M.AUDIENCES[state.audienceKey], regions, base: state.base });
    state.result = res;
    state.mRegions = regions;
    updateAnimTargets(res);
    renderScore(res);
    renderRegionTable(res);
    renderCvdWarnings();
    renderMinPt(res);
    renderSuggestions(res);
    renderGame(res);
    renderMeasurements();
    renderSlide();
  }
  // スライダー操作中は、1フレームに1回だけ計算する
  let rafPending = false;
  function scheduleRecompute() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; recompute(); });
  }

  // ---------- スコアと読み上げ ----------
  let announceTimer = null;
  function renderScore(res) {
    $('awakeNum').textContent = res.awake;
    $('totalNum').textContent = res.total;
    if (!state.regions.length) {
      $('expectedText').textContent = '文字の範囲を指定すると判定が始まります';
    } else {
      const pct = Math.round(res.expected / res.total * 100);
      $('expectedText').textContent = `確率から計算した期待値：約${Math.round(res.expected)}人（${pct}%）／基準 ${fmt1(state.base)}分角`;
    }
    // スクリーンリーダーへの読み上げは、操作が止まってから1回だけ
    clearTimeout(announceTimer);
    announceTimer = setTimeout(() => {
      $('announce').textContent = `${res.total}人中${res.awake}人が起きています`;
    }, 900);
  }

  // ---------- ゲームのリセット ----------
  function resetGame() {
    state.fixes = 0;
    state.before = null;
    $('beforeInfo').textContent = '';
  }
  // 会場や観客などの条件を変えたら、チャレンジの回数と Before を無効にする（条件を変えてクリアできないように）
  function conditionChanged(what) {
    if (state.fixes === 0 && !state.before) return;
    resetGame();
    $('beforeInfo').textContent = `${what}を変えたので、チャレンジの修正回数と Before をリセットしました。`;
  }

  // ---------- スライドの読み込み ----------
  function setSource(canvas, isSample) {
    state.src = canvas;
    state.sim = {};
    state.isSample = isSample;
    $('slideEmpty').hidden = true;
    // サンプルは 960pt 幅で描いているので、スライドの形は変えられないようにする
    $('slideSize').disabled = isSample;
  }

  // 画像を変える・範囲を全部消すときの共通処理
  function clearAll() {
    state.regions = [];
    state.selectedId = null;
    state.measurements = [];
    // 架空のデモ用データで補正した基準は、データと一緒に元に戻す
    if (state.baseFromDemo) {
      state.base = M.DEFAULT_BASE;
      state.baseFromDemo = false;
      $('calibResult').textContent = '架空のデモ用データを消したので、基準を15分角に戻しました。';
    }
    resetGame();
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
        $('ocrStatus').textContent = 'この画像は大きさが分からないため使えません。PNG か JPEG にしてください。';
        return;
      }
      const s = Math.min(1, MAX_W / img.naturalWidth);
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * s));
      c.height = Math.max(1, Math.round(img.naturalHeight * s));
      c.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0, c.width, c.height);
      clearAll();
      setSource(c, false);
      // 縦横比から 16:9 か 4:3 かを推定（Google スライドの場合は手で選び直す）
      const ar = c.width / c.height;
      state.slideSize = Math.abs(ar - 4 / 3) < Math.abs(ar - 16 / 9) ? '4:3' : '16:9';
      $('slideSize').value = state.slideSize;
      $('ocrStatus').textContent = '文字の1行をドラッグで囲むか、「文字を自動検出（OCR）」を押してください。';
      recompute();
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      $('ocrStatus').textContent = '画像を読み込めませんでした。PNG か JPEG の画像を選んでください。';
    };
    img.src = url;
  });

  // ---------- サンプルスライド ----------
  // 架空のデモ用データ。文字の大きさ（pt）が分かっているので、修正すると実際に描き直される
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
    // 色は文字の大きさで変わらないので、最初に1回だけ調べる（はみ出した範囲で測り直さないため）
    state.regions.forEach(r => { if (!r.colors) r.colors = analyzeRegion(r); });
    const over = bottom > canvas.height - 10;
    $('overflowWarn').hidden = !over;
    $('overflowWarn').textContent = over ? '文字を大きくした結果、スライドの下からはみ出しています。実際のスライドでは、文字を減らすか2枚に分ける必要があります。' : '';
  }

  $('sampleBtn').addEventListener('click', () => {
    clearAll();
    state.slideSize = '16:9';
    state.glyph = 'jp';
    $('slideSize').value = '16:9';
    $('glyph').value = 'jp';
    renderSample(true);
    $('ocrStatus').textContent = 'サンプルを読み込みました。会場を「大ホール」にすると、後ろから寝ていきます。';
    recompute();
  });

  $('clearBtn').addEventListener('click', () => {
    clearAll();
    recompute();
  });

  // ---------- 範囲の色を調べる ----------
  function analyzeRegion(r) {
    if (!state.src) return null;
    const x = Math.max(0, Math.floor(r.x)), y = Math.max(0, Math.floor(r.y));
    const w = Math.min(state.src.width - x, Math.ceil(r.w)), h = Math.min(state.src.height - y, Math.ceil(r.h));
    if (w < 2 || h < 2) return null;
    const data = state.src.getContext('2d', { willReadFrequently: true }).getImageData(x, y, w, h).data;
    return M.analyzeColors(data);
  }

  function addRegion(rect, name, autoName) {
    const r = {
      id: nextId++,
      name: name || `文字${state.regions.length + 1}`,
      autoName: !!autoName,  // OCR が付けた名前（保存画像には出さない）
      x: rect.x, y: rect.y, w: rect.w, h: rect.h,
      hPx: rect.h, fixedPt: null, scale: 1, colors: null,
    };
    r.colors = analyzeRegion(r);
    state.regions.push(r);
    state.selectedId = r.id;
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

  // 読める割合 → 色（オレンジ → 黄 → 青緑。赤と緑だけに頼らない配色）
  function heatColor(f, a) {
    const stops = [[228, 87, 46], [243, 193, 58], [42, 157, 143]];
    const t = Math.max(0, Math.min(1, f)) * 2;
    const i = Math.min(1, Math.floor(t));
    const u = t - i;
    const c = stops[i].map((v, k) => Math.round(v + (stops[i + 1][k] - v) * u));
    return `rgba(${c[0]},${c[1]},${c[2]},${a})`;
  }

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
    const fs = Math.max(13, slideCv.width / 85);
    state.regions.forEach((r, i) => {
      const frac = res && res.total && res.regionReaders.length === state.regions.length ? res.regionReaders[i] / res.total : null;
      if (state.heatmap && frac != null) {
        ctx.fillStyle = heatColor(frac, 0.3);
        ctx.fillRect(r.x, r.y, r.w, r.h);
      }
      const sel = r.id === state.selectedId;
      ctx.strokeStyle = sel ? '#2f5bea' : (frac != null ? heatColor(frac, 1) : '#2f5bea');
      ctx.lineWidth = sel ? lw * 2 : lw;
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      // ラベル（画像を描き直さない範囲は「仮想」の修正）
      let label = `${i + 1}`;
      if (frac != null) label += ` ${Math.round(frac * 100)}%`;
      if (!r.sampleKey && r.scale !== 1) label += ` ${fmtPt(basePt(r))}→${fmtPt(effPt(r))}pt（仮想）`;
      ctx.font = `700 ${fs}px ${FONT}`;
      const tw = ctx.measureText(label).width + 10;
      // ラベルは文字に重ならないよう、入るなら範囲の右側に置く
      let lx, ly;
      if (r.x + r.w + tw + 8 <= slideCv.width) {
        lx = r.x + r.w + 6;
        ly = r.y + r.h / 2 - (fs + 6) / 2;
      } else {
        lx = Math.max(0, Math.min(r.x, slideCv.width - tw));
        ly = r.y - fs - 6 < 0 ? r.y + r.h + 2 : r.y - fs - 6;
      }
      ctx.fillStyle = sel ? '#2f5bea' : 'rgba(29,34,51,0.85)';
      ctx.fillRect(lx, ly, tw, fs + 6);
      ctx.fillStyle = '#fff';
      ctx.textBaseline = 'top';
      ctx.fillText(label, lx + 5, ly + 3);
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

  // ドラッグすると新しい範囲、動かさずに押すと範囲の選択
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
      if (state.isSample) $('ocrStatus').textContent = 'サンプルの上に追加した範囲は、文字を大きくしても枠は動きません（大きさは仮想で計算します）。';
      conditionChanged('文字の範囲');
      recompute();
    } else {
      const hit = hitRegion({ x: d.x0, y: d.y0 });
      if (hit) state.selectedId = hit.id;
      renderSlide();
      renderRegionTable(state.result);
    }
  }
  slideCv.addEventListener('pointerup', endDrag);
  slideCv.addEventListener('pointercancel', () => { drag = null; renderSlide(); });

  // ---------- 文字の範囲の表 ----------
  function renderRegionTable(res) {
    const tbody = $('regionTable').querySelector('tbody');
    const focused = document.activeElement;
    const ids = state.regions.map(r => r.id).join(',');
    if (tbody.dataset.ids !== ids) {
      tbody.innerHTML = '';
      state.regions.forEach((r, i) => {
        const tr = document.createElement('tr');
        tr.dataset.id = r.id;
        tr.innerHTML = `
          <td>${i + 1}</td>
          <td><input type="text" class="name" maxlength="30" aria-label="範囲${i + 1}の名前"></td>
          <td class="base"></td>
          <td><input type="number" class="pt" min="4" max="${MAX_PT}" step="1" aria-label="範囲${i + 1}の修正後のpt"></td>
          <td class="contrast"></td>
          <td class="readers"></td>
          <td><button class="btn small ghost del" type="button" aria-label="範囲${i + 1}を消す">消す</button></td>`;
        tbody.appendChild(tr);
      });
      tbody.dataset.ids = ids;
      if (!state.regions.length) {
        tbody.innerHTML = '<tr><td colspan="7" class="small">まだ文字の範囲がありません</td></tr>';
      }
    }
    state.regions.forEach((r, i) => {
      const tr = tbody.querySelector(`tr[data-id="${r.id}"]`);
      if (!tr) return;
      tr.classList.toggle('selected', r.id === state.selectedId);
      const name = tr.querySelector('.name');
      if (name !== focused) name.value = r.name;
      tr.querySelector('.base').textContent = `${fmtPt(basePt(r))}pt`;
      const pt = tr.querySelector('.pt');
      if (pt !== focused) pt.value = fmtPt(effPt(r));
      const c = r.colors;
      let ch = '—';
      if (c) {
        const cls = c.ratio >= 4.5 ? 'ok' : c.ratio >= 3 ? 'mid' : 'ng';
        const word = c.ratio >= 4.5 ? '十分' : c.ratio >= 3 ? 'やや低い' : '低い';
        ch = `<span class="pill ${cls}">${c.ratio.toFixed(1)}:1 ${word}</span>`;
      }
      tr.querySelector('.contrast').innerHTML = ch;
      if (res && res.total) {
        const n = res.regionReaders[i];
        const f = n / res.total;
        tr.querySelector('.readers').innerHTML = `<span class="bar"><i style="width:${f * 100}%;background:${heatColor(f, 1)}"></i></span>${n}人（${Math.round(f * 100)}%）`;
      }
    });
  }

  $('regionTable').addEventListener('change', e => {
    const tr = e.target.closest('tr');
    if (!tr) return;
    const r = state.regions.find(x => x.id === Number(tr.dataset.id));
    if (!r) return;
    if (e.target.classList.contains('name')) {
      const v = e.target.value.trim();
      if (v) { r.name = v; r.autoName = false; }
      recompute();
    } else if (e.target.classList.contains('pt')) {
      const v = Number(e.target.value);
      if (!isFinite(v) || v <= 0) { e.target.value = fmtPt(effPt(r)); return; }
      applyFixes([[r, v]]);
    }
  });
  $('regionTable').addEventListener('click', e => {
    const tr = e.target.closest('tr');
    if (!tr || !tr.dataset.id) return;
    const id = Number(tr.dataset.id);
    if (e.target.classList.contains('del')) {
      state.regions = state.regions.filter(r => r.id !== id);
      state.measurements = state.measurements.filter(m => m.regionId !== id);
      if (state.selectedId === id) state.selectedId = null;
      conditionChanged('文字の範囲');
      recompute();
    } else if (e.target.tagName !== 'INPUT') {
      state.selectedId = id;
      renderSlide();
      renderRegionTable(state.result);
    }
  });

  // 文字サイズの修正。まとめて何か所直しても、ゲームでは1回と数える
  function applyFixes(list) {
    const changes = list
      .map(([r, pt]) => [r, Math.max(4, Math.min(MAX_PT, pt))])
      .filter(([r, pt]) => Math.abs(pt - effPt(r)) >= 0.05);
    if (!changes.length) { recompute(); return; }
    if (!state.before) recordBefore(true);
    changes.forEach(([r, pt]) => { r.scale = pt / basePt(r); });
    state.fixes++;
    if (state.isSample) renderSample(false);
    recompute();
  }

  // ---------- 色覚の警告 ----------
  function renderCvdWarnings() {
    const box = $('cvdWarnings');
    const items = [];
    state.regions.forEach((r, i) => {
      M.cvdWarnings(r.colors).forEach(w => {
        items.push(`<li>${i + 1}「${esc(r.name)}」：${w.label}の色覚では、文字と背景の色の差が小さくなります（色差 ${Math.round(w.from)} → ${Math.round(w.to)}）</li>`);
      });
    });
    box.innerHTML = items.length
      ? `<div class="warn"><b>色の見え方の注意</b>（近似による参考情報）<ul>${items.join('')}</ul>色だけで区別せず、明るさの差や太さ・記号も使うと見やすくなります。「色の見え方」で近似した見た目を確認できます。</div>`
      : '';
  }

  // ---------- 必要な文字の大きさ ----------
  function renderMinPt(res) {
    const box = $('minPt');
    const c = conv();
    const all = M.needPtAll(res.persons, 1, state.base, c);
    const p95 = M.requiredPt(res.persons, 1, 0.95, state.base, c.hToPt);
    const n24 = M.countReaders(res.persons, c.ptToH(24), 1, state.base);
    let html = `
      <div class="row"><span>全員が読める</span><b>${all}pt 以上</b></div>
      <div class="row"><span>95%の人が読める</span><b>${Math.ceil(p95)}pt 以上</b></div>
      <div class="row"><span>よく言われる「24pt以上」なら</span><b>${n24}人</b></div>`;
    if (state.regions.length) {
      // いちばん読みにくい文字
      let worst = null;
      state.mRegions.forEach((r, i) => { if (!worst || r.cf / r.hM > worst.cf / worst.hM) worst = Object.assign({ i }, r); });
      const dMax = c.ptToH(worst.pt) / 2 / Math.tan(state.base * worst.cf / M.ARCMIN_PER_RAD / 2);
      html += `<p class="note">いちばん読みにくいのは ${worst.i + 1}「${esc(worst.name)}」（${fmtPt(worst.pt)}pt）。視力1.0の人が読めるのは約${fmt1(dMax)}mまでです。</p>`;
    }
    if (all > MAX_PT) html += '<p class="note">全員が読める大きさは現実的ではありません。スクリーンを大きくする、前の席に詰めてもらう、資料を配るなど、文字以外の工夫も検討してください。</p>';
    html += `<p class="note">コントラストが十分な文字の場合です。スクリーン横幅 ${fmt1(state.venue.screen)}m、スライド幅 ${slideWPt()}pt、観客「${esc(M.AUDIENCES[state.audienceKey].label)}」で計算しています。</p>`;
    box.innerHTML = html;
  }

  // ---------- 直す順番の提案 ----------
  let lastPlan = [];
  function renderSuggestions(res) {
    const ol = $('suggestions');
    const bulk = $('bulkFix');
    lastPlan = [];
    bulk.hidden = true;
    if (!state.regions.length) {
      ol.innerHTML = '<li class="small">文字の範囲を指定すると提案が出ます。</li>';
      return;
    }
    if (res.awake === res.total) {
      ol.innerHTML = '<li><b>全員起きています！</b> これ以上直す必要はありません。</li>';
      return;
    }
    const steps = M.planFixes(res.persons, state.mRegions, state.base, conv());
    lastPlan = steps;
    ol.innerHTML = steps.map((s, i) => {
      const tooBig = s.toPt > MAX_PT;
      let action = '';
      if (i === 0) {
        action = tooBig
          ? '<span class="small">（大きすぎて現実的ではありません。スクリーンや会場の工夫を検討してください）</span>'
          : `<button class="btn small" type="button" data-fix="${s.id}" data-pt="${s.toPt}">この修正をする</button>`;
      }
      return `<li>「${esc(s.name)}」を ${fmtPt(s.fromPt)}pt → <b>${s.toPt}pt</b> に：
        <span class="gain">+${s.gain}人</span>（直すと${s.awakeAfter}人が起きる）
        ${s.gain === 0 ? '<span class="small">（次の修正とセットで効果が出ます）</span>' : ''}
        ${action}</li>`;
    }).join('');
    if (steps.length > 1) {
      ol.insertAdjacentHTML('beforeend', '<li class="small" style="list-style:none">2番目以降は、それより前の修正をした後の人数です。</li>');
      // 本文の文字サイズを一括で変えるような「まとめて直す」も1回の修正として使える
      const ok = steps.every(s => s.toPt <= MAX_PT);
      bulk.hidden = !ok;
      bulk.textContent = `提案をすべてまとめて直す（${steps.length}か所・1回と数える）`;
    }
  }
  $('suggestions').addEventListener('click', e => {
    const b = e.target.closest('[data-fix]');
    if (!b) return;
    const r = state.regions.find(x => x.id === Number(b.dataset.fix));
    if (r) applyFixes([[r, Number(b.dataset.pt)]]);
  });
  $('bulkFix').addEventListener('click', () => {
    const list = lastPlan.map(s => [state.regions.find(r => r.id === s.id), s.toPt]).filter(([r]) => r);
    if (list.length) applyFixes(list);
  });

  // ---------- ゲーム ----------
  function renderGame(res) {
    $('fixCount').textContent = state.fixes;
    const msg = $('gameMsg');
    msg.className = 'game-msg';
    if (!state.regions.length) { msg.textContent = 'スライドと文字の範囲を用意するとスタート'; return; }
    if (res.awake === res.total) {
      if (state.fixes === 0) msg.textContent = '最初から全員起きています。会場を大きくしてみましょう';
      else if (state.fixes <= 3) { msg.textContent = `クリア！ ${state.fixes}回の修正で全員起きました`; msg.classList.add('clear'); }
      else { msg.textContent = `全員起きました（${state.fixes}回）。3回以内ならクリア`; }
    } else if (state.fixes > 3) {
      msg.textContent = `3回を超えました。あと${res.total - res.awake}人。「文字サイズを元に戻す」でやり直せます`;
      msg.classList.add('over');
    } else {
      msg.textContent = `あと${res.total - res.awake}人`;
    }
  }

  $('resetBtn').addEventListener('click', () => {
    state.regions.forEach(r => { r.scale = 1; });
    resetGame();
    if (state.isSample) renderSample(false);
    recompute();
  });

  // 保存画像に出す名前（OCR が付けた名前はスライドの文字そのものなので出さない）
  const reportName = (r, i) => (r.autoName ? `範囲${i + 1}` : r.name);

  function snapshot() {
    const res = state.result;
    return {
      venue: `${state.venue.label}（${res.total}人）`,
      audience: M.AUDIENCES[state.audienceKey].label,
      awake: res.awake,
      total: res.total,
      rows: state.venue.rows,
      cols: state.venue.cols,
      mask: res.persons.map(p => p.awake),
      regions: state.regions.map((r, i) => ({ id: r.id, name: reportName(r, i), pt: effPt(r) })),
      screen: state.venue.screen,
      depth: state.venue.depth,
      base: state.base,
      baseFromDemo: state.baseFromDemo,
    };
  }
  function recordBefore(auto) {
    if (!state.result) return;
    state.before = snapshot();
    $('beforeInfo').textContent = `Before を記録しました：${state.before.venue}で${state.before.awake}人が起きている${auto ? '（最初の修正の直前に自動で記録）' : ''}`;
  }
  $('beforeBtn').addEventListener('click', () => {
    if (!state.regions.length) { $('beforeInfo').textContent = '先に文字の範囲を指定してください。'; return; }
    recordBefore(false);
  });

  // Before/After の画像を作って保存する
  $('reportBtn').addEventListener('click', () => {
    if (!state.regions.length || !state.result) { $('beforeInfo').textContent = '先に文字の範囲を指定してください。'; return; }
    const before = state.before || snapshot();
    const after = snapshot();
    const W = 1200, H = 720;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#f6f5f1'; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#1d2233'; ctx.fillRect(0, 0, W, 80);
    ctx.fillStyle = '#fff'; ctx.font = `700 34px ${FONT}`; ctx.textBaseline = 'middle';
    ctx.fillText('全員起こせ！ Before / After', 32, 40);
    const panel = (snap, x, title) => {
      ctx.fillStyle = '#fff'; ctx.fillRect(x, 100, 552, 440);
      ctx.fillStyle = '#5d6472'; ctx.font = `700 22px ${FONT}`; ctx.textBaseline = 'top';
      ctx.fillText(title, x + 20, 116);
      ctx.fillStyle = '#1f2430'; ctx.font = `800 48px ${FONT}`;
      ctx.fillText(`${snap.awake} / ${snap.total}人`, x + 20, 148);
      ctx.fillStyle = '#5d6472'; ctx.font = `16px ${FONT}`;
      ctx.fillText(`${snap.venue}・スクリーン幅${fmt1(snap.screen)}m・奥行き${fmt1(snap.depth)}m`, x + 20, 206);
      // 座席の地図
      const areaW = 512, areaH = 290;
      const s = Math.min(areaW / snap.cols, areaH / snap.rows, 40);
      const ox = x + 20 + (areaW - s * snap.cols) / 2, oy = 236;
      snap.mask.forEach((aw, i) => {
        const r = Math.floor(i / snap.cols), col = i % snap.cols;
        ctx.fillStyle = aw ? '#f2b544' : '#c2c6cc';
        ctx.beginPath(); ctx.arc(ox + col * s + s / 2, oy + r * s + s / 2, s * 0.36, 0, Math.PI * 2); ctx.fill();
      });
    };
    panel(before, 32, 'Before');
    panel(after, 616, 'After');
    // 変更した文字
    ctx.fillStyle = '#1f2430'; ctx.font = `700 20px ${FONT}`; ctx.textBaseline = 'top';
    ctx.fillText('直したところ', 32, 560);
    ctx.font = `17px ${FONT}`;
    const changes = after.regions.map(a => {
      const b = before.regions.find(x => x.id === a.id);
      return b && Math.abs(b.pt - a.pt) >= 0.05 ? `「${a.name}」${fmtPt(b.pt)}pt → ${fmtPt(a.pt)}pt` : null;
    }).filter(Boolean);
    const text = changes.length ? changes.join('　') : '文字サイズの変更なし';
    wrapText(ctx, text, 32, 592, W - 64, 26, 3);
    ctx.fillStyle = '#5d6472'; ctx.font = `14px ${FONT}`;
    const demo = after.baseFromDemo ? '・架空のデモ用データで補正' : '';
    ctx.fillText(`判定は仮定に基づく推定です（基準 ${fmt1(after.base)}分角${demo}、観客「${after.audience}」の視力分布は仮定）。`, 32, 680);
    const a = document.createElement('a');
    a.href = c.toDataURL('image/png');
    a.download = 'zenin-okose-before-after.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
    $('beforeInfo').textContent = 'Before/After の画像を保存しました。';
  });

  function wrapText(ctx, text, x, y, maxW, lh, maxLines) {
    let line = '';
    let lines = 0;
    for (const ch of text) {
      if (ctx.measureText(line + ch).width > maxW) {
        ctx.fillText(line, x, y + lines * lh);
        line = ch;
        if (++lines >= maxLines) return;
      } else {
        line += ch;
      }
    }
    if (line) ctx.fillText(line, x, y + lines * lh);
  }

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
    $('mScreen').value = state.venue.screen;
    updateSliderLabels();
    layoutAudience();
    recompute();
  }
  function updateSliderLabels() {
    $('screenOut').textContent = `${fmt1(state.venue.screen)}m`;
    $('depthOut').textContent = `${fmt1(state.venue.depth)}m（最前列 ${fmt1(state.venue.front)}m）`;
  }
  document.querySelectorAll('[data-venue]').forEach(b => b.addEventListener('click', () => {
    conditionChanged('会場');
    setVenue(b.dataset.venue);
  }));
  $('screenW').addEventListener('input', e => {
    state.venue.screen = Number(e.target.value);
    updateSliderLabels();
    conditionChanged('スクリーンの横幅');
    scheduleRecompute();
  });
  $('depth').addEventListener('input', e => {
    state.venue.depth = Math.max(state.venue.front + 1, Number(e.target.value));
    state.seats = M.buildSeats(state.venue);
    updateSliderLabels();
    conditionChanged('会場の奥行き');
    scheduleRecompute();
  });

  // 観客のタイプ
  const audSel = $('audience');
  Object.entries(M.AUDIENCES).forEach(([k, a]) => {
    const o = document.createElement('option');
    o.value = k; o.textContent = a.label;
    audSel.appendChild(o);
  });
  audSel.addEventListener('change', () => { state.audienceKey = audSel.value; conditionChanged('観客のタイプ'); recompute(); });
  // 仕組みの表
  $('audParams').querySelector('tbody').innerHTML = Object.values(M.AUDIENCES).map(a =>
    `<tr><td>${esc(a.label)}</td><td>${a.median.toFixed(1)}</td><td>${a.sigma}</td><td>${Math.round((1 - M.probReadable(1, a)) * 100)}%</td></tr>`).join('');

  $('useContrast').addEventListener('change', e => { state.useContrast = e.target.checked; conditionChanged('コントラストの設定'); recompute(); });
  $('heatmap').addEventListener('change', e => { state.heatmap = e.target.checked; renderSlide(); });
  $('cvdPreview').addEventListener('change', e => { state.cvdPreview = e.target.value; renderSlide(); });
  $('slideSize').addEventListener('change', e => { state.slideSize = e.target.value; conditionChanged('スライドの形'); recompute(); });
  $('glyph').addEventListener('change', e => { state.glyph = e.target.value; conditionChanged('文字の種類'); recompute(); });

  // ---------- 観客のアニメーション ----------
  const aud = { cv: $('audCanvas'), ctx: null, s: 20, ox: 0, oy: 0, cssW: 0, cssH: 0, anim: [], last: 0 };
  aud.ctx = aud.cv.getContext('2d');
  const LABEL_W = 46, TOP = 50;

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
      ctx.fillRect(sx, 10, scrPx, 8);
      ctx.fillStyle = '#5d6472';
      ctx.font = `12px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(`スクリーン（幅${fmt1(state.venue.screen)}m）`, aud.ox + seatW / 2, 24);
      // 列の距離ラベル
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const every = Math.max(1, Math.ceil(16 / s));
      state.seats.forEach(seat => {
        if (seat.col !== 0) return;
        if (seat.row % every !== 0 && seat.row !== rows - 1) return;
        ctx.fillText(`${fmt1(seat.z)}m`, LABEL_W - 6, aud.oy + seat.row * s + s / 2);
      });
      ctx.textAlign = 'left';
      // 観客（動きを減らす設定のときは、すぐに切り替える）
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
        drawPerson(ctx, cx, cy, r, a.t, i, instant ? 0 : now);
      });
    }
    requestAnimationFrame(drawAudience);
  }

  function drawPerson(ctx, cx, cy, r, t, idx, now) {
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
      ctx.globalAlpha = 1 - ph;
      ctx.fillStyle = '#5b6cff';
      ctx.font = `700 ${Math.max(9, r * 1.1)}px ${FONT}`;
      ctx.textBaseline = 'bottom';
      ctx.fillText('z', hx + r * 0.8, hy - r * 0.6 - ph * r * 1.4);
      ctx.globalAlpha = 1;
    }
  }

  // ツールチップ（マウスは合わせるだけ、タッチはタップで表示して少したつと消える）
  let tipTimer = null;
  function showTip(e) {
    const tip = $('tooltip');
    if (!state.result || !state.venue) return;
    const rect = aud.cv.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const col = Math.floor((x - aud.ox) / aud.s), row = Math.floor((y - aud.oy) / aud.s);
    const { rows, cols } = state.venue;
    if (col < 0 || row < 0 || col >= cols || row >= rows) { tip.hidden = true; return; }
    const p = state.result.persons[row * cols + col];
    if (!p) { tip.hidden = true; return; }
    const pSeat = state.regions.length ? M.probReadable(p.reqV, M.AUDIENCES[state.audienceKey]) : 1;
    tip.innerHTML = `前から${row + 1}列目・距離${fmt1(p.d)}m<br>この人の視力 ${p.V.toFixed(2)}（必要な視力 ${state.regions.length ? p.reqV.toFixed(2) : '—'}）<br>この席で読める確率 ${Math.round(pSeat * 100)}%`;
    tip.style.left = `${Math.max(90, Math.min(rect.width - 90, x))}px`;
    tip.style.top = `${y}px`;
    tip.hidden = false;
    clearTimeout(tipTimer);
    if (e.pointerType === 'touch') tipTimer = setTimeout(() => { tip.hidden = true; }, 2500);
  }
  aud.cv.addEventListener('pointermove', e => { if (e.pointerType !== 'touch') showTip(e); });
  aud.cv.addEventListener('pointerdown', showTip);
  aud.cv.addEventListener('pointerleave', e => { if (e.pointerType !== 'touch') $('tooltip').hidden = true; });

  // ---------- 実測キャリブレーション ----------
  function renderMeasurements() {
    const sel = $('mRegion');
    // 選択欄は範囲が変わったときだけ作り直す（開いているドロップダウンが閉じないように）
    const key = state.regions.map(r => `${r.id}:${r.name}:${fmtPt(basePt(r))}`).join('|');
    if (sel.dataset.key !== key) {
      const prev = sel.value;
      sel.innerHTML = state.regions.map((r, i) => `<option value="${r.id}">${i + 1} ${esc(r.name)}（${fmtPt(basePt(r))}pt）</option>`).join('') || '<option value="">（文字の範囲がありません）</option>';
      if (state.regions.some(r => String(r.id) === prev)) sel.value = prev;
      sel.dataset.key = key;
    }
    $('baseNow').textContent = fmt1(state.base);
    const tbody = $('mTable').querySelector('tbody');
    if (!state.measurements.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="small">まだ実測データがありません</td></tr>';
      return;
    }
    tbody.innerHTML = state.measurements.map((m, i) => {
      const x = measurementInput(m);
      let judge;
      if (!x) {
        judge = '<span class="pill">対象の範囲なし（補正に使わない）</span>';
      } else {
        const pred = x.V * M.visualAngleArcmin(x.hM, x.d) >= state.base * x.cf;
        const match = pred === m.readable;
        judge = `<span class="pill ${match ? 'ok' : 'ng'}">${pred ? '読める' : '読めない'}${match ? '（一致）' : '（ずれ）'}</span>`;
      }
      return `<tr><td>${esc(m.regionName)}</td><td>${fmt1(m.d)}m</td><td>${m.V.toFixed(1)}</td><td>${fmt1(m.screen)}m</td>
        <td>${m.readable ? '読めた' : '読めなかった'}</td><td>${judge}</td>
        <td><button class="btn small ghost" type="button" data-mdel="${i}" aria-label="${i + 1}件目の実測データを消す">消す</button></td></tr>`;
    }).join('');
  }
  // 測ったときの条件で文字の高さ（m）を出す。直す前の元の大きさを使う
  function measurementInput(m) {
    const r = state.regions.find(x => x.id === m.regionId);
    if (!r) return null;
    return { hM: conv(m.screen).ptToH(basePt(r)), d: m.d, V: m.V, cf: cfOf(r), readable: m.readable };
  }

  $('mAdd').addEventListener('click', () => {
    const r = state.regions.find(x => x.id === Number($('mRegion').value));
    if (!r) { $('calibResult').textContent = '先に文字の範囲を指定してください。'; return; }
    const d = Number($('mDist').value), V = Number($('mAcuity').value), screen = Number($('mScreen').value);
    if (!(d > 0) || !(V > 0) || !(screen > 0)) { $('calibResult').textContent = '距離・視力・スクリーン幅は0より大きい数を入れてください。'; return; }
    state.measurements.push({ regionId: r.id, regionName: r.name, d, V, screen, readable: $('mResult').value === '1', demo: false });
    $('calibResult').textContent = '';
    renderMeasurements();
  });
  $('mTable').addEventListener('click', e => {
    const b = e.target.closest('[data-mdel]');
    if (!b) return;
    state.measurements.splice(Number(b.dataset.mdel), 1);
    renderMeasurements();
  });
  $('calibBtn').addEventListener('click', () => {
    const used = state.measurements.filter(m => measurementInput(m));
    if (used.length < 3) { $('calibResult').textContent = '実測データを3件以上入れてください。'; return; }
    const cal = M.calibrate(used.map(measurementInput), state.base);
    const old = state.base;
    state.base = cal.base;
    state.baseFromDemo = used.some(m => m.demo);
    $('calibResult').textContent = `一致率 ${Math.round(cal.before * 100)}% → ${Math.round(cal.after * 100)}%（${cal.n}件）。基準を ${fmt1(old)}分角 → ${fmt1(cal.base)}分角 に変えました。${state.baseFromDemo ? '（架空のデモ用データを含みます）' : ''}`;
    conditionChanged('判定の基準');
    recompute();
  });
  $('calibReset').addEventListener('click', () => {
    state.base = M.DEFAULT_BASE;
    state.baseFromDemo = false;
    $('calibResult').textContent = '基準を15分角に戻しました。';
    conditionChanged('判定の基準');
    recompute();
  });
  // 架空のデモ用データ（基準18分角の人たちが測った、という想定で作る）
  $('calibDemo').addEventListener('click', () => {
    if (!state.regions.length) { $('calibResult').textContent = '先に「サンプルで試す」などで文字の範囲を用意してください。'; return; }
    if (state.measurements.some(m => m.demo)) { $('calibResult').textContent = '架空のデモ用データはもう入っています。'; return; }
    const screen = 3;
    const targets = state.regions.slice(0, 3);
    const people = [1.0, 1.2, 0.8];
    targets.forEach((r, k) => {
      const hM = conv(screen).ptToH(basePt(r));
      [4, 8, 12, 16, 20].forEach((d, j) => {
        const V = people[(k + j) % people.length];
        const readable = V * M.visualAngleArcmin(hM, d) >= 18 * cfOf(r);
        state.measurements.push({ regionId: r.id, regionName: `${r.name}（架空）`, d, V, screen, readable, demo: true });
      });
    });
    $('calibResult').textContent = '架空のデモ用データを入れました（実際の測定値ではありません）。「基準を補正する」を押してください。';
    renderMeasurements();
  });

  // ---------- OCR（文字の自動検出） ----------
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
    if (!state.src || state.ocrRunning) { if (!state.src) $('ocrStatus').textContent = '先に画像を選んでください。'; return; }
    const src = state.src;   // 途中で画像が変わっていないか、あとで確かめる
    const status = $('ocrStatus');
    setOcrRunning(true);
    let worker = null;
    try {
      if (!window.Tesseract) {
        status.textContent = 'OCR のプログラムと言語データを外部から読み込んでいます…（画像は送信しません）';
        await loadScript(OCR_URL);
      }
      worker = await window.Tesseract.createWorker('jpn+eng', 1, {
        logger: m => { if (m.status) status.textContent = `OCR：${m.status} ${Math.round((m.progress || 0) * 100)}%`; },
      });
      const { data } = await worker.recognize(src);
      if (state.src !== src) { status.textContent = '画像が変わったので、OCR の結果は使いませんでした。'; return; }
      let lines = data.lines || [];
      if (!lines.length && data.blocks) lines = data.blocks.flatMap(b => b.paragraphs.flatMap(p => p.lines));
      const good = lines.filter(l => {
        const text = (l.text || '').replace(/\s+/g, '');
        const b = l.bbox;
        return text && b && b.y1 - b.y0 >= 6 && (l.confidence == null || l.confidence >= 40);
      });
      good.slice(0, MAX_OCR_LINES).forEach(l => {
        const b = l.bbox;
        addRegion({ x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 }, l.text.replace(/\s+/g, '').slice(0, 14), true);
      });
      const more = good.length > MAX_OCR_LINES ? `（多いので最初の${MAX_OCR_LINES}行だけ）` : '';
      status.textContent = good.length
        ? `${Math.min(good.length, MAX_OCR_LINES)}行の文字を見つけました${more}。範囲がずれている行は消して、手で囲み直してください。`
        : '文字を見つけられませんでした。手で囲んでください。';
      if (good.length) conditionChanged('文字の範囲');
      recompute();
    } catch (err) {
      status.textContent = 'OCR を使えませんでした（インターネット接続が必要です）。文字は手で囲んで使えます。';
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
  $('ocrStatus').textContent = 'サンプルのスライドを表示しています。自分のスライドは「画像を選ぶ」から入れてください。';
  recompute();
  requestAnimationFrame(drawAudience);
})();
