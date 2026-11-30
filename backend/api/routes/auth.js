const express = require('express');
const crypto = require('crypto');
const { OAuth2Client } = require('google-auth-library');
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
const NABDAOTP_SEND_URL =
  'https://api.nabdaotp.com/api/v1/messages/otp/send';
const NABDAOTP_VERIFY_URL =
  'https://api.nabdaotp.com/api/v1/messages/otp/verify';
const googleOAuthClient = new OAuth2Client();

class OtpVerificationError extends Error {
  constructor(message, code, statusCode) {
    super(message);
    this.name = 'OtpVerificationError';
    this.code = code;
    this.statusCode = statusCode;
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

const getNabdaOtpApiToken = () => {
  const apiToken = String(process.env.NABDAOTP_API_TOKEN ?? '').trim();
  if (!apiToken) {
    throw new OtpVerificationError(
      'Nabda OTP API token is not configured',
      'NABDAOTP_NOT_CONFIGURED',
      503,
    );
  }
  return apiToken;
};

const getOtpPhoneFingerprint = (phoneKey) => {
  const key = String(process.env.NABDAOTP_API_TOKEN ?? '').trim();
  if (!key) return 'unavailable';
  return crypto
    .createHmac('sha256', key)
    .update(phoneKey)
    .digest('hex')
    .slice(0, 12);
};

const requestNabdaOtp = async (url, payload, operation) => {
  const apiToken = getNabdaOtpApiToken();
  try {
    return await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: apiToken,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    const transportCodes = [
      error?.cause?.code,
      ...(Array.isArray(error?.cause?.errors)
        ? error.cause.errors.map((cause) => cause?.code)
        : []),
      error?.code,
      error?.name,
    ].filter(Boolean);
    const transportCode = [...new Set(transportCodes)]
      .join('_')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 50);
    throw new OtpVerificationError(
      `Nabda OTP ${operation} request failed (${transportCode || 'unknown'})`,
      'NABDAOTP_REQUEST_FAILED',
      502,
    );
  }
};

const createNabdaOtpHttpError = (response, operation) => {
  const code = response.status === 401
    ? 'NABDAOTP_AUTH_FAILED'
    : response.status === 403
      ? 'NABDAOTP_INSTANCE_SUSPENDED'
      : response.status === 429
        ? 'NABDAOTP_RATE_LIMITED'
        : `NABDAOTP_HTTP_${response.status}`;
  const statusCode = response.status === 429
    ? 429
    : response.status === 403
      ? 503
      : 502;
  return new OtpVerificationError(
    `Nabda OTP ${operation} request failed with status ${response.status}`,
    code,
    statusCode,
  );
};

const createOtpChallenge = (now = Date.now()) => ({
  id: crypto.randomBytes(16).toString('hex'),
  status: 'pending',
  attempts: 0,
  created_at_ms: now,
  expires_at_ms: now + OTP_LIFETIME_MS,
  cooldown_until_ms: now + OTP_RESEND_COOLDOWN_MS,
});

const sendWhatsAppOtp = async (phone) => {
  const normalizedPhone = String(phone).replace(/\D/g, '');
  const response = await requestNabdaOtp(
    NABDAOTP_SEND_URL,
    { phone: normalizedPhone },
    'send',
  );
  if (!response.ok) {
    throw createNabdaOtpHttpError(response, 'send');
  }
};

const verifyOtpWithNabdaOtp = async (phoneKey, otp) => {
  const response = await requestNabdaOtp(
    NABDAOTP_VERIFY_URL,
    { phone: phoneKey, code: otp },
    'verify',
  );
  if (response.status === 400) return false;
  if (!response.ok) {
    throw createNabdaOtpHttpError(response, 'verify');
  }
  return true;
};

function createFirebaseDependencies({
  getOtpDatabase = getFirebaseDatabase,
  verifyOtp = verifyOtpWithNabdaOtp,
} = {}) {
  const otpChallengeReference = (phoneKey) =>
    getOtpDatabase().ref(`auth_otp_challenges/${phoneKey}`);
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
      console.info('OTP request rejected by resend cooldown', {
        phone_fingerprint: getOtpPhoneFingerprint(phoneKey),
      });
      throw new OtpVerificationError(
        'An OTP was requested too recently',
        'OTP_RATE_LIMITED',
        429,
      );
    }
    console.info('OTP challenge persisted', {
      phone_fingerprint: getOtpPhoneFingerprint(phoneKey),
      challenge_id: challenge.id,
    });
  };
  const markOtpDeliveryFailed = async (phoneKey, challengeId) => {
    await otpChallengeReference(phoneKey).transaction(
      (current) => {
        if (!current || current.id !== challengeId) return;
        return {
          ...current,
          status: 'delivery_failed',
        };
      },
      undefined,
      false,
    );
  };
  const verifyOtpChallenge = async (phoneKey, otp) => {
    const reference = otpChallengeReference(phoneKey);
    const snapshot = await reference.once('value');
    const challenge = snapshot.val();
    if (!challenge) {
      console.error('OTP challenge missing during verification', {
        phone_fingerprint: getOtpPhoneFingerprint(phoneKey),
      });
      return { verified: false, code: 'OTP_NOT_REQUESTED' };
    }
    console.info('OTP challenge found during verification', {
      phone_fingerprint: getOtpPhoneFingerprint(phoneKey),
      challenge_id: challenge.id,
      status: challenge.status,
    });
    if (challenge.status !== 'pending') {
      return {
        verified: false,
        code: challenge.status === 'expired'
          ? 'OTP_EXPIRED'
          : challenge.status === 'locked'
            ? 'OTP_ATTEMPTS_EXHAUSTED'
            : 'OTP_INVALID',
      };
    }
    if (Number(challenge.expires_at_ms) <= Date.now()) {
      await reference.transaction(
        (current) => current && current.id === challenge.id &&
            current.status === 'pending'
          ? { ...current, status: 'expired' }
          : undefined,
        undefined,
        false,
      );
      return { verified: false, code: 'OTP_EXPIRED' };
    }
    if (Number(challenge.attempts ?? 0) >= OTP_MAX_ATTEMPTS) {
      return { verified: false, code: 'OTP_ATTEMPTS_EXHAUSTED' };
    }
    const verifiedWithProvider = await verifyOtp(phoneKey, otp);
    let resultCode;
    let transactionObservation = { calls: 0 };
    const result = await reference.transaction(
      (current) => {
        transactionObservation = {
          calls: transactionObservation.calls + 1,
          challenge_present: Boolean(current),
          challenge_matches: Boolean(current && current.id === challenge.id),
          challenge_status: current?.status ?? null,
          used_snapshot_fallback: !current,
        };
        // A one-time read may not leave this value in RTDB's transaction cache.
        const currentChallenge = current ?? challenge;
        if (currentChallenge.id !== challenge.id) {
          resultCode = 'OTP_INVALID';
          return;
        }
        if (currentChallenge.status !== 'pending') {
          resultCode = currentChallenge.status === 'expired'
            ? 'OTP_EXPIRED'
            : currentChallenge.status === 'locked'
              ? 'OTP_ATTEMPTS_EXHAUSTED'
              : 'OTP_INVALID';
          return;
        }
        const now = Date.now();
        if (Number(currentChallenge.expires_at_ms) <= now) {
          resultCode = 'OTP_EXPIRED';
          return {
            ...currentChallenge,
            status: 'expired',
          };
        }

        if (verifiedWithProvider) {
          resultCode = 'verified';
          return {
            ...currentChallenge,
            status: 'verified',
            verified_at_ms: now,
          };
        }

        const attempts = Number(currentChallenge.attempts ?? 0) + 1;
        const locked = attempts >= OTP_MAX_ATTEMPTS;
        resultCode = locked ? 'OTP_ATTEMPTS_EXHAUSTED' : 'OTP_INVALID';
        return {
          ...currentChallenge,
          status: locked ? 'locked' : 'pending',
          attempts,
        };
      },
      undefined,
      false,
    );
    console.info('OTP challenge verification transaction completed', {
      phone_fingerprint: getOtpPhoneFingerprint(phoneKey),
      challenge_id: challenge.id,
      provider_verified: verifiedWithProvider,
      transaction_committed: result.committed,
      ...transactionObservation,
      result_code: resultCode ?? null,
    });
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
  const verifyGoogleIdentityToken = async (idToken) => {
    const audience = String(process.env.GOOGLE_WEB_CLIENT_ID ?? '').trim();
    if (!audience) {
      const error = new Error('Google sign-in is not configured');
      error.code = 'GOOGLE_SIGN_IN_NOT_CONFIGURED';
      throw error;
    }

    try {
      const ticket = await googleOAuthClient.verifyIdToken({
        idToken,
        audience,
      });
      return ticket.getPayload();
    } catch {
      const error = new Error('Google ID token is invalid');
      error.code = 'INVALID_GOOGLE_ID_TOKEN';
      throw error;
    }
  };
  const findGoogleAuthUserByEmail = async (email) => {
    try {
      return await getFirebaseAuth().getUserByEmail(email);
    } catch (error) {
      if (error.code === 'auth/user-not-found') return null;
      throw error;
    }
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
    verifyGoogleIdentityToken,
    findGoogleAuthUserByEmail,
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
    updateGoogleLink: (profileId, uid, email) =>
      getFirebaseDatabase().ref(`profiles/${profileId}`).update({
        auth_provider: 'google',
        google_uid: uid,
        google_email: email,
        email,
        email_verified: true,
        pending_email: null,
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
    sendOtpMessage: sendWhatsAppOtp,
    buildOtpChallenge: createOtpChallenge,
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
    verifyGoogleIdentityToken = async () => {
      const error = new Error('Google sign-in is not configured');
      error.code = 'GOOGLE_SIGN_IN_NOT_CONFIGURED';
      throw error;
    },
    findGoogleAuthUserByEmail = async () => null,
    syncAuthIndex,
    storeOtpChallenge = async () => {},
    markOtpDeliveryFailed = async () => {},
    verifyOtpChallenge = async (_phoneKey, otp) => ({
      verified: otp === '123456',
      code: 'OTP_INVALID',
    }),
    sendOtpMessage = sendWhatsAppOtp,
    buildOtpChallenge = createOtpChallenge,
    storePhoneChangeVerification = async () => {},
    syncVerifiedEmail = async () => {},
    updateGoogleLink = async () => {},
    updateCustomClaims,
    updateProfilePassword,
    updateAuthPassword,
  } = dependencies;

  router.post('/google/preflight', async (req, res) => {
    const idToken = String(req.body?.id_token ?? '').trim();
    if (!idToken) {
      return res.status(400).json({ error_code: 'google_token_required' });
    }

    let identity;
    try {
      identity = await verifyGoogleIdentityToken(idToken);
    } catch (error) {
      if (error.code === 'GOOGLE_SIGN_IN_NOT_CONFIGURED') {
        return res.status(503).json({
          error_code: 'google_sign_in_not_configured',
        });
      }
      if (error.code === 'INVALID_GOOGLE_ID_TOKEN') {
        return res.status(401).json({ error_code: 'invalid_google_token' });
      }
      console.error('Google sign-in preflight verification failed');
      return res.status(500).json({ error_code: 'google_preflight_failed' });
    }

    const email = String(identity?.email ?? '').trim().toLowerCase();
    if (!email || identity.email_verified !== true) {
      return res.status(401).json({ error_code: 'verified_google_email_required' });
    }

    try {
      const profileMatch =
        (await findProfileByGoogleIdentity(identity.sub, email)) ??
        (await findProfileByVerifiedEmail(email));
      if (!profileMatch) {
        return res.status(404).json({
          success: false,
          error_code: 'account_not_found',
          name: String(identity.name ?? '').trim(),
          email,
        });
      }

      const authUser = await findGoogleAuthUserByEmail(email);
      const hasGoogleProvider = authUser?.providerData?.some(
        (provider) => provider.providerId === 'google.com',
      );
      const profile = profileMatch.profile ?? {};
      const linkedUid = String(
        profile.auth_uid ?? profile.authUid ?? profile.google_uid ?? '',
      ).trim();
      const profileId = String(profileMatch.profileId ?? '').trim();
      const isLinked =
        hasGoogleProvider &&
        (linkedUid === authUser.uid || profileId === authUser.uid);

      if (!isLinked) {
        return res.status(409).json({
          success: false,
          error_code: 'google_account_link_required',
        });
      }

      return res.json({ success: true });
    } catch (error) {
      console.error('Google sign-in preflight lookup failed:', error.code ?? 'unknown');
      return res.status(500).json({ error_code: 'google_preflight_failed' });
    }
  });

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

      const challenge = buildOtpChallenge();
      await storeOtpChallenge(phoneKey, challenge);
      try {
        await sendOtpMessage(phone);
        console.info('Nabda OTP WhatsApp send accepted', {
          phone_fingerprint: getOtpPhoneFingerprint(phoneKey),
          challenge_id: challenge.id,
        });
      } catch (error) {
        try {
          await markOtpDeliveryFailed(phoneKey, challenge.id);
        } catch (cleanupError) {
          console.error(
            'Failed to invalidate unsuccessful Nabda OTP challenge:',
            cleanupError.message,
          );
        }
        throw error;
      }
      return res.json({
        success: true,
        message: 'تم طلب إرسال رمز التحقق عبر واتساب.',
        phone,
      });
    } catch (error) {
      const isOtpError = error instanceof OtpVerificationError;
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
        error: code === 'FIREBASE_ADMIN_NOT_CONFIGURED'
          ? 'خدمة المصادقة غير مُهيأة على الخادم.'
          : code === 'NABDAOTP_NOT_CONFIGURED'
            ? 'رمز خدمة Nabda OTP غير مُهيأ على الخادم.'
            : code === 'NABDAOTP_AUTH_FAILED'
              ? 'رمز خدمة Nabda OTP غير صالح. تحقق من إعدادات الخادم.'
              : code === 'NABDAOTP_INSTANCE_SUSPENDED'
                ? 'حساب خدمة Nabda OTP موقوف.'
              : code === 'NABDAOTP_RATE_LIMITED' ||
                  code === 'OTP_RATE_LIMITED'
                ? 'تم طلب رمز تحقق مؤخرًا. انتظر قليلًا ثم حاول مرة أخرى.'
                : code === 'NABDAOTP_HTTP_400'
                  ? 'رفضت خدمة Nabda OTP رقم الهاتف أو طلب الإرسال.'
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
        throw new OtpVerificationError(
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
      const isOtpError = error instanceof OtpVerificationError;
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
            : code === 'NABDAOTP_NOT_CONFIGURED'
              ? 'رمز خدمة Nabda OTP غير مُهيأ على الخادم.'
              : code === 'NABDAOTP_AUTH_FAILED'
                ? 'رمز خدمة Nabda OTP غير صالح. تحقق من إعدادات الخادم.'
                : code === 'NABDAOTP_INSTANCE_SUSPENDED'
                  ? 'حساب خدمة Nabda OTP موقوف.'
              : code === 'NABDAOTP_RATE_LIMITED'
                  ? 'تم تجاوز حد طلبات التحقق. حاول مرة أخرى لاحقًا.'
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

      await updateGoogleLink(profileId, user.uid, email);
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
router.createFirebaseDependencies = createFirebaseDependencies;
router.sendWhatsAppOtp = sendWhatsAppOtp;
router.verifyOtpWithNabdaOtp = verifyOtpWithNabdaOtp;
router.createOtpChallenge = createOtpChallenge;
router.OtpVerificationError = OtpVerificationError;
module.exports = router;
