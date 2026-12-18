<?php
// シフトの自動割り当てと、人手不足の計算

// 期間内の「日付 × シフト枠」の一覧を作る
function schedule_tasks($slots, $from, $to)
{
    $tasks = array();
    $end = strtotime($to);
    for ($ts = strtotime($from); $ts <= $end; $ts = strtotime('+1 day', $ts)) {
        $date = date('Y-m-d', $ts);
        $w = (int)date('w', $ts);
        foreach ($slots as $s) {
            if (in_array($w, $s['weekdays'], true)) {
                $tasks[] = array('date' => $date, 'slot' => $s);
            }
        }
    }
    return $tasks;
}

// 希望がシフト枠の時間をすべてカバーしているか
function avail_covers($av, $slot)
{
    if (!$av) {
        return false;
    }
    if ($av['kind'] === 'all') {
        return true;
    }
    if ($av['kind'] === 'range') {
        return time_min($av['start_time']) <= time_min($slot['start_time'])
            && time_min($av['end_time']) >= time_min($slot['end_time']);
    }
    return false;
}

// 人手不足の一覧を返す
function shortages($from, $to)
{
    $db = db();
    $slots = load_slots();
    $skillMap = user_skill_map();
    $skillNames = array();
    foreach ($db->query('SELECT id, name FROM skills') as $r) {
        $skillNames[(int)$r['id']] = $r['name'];
    }
    $st = $db->prepare('SELECT date, slot_id, user_id FROM assignments WHERE date BETWEEN ? AND ?');
    $st->execute(array($from, $to));
    $byTask = array();
    foreach ($st as $r) {
        $byTask[$r['date'] . '|' . $r['slot_id']][] = (int)$r['user_id'];
    }

    $list = array();
    foreach (schedule_tasks($slots, $from, $to) as $t) {
        $slot = $t['slot'];
        $uids = isset($byTask[$t['date'] . '|' . $slot['id']]) ? $byTask[$t['date'] . '|' . $slot['id']] : array();
        $missing = max(0, $slot['required'] - count($uids));
        $missingSkills = array();
        foreach ($slot['skill_reqs'] as $sid => $cnt) {
            if (!isset($skillNames[$sid])) {
                continue; // 削除済みのスキルは無視する
            }
            $have = 0;
            foreach ($uids as $uid) {
                if (isset($skillMap[$uid]) && in_array($sid, $skillMap[$uid], true)) {
                    $have++;
                }
            }
            if ($have < $cnt) {
                $missingSkills[] = array('skill_id' => $sid, 'name' => $skillNames[$sid], 'count' => $cnt - $have);
            }
        }
        if ($missing > 0 || $missingSkills) {
            $list[] = array(
                'date' => $t['date'],
                'slot_id' => $slot['id'],
                'slot_name' => $slot['name'],
                'start_time' => $slot['start_time'],
                'end_time' => $slot['end_time'],
                'missing' => $missing,
                'missing_skills' => $missingSkills,
            );
        }
    }
    return $list;
}

// 不足の一覧を通知用の文章にする
function shortage_lines($list, $max = 8)
{
    $lines = array();
    foreach (array_slice($list, 0, $max) as $s) {
        $parts = array();
        if ($s['missing'] > 0) {
            $parts[] = 'あと' . $s['missing'] . '人';
        }
        foreach ($s['missing_skills'] as $ms) {
            $parts[] = $ms['name'] . 'ができる人があと' . $ms['count'] . '人';
        }
        $lines[] = fmt_day($s['date']) . ' ' . $s['slot_name'] . ' ' . $s['start_time'] . '-' . $s['end_time'] . '：' . implode('、', $parts);
    }
    if (count($list) > $max) {
        $lines[] = 'ほか' . (count($list) - $max) . '件';
    }
    return implode("\n", $lines);
}

/*
 * 自動割り当て
 *
 * 考え方（貪欲法：その時点で一番よい人を順に選んでいく方法）
 *  1. 候補者が少ない枠から順に、各枠へ1人ずつ入れていく（これを何周も繰り返す）
 *  2. 枠ごとに、必要スキルを持つ人を優先して選ぶ
 *  3. 同じ条件なら、$priority に従って選ぶ
 *       fair … これまでの割り当て時間が少ない人を優先（公平に分ける）
 *       cost … 時給が低い人を優先（人件費を抑える）
 *  守る条件：希望時間が枠をカバーしている／同じ日に時間が重ならない／週の上限時間を超えない
 */
function auto_assign($from, $to, $priority, $rebuild)
{
    $db = db();
    $db->beginTransaction();

    if ($rebuild) {
        // 下書きだけ作り直す。確定済みのシフトは残す
        $st = $db->prepare("DELETE FROM assignments WHERE status = 'draft' AND date BETWEEN ? AND ?");
        $st->execute(array($from, $to));
    }

    $slots = load_slots();
    $allSlots = array();
    foreach (load_slots(false) as $s) {
        $allSlots[$s['id']] = $s;
    }
    $skillMap = user_skill_map();

    $users = array();
    foreach ($db->query('SELECT id, wage, max_hours_week FROM users WHERE active = 1') as $u) {
        $users[(int)$u['id']] = array(
            'id' => (int)$u['id'],
            'wage' => (int)$u['wage'],
            'max' => $u['max_hours_week'] === null ? null : (float)$u['max_hours_week'],
        );
    }

    $st = $db->prepare('SELECT * FROM availability WHERE date BETWEEN ? AND ?');
    $st->execute(array($from, $to));
    $avail = array();
    foreach ($st as $r) {
        $avail[(int)$r['user_id']][$r['date']] = $r;
    }

    // 週の上限を判定するため、期間を週単位（月曜〜日曜）に広げて既存の割り当てを読む
    $wFrom = date('Y-m-d', strtotime('monday this week', strtotime($from)));
    $wTo = date('Y-m-d', strtotime('sunday this week', strtotime($to)));
    $st = $db->prepare('SELECT date, slot_id, user_id FROM assignments WHERE date BETWEEN ? AND ?');
    $st->execute(array($wFrom, $wTo));

    $byTask = array();     // "日付|枠ID" => [ユーザーID]
    $dayBusy = array();    // [ユーザーID][日付] => [[開始分, 終了分]]
    $weekHours = array();  // [ユーザーID][週] => 時間
    $rangeHours = array(); // [ユーザーID] => 期間内の合計時間
    $book = function ($uid, $date, $slot) use (&$byTask, &$dayBusy, &$weekHours, &$rangeHours, $from, $to) {
        $s = time_min($slot['start_time']);
        $e = time_min($slot['end_time']);
        $h = ($e - $s) / 60;
        $byTask[$date . '|' . $slot['id']][] = $uid;
        $dayBusy[$uid][$date][] = array($s, $e);
        $wk = date('o-W', strtotime($date));
        $weekHours[$uid][$wk] = (isset($weekHours[$uid][$wk]) ? $weekHours[$uid][$wk] : 0) + $h;
        if ($date >= $from && $date <= $to) {
            $rangeHours[$uid] = (isset($rangeHours[$uid]) ? $rangeHours[$uid] : 0) + $h;
        }
    };
    foreach ($st as $r) {
        if (isset($allSlots[(int)$r['slot_id']])) {
            $book((int)$r['user_id'], $r['date'], $allSlots[(int)$r['slot_id']]);
        }
    }

    // その人をその枠に入れられるか
    $eligible = function ($uid, $date, $slot) use (&$users, &$avail, &$byTask, &$dayBusy, &$weekHours) {
        $key = $date . '|' . $slot['id'];
        if (isset($byTask[$key]) && in_array($uid, $byTask[$key], true)) {
            return false; // すでに入っている
        }
        $av = isset($avail[$uid][$date]) ? $avail[$uid][$date] : null;
        if (!avail_covers($av, $slot)) {
            return false; // 希望が出ていない、または時間が合わない
        }
        $s = time_min($slot['start_time']);
        $e = time_min($slot['end_time']);
        if (isset($dayBusy[$uid][$date])) {
            foreach ($dayBusy[$uid][$date] as $b) {
                if ($s < $b[1] && $b[0] < $e) {
                    return false; // 同じ日の別の枠と時間が重なる
                }
            }
        }
        if ($users[$uid]['max'] !== null) {
            $wk = date('o-W', strtotime($date));
            $cur = isset($weekHours[$uid][$wk]) ? $weekHours[$uid][$wk] : 0;
            if ($cur + ($e - $s) / 60 > $users[$uid]['max'] + 0.001) {
                return false; // 週の上限時間を超える
            }
        }
        return true;
    };

    // 候補者が少ない枠から先に処理する
    $tasks = schedule_tasks($slots, $from, $to);
    foreach ($tasks as &$t) {
        $cand = 0;
        foreach ($users as $uid => $u) {
            if ($eligible($uid, $t['date'], $t['slot'])) {
                $cand++;
            }
        }
        $have = isset($byTask[$t['date'] . '|' . $t['slot']['id']]) ? count($byTask[$t['date'] . '|' . $t['slot']['id']]) : 0;
        $t['slack'] = $cand - max(0, $t['slot']['required'] - $have);
    }
    unset($t);
    usort($tasks, function ($a, $b) {
        if ($a['slack'] !== $b['slack']) {
            return $a['slack'] < $b['slack'] ? -1 : 1;
        }
        return strcmp($a['date'] . $a['slot']['start_time'], $b['date'] . $b['slot']['start_time']);
    });

    $ins = $db->prepare("INSERT OR IGNORE INTO assignments (date, slot_id, user_id, status) VALUES (?, ?, ?, 'draft')");
    $created = 0;

    // 1周につき各枠へ1人ずつ入れる。これを誰も入れられなくなるまで繰り返す。
    // 1つの枠を満員にしてから次へ進むと、人手が足りない週に「誰もいない日」ができてしまうため
    do {
        $progress = false;
        foreach ($tasks as $t) {
            $date = $t['date'];
            $slot = $t['slot'];
            $key = $date . '|' . $slot['id'];
            $cur = isset($byTask[$key]) ? $byTask[$key] : array();

            // まだ足りていないスキル
            $deficit = array();
            foreach ($slot['skill_reqs'] as $sid => $cnt) {
                $have = 0;
                foreach ($cur as $uid) {
                    if (isset($skillMap[$uid]) && in_array($sid, $skillMap[$uid], true)) {
                        $have++;
                    }
                }
                if ($have < $cnt) {
                    $deficit[] = $sid;
                }
            }
            $needHead = count($cur) < $slot['required'];
            if (!$needHead && !$deficit) {
                continue; // 人数もスキルも足りた
            }

            $best = null;
            $bestKey = null;
            foreach ($users as $uid => $u) {
                if (!$eligible($uid, $date, $slot)) {
                    continue;
                }
                $covers = 0;
                foreach ($deficit as $sid) {
                    if (isset($skillMap[$uid]) && in_array($sid, $skillMap[$uid], true)) {
                        $covers++;
                    }
                }
                if (!$needHead && $covers === 0) {
                    continue; // 人数は足りているので、足りないスキルを持つ人だけ追加する
                }
                $hours = isset($rangeHours[$uid]) ? $rangeHours[$uid] : 0;
                // 並べ替えのキー（小さいほど優先）
                $k = $priority === 'cost'
                    ? array(-$covers, $u['wage'], $hours, $uid)
                    : array(-$covers, $hours, $u['wage'], $uid);
                if ($bestKey === null || $k < $bestKey) {
                    $bestKey = $k;
                    $best = $uid;
                }
            }
            if ($best === null) {
                continue; // 入れられる人がいない（不足として残る）
            }
            $ins->execute(array($date, $slot['id'], $best));
            $book($best, $date, $slot);
            $created++;
            $progress = true;
        }
    } while ($progress);

    $db->commit();
    return array('created' => $created, 'shortages' => shortages($from, $to));
}
