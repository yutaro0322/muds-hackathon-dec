<?php
// 通知をまとめたファイル
//  ・アプリ内通知：notifications テーブルに保存し、画面のお知らせ一覧に表示する
//  ・プッシュ通知：Web Push（ブラウザやスマホに通知を届けるしくみ）でスマホに知らせる
// 将来メールや LINE を足すときは、notify() の最後に送信処理を追加すればよい

function notify($userIds, $type, $title, $body)
{
    $userIds = array_values(array_unique(array_map('intval', $userIds)));
    if (!$userIds) {
        return;
    }
    $st = db()->prepare('INSERT INTO notifications (user_id, type, title, body, created_at) VALUES (?, ?, ?, ?, ?)');
    foreach ($userIds as $uid) {
        $st->execute(array($uid, $type, $title, $body, now()));
    }
    push_send($userIds);
    // TODO: メール・LINE で送る場合はここに追加する
}

function admin_ids()
{
    return array_map('intval', db()->query("SELECT id FROM users WHERE role = 'admin' AND active = 1")->fetchAll(PDO::FETCH_COLUMN));
}

function b64u($s)
{
    return rtrim(strtr(base64_encode($s), '+/', '-_'), '=');
}

// プッシュ通知用の鍵（VAPID 鍵：送信元がこのアプリだと証明するための鍵）。なければ作って data/config.php に保存する
function vapid_keys()
{
    $cfg = app_config();
    if (!empty($cfg['vapid_private']) && !empty($cfg['vapid_public'])) {
        return array('private' => $cfg['vapid_private'], 'public' => $cfg['vapid_public']);
    }
    if (!function_exists('openssl_pkey_new')) {
        return null;
    }
    $key = @openssl_pkey_new(array('curve_name' => 'prime256v1', 'private_key_type' => OPENSSL_KEYTYPE_EC));
    if (!$key || !openssl_pkey_export($key, $pem)) {
        return null;
    }
    $d = openssl_pkey_get_details($key);
    if (empty($d['ec']['x']) || empty($d['ec']['y'])) {
        return null;
    }
    $pub = "\x04" . str_pad($d['ec']['x'], 32, "\0", STR_PAD_LEFT) . str_pad($d['ec']['y'], 32, "\0", STR_PAD_LEFT);
    $cfg['vapid_private'] = $pem;
    $cfg['vapid_public'] = b64u($pub);
    save_config($cfg);
    return array('private' => $pem, 'public' => $cfg['vapid_public']);
}

// openssl の署名（DER 形式）を、JWT で使う 64 バイトの形式に直す
function der_to_raw($der)
{
    $pos = 2;
    if (ord($der[1]) & 0x80) {
        $pos = 2 + (ord($der[1]) & 0x7f);
    }
    $rlen = ord($der[$pos + 1]);
    $r = substr($der, $pos + 2, $rlen);
    $pos += 2 + $rlen;
    $slen = ord($der[$pos + 1]);
    $s = substr($der, $pos + 2, $slen);
    $r = str_pad(ltrim($r, "\0"), 32, "\0", STR_PAD_LEFT);
    $s = str_pad(ltrim($s, "\0"), 32, "\0", STR_PAD_LEFT);
    return $r . $s;
}

// 送信元を証明するトークン（JWT）を作る
function vapid_jwt($aud, $sub, $pem)
{
    $h = b64u(json_encode(array('typ' => 'JWT', 'alg' => 'ES256')));
    $p = b64u(json_encode(array('aud' => $aud, 'exp' => time() + 43200, 'sub' => $sub), JSON_UNESCAPED_SLASHES));
    if (!openssl_sign($h . '.' . $p, $der, $pem, OPENSSL_ALGO_SHA256)) {
        return null;
    }
    return $h . '.' . $p . '.' . b64u(der_to_raw($der));
}

// 登録を受け付けるプッシュサービスのホスト名（これ以外の URL にはサーバーから送信しない）
function push_host_allowed($host)
{
    $host = strtolower((string)$host);
    foreach (array('fcm.googleapis.com', 'updates.push.services.mozilla.com') as $h) {
        if ($host === $h) {
            return true;
        }
    }
    foreach (array('.push.apple.com', '.notify.windows.com', '.push.services.mozilla.com') as $suffix) {
        if (substr($host, -strlen($suffix)) === $suffix) {
            return true;
        }
    }
    return false;
}

// このアプリの URL（JWT の連絡先として使う）
function app_url()
{
    $https = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off');
    $host = isset($_SERVER['HTTP_HOST']) ? $_SERVER['HTTP_HOST'] : 'localhost';
    $dir = isset($_SERVER['SCRIPT_NAME']) ? rtrim(dirname($_SERVER['SCRIPT_NAME']), '/') : '';
    return ($https ? 'https' : 'http') . '://' . $host . $dir . '/';
}

// 中身のないプッシュ通知を送る。スマホ側（sw.js）が受け取ったあと、最新のお知らせをサーバーに取りに来る。
// 通知の中身を暗号化して送る処理を省けるので、ライブラリなしで実装できる
function push_send($userIds)
{
    if (!function_exists('curl_init') || !$userIds) {
        return;
    }
    $db = db();
    $ph = implode(',', array_fill(0, count($userIds), '?'));
    $st = $db->prepare("SELECT id, endpoint FROM push_subs WHERE user_id IN ($ph)");
    $st->execute(array_values($userIds));
    $subs = $st->fetchAll();
    if (!$subs) {
        return;
    }
    $keys = vapid_keys();
    if (!$keys) {
        return;
    }
    $del = $db->prepare('DELETE FROM push_subs WHERE id = ?');
    $jwtCache = array();
    foreach ($subs as $sub) {
        $u = parse_url($sub['endpoint']);
        if (!$u || !isset($u['scheme'], $u['host']) || $u['scheme'] !== 'https' || !push_host_allowed($u['host'])) {
            $del->execute(array($sub['id']));
            continue;
        }
        $aud = 'https://' . $u['host'];
        if (!isset($jwtCache[$aud])) {
            $jwtCache[$aud] = vapid_jwt($aud, app_url(), $keys['private']);
        }
        if (!$jwtCache[$aud]) {
            continue;
        }
        $ch = curl_init($sub['endpoint']);
        curl_setopt_array($ch, array(
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => '',
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 5,
            CURLOPT_CONNECTTIMEOUT => 3,
            CURLOPT_HTTPHEADER => array(
                'TTL: 86400',
                'Urgency: high',
                'Content-Length: 0',
                'Authorization: vapid t=' . $jwtCache[$aud] . ', k=' . $keys['public'],
            ),
        ));
        curl_exec($ch);
        $code = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);
        if ($code === 404 || $code === 410) {
            // 通知の登録が無効になっている（アプリを消したなど）ので削除する
            $del->execute(array($sub['id']));
        }
    }
}
