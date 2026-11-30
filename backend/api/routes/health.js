const express = require('express');

const requiredEnvironment = [
  'FIREBASE_DATABASE_URL',
  'FIREBASE_SERVICE_ACCOUNT_JSON',
  'GITHUB_TOKEN',
  'GITHUB_REPOSITORY',
  'SMART_IMESSAGE_API_URL',
  'SMART_IMESSAGE_INSTANCE_NAME',
  'SMART_IMESSAGE_API_TOKEN',
  'OTP_HMAC_SECRET',
];

function getMissingConfiguration(environment = process.env) {
  const missing = requiredEnvironment.filter(
    (key) => !String(environment[key] ?? '').trim(),
  );
  const serviceAccount = String(
    environment.FIREBASE_SERVICE_ACCOUNT_JSON ?? '',
  ).trim();

  if (serviceAccount) {
    try {
      const parsed = JSON.parse(serviceAccount);
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.project_id !== 'string' ||
        !parsed.project_id.trim() ||
        typeof parsed.client_email !== 'string' ||
        !/^[^@\s]+@[^@\s]+\.iam\.gserviceaccount\.com$/.test(
          parsed.client_email,
        ) ||
        typeof parsed.private_key !== 'string' ||
        !parsed.private_key.includes('-----BEGIN PRIVATE KEY-----')
      ) {
        missing.push('FIREBASE_SERVICE_ACCOUNT_JSON');
      }
    } catch {
      missing.push('FIREBASE_SERVICE_ACCOUNT_JSON');
    }
  }

  const otpHmacSecret = String(environment.OTP_HMAC_SECRET ?? '');
  if (otpHmacSecret && otpHmacSecret.length < 32) {
    missing.push('OTP_HMAC_SECRET');
  }

  const smartImessageUrl = String(
    environment.SMART_IMESSAGE_API_URL ?? '',
  ).trim();
  if (smartImessageUrl) {
    try {
      const parsed = new URL(smartImessageUrl);
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        missing.push('SMART_IMESSAGE_API_URL');
      }
    } catch {
      missing.push('SMART_IMESSAGE_API_URL');
    }
  }

  return [...new Set(missing)];
}

const router = express.Router();

router.get('/ready', (_req, res) => {
  const missing = getMissingConfiguration();
  if (missing.length > 0) {
    return res.status(503).json({
      ok: false,
      missing_configuration: missing,
    });
  }
  return res.json({ ok: true });
});

router.get('/', (_req, res) => res.json({ ok: true }));

router.getMissingConfiguration = getMissingConfiguration;
module.exports = router;
