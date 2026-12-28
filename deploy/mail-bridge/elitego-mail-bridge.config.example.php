<?php
// Keep the filled-in copy outside the public web root. Never commit it.
return [
    'token' => '', // At least 32 random characters; must equal EMAIL_WEBHOOK_TOKEN.
    'smtp_host' => 'mail.elitego.co.za',
    'smtp_port' => 465,
    'per_minute' => 60,
    'mailboxes' => [
        'noreply@elitego.co.za' => '',
        'drivers@elitego.co.za' => '',
        'passengers@elitego.co.za' => '',
        'payments@elitego.co.za' => '',
        'safety@elitego.co.za' => '',
    ],
];
