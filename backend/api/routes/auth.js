const express = require('express');
const crypto = require('crypto');
const {
  getFirebaseAuth,
  getFirebaseDatabase,
} = require('../services/firebase_admin');
const {
  normalizeYemenPhoneKey,
  passwordMatches,
} = require('../services/auth_utils');

const OTP_LIFETIME_MS = 5 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const DELIVERY_STATUS_POLL_ATTEMPTS = 8;
const DELIVERY_STATUS_POLL_INTERVAL_MS = 1500;

class WhatsAppOtpError extends Error {
  constructor(message, code, statusCode, details = {}) {
    super(message);
    this.name = 'WhatsAppOtpError';
    this.code = code;
    this.statusCode = statusCode;
    this.deliveryStatus = details.deliveryStatus;
    this.deliveryAck = details.deliveryAck;
  }
}

const normalizePhone = (value = '') => {
  const digits = String(value)
    .trim()
    .replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (char) => {
      const code = char.charCodeAt(0);
      const base = code >= 0x06f0 ? 0x06f0 : 0x0660;
      return String.fromCharCode(0x30 + (code - base));
    })
    .replace(/\D/g, '');

  if (!digits) return '';
  const withoutPrefix = digits.startsWith('00') ? digits.slice(2) : digits;
  const withoutCountry = withoutPrefix.startsWith('967')
    ? withoutPrefix.slice(3)
    : withoutPrefix.startsWith('0')
      ? withoutPrefix.slice(1)
      : withoutPrefix;

  if (!withoutCountry || withoutCountry.length !== 9) return '';
  return `+967${withoutCountry}`;
};

const getSmartImessageConfig = () => {
  const apiUrl = String(process.env.SMART_IMESSAGE_API_URL ?? '')
    .trim()
    .replace(/\/+$/, '');
  const instanceName = String(
    process.env.SMART_IMESSAGE_INSTANCE_NAME ?? '',
  ).trim();
  const apiToken = String(process.env.SMART_IMESSAGE_API_TOKEN ?? '').trim();

  if (!apiUrl || !instanceName || !apiToken) {
    throw new WhatsAppOtpError(
      'Smart iMessage credentials are not configured',
      'SMART_IMESSAGE_NOT_CONFIGURED',
      503,
    );
  }
  let endpoint;
  try {
    endpoint = new URL(`${apiUrl}/messages/text`);
  } catch {
    throw new WhatsAppOtpError(
      'Smart iMessage API URL is invalid',
      'SMART_IMESSAGE_INVALID_CONFIGURATION',
      503,
    );
  }
  if (!['http:', 'https:'].includes(endpoint.protocol)) {
    throw new WhatsAppOtpError(
      'Smart iMessage API URL must use HTTP or HTTPS',
      'SMART_IMESSAGE_INVALID_CONFIGURATION',
      503,
    );
  }
  endpoint.searchParams.set('instance_name', instanceName);

  return { apiUrl, endpoint, apiToken };
};

const getOtpHmacSecret = () => {
  const otpHmacSecret = String(process.env.OTP_HMAC_SECRET ?? '');
  if (otpHmacSecret.length < 32) {
    throw new WhatsAppOtpError(
      'OTP_HMAC_SECRET must contain at least 32 characters',
      'OTP_HASH_NOT_CONFIGURED',
      503,
    );
  }
  return otpHmacSecret;
};

const hashOtp = (phoneKey, salt, otp, secret) => crypto
  .createHmac('sha256', secret)
  .update(`${phoneKey}:${salt}:${otp}`)
  .digest('hex');

const createOtpChallenge = (phoneKey, otp, now = Date.now()) => {
  const otpHmacSecret = getOtpHmacSecret();
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    id: crypto.randomBytes(16).toString('hex'),
    status: 'pending',
    salt,
    otp_hash: hashOtp(phoneKey, salt, otp, otpHmacSecret),
    attempts: 0,
    created_at_ms: now,
    expires_at_ms: now + OTP_LIFETIME_MS,
    cooldown_until_ms: now + OTP_RESEND_COOLDOWN_MS,
  };
};

const sendWhatsAppOtp = async (phone, otp) => {
  const { apiUrl, endpoint, apiToken } = getSmartImessageConfig();
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${apiToken}`,
    },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      to: phone.replace(/^\+/, ''),
      body: `رمز التحقق الخاص بك من SHEM هو ${otp}. صالح لمدة 5 دقائق.`,
    }),
  });

  const responseText = await response.text();
  let data;
  try {
    data = responseText ? JSON.parse(responseText) : null;
  } catch {
    if (response.ok) {
      throw new WhatsAppOtpError(
        'Smart iMessage returned a non-JSON success response',
        'SMART_IMESSAGE_INVALID_RESPONSE',
        502,
      );
    }
  }

  if (!response.ok) {
    const code = response.status === 401 || response.status === 403
      ? 'SMART_IMESSAGE_AUTH_FAILED'
      : response.status === 429
        ? 'SMART_IMESSAGE_RATE_LIMITED'
        : response.status === 404
          ? 'SMART_IMESSAGE_INSTANCE_NOT_FOUND'
          : `SMART_IMESSAGE_HTTP_${response.status}`;
    throw new WhatsAppOtpError(
      `Smart iMessage request failed with status ${response.status}`,
      code,
      code === 'SMART_IMESSAGE_RATE_LIMITED' ? 429 : 502,
    );
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new WhatsAppOtpError(
      'Smart iMessage returned an invalid response',
      'SMART_IMESSAGE_INVALID_RESPONSE',
      502,
    );
  }
  if (data.sent !== true) {
    throw new WhatsAppOtpError(
      'Smart iMessage did not confirm that the message was queued',
      'SMART_IMESSAGE_SEND_REJECTED',
      502,
    );
  }
  if (!Number.isInteger(data.id) || data.id < 1) {
    throw new WhatsAppOtpError(
      'Smart iMessage returned no valid message ID',
      'SMART_IMESSAGE_INVALID_RESPONSE',
      502,
    );
  }

  let deliveryStatus = '';
  let deliveryAck = '';
  for (let attempt = 0; attempt < DELIVERY_STATUS_POLL_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, DELIVERY_STATUS_POLL_INTERVAL_MS),
      );
    }

    const statusUrl = new URL(
      `${apiUrl}/messages/${encodeURIComponent(data.id)}`,
    );
    const statusResponse = await fetch(statusUrl, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${apiToken}`,
      },
      signal: AbortSignal.timeout(5000),
    });
    const statusText = await statusResponse.text();
    let statusData;
    try {
      statusData = statusText ? JSON.parse(statusText) : null;
    } catch {
      if (statusResponse.ok) {
        throw new WhatsAppOtpError(
          'Smart iMessage returned a non-JSON message status',
          'SMART_IMESSAGE_INVALID_RESPONSE',
          502,
        );
      }
    }

    if (!statusResponse.ok) {
      const code = statusResponse.status === 401 ||
          statusResponse.status === 403
        ? 'SMART_IMESSAGE_AUTH_FAILED'
        : statusResponse.status === 404
          ? 'SMART_IMESSAGE_MESSAGE_NOT_FOUND'
          : `SMART_IMESSAGE_STATUS_HTTP_${statusResponse.status}`;
      throw new WhatsAppOtpError(
        `Smart iMessage message status request failed with status ${statusResponse.status}`,
        code,
        502,
      );
    }
    if (
      !statusData ||
      typeof statusData !== 'object' ||
      typeof statusData.status !== 'string'
    ) {
      throw new WhatsAppOtpError(
        'Smart iMessage returned an invalid message status',
        'SMART_IMESSAGE_INVALID_RESPONSE',
        502,
      );
    }

    deliveryStatus = statusData.status.toLowerCase();
    deliveryAck = String(statusData.ack ?? '').toLowerCase();
    if (
      deliveryStatus === 'read' ||
      (deliveryStatus === 'delivered' &&
        ['device', 'read'].includes(deliveryAck))
    ) {
      return { ...data, deliveryStatus, deliveryAck };
    }
    if (['unsent', 'invalid', 'expired'].includes(deliveryStatus)) {
      throw new WhatsAppOtpError(
        `Smart iMessage could not deliver message ${data.id} (status: ${deliveryStatus}, ack: ${deliveryAck || 'unknown'})`,
        'SMART_IMESSAGE_DELIVERY_FAILED',
        502,
        { deliveryStatus, deliveryAck },
      );
    }
  }

  throw new WhatsAppOtpError(
    `Smart iMessage has not confirmed delivery for message ${data.id} (status: ${deliveryStatus || 'unknown'}, ack: ${deliveryAck || 'unknown'})`,
    'SMART_IMESSAGE_DELIVERY_PENDING',
    504,
    { deliveryStatus, deliveryAck },
  );
};

function createFirebaseDependencies() {
  const otpChallengeReference = (phoneKey) =>
    getFirebaseDatabase().ref(`auth_otp_challenges/${phoneKey}`);
  const storeOtpChallenge = async (phoneKey, challenge) => {
    const result = await otpChallengeReference(phoneKey).transaction(
      (current) => {
        if (
          current &&
          Number(current.cooldown_until_ms) > challenge.created_at_ms
        ) {
          return;
        }
        return challenge;
      },
      undefined,
      false,
    );
    if (!result.committed) {
      throw new WhatsAppOtpError(
        'An OTP was requested too recently',
        'OTP_RATE_LIMITED',
        429,
      );
    }
  };
  const markOtpDeliveryFailed = async (phoneKey, challengeId) => {
    await otpChallengeReference(phoneKey).transaction(
      (current) => {
        if (!current || current.id !== challengeId) return;
        return {
          ...current,
          status: 'delivery_failed',
          salt: null,
          otp_hash: null,
        };
      },
      undefined,
      false,
    );
  };
  const verifyOtpChallenge = async (phoneKey, otp) => {
    const now = Date.now();
    const otpHmacSecret = getOtpHmacSecret();
    let resultCode;
    const result = await otpChallengeReference(phoneKey).transaction(
      (current) => {
        if (!current) {
          resultCode = 'OTP_NOT_REQUESTED';
          return;
        }
        if (current.status !== 'pending') {
          resultCode = current.status === 'expired'
            ? 'OTP_EXPIRED'
            : current.status === 'locked'
              ? 'OTP_ATTEMPTS_EXHAUSTED'
              : 'OTP_INVALID';
          return;
        }
        if (Number(current.expires_at_ms) <= now) {
          resultCode = 'OTP_EXPIRED';
          return {
            ...current,
            status: 'expired',
            salt: null,
            otp_hash: null,
          };
        }

        const submittedHash = hashOtp(
          phoneKey,
          String(current.salt ?? ''),
          otp,
          otpHmacSecret,
        );
        const expectedHash = Buffer.from(
          String(current.otp_hash ?? ''),
          'hex',
        );
        const actualHash = Buffer.from(submittedHash, 'hex');
        if (
          expectedHash.length === actualHash.length &&
          crypto.timingSafeEqual(expectedHash, actualHash)
        ) {
          resultCode = 'verified';
          return {
            ...current,
            status: 'verified',
            salt: null,
            otp_hash: null,
            verified_at_ms: now,
          };
        }

        const attempts = Number(current.attempts ?? 0) + 1;
        const locked = attempts >= OTP_MAX_ATTEMPTS;
        resultCode = locked ? 'OTP_ATTEMPTS_EXHAUSTED' : 'OTP_INVALID';
        return {
          ...current,
          status: locked ? 'locked' : 'pending',
          attempts,
          ...(locked ? { salt: null, otp_hash: null } : {}),
        };
      },
      undefined,
      false,
    );
    if (result.committed && resultCode === 'verified') {
      return { verified: true };
    }
    return { verified: false, code: resultCode || 'OTP_INVALID' };
  };

  const readProfile = async (profileId) => {
    const snapshot = await getFirebaseDatabase()
      .ref(`profiles/${profileId}`).once('value');
    return snapshot.val();
  };
  const readAuthIndex = async (uid) => {
    const snapshot = await getFirebaseDatabase()
      .ref(`auth_index/${uid}`).once('value');
    return snapshot.val() ?? {};
  };
  const findProfileByVerifiedEmail = async (email) => {
    const normalizedEmail = String(email ?? '').trim().toLowerCase();
    if (!normalizedEmail) return null;
    const snapshot = await getFirebaseDatabase()
      .ref('profiles').once('value');
    const profiles = snapshot.val();
    if (!profiles || typeof profiles !== 'object') return null;
    for (const [profileId, profile] of Object.entries(profiles)) {
      const emails = [profile?.google_email, profile?.email]
        .map((value) => String(value ?? '').trim().toLowerCase());
      if (emails.includes(normalizedEmail)) {
        return { profileId, profile };
      }
    }
    return null;
  };
  const findProfileByGoogleIdentity = async (uid, email) => {
    const normalizedEmail = String(email ?? '').trim().toLowerCase();
    const snapshot = await getFirebaseDatabase().ref('profiles').once('value');
    const profiles = snapshot.val();
    if (!profiles || typeof profiles !== 'object') return null;
    for (const [profileId, profile] of Object.entries(profiles)) {
      const linkedUid = String(profile?.google_uid ?? '').trim();
      const linkedEmail = String(profile?.google_email ?? '')
        .trim()
        .toLowerCase();
      if (
        linkedUid === uid ||
        (normalizedEmail && linkedEmail === normalizedEmail)
      ) {
        return { profileId, profile };
      }
    }
    return null;
  };

  return {
    readProfile,
    createCustomToken: (uid, claims) =>
      getFirebaseAuth().createCustomToken(uid, claims),
    verifyIdToken: (token) => getFirebaseAuth().verifyIdToken(token),
    resolveProfile: async (uid, claims) => {
      const authIndex = await readAuthIndex(uid);
      const indexedProfileId = String(authIndex.profile_id ?? '').trim();
      const candidates = [
        indexedProfileId,
        normalizeYemenPhoneKey(authIndex.phone),
        uid,
        claims.profile_id,
      ].map((value) => String(value ?? '').trim()).filter(Boolean);
      for (const profileId of [...new Set(candidates)]) {
        const profile = await readProfile(profileId);
        if (!profile) continue;
        const linkedUid = String(
          profile.auth_uid ?? profile.authUid ?? '',
        ).trim();
        if (
          linkedUid === uid ||
          (!linkedUid &&
            (profileId === uid || indexedProfileId === profileId))
        ) {
          return { profileId, profile, authIndex };
        }
      }

      const profilesSnapshot = await getFirebaseDatabase()
        .ref('profiles')
        .once('value');
      const profiles = profilesSnapshot.val();
      if (profiles && typeof profiles === 'object') {
        for (const [profileId, profile] of Object.entries(profiles)) {
          const linkedUid = String(
            profile?.auth_uid ?? profile?.authUid ?? '',
          ).trim();
          if (linkedUid === uid) {
            return { profileId, profile, authIndex };
          }
        }
      }
      return { profileId: '', profile: null, authIndex };
    },
    findProfileByVerifiedEmail,
    findProfileByGoogleIdentity,
    syncAuthIndex: (uid, profileId, profile) =>
      getFirebaseDatabase().ref().update({
        [`auth_index/${uid}/phone`]: profile.phone ?? null,
        [`auth_index/${uid}/email`]: profile.email ?? null,
        [`auth_index/${uid}/profile_id`]: profileId,
        [`auth_index/${uid}/role`]:
          String(profile.role ?? 'customer').trim().toLowerCase(),
        [`profiles/${profileId}/id`]: profileId,
      }),
    storePhoneChangeVerification: (uid, verification) =>
      getFirebaseDatabase()
        .ref(`phone_change_verifications/${uid}`)
        .set(verification),
    syncVerifiedEmail: (profileId, email) =>
      getFirebaseDatabase().ref(`profiles/${profileId}`).update({
        email,
        email_verified: true,
        pending_email: null,
      }),
    updateGoogleLink: (profileId, uid, email, profile) =>
      getFirebaseDatabase().ref().update({
        [`profiles/${profileId}/id`]: profileId,
        [`profiles/${profileId}/auth_provider`]: 'google',
        [`profiles/${profileId}/google_uid`]: uid,
        [`profiles/${profileId}/google_email`]: email,
        [`profiles/${profileId}/email`]: email,
        [`profiles/${profileId}/email_verified`]: true,
        [`profiles/${profileId}/pending_email`]: null,
        [`auth_index/${uid}/phone`]: profile.phone ?? null,
        [`auth_index/${uid}/email`]: email,
        [`auth_index/${uid}/profile_id`]: profileId,
        [`auth_index/${uid}/role`]:
          String(profile.role ?? 'customer').trim().toLowerCase(),
      }),
    updateCustomClaims: async (uid, claims) => {
      const auth = getFirebaseAuth();
      const user = await auth.getUser(uid);
      return auth.setCustomUserClaims(uid, {
        ...user.customClaims,
        ...claims,
      });
    },
    updateProfilePassword: (profileId, passwordHash) =>
      getFirebaseDatabase().ref(`profiles/${profileId}`)
        .update({ password_hash: passwordHash }),
    updateAuthPassword: (uid, password) =>
      getFirebaseAuth().updateUser(uid, { password }),
    storeOtpChallenge,
    markOtpDeliveryFailed,
    verifyOtpChallenge,
  };
}

function createAuthRouter(dependencies = createFirebaseDependencies()) {
  const router = express.Router();
  const {
    readProfile,
    createCustomToken,
    verifyIdToken,
    resolveProfile,
    findProfileByVerifiedEmail = async () => null,
    findProfileByGoogleIdentity = async () => null,
    syncAuthIndex,
    storeOtpChallenge = async () => {},
    markOtpDeliveryFailed = async () => {},
    verifyOtpChallenge = async (_phoneKey, otp) => ({
      verified: otp === '123456',
      code: 'OTP_INVALID',
    }),
    sendOtpMessage = async () => {},
    buildOtpChallenge = (phoneKey) => ({
      id: `${phoneKey}-test-challenge`,
    }),
    storePhoneChangeVerification = async () => {},
    syncVerifiedEmail = async () => {},
    updateGoogleLink = async () => {},
    updateCustomClaims,
    updateProfilePassword,
    updateAuthPassword,
  } = dependencies;

  async function resolvePhoneChange(req, phone) {
    const authorization = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (!match) {
      return { error: { status: 401, code: 'authentication_required' } };
    }

    const user = await verifyIdToken(match[1]);
    if (!user?.uid) {
      return { error: { status: 401, code: 'invalid_authentication' } };
    }
    const resolved = await resolveProfile(user.uid, user);
    const profileId = String(resolved?.profileId ?? '').trim();
    const profile = resolved?.profile;
    const role = String(profile?.role ?? '').trim().toLowerCase();
    const linkedUid = String(profile?.auth_uid ?? profile?.authUid ?? '').trim();
    if (
      !profile ||
      !['customer', 'merchant', 'driver'].includes(role) ||
      (linkedUid && linkedUid !== user.uid) ||
      (!linkedUid &&
        user.uid !== profileId &&
        user.uid !== String(profile.id ?? ''))
    ) {
      return { error: { status: 403, code: 'phone_change_forbidden' } };
    }

    if (normalizePhone(profile.phone ?? '') === phone) {
      return { error: { status: 400, code: 'phone_unchanged' } };
    }
    const existing = await readProfile(normalizeYemenPhoneKey(phone));
    if (existing) {
      return { error: { status: 409, code: 'phone_already_in_use' } };
    }
    return { uid: user.uid, profileId, profile, role };
  }

  function sendPhoneChangeError(res, error) {
    const status = error?.status ?? 500;
    const code = error?.code ?? 'phone_change_verification_failed';
    return res.status(status).json({
      success: false,
      error_code: code,
    });
  }

  router.post('/request-otp', async (req, res) => {
    try {
      const rawPhone = req.body?.phone ?? '';
      const phone = normalizePhone(rawPhone);

      if (!phone || !/^\+967[0-9]{9}$/.test(phone)) {
        return res.status(400).json({
          success: false,
          error: 'يرجى إدخال رقم الهاتف اليمني الصحيح',
        });
      }

      const phoneKey = normalizeYemenPhoneKey(phone);
      const forSignup = req.body?.for_signup === true;
      const forPasswordReset = req.body?.for_password_reset === true;
      const updatePhone = req.body?.update_phone_on_current_user === true;
      if (updatePhone) {
        const context = await resolvePhoneChange(req, phone);
        if (context.error) {
          return sendPhoneChangeError(res, context.error);
        }
      }
      if (forSignup || forPasswordReset) {
        const profile = await readProfile(phoneKey);
        if (forSignup && profile) {
          return res.status(409).json({
            success: false,
            error_code: 'account_exists',
            error: 'رقم الهاتف مسجل مسبقاً. سجّل الدخول إلى حسابك.',
          });
        }
        if (forPasswordReset && !profile) {
          return res.status(404).json({
            success: false,
            error_code: 'account_not_found',
            error: 'لا يوجد حساب مرتبط بهذا الرقم',
          });
        }
      }

      const otp = String(crypto.randomInt(100000, 1000000));
      const challenge = buildOtpChallenge(phoneKey, otp);
      await storeOtpChallenge(phoneKey, challenge);
      try {
        const delivery = await sendOtpMessage(phone, otp);
        if (delivery?.id) {
          console.info('WhatsApp OTP delivery confirmed:', {
            messageId: delivery.id,
            status: delivery.deliveryStatus,
            ack: delivery.deliveryAck,
          });
        }
      } catch (error) {
        if (error.code !== 'SMART_IMESSAGE_DELIVERY_PENDING') {
          try {
            await markOtpDeliveryFailed(phoneKey, challenge.id);
          } catch (cleanupError) {
            console.error(
              'Failed to invalidate undelivered WhatsApp OTP:',
              cleanupError.message,
            );
          }
        }
        throw error;
      }
      return res.json({
        success: true,
        message: 'تم إرسال رمز التحقق عبر واتساب.',
        phone,
      });
    } catch (error) {
      const isOtpError = error instanceof WhatsAppOtpError;
      const code = isOtpError
        ? error.code
        : error.code === 'FIREBASE_ADMIN_NOT_CONFIGURED'
          ? error.code
          : 'AUTH_LOOKUP_FAILED';
      console.error(
        'WhatsApp OTP delivery failed:',
        code,
        error.message,
      );

      const status = isOtpError
        ? error.statusCode
        : error.code === 'FIREBASE_ADMIN_NOT_CONFIGURED' ? 503 : 500;
      return res.status(status).json({
        success: false,
        error_code: code,
        ...(error?.deliveryStatus
          ? { provider_delivery_status: error.deliveryStatus }
          : {}),
        ...(error?.deliveryAck
          ? { provider_delivery_ack: error.deliveryAck }
          : {}),
        error: code === 'FIREBASE_ADMIN_NOT_CONFIGURED'
          ? 'خدمة المصادقة غير مُهيأة على الخادم.'
          : code === 'SMART_IMESSAGE_NOT_CONFIGURED' ||
              code === 'SMART_IMESSAGE_INVALID_CONFIGURATION' ||
              code === 'OTP_HASH_NOT_CONFIGURED'
          ? 'خدمة واتساب غير مُهيأة على الخادم. يرجى التواصل مع الدعم.'
          : code === 'SMART_IMESSAGE_AUTH_FAILED'
            ? 'بيانات اتصال خدمة واتساب غير صالحة. يرجى التواصل مع الدعم.'
            : code === 'SMART_IMESSAGE_INSTANCE_NOT_FOUND'
              ? 'اسم جلسة واتساب غير صحيح أو غير نشط. تحقق من SMART_IMESSAGE_INSTANCE_NAME.'
              : code === 'SMART_IMESSAGE_DELIVERY_FAILED'
                ? 'تعذر تسليم الرسالة عبر واتساب. تحقق من اتصال الجلسة وصحة رقم المستلم.'
                : code === 'SMART_IMESSAGE_DELIVERY_PENDING'
                  ? 'تم قبول الرسالة لكن لم يؤكد المزود وصولها بعد. تحقق من سجل الرسائل قبل طلب رمز جديد.'
              : code === 'SMART_IMESSAGE_RATE_LIMITED' ||
                  code === 'OTP_RATE_LIMITED'
                ? 'تم طلب رمز تحقق مؤخرًا. انتظر قليلًا ثم حاول مرة أخرى.'
            : 'تعذر إرسال رمز التحقق عبر واتساب. حاول مرة أخرى لاحقًا.',
      });
    }
  });

  router.post('/verify-otp', async (req, res) => {
    try {
      const phone = normalizePhone(req.body?.phone ?? '');
      const phoneKey = normalizeYemenPhoneKey(phone);
      const otp = String(req.body?.otp ?? '').replace(/\D/g, '');
      const forSignup = req.body?.for_signup === true;
      const forGoogleSignup = req.body?.for_google_signup === true;
      const updatePhone = req.body?.update_phone_on_current_user === true;

      if (!phone || !phoneKey) {
        return res.status(400).json({
          success: false,
          error: 'رقم الهاتف غير صالح',
        });
      }

      if (otp.length !== 6) {
        return res.status(400).json({
          success: false,
          error: 'رمز التحقق غير صحيح',
        });
      }
      if (forGoogleSignup && !forSignup) {
        return res.status(400).json({ error_code: 'invalid_signup_mode' });
      }

      let signupUser = null;
      if (forSignup) {
        const authorization = req.headers.authorization ?? '';
        const match = /^Bearer\s+(.+)$/i.exec(authorization);
        if (forGoogleSignup && !match) {
          return res.status(401).json({
            error_code: 'google_signup_authentication_required',
          });
        }
        if (match) {
          try {
            signupUser = await verifyIdToken(match[1]);
          } catch {
            return res.status(401).json({
              error_code: 'invalid_authentication',
            });
          }
          const { profile: linkedProfile } = await resolveProfile(
            signupUser.uid,
            signupUser,
          );
          if (linkedProfile) {
            return res.status(409).json({ error_code: 'account_exists' });
          }
          const isGoogleProvider =
            signupUser.firebase?.sign_in_provider === 'google.com' ||
            (Array.isArray(signupUser.firebase?.identities?.['google.com']) &&
              signupUser.firebase.identities['google.com'].length > 0);
          if (forGoogleSignup) {
            if (!isGoogleProvider || signupUser.email_verified !== true ||
                !String(signupUser.email ?? '').trim()) {
              return res.status(403).json({
                error_code: 'google_signup_requires_verified_email',
              });
            }
            if (await findProfileByVerifiedEmail(signupUser.email)) {
              return res.status(409).json({
                error_code: 'google_account_link_required',
              });
            }
          } else if (signupUser.otp_signup !== true ||
              signupUser.otp_verified !== true) {
            return res.status(403).json({
              error_code: 'signup_session_invalid',
            });
          }
        }
      }

      const phoneChange = updatePhone
        ? await resolvePhoneChange(req, phone)
        : null;
      if (phoneChange?.error) {
        return sendPhoneChangeError(res, phoneChange.error);
      }
      let profile = null;
      if (forSignup) {
        profile = await readProfile(phoneKey);
        if (profile) {
          return res.status(409).json({
            error_code: 'account_exists',
            error: 'رقم الهاتف مسجل مسبقاً. سجّل الدخول إلى حسابك.',
          });
        }
      }
      const otpResult = await verifyOtpChallenge(phoneKey, otp);
      if (!otpResult?.verified) {
        const code = otpResult?.code ?? 'OTP_INVALID';
        throw new WhatsAppOtpError(
          'The submitted OTP is invalid or expired',
          code,
          code === 'OTP_RATE_LIMITED' ? 429 : 400,
        );
      }
      if (phoneChange) {
        const now = Date.now();
        await storePhoneChangeVerification(phoneChange.uid, {
          verification_id: crypto.randomBytes(16).toString('hex'),
          uid: phoneChange.uid,
          profile_id: phoneChange.profileId,
          phone,
          phone_key: phoneKey,
          created_at_ms: now,
          expires_at_ms: now + 5 * 60 * 1000,
        });
        return res.json({
          success: true,
          message: 'تم التحقق من رقم الهاتف بنجاح',
          phone,
          user: { phone },
        });
      }

      profile = await readProfile(phoneKey);
      if (forSignup && profile) {
        return res.status(409).json({ error_code: 'account_exists' });
      }
      const isNewSignup = forSignup;
      const uid = isNewSignup
        ? signupUser?.uid || crypto.randomBytes(16).toString('hex')
        : String(
          profile?.auth_uid || profile?.authUid || phoneKey,
        ).trim();
      const customToken = await createCustomToken(uid, {
        profile_id: phoneKey,
        role: String(profile?.role ?? 'customer').trim().toLowerCase(),
        otp_verified: true,
        ...(isNewSignup ? { otp_signup: true } : {}),
      });
      return res.json({
        success: true,
        message: 'تم التحقق من رقم الهاتف بنجاح',
        phone,
        custom_token: customToken,
        user: { phone, uid },
      });

    } catch (error) {
      const isOtpError = error instanceof WhatsAppOtpError;
      const code = isOtpError
        ? error.code
        : error.code === 'FIREBASE_ADMIN_NOT_CONFIGURED'
          ? error.code
          : 'OTP_SESSION_FAILED';
      console.error('WhatsApp OTP verification failed:', code, error.message);
      const status = isOtpError
        ? error.statusCode
        : error.code === 'FIREBASE_ADMIN_NOT_CONFIGURED' ? 503 : 500;
      return res.status(status).json({
          success: false,
          error_code: code,
          error: code === 'FIREBASE_ADMIN_NOT_CONFIGURED'
            ? 'خدمة المصادقة غير مُهيأة على الخادم.'
            : code === 'OTP_SESSION_FAILED'
              ? 'تعذر تهيئة جلسة الحساب بعد التحقق.'
              : code === 'OTP_NOT_REQUESTED'
                ? 'لم يتم طلب رمز تحقق لهذا الرقم أو انتهت صلاحيته.'
                : code === 'OTP_ATTEMPTS_EXHAUSTED'
                  ? 'تجاوزت عدد محاولات التحقق. اطلب رمزًا جديدًا.'
                  : 'رمز التحقق غير صحيح أو انتهت صلاحيته.',
        });
    }
  });

  router.post('/sync-session', async (req, res) => {
    const authorization = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (!match) {
      return res.status(401).json({ error_code: 'authentication_required' });
    }

    try {
      const user = await verifyIdToken(match[1]);
      const { profileId, profile } = await resolveProfile(user.uid, user);
      if (!profile || !profileId) {
        const isGoogleProvider =
          user.firebase?.sign_in_provider === 'google.com' ||
          (Array.isArray(user.firebase?.identities?.['google.com']) &&
            user.firebase.identities['google.com'].length > 0);
        const verifiedEmail = String(user.email ?? '').trim().toLowerCase();
        if (isGoogleProvider && user.email_verified === true &&
            verifiedEmail &&
            (
              await findProfileByGoogleIdentity(user.uid, verifiedEmail) ||
              await findProfileByVerifiedEmail(verifiedEmail)
            )) {
          return res.status(409).json({
            error_code: 'google_account_link_required',
          });
        }
        return res.status(404).json({ error_code: 'account_not_found' });
      }

      const linkedUid = String(profile.auth_uid || profile.authUid || '').trim();
      const isLinked = linkedUid === user.uid ||
        user.uid === profileId ||
        String(user.profile_id ?? '') === profileId;
      if (!isLinked) {
        return res.status(403).json({ error_code: 'forbidden' });
      }

      const role = String(profile.role ?? 'customer').trim().toLowerCase();
      let syncedProfile = profile;
      const verifiedEmail = String(user.email ?? '').trim().toLowerCase();
      if (user.email_verified === true && verifiedEmail) {
        const needsEmailSync = profile.email !== verifiedEmail ||
          profile.email_verified !== true ||
          profile.pending_email != null;
        if (needsEmailSync) {
          await syncVerifiedEmail(profileId, verifiedEmail);
          syncedProfile = {
            ...profile,
            email: verifiedEmail,
            email_verified: true,
            pending_email: null,
          };
        }
      }
      await syncAuthIndex(user.uid, profileId, syncedProfile);
      await updateCustomClaims(user.uid, {
        profile_id: profileId,
        role,
      });
      return res.json({ success: true, profile_id: profileId, role });
    } catch (error) {
      console.error('Firebase session sync failed:', error.code ?? 'unknown');
      const status = error.code === 'FIREBASE_ADMIN_NOT_CONFIGURED' ? 503 : 500;
      return res.status(status).json({
        error_code: status === 503
          ? 'auth_not_configured'
          : 'session_sync_failed',
      });
    }
  });

  router.post('/link-google', async (req, res) => {
    const authorization = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (!match) {
      return res.status(401).json({ error_code: 'authentication_required' });
    }

    try {
      const user = await verifyIdToken(match[1]);
      const isGoogleProvider =
        user.firebase?.sign_in_provider === 'google.com' ||
        (Array.isArray(user.firebase?.identities?.['google.com']) &&
          user.firebase.identities['google.com'].length > 0);
      const email = String(user.email ?? '').trim().toLowerCase();
      if (!isGoogleProvider || user.email_verified !== true || !email) {
        return res.status(403).json({
          error_code: 'verified_google_account_required',
        });
      }

      const { profileId, profile } = await resolveProfile(user.uid, user);
      if (!profile || !profileId) {
        return res.status(404).json({ error_code: 'account_not_found' });
      }
      const linkedUid = String(profile.auth_uid ?? profile.authUid ?? '').trim();
      const ownsProfile = linkedUid
        ? linkedUid === user.uid
        : user.uid === profileId ||
          String(user.profile_id ?? '').trim() === profileId;
      if (!ownsProfile) {
        return res.status(403).json({ error_code: 'forbidden' });
      }

      const existing = await findProfileByGoogleIdentity(user.uid, email);
      const existingUid = String(
        existing?.profile?.auth_uid ?? existing?.profile?.authUid ?? '',
      ).trim();
      if (
        existing &&
        String(existing.profileId ?? '').trim() !== profileId &&
        existingUid !== user.uid
      ) {
        return res.status(409).json({
          error_code: 'google_account_already_linked',
        });
      }

      const linkedProfile = {
        ...profile,
        auth_provider: 'google',
        google_uid: user.uid,
        google_email: email,
        email,
        email_verified: true,
        pending_email: null,
      };
      await updateGoogleLink(profileId, user.uid, email, linkedProfile);
      return res.json({
        success: true,
        profile_id: profileId,
        email,
      });
    } catch (error) {
      console.error('Google account linking failed:', error.code ?? 'unknown');
      const status = error.code === 'FIREBASE_ADMIN_NOT_CONFIGURED' ? 503 : 500;
      return res.status(status).json({
        error_code: status === 503
          ? 'auth_not_configured'
          : 'google_account_link_failed',
      });
    }
  });

  router.post('/password/change', async (req, res) => {
    const authorization = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (!match) {
      return res.status(401).json({ error_code: 'authentication_required' });
    }

    const newPassword = String(req.body?.new_password ?? '').trim();
    const currentPassword = String(req.body?.current_password ?? '');
    if (newPassword.length < 6) {
      return res.status(400).json({ error_code: 'invalid_new_password' });
    }

    try {
      const user = await verifyIdToken(match[1]);
      const { profileId, profile } = await resolveProfile(user.uid, user);
      if (!profile || !profileId) {
        return res.status(404).json({ error_code: 'account_not_found' });
      }

      const linkedUid = String(profile.auth_uid || profile.authUid || '').trim();
      if (linkedUid && linkedUid !== user.uid && user.uid !== profileId) {
        return res.status(403).json({ error_code: 'forbidden' });
      }

      if (user.otp_verified !== true &&
          !passwordMatches(
            profile.password_hash ?? profile.passwordHash,
            currentPassword,
          )) {
        return res.status(401).json({ error_code: 'invalid_credentials' });
      }

      const previousHash = profile.password_hash ?? profile.passwordHash;
      const passwordHash = crypto.createHash('sha256')
        .update(newPassword)
        .digest('hex');
      await updateProfilePassword(profileId, passwordHash);
      try {
        await updateAuthPassword(user.uid, newPassword);
      } catch (error) {
        if (typeof previousHash === 'string') {
          await updateProfilePassword(profileId, previousHash);
        }
        throw error;
      }

      return res.json({ success: true });
    } catch (error) {
      console.error(
        'Password change failed:',
        error.code ?? 'unknown',
      );
      const status = error.code === 'FIREBASE_ADMIN_NOT_CONFIGURED' ? 503 : 500;
      return res.status(status).json({
        error_code: status === 503
          ? 'auth_not_configured'
          : 'password_change_failed',
      });
    }
  });

  return router;
}

const router = createAuthRouter();
router.createAuthRouter = createAuthRouter;
router.sendWhatsAppOtp = sendWhatsAppOtp;
router.createOtpChallenge = createOtpChallenge;
module.exports = router;
