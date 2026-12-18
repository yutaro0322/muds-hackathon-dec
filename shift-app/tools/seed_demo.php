<?php
// 動作確認用のデモデータを入れるスクリプト（手元の PC 専用。公開サーバーにはアップロードしない）
// 使い方：php tools/seed_demo.php
//
// デモ用アカウント（架空の人物。本番では使わないこと）
//   管理者：ログインID demo_admin
//   利用者：ログインID demo_staff1 〜 demo_staff6
//   パスワード：全員共通で下の DEMO_PASSWORD

if (php_sapi_name() !== 'cli') {
    http_response_code(403);
    exit('このスクリプトはコマンドラインからだけ実行できます');
}

require __DIR__ . '/../lib/db.php';

const DEMO_PASSWORD = 'demo-pass-1234';

$db = db();
if ((int)$db->query('SELECT COUNT(*) FROM users')->fetchColumn() > 0) {
    exit("すでにデータがあります。作り直す場合は data/ の中の .sqlite ファイルと config.php を消してから実行してください\n");
}

$hash = password_hash(DEMO_PASSWORD, PASSWORD_DEFAULT);

// スキル（できること）
foreach (array('レジ', '調理', 'ホール', '開店作業') as $name) {
    $db->prepare('INSERT INTO skills (name) VALUES (?)')->execute(array($name));
}
$skillId = array();
foreach ($db->query('SELECT id, name FROM skills') as $r) {
    $skillId[$r['name']] = (int)$r['id'];
}

// スタッフ：名前, ログインID, 権限, 雇用形態, 時給, 週の上限時間, スキル
$people = array(
    array('店長 太郎', 'demo_admin', 'admin', '社員', 1800, null, array('レジ', '調理', 'ホール', '開店作業')),
    array('佐藤 花子', 'demo_staff1', 'staff', '社員', 1600, 40, array('レジ', '調理', '開店作業')),
    array('鈴木 一郎', 'demo_staff2', 'staff', 'パート', 1250, 25, array('レジ', 'ホール')),
    array('高橋 美咲', 'demo_staff3', 'staff', 'パート', 1300, 20, array('調理')),
    array('田中 健', 'demo_staff4', 'staff', 'アルバイト', 1150, 15, array('ホール')),
    array('伊藤 さくら', 'demo_staff5', 'staff', 'アルバイト', 1150, 20, array('レジ', 'ホール')),
    array('渡辺 翔', 'demo_staff6', 'staff', 'アルバイト', 1200, 12, array('調理', 'ホール')),
);
$ins = $db->prepare('INSERT INTO users (name, login_id, password_hash, role, employment, wage, max_hours_week, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
$insSkill = $db->prepare('INSERT INTO user_skills (user_id, skill_id) VALUES (?, ?)');
$ids = array();
foreach ($people as $p) {
    $ins->execute(array($p[0], $p[1], $hash, $p[2], $p[3], $p[4], $p[5], now()));
    $uid = (int)$db->lastInsertId();
    $ids[] = $uid;
    foreach ($p[6] as $s) {
        $insSkill->execute(array($uid, $skillId[$s]));
    }
}

// シフト枠：名前, 開始, 終了, 必要人数, 曜日, 必要スキル
$slots = array(
    array('早番', '09:00', '13:00', 2, '0,1,2,3,4,5,6', array('レジ' => 1, '開店作業' => 1)),
    array('中番', '13:00', '17:00', 2, '0,1,2,3,4,5,6', array('レジ' => 1)),
    array('遅番', '17:00', '22:00', 3, '0,5,6', array('調理' => 1, 'レジ' => 1)),
    array('遅番', '17:00', '22:00', 2, '1,2,3,4', array('調理' => 1)),
);
$insSlot = $db->prepare('INSERT INTO slots (name, start_time, end_time, required, weekdays, skill_reqs) VALUES (?, ?, ?, ?, ?, ?)');
foreach ($slots as $s) {
    $reqs = array();
    foreach ($s[5] as $name => $cnt) {
        $reqs[$skillId[$name]] = $cnt;
    }
    $insSlot->execute(array($s[0], $s[1], $s[2], $s[3], $s[4], json_encode((object)$reqs)));
}

// 希望シフト：来週の月曜から2週間分を、人ごとに決まったパターンで入れる
$patterns = array(
    // [曜日(0=日) => 希望]。書いていない曜日は未提出
    $ids[1] => array(1 => 'all', 2 => 'all', 3 => 'all', 4 => 'all', 5 => 'all'),
    $ids[2] => array(1 => '09:00-17:00', 2 => '09:00-17:00', 4 => '09:00-17:00', 6 => 'all', 0 => 'ng'),
    $ids[3] => array(2 => '13:00-22:00', 3 => '13:00-22:00', 5 => '13:00-22:00', 6 => '13:00-22:00'),
    $ids[4] => array(1 => '17:00-22:00', 3 => '17:00-22:00', 5 => '17:00-22:00', 6 => 'all', 0 => 'all'),
    $ids[5] => array(0 => 'all', 2 => '09:00-13:00', 4 => '13:00-22:00', 5 => '17:00-22:00', 6 => 'all'),
    $ids[6] => array(5 => '17:00-22:00', 6 => '17:00-22:00', 0 => '17:00-22:00', 1 => 'ng'),
);
$insAv = $db->prepare('INSERT INTO availability (user_id, date, kind, start_time, end_time, note, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
$start = strtotime('monday next week');
for ($i = 0; $i < 14; $i++) {
    $ts = strtotime("+$i day", $start);
    $date = date('Y-m-d', $ts);
    $w = (int)date('w', $ts);
    foreach ($patterns as $uid => $pat) {
        if (!isset($pat[$w])) {
            continue;
        }
        if ($pat[$w] === 'all' || $pat[$w] === 'ng') {
            $insAv->execute(array($uid, $date, $pat[$w], null, null, '', now()));
        } else {
            list($s, $e) = explode('-', $pat[$w]);
            $insAv->execute(array($uid, $date, 'range', $s, $e, '', now()));
        }
    }
}

// デモデータであることを記録する（公開サーバーでは動かないようにするため。api.php を参照）
setting_set('demo_mode', true);

echo "デモデータを入れました。ログインIDとパスワードはこのファイルの先頭に書いてあります\n";
