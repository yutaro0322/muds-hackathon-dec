// check-model.js — 判定ロジックの簡単な確認（node check-model.js で実行）
const M = require('./model.js');
const assert = (cond, msg) => { if (!cond) { console.error('NG:', msg); process.exitCode = 1; } else console.log('OK:', msg); };

// 24pt の漢字を幅3mのスクリーンに映すと高さ約6.75cm
const h = M.ptToHeightM(24, 3, 960, 0.9);
assert(Math.abs(h - 0.0675) < 1e-9, `24pt・幅3m → 高さ ${h.toFixed(4)}m`);
// 視力1.0・基準15分角で読める最大距離 ≒ 15.5m
const dMax = h / 2 / Math.tan(15 / M.ARCMIN_PER_RAD / 2);
assert(Math.abs(dMax - 15.47) < 0.05, `読める最大距離 ${dMax.toFixed(2)}m`);
// 正規分布の関数
assert(Math.abs(M.normCdf(1.96) - 0.975) < 1e-3, 'normCdf(1.96)≒0.975');
assert(Math.abs(M.normInv(0.975) - 1.96) < 1e-3, 'normInv(0.975)≒1.96');
// 厳しめの分布：視力1.0未満が約7割
const naked = M.AUDIENCES.naked;
const below1 = 1 - M.probReadable(1.0, naked);
assert(Math.abs(below1 - 0.70) < 0.02, `厳しめ：視力1.0未満 ${(below1 * 100).toFixed(1)}%`);
// 分位点の割り当てで分布どおりになるか
const zs = M.assignAcuityZ(1000, 1);
const share = zs.filter(z => M.acuityFromZ(z, naked) < 1).length / 1000;
assert(Math.abs(share - below1) < 0.01, `1000人中の視力1.0未満 ${share}`);
// コントラスト
assert(Math.abs(M.contrastRatio([0, 0, 0], [255, 255, 255]) - 21) < 0.01, '黒と白のコントラスト比21');
// 判定と期待値が近いか（大ホール・24pt・学生）
const v = M.VENUES.hall;
const seats = M.buildSeats(v);
const conv = { ptToH: pt => M.ptToHeightM(pt, v.screen, 960, 0.9), hToPt: hh => M.heightMToPt(hh, v.screen, 960, 0.9) };
const regions = [{ id: 1, name: 'a', pt: 12, hM: conv.ptToH(12), cf: 1 }, { id: 2, name: 'b', pt: 24, hM: conv.ptToH(24), cf: 1 }];
const res = M.evaluate({ seats, zs, audience: M.AUDIENCES.student, regions, base: 15 });
console.log('起きている', res.awake, '期待値', res.expected.toFixed(1));
assert(Math.abs(res.awake - res.expected) < 40, '表示と期待値が近い');
const ptAll = M.requiredPt(res.persons, 1, 1, 15, conv.hToPt);
console.log('全員に必要', ptAll.toFixed(1), 'pt');
const steps = M.planFixes(res.persons, regions, 15, conv);
console.log(steps);
assert(steps.length && steps[steps.length - 1].awakeAfter === 1000, '提案どおりに直すと全員起きる');
// 補正：基準18で作った架空データなら18付近に戻る
const ms = [];
for (let d = 4; d <= 24; d += 2) ms.push({ hM: 0.05, d, V: 1, cf: 1, readable: M.visualAngleArcmin(0.05, d) >= 18 });
const cal = M.calibrate(ms, 15);
console.log(cal);
assert(cal.after === 1 && cal.base >= 16 && cal.base <= 21, '補正で一致率100%');
