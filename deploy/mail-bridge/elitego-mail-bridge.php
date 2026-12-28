<?php
/**
 * Elite Go HTTPS mail bridge for existing PHP hosting.
 *
 * Railway Hobby blocks outbound SMTP. This script accepts authenticated HTTPS
 * requests from the Elite Go API and submits them to mail.elitego.co.za.
 *
 * Install:
 *  1. Copy elitego-mail-bridge.config.example.php to elitego-mail-bridge.config.php
 *     OUTSIDE the public web root and fill in the values.
 *  2. Upload this file to an HTTPS site and point $configPath at that config.
 *  3. Set EMAIL_PROVIDER=webhook, EMAIL_WEBHOOK_URL=<this URL> and
 *     EMAIL_WEBHOOK_TOKEN=<the same token> on the API.
 */
declare(strict_types=1);

$configPath = dirname(__DIR__) . '/elitego-mail-bridge.config.php';

function respond(int $status, array $body): void
{
    http_response_code($status);
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    echo json_encode($body);
    exit;
}

if (($_SERVER['REQUEST_METHOD'] ?? '') === 'GET') {
    respond(200, ['ok' => true]);
}
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    respond(405, ['error' => 'method_not_allowed']);
}
if (empty($_SERVER['HTTPS']) || $_SERVER['HTTPS'] === 'off') {
    respond(403, ['error' => 'https_required']);
}
if (!is_file($configPath)) {
    respond(503, ['error' => 'not_configured']);
}
$config = require $configPath;
$token = (string)($config['token'] ?? '');
if (strlen($token) < 32) {
    respond(503, ['error' => 'not_configured']);
}

$auth = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
if ($auth === '' && function_exists('getallheaders')) {
    foreach (getallheaders() as $k => $v) {
        if (strtolower($k) === 'authorization') {
            $auth = $v;
        }
    }
}
if (!hash_equals('Bearer ' . $token, (string)$auth)) {
    respond(401, ['error' => 'unauthorized']);
}

$raw = file_get_contents('php://input', false, null, 0, 262145);
if ($raw === false || strlen($raw) > 262144) {
    respond(413, ['error' => 'too_large']);
}
$in = json_decode($raw, true);
if (!is_array($in)) {
    respond(400, ['error' => 'invalid_json']);
}

$to = trim((string)($in['to'] ?? ''));
$subject = trim((string)($in['subject'] ?? ''));
$text = (string)($in['textBody'] ?? '');
$html = (string)($in['htmlBody'] ?? '');
if (!filter_var($to, FILTER_VALIDATE_EMAIL) || preg_match('/[\r\n]/', $to . $subject) || $subject === '' || $text === '') {
    respond(400, ['error' => 'invalid_message']);
}

$from = strtolower(trim((string)($in['from'] ?? '')));
if (preg_match('/<([^>]+)>/', $from, $m)) {
    $from = $m[1];
}
$mailboxes = (array)($config['mailboxes'] ?? []);
if (!isset($mailboxes[$from])) {
    $from = 'noreply@elitego.co.za';
}
if (empty($mailboxes[$from])) {
    respond(503, ['error' => 'mailbox_unavailable']);
}

// Simple per-minute rate limit.
$limitFile = sys_get_temp_dir() . '/elitego-bridge-' . gmdate('YmdHi');
$fh = fopen($limitFile, 'c+');
flock($fh, LOCK_EX);
$count = (int)stream_get_contents($fh) + 1;
ftruncate($fh, 0);
rewind($fh);
fwrite($fh, (string)$count);
flock($fh, LOCK_UN);
fclose($fh);
if ($count > (int)($config['per_minute'] ?? 60)) {
    respond(429, ['error' => 'rate_limited']);
}

$host = (string)($config['smtp_host'] ?? 'mail.elitego.co.za');
$port = (int)($config['smtp_port'] ?? 465);
$ctx = stream_context_create(['ssl' => ['verify_peer' => true, 'verify_peer_name' => true, 'peer_name' => $host]]);
$sock = @stream_socket_client("ssl://$host:$port", $errno, $errstr, 8, STREAM_CLIENT_CONNECT, $ctx);
if (!$sock) {
    respond(502, ['error' => 'smtp_unreachable']);
}
stream_set_timeout($sock, 8);

function smtpRead($sock): int
{
    $line = '';
    do {
        $line = fgets($sock, 1024);
        if ($line === false) {
            return 0;
        }
    } while (isset($line[3]) && $line[3] === '-');
    return (int)substr($line, 0, 3);
}
function smtpCmd($sock, string $cmd, array $ok): void
{
    fwrite($sock, $cmd . "\r\n");
    $code = smtpRead($sock);
    if (!in_array($code, $ok, true)) {
        fclose($sock);
        respond($code >= 500 && $code < 600 && strpos($cmd, 'RCPT') === 0 ? 422 : 502, ['error' => 'smtp_' . $code]);
    }
}

if (smtpRead($sock) !== 220) {
    respond(502, ['error' => 'smtp_greeting']);
}
smtpCmd($sock, 'EHLO elitego.co.za', [250]);
smtpCmd($sock, 'AUTH LOGIN', [334]);
smtpCmd($sock, base64_encode($from), [334]);
smtpCmd($sock, base64_encode((string)$mailboxes[$from]), [235]);
smtpCmd($sock, "MAIL FROM:<$from>", [250]);
smtpCmd($sock, "RCPT TO:<$to>", [250, 251]);
smtpCmd($sock, 'DATA', [354]);

$messageId = '<' . bin2hex(random_bytes(12)) . '@elitego.co.za>';
$boundary = 'eg' . bin2hex(random_bytes(8));
$headers = [
    "From: Elite Go <$from>",
    "To: <$to>",
    'Subject: =?UTF-8?B?' . base64_encode($subject) . '?=',
    'Date: ' . gmdate('D, d M Y H:i:s') . ' +0000',
    "Message-ID: $messageId",
    'MIME-Version: 1.0',
];
$plain = "Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" . chunk_split(base64_encode($text));
if ($html !== '') {
    $headers[] = "Content-Type: multipart/alternative; boundary=\"$boundary\"";
    $body = "--$boundary\r\n$plain\r\n--$boundary\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n"
        . chunk_split(base64_encode($html)) . "\r\n--$boundary--\r\n";
    $message = implode("\r\n", $headers) . "\r\n\r\n" . $body;
} else {
    $message = implode("\r\n", $headers) . "\r\n" . $plain;
}
smtpCmd($sock, rtrim($message, "\r\n") . "\r\n.", [250]);
fwrite($sock, "QUIT\r\n");
fclose($sock);

respond(200, ['accepted' => true, 'messageId' => $messageId]);
