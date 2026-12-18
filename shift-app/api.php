<?php
// シフト調整アプリの API（画面の JavaScript から呼ばれる窓口）
// 使い方：api.php?action=○○ に GET（読み取り）か POST（変更）で JSON をやり取りする

require __DIR__ . '/lib/db.php';
require __DIR__ . '/lib/assign.php';
require __DIR__ . '/lib/notify.php';

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');

set_exception_handler(function ($e) {
    error_log('[shift-app] ' . $e->getMessage() . ' @ ' . $e->getFile() . ':' . $e->getLine());
    if (db_in_tx()) {
        db()->rollBack();
    }
    http_response_code(500);
    echo json_encode(array('error' => 'サーバーでエラーが起きました。時間をおいて試してください'), JSON_UNESCAPED_UNICODE);
});

function db_in_tx()
{
    try {
        return db()->inTransaction();
    } catch (Exception $e) {
        return false;
    }
}

// ---------- 共通の小さな関数 ----------

function in()
{
    static $b = null;
    if ($b === null) {
        $b = json_decode((string)file_get_contents('php://input'), true);
        if (!is_array($b)) {
            $b = array();
        }
    }
    return $b;
}

function out($data, $code = 200)
{
    http_response_code($code);
    echo json_encode($data, JSON_UNESCAPED_UNICODE);
    exit;
}

function fail($msg, $code = 400)
{
    if (db_in_tx()) {
        db()->rollBack();
    }
    out(array('error' => $msg), $code);
}

function v_date($s)
{
    if (!is_string($s) || !preg_match('/^(\d{4})-(\d{2})-(\d{2})$/', $s, $m) || !checkdate((int)$m[2], (int)$m[3], (int)$m[1])) {
        fail('日付の形式が正しくありません');
    }
    return $s;
}

function v_time($s)
{
    if (!is_string($s) || !preg_match('/^([01]\d|2[0-3]):[0-5]\d$/', $s)) {
        fail('時刻の形式が正しくありません');
    }
    return $s;
}

// from〜to の期間を受け取る（最長 92 日）
function v_range($src)
{
    $from = v_date(isset($src['from']) ? $src['from'] : null);
    $to = v_date(isset($src['to']) ? $src['to'] : null);
    if ($to < $from || (strtotime($to) - strtotime($from)) / 86400 > 92) {
        fail('期間の指定が正しくありません');
    }
    return array($from, $to);
}

function v_password($pw)
{
    if (!is_string($pw) || strlen($pw) < 8 || strlen($pw) > 200) {
        fail('パスワードは8文字以上にしてください');
    }
    return $pw;
}

function today()
{
    return date('Y-m-d');
}

function me_public($u)
{
    return array(
        'id' => (int)$u['id'],
        'name' => $u['name'],
        'login_id' => $u['login_id'],
        'role' => $u['role'],
        'employment' => $u['employment'],
        'wage' => (int)$u['wage'],
    );
}

// ---------- プッシュ通知を受けたスマホが、最新のお知らせを取りに来る ----------
// ログイン状態に頼らず、通知の登録 URL（推測できない長い URL）で本人を確認する
$action = isset($_GET['action']) ? (string)$_GET['action'] : '';
$method = $_SERVER['REQUEST_METHOD'];

if ($action === 'push_latest') {
    $b = in();
    $endpoint = isset($b['endpoint']) && is_string($b['endpoint']) ? $b['endpoint'] : '';
    $st = db()->prepare('SELECT user_id FROM push_subs WHERE endpoint = ?');
    $st->execute(array($endpoint));
    $uid = $st->fetchColumn();
    if ($uid === false) {
        out(array('items' => array()));
    }
    $st = db()->prepare("SELECT title, body FROM notifications WHERE user_id = ? AND read_at IS NULL AND created_at >= ? ORDER BY id DESC LIMIT 3");
    $st->execute(array($uid, date('Y-m-d H:i:s', time() - 86400)));
    out(array('items' => $st->fetchAll()));
}

// ---------- セッション（ログイン状態を保つしくみ） ----------
app_config();
$sessDir = DATA_DIR . '/sessions';
if (!is_dir($sessDir)) {
    mkdir($sessDir, 0700, true);
}
$secure = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off');
$cookiePath = rtrim(dirname($_SERVER['SCRIPT_NAME']), '/') . '/';
ini_set('session.gc_maxlifetime', (string)(60 * 60 * 24 * 30));
ini_set('session.gc_probability', '1');
ini_set('session.gc_divisor', '100');
ini_set('session.use_strict_mode', '1');
session_save_path($sessDir);
session_name('shiftapp');
session_set_cookie_params(array(
    'lifetime' => 60 * 60 * 24 * 30,
    'path' => $cookiePath,
    'secure' => $secure,
    'httponly' => true,
    'samesite' => 'Lax',
));
session_start();
if (empty($_SESSION['csrf'])) {
    $_SESSION['csrf'] = bin2hex(random_bytes(16));
}

// 変更系（POST）は、画面に渡した合言葉（CSRF トークン）が付いているものだけ受け付ける。
// 他のサイトから勝手に操作されるのを防ぐため
if ($method === 'POST') {
    $token = isset($_SERVER['HTTP_X_CSRF_TOKEN']) ? $_SERVER['HTTP_X_CSRF_TOKEN'] : '';
    if (!hash_equals($_SESSION['csrf'], $token)) {
        fail('画面を再読み込みしてからもう一度試してください', 403);
    }
} elseif ($method !== 'GET') {
    fail('この方法では呼び出せません', 405);
}

$me = null;
if (isset($_SESSION['uid'])) {
    $st = db()->prepare('SELECT * FROM users WHERE id = ? AND active = 1');
    $st->execute(array($_SESSION['uid']));
    $me = $st->fetch() ?: null;
    if (!$me) {
        unset($_SESSION['uid']);
    }
}

function need_login()
{
    global $me;
    if (!$me) {
        fail('ログインしてください', 401);
    }
}

function need_admin()
{
    global $me;
    need_login();
    if ($me['role'] !== 'admin') {
        fail('管理者だけが使える機能です', 403);
    }
}

function need_post()
{
    global $method;
    if ($method !== 'POST') {
        fail('この方法では呼び出せません', 405);
    }
}

// サーバーの対応状況（初回セットアップ画面と管理者向け）
function health()
{
    global $secure;
    return array(
        'php' => PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION,
        'https' => $secure,
        'openssl' => function_exists('openssl_sign'),
        'curl' => function_exists('curl_init'),
        'writable' => is_writable(DATA_DIR),
    );
}

$userCount = (int)db()->query('SELECT COUNT(*) FROM users')->fetchColumn();

// デモデータ（パスワードが tools/seed_demo.php に書いてあるアカウント）のまま公開サーバーに置かれた場合は、
// 誰でもログインできてしまうので動かさない。手元の PC（localhost）からのアクセスだけ許可する
$demo = (bool)setting_get('demo_mode', false);
$remote = isset($_SERVER['REMOTE_ADDR']) ? $_SERVER['REMOTE_ADDR'] : '';
if ($demo && !in_array($remote, array('127.0.0.1', '::1'), true)) {
    fail('デモデータのまま公開されています。サーバーの data フォルダの中の .sqlite ファイルと config.php を削除してから、開き直してください', 503);
}

switch ($action) {

    // ---------- ログインまわり ----------

    case 'state':
        out(array(
            'setup_needed' => $userCount === 0,
            'user' => $me ? me_public($me) : null,
            'csrf' => $_SESSION['csrf'],
            'demo' => $demo,
            'health' => ($userCount === 0 || ($me && $me['role'] === 'admin')) ? health() : null,
        ));
        break;

    case 'setup':
        // 最初の1回だけ：管理者アカウントを作る
        need_post();
        if ($userCount > 0) {
            fail('セットアップは完了しています', 403);
        }
        $b = in();
        $name = trim((string)(isset($b['name']) ? $b['name'] : ''));
        $login = trim((string)(isset($b['login_id']) ? $b['login_id'] : ''));
        if ($name === '' || mb_strlen($name) > 40) {
            fail('名前を入力してください（40文字まで）');
        }
        if (!preg_match('/^[A-Za-z0-9_.\-]{3,32}$/', $login)) {
            fail('ログインIDは半角英数字3〜32文字にしてください');
        }
        $pw = v_password(isset($b['password']) ? $b['password'] : null);
        $st = db()->prepare("INSERT INTO users (name, login_id, password_hash, role, employment, created_at) VALUES (?, ?, ?, 'admin', '社員', ?)");
        $st->execute(array($name, $login, password_hash($pw, PASSWORD_DEFAULT), now()));
        session_regenerate_id(true);
        $_SESSION['uid'] = (int)db()->lastInsertId();
        out(array('ok' => true));
        break;

    case 'login':
        need_post();
        $b = in();
        $login = trim((string)(isset($b['login_id']) ? $b['login_id'] : ''));
        $pw = (string)(isset($b['password']) ? $b['password'] : '');
        $ip = isset($_SERVER['REMOTE_ADDR']) ? $_SERVER['REMOTE_ADDR'] : '';
        // 総当たり対策：15分以内に8回失敗したら一時的に止める
        db()->prepare('DELETE FROM login_attempts WHERE at < ?')->execute(array(time() - 900));
        $st = db()->prepare('SELECT COUNT(*) FROM login_attempts WHERE login_id = ? AND ip = ?');
        $st->execute(array($login, $ip));
        if ((int)$st->fetchColumn() >= 8) {
            fail('ログインに何度も失敗しました。15分ほど待ってから試してください', 429);
        }
        $st = db()->prepare('SELECT * FROM users WHERE login_id = ? AND active = 1');
        $st->execute(array($login));
        $u = $st->fetch();
        if (!$u || !password_verify($pw, $u['password_hash'])) {
            db()->prepare('INSERT INTO login_attempts (login_id, ip, at) VALUES (?, ?, ?)')->execute(array($login, $ip, time()));
            fail('ログインIDまたはパスワードが違います', 401);
        }
        db()->prepare('DELETE FROM login_attempts WHERE login_id = ? AND ip = ?')->execute(array($login, $ip));
        session_regenerate_id(true);
        $_SESSION['uid'] = (int)$u['id'];
        out(array('ok' => true));
        break;

    case 'logout':
        need_post();
        $_SESSION = array();
        session_destroy();
        out(array('ok' => true));
        break;

    case 'change_password':
        need_post();
        need_login();
        $b = in();
        if (!password_verify((string)(isset($b['current']) ? $b['current'] : ''), $me['password_hash'])) {
            fail('現在のパスワードが違います');
        }
        $pw = v_password(isset($b['new']) ? $b['new'] : null);
        db()->prepare('UPDATE users SET password_hash = ? WHERE id = ?')->execute(array(password_hash($pw, PASSWORD_DEFAULT), $me['id']));
        out(array('ok' => true));
        break;

    // ---------- 画面の表示に必要な基本データ ----------

    case 'bootstrap':
        need_login();
        $skills = db()->query('SELECT id, name FROM skills ORDER BY id')->fetchAll();
        foreach ($skills as &$s) {
            $s['id'] = (int)$s['id'];
        }
        unset($s);
        $data = array(
            'skills' => $skills,
            'employment_types' => employment_types(),
            'slots' => load_slots(),
        );
        if ($me['role'] === 'admin') {
            // 管理者には時給なども含めて全員分を返す
            $map = user_skill_map();
            $users = db()->query('SELECT id, name, login_id, role, employment, wage, max_hours_week, active FROM users ORDER BY active DESC, id')->fetchAll();
            foreach ($users as &$u) {
                $u['id'] = (int)$u['id'];
                $u['wage'] = (int)$u['wage'];
                $u['active'] = (int)$u['active'];
                $u['max_hours_week'] = $u['max_hours_week'] === null ? null : (float)$u['max_hours_week'];
                $u['skills'] = isset($map[$u['id']]) ? $map[$u['id']] : array();
            }
            unset($u);
            $data['users'] = $users;
        }
        $st = db()->prepare('SELECT skill_id FROM user_skills WHERE user_id = ?');
        $st->execute(array($me['id']));
        $data['my_skills'] = array_map('intval', $st->fetchAll(PDO::FETCH_COLUMN));
        out($data);
        break;

    // ---------- 利用者：希望シフトの入力 ----------

    case 'availability':
        need_login();
        list($from, $to) = v_range($_GET);
        $st = db()->prepare('SELECT date, kind, start_time, end_time, note FROM availability WHERE user_id = ? AND date BETWEEN ? AND ?');
        $st->execute(array($me['id'], $from, $to));
        out(array('items' => $st->fetchAll()));
        break;

    case 'availability_set':
        need_post();
        need_login();
        $b = in();
        $date = v_date(isset($b['date']) ? $b['date'] : null);
        if ($date < today()) {
            fail('過ぎた日の希望は変更できません');
        }
        $kind = isset($b['kind']) ? $b['kind'] : '';
        if ($kind === 'clear') {
            db()->prepare('DELETE FROM availability WHERE user_id = ? AND date = ?')->execute(array($me['id'], $date));
            out(array('ok' => true));
        }
        if (!in_array($kind, array('all', 'range', 'ng'), true)) {
            fail('入力内容が正しくありません');
        }
        $start = null;
        $end = null;
        if ($kind === 'range') {
            $start = v_time(isset($b['start_time']) ? $b['start_time'] : null);
            $end = v_time(isset($b['end_time']) ? $b['end_time'] : null);
            if ($start >= $end) {
                fail('終了時刻は開始時刻より後にしてください');
            }
        }
        $note = mb_substr(trim((string)(isset($b['note']) ? $b['note'] : '')), 0, 100);
        $st = db()->prepare('INSERT INTO availability (user_id, date, kind, start_time, end_time, note, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id, date) DO UPDATE SET kind = excluded.kind, start_time = excluded.start_time, end_time = excluded.end_time, note = excluded.note, updated_at = excluded.updated_at');
        $st->execute(array($me['id'], $date, $kind, $start, $end, $note, now()));
        out(array('ok' => true));
        break;

    case 'availability_bulk':
        // 期間内の「未入力の日」をまとめて終日可にする
        need_post();
        need_login();
        list($from, $to) = v_range(in());
        $st = db()->prepare("INSERT OR IGNORE INTO availability (user_id, date, kind, note, updated_at) VALUES (?, ?, 'all', '', ?)");
        $n = 0;
        $end = strtotime($to);
        for ($ts = strtotime(max($from, today())); $ts <= $end; $ts = strtotime('+1 day', $ts)) {
            $st->execute(array($me['id'], date('Y-m-d', $ts), now()));
            $n += $st->rowCount();
        }
        out(array('ok' => true, 'count' => $n));
        break;

    case 'my_shifts':
        // 自分の確定シフト（一緒に入る人の名前つき）
        need_login();
        list($from, $to) = v_range($_GET);
        $st = db()->prepare("SELECT a.date, a.slot_id, s.name AS slot_name, s.start_time, s.end_time
            FROM assignments a JOIN slots s ON s.id = a.slot_id
            WHERE a.user_id = ? AND a.status = 'published' AND a.date BETWEEN ? AND ?
            ORDER BY a.date, s.start_time");
        $st->execute(array($me['id'], $from, $to));
        $items = $st->fetchAll();
        $co = db()->prepare("SELECT u.name FROM assignments a JOIN users u ON u.id = a.user_id
            WHERE a.date = ? AND a.slot_id = ? AND a.status = 'published' AND a.user_id <> ? ORDER BY u.id");
        foreach ($items as &$it) {
            $co->execute(array($it['date'], $it['slot_id'], $me['id']));
            $it['coworkers'] = $co->fetchAll(PDO::FETCH_COLUMN);
        }
        unset($it);
        out(array('items' => $items, 'wage' => (int)$me['wage']));
        break;

    // ---------- 管理者：スタッフと役職タグ ----------

    case 'users_save':
        need_post();
        need_admin();
        $b = in();
        $id = (int)(isset($b['id']) ? $b['id'] : 0);
        $name = trim((string)(isset($b['name']) ? $b['name'] : ''));
        $login = trim((string)(isset($b['login_id']) ? $b['login_id'] : ''));
        $role = isset($b['role']) && $b['role'] === 'admin' ? 'admin' : 'staff';
        $employment = trim((string)(isset($b['employment']) ? $b['employment'] : ''));
        $wage = (int)(isset($b['wage']) ? $b['wage'] : 0);
        $max = (isset($b['max_hours_week']) && $b['max_hours_week'] !== '' && $b['max_hours_week'] !== null) ? (float)$b['max_hours_week'] : null;
        $active = !isset($b['active']) || $b['active'] ? 1 : 0;
        $skillIds = isset($b['skills']) && is_array($b['skills']) ? array_map('intval', $b['skills']) : array();
        $pw = isset($b['password']) ? (string)$b['password'] : '';

        if ($name === '' || mb_strlen($name) > 40) {
            fail('名前を入力してください（40文字まで）');
        }
        if (!preg_match('/^[A-Za-z0-9_.\-]{3,32}$/', $login)) {
            fail('ログインIDは半角英数字3〜32文字にしてください');
        }
        if ($employment !== '' && !in_array($employment, employment_types(), true)) {
            fail('雇用形態が一覧にありません');
        }
        if ($wage < 0 || $wage > 100000) {
            fail('時給は0〜100000円で入力してください');
        }
        if ($max !== null && ($max < 0 || $max > 168)) {
            fail('週の上限時間が正しくありません');
        }
        $st = db()->prepare('SELECT id FROM users WHERE login_id = ? AND id <> ?');
        $st->execute(array($login, $id));
        if ($st->fetch()) {
            fail('このログインIDはすでに使われています');
        }

        db()->beginTransaction();
        if ($id === 0) {
            v_password($pw);
            $st = db()->prepare('INSERT INTO users (name, login_id, password_hash, role, employment, wage, max_hours_week, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
            $st->execute(array($name, $login, password_hash($pw, PASSWORD_DEFAULT), $role, $employment, $wage, $max, $active, now()));
            $id = (int)db()->lastInsertId();
        } else {
            $st = db()->prepare('SELECT * FROM users WHERE id = ?');
            $st->execute(array($id));
            $old = $st->fetch();
            if (!$old) {
                fail('スタッフが見つかりません', 404);
            }
            // 管理者が1人もいなくなる変更は止める
            if ($old['role'] === 'admin' && (int)$old['active'] === 1 && ($role !== 'admin' || !$active)) {
                if (count(admin_ids()) <= 1) {
                    fail('管理者が1人もいなくなるため変更できません');
                }
            }
            $st = db()->prepare('UPDATE users SET name = ?, login_id = ?, role = ?, employment = ?, wage = ?, max_hours_week = ?, active = ? WHERE id = ?');
            $st->execute(array($name, $login, $role, $employment, $wage, $max, $active, $id));
            if ($pw !== '') {
                v_password($pw);
                db()->prepare('UPDATE users SET password_hash = ? WHERE id = ?')->execute(array(password_hash($pw, PASSWORD_DEFAULT), $id));
            }
            if (!$active) {
                // 退職などで無効にしたら、今日以降のシフトと通知の登録を消す
                db()->prepare('DELETE FROM assignments WHERE user_id = ? AND date >= ?')->execute(array($id, today()));
                db()->prepare('DELETE FROM push_subs WHERE user_id = ?')->execute(array($id));
            }
        }
        db()->prepare('DELETE FROM user_skills WHERE user_id = ?')->execute(array($id));
        $st = db()->prepare('INSERT OR IGNORE INTO user_skills (user_id, skill_id) SELECT ?, id FROM skills WHERE id = ?');
        foreach ($skillIds as $sid) {
            $st->execute(array($id, $sid));
        }
        db()->commit();
        out(array('ok' => true, 'id' => $id));
        break;

    case 'skills_save':
        need_post();
        need_admin();
        $b = in();
        $name = trim((string)(isset($b['name']) ? $b['name'] : ''));
        if ($name === '' || mb_strlen($name) > 20) {
            fail('スキル名を入力してください（20文字まで）');
        }
        $st = db()->prepare('INSERT OR IGNORE INTO skills (name) VALUES (?)');
        $st->execute(array($name));
        if ($st->rowCount() === 0) {
            fail('同じ名前のスキルがすでにあります');
        }
        out(array('ok' => true));
        break;

    case 'skills_delete':
        need_post();
        need_admin();
        $b = in();
        $sid = (int)(isset($b['id']) ? $b['id'] : 0);
        db()->beginTransaction();
        db()->prepare('DELETE FROM skills WHERE id = ?')->execute(array($sid));
        db()->prepare('DELETE FROM user_skills WHERE skill_id = ?')->execute(array($sid));
        // シフト枠の必要スキルからも外す
        $up = db()->prepare('UPDATE slots SET skill_reqs = ? WHERE id = ?');
        foreach (load_slots(false) as $s) {
            if (isset($s['skill_reqs'][$sid])) {
                unset($s['skill_reqs'][$sid]);
                $up->execute(array(json_encode((object)$s['skill_reqs']), $s['id']));
            }
        }
        db()->commit();
        out(array('ok' => true));
        break;

    case 'employment_save':
        need_post();
        need_admin();
        $b = in();
        $types = array();
        foreach ((isset($b['types']) && is_array($b['types']) ? $b['types'] : array()) as $t) {
            $t = trim((string)$t);
            if ($t !== '' && mb_strlen($t) <= 20 && !in_array($t, $types, true)) {
                $types[] = $t;
            }
        }
        if (!$types || count($types) > 20) {
            fail('雇用形態は1〜20個にしてください');
        }
        setting_set('employment_types', $types);
        out(array('ok' => true));
        break;

    // ---------- 管理者：シフト枠 ----------

    case 'slots_save':
        need_post();
        need_admin();
        $b = in();
        $id = (int)(isset($b['id']) ? $b['id'] : 0);
        $name = trim((string)(isset($b['name']) ? $b['name'] : ''));
        if ($name === '' || mb_strlen($name) > 20) {
            fail('枠の名前を入力してください（20文字まで）');
        }
        $start = v_time(isset($b['start_time']) ? $b['start_time'] : null);
        $end = v_time(isset($b['end_time']) ? $b['end_time'] : null);
        if ($start >= $end) {
            fail('終了時刻は開始時刻より後にしてください');
        }
        $required = (int)(isset($b['required']) ? $b['required'] : 1);
        if ($required < 1 || $required > 50) {
            fail('必要人数は1〜50人で入力してください');
        }
        $weekdays = array();
        foreach ((isset($b['weekdays']) && is_array($b['weekdays']) ? $b['weekdays'] : array()) as $w) {
            $w = (int)$w;
            if ($w >= 0 && $w <= 6 && !in_array($w, $weekdays, true)) {
                $weekdays[] = $w;
            }
        }
        sort($weekdays);
        if (!$weekdays) {
            fail('曜日を1つ以上選んでください');
        }
        $reqs = array();
        foreach ((isset($b['skill_reqs']) && is_array($b['skill_reqs']) ? $b['skill_reqs'] : array()) as $sid => $cnt) {
            if ((int)$cnt > 0 && (int)$cnt <= 50) {
                $reqs[(int)$sid] = (int)$cnt;
            }
        }
        $args = array($name, $start, $end, $required, implode(',', $weekdays), json_encode((object)$reqs));
        if ($id === 0) {
            db()->prepare('INSERT INTO slots (name, start_time, end_time, required, weekdays, skill_reqs) VALUES (?, ?, ?, ?, ?, ?)')->execute($args);
        } else {
            $args[] = $id;
            db()->prepare('UPDATE slots SET name = ?, start_time = ?, end_time = ?, required = ?, weekdays = ?, skill_reqs = ? WHERE id = ?')->execute($args);
        }
        out(array('ok' => true));
        break;

    case 'slots_delete':
        need_post();
        need_admin();
        $b = in();
        $sid = (int)(isset($b['id']) ? $b['id'] : 0);
        // 過去のシフトの記録を残すため、枠は消さずに無効にする。今日以降の割り当ては消す
        db()->prepare('UPDATE slots SET active = 0 WHERE id = ?')->execute(array($sid));
        db()->prepare('DELETE FROM assignments WHERE slot_id = ? AND date >= ?')->execute(array($sid, today()));
        out(array('ok' => true));
        break;

    // ---------- 管理者：シフト作成 ----------

    case 'schedule':
        need_admin();
        list($from, $to) = v_range($_GET);
        $st = db()->prepare('SELECT id, date, slot_id, user_id, status FROM assignments WHERE date BETWEEN ? AND ?');
        $st->execute(array($from, $to));
        $assign = $st->fetchAll();
        foreach ($assign as &$a) {
            $a['id'] = (int)$a['id'];
            $a['slot_id'] = (int)$a['slot_id'];
            $a['user_id'] = (int)$a['user_id'];
        }
        unset($a);
        $st = db()->prepare('SELECT user_id, date, kind, start_time, end_time, note FROM availability WHERE date BETWEEN ? AND ?');
        $st->execute(array($from, $to));
        $avail = $st->fetchAll();
        foreach ($avail as &$a) {
            $a['user_id'] = (int)$a['user_id'];
        }
        unset($a);
        out(array(
            'slots' => load_slots(),
            'assignments' => $assign,
            'availability' => $avail,
            'shortages' => shortages($from, $to),
        ));
        break;

    case 'auto_assign':
        need_post();
        need_admin();
        $b = in();
        list($from, $to) = v_range($b);
        $priority = isset($b['priority']) && $b['priority'] === 'cost' ? 'cost' : 'fair';
        $res = auto_assign($from, $to, $priority, !empty($b['rebuild']));
        if ($res['shortages']) {
            // 不足があれば管理者に通知する
            notify(admin_ids(), 'shortage', '人手が不足しています（' . count($res['shortages']) . '件）', shortage_lines($res['shortages']));
        }
        out($res);
        break;

    case 'assign_set':
        // 手動での追加・取り消し
        need_post();
        need_admin();
        $b = in();
        $date = v_date(isset($b['date']) ? $b['date'] : null);
        $slotId = (int)(isset($b['slot_id']) ? $b['slot_id'] : 0);
        $uid = (int)(isset($b['user_id']) ? $b['user_id'] : 0);
        $st = db()->prepare('SELECT * FROM slots WHERE id = ? AND active = 1');
        $st->execute(array($slotId));
        $slot = $st->fetch();
        $st = db()->prepare('SELECT id FROM users WHERE id = ? AND active = 1');
        $st->execute(array($uid));
        if (!$slot || !$st->fetch()) {
            fail('シフト枠またはスタッフが見つかりません', 404);
        }
        if (!empty($b['on'])) {
            db()->prepare("INSERT OR IGNORE INTO assignments (date, slot_id, user_id, status) VALUES (?, ?, ?, 'draft')")->execute(array($date, $slotId, $uid));
        } else {
            $st = db()->prepare('SELECT status FROM assignments WHERE date = ? AND slot_id = ? AND user_id = ?');
            $st->execute(array($date, $slotId, $uid));
            $status = $st->fetchColumn();
            db()->prepare('DELETE FROM assignments WHERE date = ? AND slot_id = ? AND user_id = ?')->execute(array($date, $slotId, $uid));
            if ($status === 'published' && $date >= today()) {
                // 確定済みのシフトを取り消したら本人に知らせる
                notify(array($uid), 'cancel', 'シフトが取り消されました', fmt_day($date) . ' ' . $slot['name'] . ' ' . $slot['start_time'] . '-' . $slot['end_time']);
            }
        }
        out(array('ok' => true));
        break;

    case 'publish':
        // 下書きを確定して、本人に通知する
        need_post();
        need_admin();
        list($from, $to) = v_range(in());
        $st = db()->prepare("SELECT COUNT(*) FROM assignments WHERE status = 'published' AND date BETWEEN ? AND ?");
        $st->execute(array($from, $to));
        $first = (int)$st->fetchColumn() === 0;
        $st = db()->prepare("SELECT a.user_id, a.date, s.name, s.start_time, s.end_time
            FROM assignments a JOIN slots s ON s.id = a.slot_id
            WHERE a.status = 'draft' AND a.date BETWEEN ? AND ? ORDER BY a.date, s.start_time");
        $st->execute(array($from, $to));
        $byUser = array();
        foreach ($st as $r) {
            $byUser[(int)$r['user_id']][] = fmt_day($r['date']) . ' ' . $r['name'] . ' ' . $r['start_time'] . '-' . $r['end_time'];
        }
        if (!$byUser) {
            fail('確定する下書きがありません');
        }
        db()->prepare("UPDATE assignments SET status = 'published' WHERE status = 'draft' AND date BETWEEN ? AND ?")->execute(array($from, $to));
        $count = 0;
        foreach ($byUser as $uid => $lines) {
            $count += count($lines);
            $body = implode("\n", array_slice($lines, 0, 7));
            if (count($lines) > 7) {
                $body .= "\nほか" . (count($lines) - 7) . '件';
            }
            notify(array($uid), 'published', 'シフトが確定しました（' . count($lines) . '件）', $body);
        }
        if ($first) {
            // 希望を出したのに今回シフトが入らなかった人にも結果を知らせる
            $st = db()->prepare('SELECT DISTINCT v.user_id FROM availability v JOIN users u ON u.id = v.user_id AND u.active = 1 WHERE v.date BETWEEN ? AND ?');
            $st->execute(array($from, $to));
            $none = array();
            foreach ($st->fetchAll(PDO::FETCH_COLUMN) as $uid) {
                if (!isset($byUser[(int)$uid])) {
                    $none[] = (int)$uid;
                }
            }
            notify($none, 'published', 'シフトが確定しました', fmt_day($from) . '〜' . fmt_day($to) . ' の期間は、あなたのシフトは入っていません');
        }
        out(array('ok' => true, 'count' => $count, 'people' => count($byUser), 'shortages' => shortages($from, $to)));
        break;

    case 'notify_shortage':
        // 不足している枠をスタッフ全員に知らせる（ヘルプ募集）
        need_post();
        need_admin();
        list($from, $to) = v_range(in());
        $list = shortages($from, $to);
        if (!$list) {
            fail('不足している枠はありません');
        }
        $st = db()->prepare('SELECT id FROM users WHERE active = 1 AND id <> ?');
        $st->execute(array($me['id']));
        $ids = $st->fetchAll(PDO::FETCH_COLUMN);
        notify($ids, 'help', '人手が足りない日があります。入れる方は連絡してください', shortage_lines($list));
        out(array('ok' => true, 'people' => count($ids)));
        break;

    case 'remind':
        // 期間内の希望をまだ出していない人に催促する
        need_post();
        need_admin();
        list($from, $to) = v_range(in());
        $st = db()->prepare("SELECT id FROM users WHERE active = 1 AND role = 'staff'
            AND id NOT IN (SELECT user_id FROM availability WHERE date BETWEEN ? AND ?)");
        $st->execute(array($from, $to));
        $ids = $st->fetchAll(PDO::FETCH_COLUMN);
        notify($ids, 'remind', '希望シフトを提出してください', fmt_day($from) . '〜' . fmt_day($to) . ' の希望がまだ出ていません');
        out(array('ok' => true, 'people' => count($ids)));
        break;

    // ---------- 通知 ----------

    case 'notifications':
        need_login();
        $st = db()->prepare('SELECT id, type, title, body, created_at, read_at FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 50');
        $st->execute(array($me['id']));
        $items = $st->fetchAll();
        $st = db()->prepare('SELECT COUNT(*) FROM notifications WHERE user_id = ? AND read_at IS NULL');
        $st->execute(array($me['id']));
        out(array('items' => $items, 'unread' => (int)$st->fetchColumn()));
        break;

    case 'notifications_read':
        need_post();
        need_login();
        db()->prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')->execute(array(now(), $me['id']));
        out(array('ok' => true));
        break;

    case 'push_key':
        need_login();
        $keys = function_exists('curl_init') ? vapid_keys() : null;
        out(array('key' => $keys ? $keys['public'] : null));
        break;

    case 'push_subscribe':
        need_post();
        need_login();
        $b = in();
        $endpoint = isset($b['endpoint']) && is_string($b['endpoint']) ? $b['endpoint'] : '';
        $u = parse_url($endpoint);
        if (strlen($endpoint) > 1000 || !$u || !isset($u['scheme'], $u['host']) || $u['scheme'] !== 'https' || !push_host_allowed($u['host'])) {
            fail('このブラウザのプッシュ通知には対応していません');
        }
        $k = isset($b['keys']) && is_array($b['keys']) ? $b['keys'] : array();
        $st = db()->prepare('INSERT INTO push_subs (user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id');
        $st->execute(array($me['id'], $endpoint, substr((string)(isset($k['p256dh']) ? $k['p256dh'] : ''), 0, 200), substr((string)(isset($k['auth']) ? $k['auth'] : ''), 0, 100), now()));
        out(array('ok' => true));
        break;

    case 'push_unsubscribe':
        need_post();
        need_login();
        $b = in();
        db()->prepare('DELETE FROM push_subs WHERE user_id = ? AND endpoint = ?')->execute(array($me['id'], (string)(isset($b['endpoint']) ? $b['endpoint'] : '')));
        out(array('ok' => true));
        break;

    case 'notify_test':
        need_post();
        need_login();
        notify(array($me['id']), 'test', 'テスト通知', 'この通知が届いていれば、通知の設定は完了です');
        out(array('ok' => true));
        break;

    default:
        fail('不明な操作です', 404);
}
