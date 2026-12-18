<?php
// データベース（SQLite）への接続と、テーブルの作成をまとめたファイル

date_default_timezone_set('Asia/Tokyo');

define('DATA_DIR', __DIR__ . '/../data');

// data/ フォルダをブラウザから直接見られないようにする設定
const HTACCESS_DENY = "<IfModule mod_authz_core.c>\n  Require all denied\n</IfModule>\n<IfModule !mod_authz_core.c>\n  Order deny,allow\n  Deny from all\n</IfModule>\n";

// 設定（データベースのファイル名、プッシュ通知の鍵）を読む。なければ自動で作る
function app_config()
{
    if (isset($GLOBALS['__app_config'])) {
        return $GLOBALS['__app_config'];
    }
    if (!is_dir(DATA_DIR)) {
        mkdir(DATA_DIR, 0700, true);
    }
    if (!file_exists(DATA_DIR . '/.htaccess')) {
        file_put_contents(DATA_DIR . '/.htaccess', HTACCESS_DENY);
    }
    $file = DATA_DIR . '/config.php';
    if (file_exists($file)) {
        $cfg = require $file;
    } else {
        // データベースのファイル名は推測できないランダムな名前にする
        $cfg = array('db_file' => 'shift-' . bin2hex(random_bytes(12)) . '.sqlite');
        save_config($cfg);
    }
    $GLOBALS['__app_config'] = $cfg;
    return $cfg;
}

function save_config($cfg)
{
    $php = "<?php\n// 自動生成されたファイル。公開リポジトリには入れないこと\nreturn " . var_export($cfg, true) . ";\n";
    file_put_contents(DATA_DIR . '/config.php', $php, LOCK_EX);
    $GLOBALS['__app_config'] = $cfg;
}

function db()
{
    static $pdo = null;
    if ($pdo !== null) {
        return $pdo;
    }
    $cfg = app_config();
    $pdo = new PDO('sqlite:' . DATA_DIR . '/' . $cfg['db_file']);
    $pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
    $pdo->setAttribute(PDO::ATTR_DEFAULT_FETCH_MODE, PDO::FETCH_ASSOC);
    $pdo->exec('PRAGMA foreign_keys = ON');
    $pdo->exec('PRAGMA busy_timeout = 5000');
    migrate($pdo);
    return $pdo;
}

// テーブルがなければ作る
function migrate($pdo)
{
    $pdo->exec("
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            login_id TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'staff',      -- admin（管理者） / staff（利用者）
            employment TEXT NOT NULL DEFAULT '',     -- 役職タグ：社員・パート・アルバイトなど
            wage INTEGER NOT NULL DEFAULT 0,         -- 時給（円）
            max_hours_week REAL,                     -- 週の上限時間（空なら上限なし）
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS skills (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE                -- できること：レジ・調理など
        );
        CREATE TABLE IF NOT EXISTS user_skills (
            user_id INTEGER NOT NULL,
            skill_id INTEGER NOT NULL,
            PRIMARY KEY (user_id, skill_id)
        );
        CREATE TABLE IF NOT EXISTS slots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,                      -- シフト枠の名前：早番・遅番など
            start_time TEXT NOT NULL,
            end_time TEXT NOT NULL,
            required INTEGER NOT NULL DEFAULT 1,     -- 必要人数
            weekdays TEXT NOT NULL DEFAULT '0,1,2,3,4,5,6',  -- 0=日 … 6=土
            skill_reqs TEXT NOT NULL DEFAULT '{}',   -- 必要スキル {スキルID: 人数}
            sort INTEGER NOT NULL DEFAULT 0,
            active INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS availability (
            user_id INTEGER NOT NULL,
            date TEXT NOT NULL,
            kind TEXT NOT NULL,                      -- all（終日可） / range（時間指定） / ng（不可）
            start_time TEXT,
            end_time TEXT,
            note TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL,
            PRIMARY KEY (user_id, date)
        );
        CREATE TABLE IF NOT EXISTS assignments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            date TEXT NOT NULL,
            slot_id INTEGER NOT NULL,
            user_id INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'draft',    -- draft（下書き） / published（確定）
            UNIQUE (date, slot_id, user_id)
        );
        CREATE TABLE IF NOT EXISTS notifications (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            type TEXT NOT NULL,
            title TEXT NOT NULL,
            body TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            read_at TEXT
        );
        CREATE TABLE IF NOT EXISTS push_subs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            endpoint TEXT NOT NULL UNIQUE,
            p256dh TEXT NOT NULL DEFAULT '',
            auth TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS login_attempts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            login_id TEXT NOT NULL,
            ip TEXT NOT NULL,
            at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_assign_date ON assignments (date);
        CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications (user_id, id);
    ");
}

function setting_get($key, $default)
{
    $st = db()->prepare('SELECT value FROM settings WHERE key = ?');
    $st->execute(array($key));
    $v = $st->fetchColumn();
    return $v === false ? $default : json_decode($v, true);
}

function setting_set($key, $value)
{
    $st = db()->prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    $st->execute(array($key, json_encode($value, JSON_UNESCAPED_UNICODE)));
}

// 雇用形態の一覧（初期値つき）
function employment_types()
{
    return setting_get('employment_types', array('社員', 'パート', 'アルバイト'));
}

function now()
{
    return date('Y-m-d H:i:s');
}

// 'HH:MM' を分に直す
function time_min($t)
{
    $p = explode(':', $t);
    return (int)$p[0] * 60 + (int)$p[1];
}

// '2026-12-21' → '12/21(月)'
function fmt_day($date)
{
    $wd = array('日', '月', '火', '水', '木', '金', '土');
    $ts = strtotime($date);
    return date('n/j', $ts) . '(' . $wd[(int)date('w', $ts)] . ')';
}

// シフト枠を読む（曜日と必要スキルを配列に直す）
function load_slots($onlyActive = true)
{
    $sql = 'SELECT * FROM slots' . ($onlyActive ? ' WHERE active = 1' : '') . ' ORDER BY start_time, sort, id';
    $rows = db()->query($sql)->fetchAll();
    foreach ($rows as &$r) {
        $r['id'] = (int)$r['id'];
        $r['required'] = (int)$r['required'];
        $r['active'] = (int)$r['active'];
        $r['weekdays'] = $r['weekdays'] === '' ? array() : array_map('intval', explode(',', $r['weekdays']));
        $reqs = json_decode($r['skill_reqs'], true);
        $r['skill_reqs'] = array();
        if (is_array($reqs)) {
            foreach ($reqs as $sid => $cnt) {
                if ((int)$cnt > 0) {
                    $r['skill_reqs'][(int)$sid] = (int)$cnt;
                }
            }
        }
    }
    unset($r);
    return $rows;
}

// ユーザーID => 持っているスキルIDの配列
function user_skill_map()
{
    $map = array();
    foreach (db()->query('SELECT user_id, skill_id FROM user_skills') as $r) {
        $map[(int)$r['user_id']][] = (int)$r['skill_id'];
    }
    return $map;
}
