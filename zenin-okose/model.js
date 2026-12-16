// model.js — 判定ロジック（画面に依存しない計算だけをまとめたファイル）
// ブラウザでは window.ZenModel、Node.js では require('./model.js') で使える
(function (root) {
  'use strict';

  // 1ラジアン = 約3437.75分角（企画書の式の「3438」）
  const ARCMIN_PER_RAD = (180 * 60) / Math.PI;

  // 「読める」と判定する視角の基準（視力1.0の人の場合）
  // 視力1.0 = 1分角の切れ目が見える（視力の定義）
  // 視力表の文字全体は切れ目の約5倍 = 5分角、読みやすさの余裕を3倍とって15分角（3倍は仮定）
  const DEFAULT_BASE = 15;

  // スライドの横幅（pt）。PowerPoint の標準サイズ
  const SLIDE_WIDTH_PT = { '16:9': 960, '16:9g': 720, '4:3': 720 }; // 16:9g は Google スライドの 16:9

  // 文字の見た目の高さ ÷ フォントサイズ（フォントによって変わる推測値）
  const GLYPH_RATIO = { jp: 0.9, en: 0.7 };

  // 観客の視力の分布（log10(視力) が正規分布に従うと仮定。数値はすべて仮定）
  // naked だけは「高校生の裸眼視力1.0未満が7割近く」（文部科学省 学校保健統計調査 令和5年度）に合わせた
  const AUDIENCES = {
    student: { label: '学生中心（眼鏡・コンタクト込み）', median: 1.2, sigma: 0.12 },
    general: { label: '一般（幅広い年齢）', median: 1.0, sigma: 0.15 },
    senior: { label: '高齢者が多い地域イベント', median: 0.7, sigma: 0.18 },
    naked: { label: '厳しめ（裸眼の人が多い想定）', median: 0.7, sigma: 0.3 },
  };

  // 会場のプリセット（front: 最前列までの距離m、depth: 最後列までの距離m、screen: スクリーン横幅m、pitchX: 座席の横の間隔m）
  const VENUES = {
    seminar: { label: 'ゼミ室', people: 20, rows: 4, cols: 5, front: 2, depth: 7, screen: 2, pitchX: 0.9 },
    lecture: { label: '講義室', people: 100, rows: 10, cols: 10, front: 3, depth: 15, screen: 3, pitchX: 0.7 },
    hall: { label: '大ホール', people: 1000, rows: 25, cols: 40, front: 5, depth: 35, screen: 6, pitchX: 0.55 },
  };

  // ---------- 単位の換算 ----------

  // 文字の高さ h(m) を距離 d(m) から見たときの視角（分角）
  function visualAngleArcmin(h, d) {
    return 2 * Math.atan(h / (2 * d)) * ARCMIN_PER_RAD;
  }

  // 視角（分角）になる文字の高さ（m）
  function heightForAngle(arcmin, d) {
    return 2 * d * Math.tan(arcmin / ARCMIN_PER_RAD / 2);
  }

  // フォントpt → 画面上の文字の高さ（m）
  function ptToHeightM(pt, screenW, slideWidthPt, glyphRatio) {
    return (pt * glyphRatio / slideWidthPt) * screenW;
  }

  // 画面上の文字の高さ（m）→ フォントpt
  function heightMToPt(h, screenW, slideWidthPt, glyphRatio) {
    return (h / screenW) * slideWidthPt / glyphRatio;
  }

  // 画像上の文字の高さ（px）→ フォントpt（推定）
  function pxToPt(hPx, imgW, slideWidthPt, glyphRatio) {
    return (hPx / imgW) * slideWidthPt / glyphRatio;
  }

  // ---------- 統計の道具 ----------

  // 誤差関数（Abramowitz & Stegun 7.1.26 の近似式）
  function erf(x) {
    const s = x < 0 ? -1 : 1;
    const ax = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * ax);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
    return s * y;
  }

  // 標準正規分布の累積分布関数
  function normCdf(z) {
    return 0.5 * (1 + erf(z / Math.SQRT2));
  }

  // 標準正規分布の逆関数（Acklam の近似式）
  function normInv(p) {
    const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
    const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
    const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
    const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
    const plow = 0.02425;
    if (p <= 0) return -Infinity;
    if (p >= 1) return Infinity;
    if (p < plow) {
      const q = Math.sqrt(-2 * Math.log(p));
      return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
    }
    if (p > 1 - plow) {
      const q = Math.sqrt(-2 * Math.log(1 - p));
      return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
    }
    const q = p - 0.5;
    const r = q * q;
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }

  // シード（種）を固定できる乱数。毎回同じ並びになるので結果がぶれない
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ---------- 会場と観客 ----------

  // 座席の位置と、スクリーン中央からの距離を計算する
  function buildSeats(venue) {
    const seats = [];
    const { rows, cols, front, depth, pitchX } = venue;
    for (let r = 0; r < rows; r++) {
      const z = rows > 1 ? front + (depth - front) * r / (rows - 1) : front;
      for (let c = 0; c < cols; c++) {
        const x = (c - (cols - 1) / 2) * pitchX;
        seats.push({ row: r, col: c, x, z, d: Math.hypot(x, z) });
      }
    }
    return seats;
  }

  // 観客 n 人に「分布の中での位置（z値）」を割り当てる
  // 分位点 (i+0.5)/n を使うので、n 人全体がちょうど分布どおりになる。並び順だけ乱数で混ぜる
  function assignAcuityZ(n, seed) {
    const zs = [];
    for (let i = 0; i < n; i++) zs.push(normInv((i + 0.5) / n));
    const rand = mulberry32(seed);
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [zs[i], zs[j]] = [zs[j], zs[i]];
    }
    return zs;
  }

  // z値と観客タイプから小数視力を出す
  function acuityFromZ(z, aud) {
    return Math.pow(10, Math.log10(aud.median) + aud.sigma * z);
  }

  // 必要な視力 reqV 以上の人の割合（= 読める確率）
  function probReadable(reqV, aud) {
    if (reqV <= 0) return 1;
    return 1 - normCdf((Math.log10(reqV) - Math.log10(aud.median)) / aud.sigma);
  }

  // コントラストが低い文字ほど基準を厳しくする係数（式は仮定）
  // コントラスト比7以上（WCAG の AAA 相当）なら1倍、4.5で約1.17倍、3で約1.35倍
  function contrastFactor(ratio) {
    if (!ratio || ratio >= 7) return 1;
    return Math.pow(7 / Math.max(ratio, 1.01), 0.35);
  }

  // 文字（高さ hM、係数 cf）を距離 d で読むのに必要な視力
  function requiredAcuity(hM, cf, d, base) {
    return base * cf / visualAngleArcmin(hM, d);
  }

  // 全員を判定する。regions: [{id, hM, cf}]
  // 起きている = すべての文字を読める人
  function evaluate({ seats, zs, audience, regions, base }) {
    const persons = [];
    let awake = 0;
    let expected = 0;
    const regionReaders = regions.map(() => 0);
    const regionExpected = regions.map(() => 0);
    seats.forEach((s, i) => {
      const V = acuityFromZ(zs[i], audience);
      let reqV = 0;
      let ok = true;
      regions.forEach((rg, k) => {
        const req = requiredAcuity(rg.hM, rg.cf, s.d, base);
        if (V >= req) regionReaders[k]++;
        else ok = false;
        regionExpected[k] += probReadable(req, audience);
        if (req > reqV) reqV = req;
      });
      const p = Object.assign({}, s, { V, reqV, awake: ok });
      persons.push(p);
      if (ok) awake++;
      // 1人の視力は1つなので「全部読める確率」=「一番むずかしい文字を読める確率」
      expected += regions.length ? probReadable(reqV, audience) : 1;
    });
    return { persons, awake, expected, regionReaders, regionExpected, total: persons.length };
  }

  // 観客の frac（0〜1）の割合が読めるのに必要なフォントpt
  function requiredPt(persons, cf, frac, base, hToPt) {
    if (!persons.length) return 0;
    const hs = persons.map(p => heightForAngle(base * cf / p.V, p.d)).sort((a, b) => a - b);
    const idx = Math.min(hs.length - 1, Math.max(0, Math.ceil(frac * hs.length) - 1));
    return hToPt(hs[idx]);
  }

  // 全員が同じ大きさ pt の文字を読めるか数える（「24pt以上」の目安と比べる用）
  function countReaders(persons, hM, cf, base) {
    return persons.filter(p => p.V >= requiredAcuity(hM, cf, p.d, base)).length;
  }

  // 文字（係数 cf）を全員が読めるのに必要なpt（整数に切り上げ、誤差で読めない人がいないか確かめる）
  function needPtAll(persons, cf, base, conv) {
    let pt = Math.ceil(requiredPt(persons, cf, 1, base, conv.hToPt) - 1e-9);
    for (let n = 0; n < 5; n++) {
      const h = conv.ptToH(pt);
      if (persons.every(p => p.V >= requiredAcuity(h, cf, p.d, base))) break;
      pt++;
    }
    return pt;
  }

  // 直す順番の提案（貪欲法：起きる人が一番増える修正から順に選ぶ）
  // regions: [{id, name, pt, hM, cf}], conv: {ptToH, hToPt}
  // 「読めない文字が1つだけの人」を数えれば、その文字を直したときに起きる人数が分かる（計算を軽くするため）
  function planFixes(persons, regions, base, conv) {
    const N = persons.length, R = regions.length;
    const ok = regions.map(r => persons.map(p => p.V >= requiredAcuity(r.hM, r.cf, p.d, base)));
    const fails = new Int32Array(N);
    ok.forEach(row => row.forEach((v, i) => { if (!v) fails[i]++; }));
    let awake = 0;
    for (let i = 0; i < N; i++) if (fails[i] === 0) awake++;
    const needCache = new Map();
    const needOf = r => {
      if (!needCache.has(r.cf)) needCache.set(r.cf, needPtAll(persons, r.cf, base, conv));
      return needCache.get(r.cf);
    };
    const fixed = new Array(R).fill(false);
    const steps = [];
    for (let iter = 0; iter < R; iter++) {
      let best = null;
      for (let k = 0; k < R; k++) {
        if (fixed[k]) continue;
        let failers = 0, gain = 0;
        for (let i = 0; i < N; i++) {
          if (!ok[k][i]) { failers++; if (fails[i] === 1) gain++; }
        }
        if (!failers) continue;
        // 増える人数が同じなら、読めない人が多い文字を先に
        if (!best || gain > best.gain || (gain === best.gain && failers > best.failers)) best = { k, gain, failers };
      }
      if (!best) break;
      const r = regions[best.k];
      for (let i = 0; i < N; i++) if (!ok[best.k][i]) { ok[best.k][i] = true; fails[i]--; }
      awake += best.gain;
      fixed[best.k] = true;
      steps.push({ id: r.id, name: r.name, fromPt: r.pt, toPt: needOf(r), gain: best.gain, awakeAfter: awake });
    }
    return steps;
  }

  // 実測データで基準（分角）を補正する
  // measurements: [{hM, d, V, cf, readable}]
  function calibrate(measurements, currentBase) {
    const n = measurements.length;
    if (!n) return null;
    const agree = base => measurements.filter(m => (m.V * visualAngleArcmin(m.hM, m.d) >= base * m.cf) === m.readable).length / n;
    const candidates = [];
    for (let b = 5; b <= 40 + 1e-9; b += 0.5) candidates.push({ base: Math.round(b * 10) / 10, acc: agree(b) });
    const bestAcc = Math.max(...candidates.map(c => c.acc));
    const bestBases = candidates.filter(c => Math.abs(c.acc - bestAcc) < 1e-9).map(c => c.base);
    // 一致率が同じ基準が複数あるときは、その真ん中（中央値）を選ぶ
    const base = bestBases[Math.floor(bestBases.length / 2)];
    return { before: agree(currentBase), after: bestAcc, base, n };
  }

  // ---------- 色の計算 ----------

  const LIN = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  function srgbToLin(v) { return LIN[Math.max(0, Math.min(255, Math.round(v)))]; }
  function linToSrgb(v) {
    const c = Math.max(0, Math.min(1, v));
    return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
  }

  // 相対輝度（WCAG 2 の定義）
  function relLum(rgb) {
    return 0.2126 * srgbToLin(rgb[0]) + 0.7152 * srgbToLin(rgb[1]) + 0.0722 * srgbToLin(rgb[2]);
  }

  // コントラスト比（1〜21）
  function contrastRatio(a, b) {
    const la = relLum(a), lb = relLum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }

  // 色覚の見え方を近似する行列（Machado, Oliveira & Fernandes 2009、強度1.0）
  const CVD = {
    protan: [0.152286, 1.052583, -0.204868, 0.114503, 0.786281, 0.099216, -0.003882, -0.048116, 1.051998],
    deutan: [0.367322, 0.860646, -0.227968, 0.280085, 0.672501, 0.047413, -0.01182, 0.04294, 0.968881],
    tritan: [1.255528, -0.076749, -0.178779, -0.078411, 0.930809, 0.147602, 0.004733, 0.691367, 0.3039],
  };
  const CVD_LABEL = { protan: '1型（P型）', deutan: '2型（D型）', tritan: '3型（T型）' };

  function simulateColor(rgb, type) {
    const m = CVD[type];
    const r = srgbToLin(rgb[0]), g = srgbToLin(rgb[1]), b = srgbToLin(rgb[2]);
    return [
      linToSrgb(m[0] * r + m[1] * g + m[2] * b),
      linToSrgb(m[3] * r + m[4] * g + m[5] * b),
      linToSrgb(m[6] * r + m[7] * g + m[8] * b),
    ];
  }

  // 画像全体を色覚シミュレーションする（ImageData を書き換える）
  function simulateImageData(img, type) {
    const m = CVD[type];
    const enc = new Uint8ClampedArray(4096);
    for (let i = 0; i < 4096; i++) enc[i] = linToSrgb(i / 4095);
    const d = img.data;
    const idx = v => Math.max(0, Math.min(4095, Math.round(v * 4095)));
    for (let i = 0; i < d.length; i += 4) {
      const r = LIN[d[i]], g = LIN[d[i + 1]], b = LIN[d[i + 2]];
      d[i] = enc[idx(m[0] * r + m[1] * g + m[2] * b)];
      d[i + 1] = enc[idx(m[3] * r + m[4] * g + m[5] * b)];
      d[i + 2] = enc[idx(m[6] * r + m[7] * g + m[8] * b)];
    }
    return img;
  }

  // CIE L*a*b*（人の感覚に近い色の空間）に変換
  function rgbToLab(rgb) {
    const r = srgbToLin(rgb[0]), g = srgbToLin(rgb[1]), b = srgbToLin(rgb[2]);
    const X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
    const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
    const f = t => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    const fx = f(X), fy = f(Y), fz = f(Z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }

  // 色の差（CIE76 ΔE）
  function deltaE(a, b) {
    const p = rgbToLab(a), q = rgbToLab(b);
    return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  }

  // 範囲内の画素を「文字の色」と「背景の色」の2つに分ける（k-means法、k=2）
  // 面積が大きいほうを背景とみなす
  function analyzeColors(data) {
    const step = Math.max(1, Math.floor(data.length / 4 / 6000));
    const px = [];
    for (let i = 0; i < data.length; i += 4 * step) px.push([data[i], data[i + 1], data[i + 2]]);
    if (px.length < 2) return null;
    // 初期値：いちばん多い色（背景の候補）と、背景から十分離れた色の中で次に多い色（文字の候補）
    // 明るさで選ぶと赤と緑のように明るさが近い組み合わせで、最も遠い1画素で選ぶと縁のにじみで失敗するため
    const hist = new Map();
    px.forEach(p => {
      const key = (p[0] >> 4) * 256 + (p[1] >> 4) * 16 + (p[2] >> 4);
      const h = hist.get(key) || { n: 0, s: [0, 0, 0] };
      h.n++; h.s[0] += p[0]; h.s[1] += p[1]; h.s[2] += p[2];
      hist.set(key, h);
    });
    let mode = null;
    hist.forEach(h => { if (!mode || h.n > mode.n) mode = h; });
    const c0 = mode.s.map(v => v / mode.n);
    const dist2 = (p, q) => (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;
    let second = null;
    hist.forEach(h => {
      const c = h.s.map(v => v / h.n);
      if (dist2(c, c0) > 60 * 60 && (!second || h.n > second.n)) second = { n: h.n, c };
    });
    let c1;
    if (second) {
      c1 = second.c;
    } else {
      // 背景から十分離れた色がない（ほぼ1色）ときは、最も遠い画素を使う
      let farD = -1;
      px.forEach(p => { const d = dist2(p, c0); if (d > farD) { farD = d; c1 = p.slice(); } });
    }
    let cents = [c0, c1];
    let counts = [0, 0];
    for (let it = 0; it < 10; it++) {
      const sum = [[0, 0, 0], [0, 0, 0]];
      counts = [0, 0];
      px.forEach(p => {
        const d0 = (p[0] - cents[0][0]) ** 2 + (p[1] - cents[0][1]) ** 2 + (p[2] - cents[0][2]) ** 2;
        const d1 = (p[0] - cents[1][0]) ** 2 + (p[1] - cents[1][1]) ** 2 + (p[2] - cents[1][2]) ** 2;
        const k = d0 <= d1 ? 0 : 1;
        counts[k]++;
        sum[k][0] += p[0]; sum[k][1] += p[1]; sum[k][2] += p[2];
      });
      cents = cents.map((c, k) => (counts[k] ? sum[k].map(v => v / counts[k]) : c));
    }
    const bgK = counts[0] >= counts[1] ? 0 : 1;
    const bg = cents[bgK].map(Math.round);
    // 文字の色は、文字側に分けた画素のうち背景から遠い25%の平均にする
    // （小さい文字は縁のにじんだ画素が多く、平均すると実際より薄く見積もるため）
    const fgPx = px.filter(p => dist2(p, cents[1 - bgK]) <= dist2(p, cents[bgK]))
      .map(p => ({ p, d: dist2(p, bg) })).sort((a, b) => b.d - a.d);
    const top = fgPx.slice(0, Math.max(1, Math.ceil(fgPx.length * 0.25)));
    const fg = top.length && fgPx.length
      ? [0, 1, 2].map(c => Math.round(top.reduce((s, x) => s + x.p[c], 0) / top.length))
      : cents[1 - bgK].map(Math.round);
    const result = { fg, bg, ratio: contrastRatio(fg, bg), dE: deltaE(fg, bg), cvd: {} };
    Object.keys(CVD).forEach(t => {
      const f2 = simulateColor(fg, t), b2 = simulateColor(bg, t);
      result.cvd[t] = { ratio: contrastRatio(f2, b2), dE: deltaE(f2, b2) };
    });
    return result;
  }

  // 色覚の違いで見分けにくくなる文字か（色の差が大きいのに、シミュレーション後は大きく縮む）
  // 基準：もとの色差が30以上で、近似後の色差が30未満かつもとの35%未満（しきい値は仮定）
  function cvdWarnings(colors) {
    if (!colors) return [];
    return Object.keys(CVD)
      .filter(t => colors.dE >= 30 && colors.cvd[t].dE < Math.min(30, colors.dE * 0.35))
      .map(t => ({ type: t, label: CVD_LABEL[t], from: colors.dE, to: colors.cvd[t].dE }));
  }

  const api = {
    ARCMIN_PER_RAD, DEFAULT_BASE, SLIDE_WIDTH_PT, GLYPH_RATIO, AUDIENCES, VENUES, CVD_LABEL,
    visualAngleArcmin, heightForAngle, ptToHeightM, heightMToPt, pxToPt,
    erf, normCdf, normInv, mulberry32,
    buildSeats, assignAcuityZ, acuityFromZ, probReadable, contrastFactor, requiredAcuity,
    evaluate, requiredPt, countReaders, needPtAll, planFixes, calibrate,
    relLum, contrastRatio, simulateColor, simulateImageData, rgbToLab, deltaE, analyzeColors, cvdWarnings,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ZenModel = api;
})(typeof window !== 'undefined' ? window : globalThis);
