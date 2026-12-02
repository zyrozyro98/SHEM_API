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

const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_SIGNUP_SESSION_TTL_MS = 15 * 60 * 1000;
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

const getWevlixApiKey = () => {
  const apiKey = String(process.env.WEVLIX_API_KEY ?? '').trim();
  if (!apiKey) {
    throw new OtpVerificationError(
      'Wevlix API key is not configured',
      'WEVLIX_NOT_CONFIGURED',
      503,
    );
  }
  return apiKey;
};

const getOtpPhoneFingerprint = (phoneKey) => {
  const key = String(process.env.WEVLIX_API_KEY ?? '').trim();
  if (!key) return 'unavailable';
  return crypto
    .createHmac('sha256', key)
    .update(phoneKey)
    .digest('hex')
    .slice(0, 12);
};

const getWevlixBaseUrl = () => {
  const baseUrl = String(process.env.WEVLIX_BASE_URL ?? '').trim();
  if (!baseUrl) {
    throw new OtpVerificationError(
      'Wevlix base URL is not configured',
      'WEVLIX_NOT_CONFIGURED',
      503,
    );
  }
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:' || url.pathname !== '/' ||
        url.search || url.hash) {
      throw new Error('Invalid Wevlix base URL');
    }
    return url.origin;
  } catch {
    throw new OtpVerificationError(
      'Wevlix base URL must be an HTTPS origin',
      'WEVLIX_CONFIG_INVALID',
      503,
    );
  }
};

const requestWevlixOtp = async (path, payload, operation) => {
  const apiKey = getWevlixApiKey();
  const baseUrl = getWevlixBaseUrl();
  try {
    return await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-API-Key': apiKey,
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
      `Wevlix OTP ${operation} request failed (${transportCode || 'unknown'})`,
      'WEVLIX_REQUEST_FAILED',
      502,
    );
  }
};

const createWevlixOtpHttpError = (response, operation) => {
  const code = response.status === 401
    ? 'WEVLIX_AUTH_FAILED'
    : response.status === 403
      ? 'WEVLIX_FORBIDDEN'
      : response.status === 429
        ? 'WEVLIX_RATE_LIMITED'
        : `WEVLIX_HTTP_${response.status}`;
  const statusCode = response.status === 429
    ? 429
    : response.status === 403
      ? 503
      : response.status === 401
        ? 503
      : 502;
  return new OtpVerificationError(
    `Wevlix OTP ${operation} request failed with status ${response.status}`,
    code,
    statusCode,
  );
};

const parseWevlixResponse = async (response, operation) => {
  let body;
  try {
    body = await response.json();
  } catch {
    throw new OtpVerificationError(
      `Wevlix OTP ${operation} response was not valid JSON`,
      'WEVLIX_INVALID_RESPONSE',
      502,
    );
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      body.success === false) {
    throw new OtpVerificationError(
      `Wevlix OTP ${operation} response was unsuccessful`,
      'WEVLIX_REJECTED',
      502,
    );
  }
  return body.data && typeof body.data === 'object'
    ? body.data
    : body;
};

const sendWevlixOtp = async (phone, clientMessageId) => {
  const response = await requestWevlixOtp(
    '/v1/otp/send',
    {
      to: normalizePhone(phone),
      clientMessageId,
      locale: 'ar',
    },
    'send',
  );
  if (!response.ok) {
    throw createWevlixOtpHttpError(response, 'send');
  }
  const data = await parseWevlixResponse(response, 'send');
  const messageId = String(data.messageId ?? '').trim();
  if (!messageId) {
    throw new OtpVerificationError(
      'Wevlix OTP send response did not include a message ID',
      'WEVLIX_INVALID_RESPONSE',
      502,
    );
  }
  return {
    messageId,
    status: String(data.status ?? 'accepted'),
  };
};

const verifyOtpWithWevlix = async (messageId, code) => {
  const response = await requestWevlixOtp(
    '/v1/otp/verify',
    { messageId, code },
    'verify',
  );
  if (response.status === 400) return false;
  if (!response.ok) {
    throw createWevlixOtpHttpError(response, 'verify');
  }
  const data = await parseWevlixResponse(response, 'verify');
  if (data.verified === true) return true;
  if (data.verified === false) return false;
  throw new OtpVerificationError(
    'Wevlix OTP verification response did not include a verification result',
    'WEVLIX_INVALID_RESPONSE',
    502,
  );
};

const createOtpChallenge = (now = Date.now()) => ({
  id: crypto.randomBytes(16).toString('hex'),
  status: 'pending',
  attempts: 0,
  created_at_ms: now,
  cooldown_until_ms: now + OTP_RESEND_COOLDOWN_MS,
});

function createFirebaseDependencies({
  database = getFirebaseDatabase,
  getOtpDatabase = getFirebaseDatabase,
  verifyOtp = verifyOtpWithWevlix,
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
  const storeOtpMessageId = async (phoneKey, challenge, messageId) => {
    const result = await otpChallengeReference(phoneKey).transaction(
      (current) => {
        const currentChallenge = current ?? challenge;
        if (
          currentChallenge.id !== challenge.id ||
          currentChallenge.status !== 'pending'
        ) {
          return;
        }
        return {
          ...currentChallenge,
          provider_message_id: messageId,
        };
      },
      undefined,
      false,
    );
    if (!result.committed) {
      throw new OtpVerificationError(
        'The Wevlix message ID could not be saved to the OTP challenge',
        'OTP_MESSAGE_ID_STORE_FAILED',
        503,
      );
    }
  };
  const markOtpDeliveryFailed = async (phoneKey, challenge) => {
    await otpChallengeReference(phoneKey).transaction(
      (current) => {
        const currentChallenge = current ?? challenge;
        if (currentChallenge.id !== challenge.id) return;
        return {
          ...currentChallenge,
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
    if (Number(challenge.attempts ?? 0) >= OTP_MAX_ATTEMPTS) {
      return { verified: false, code: 'OTP_ATTEMPTS_EXHAUSTED' };
    }
    const messageId = String(challenge.provider_message_id ?? '').trim();
    if (!messageId) {
      return { verified: false, code: 'OTP_MESSAGE_ID_MISSING' };
    }
    const verifiedWithProvider = await verifyOtp(messageId, otp);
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
        if (verifiedWithProvider) {
          resultCode = 'verified';
          return {
            ...currentChallenge,
            status: 'verified',
            verified_at_ms: Date.now(),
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
    const snapshot = await database()
      .ref(`profiles/${profileId}`).once('value');
    return snapshot.val();
  };
  const readAuthIndex = async (uid) => {
    const snapshot = await database()
      .ref(`auth_index/${uid}`).once('value');
    return snapshot.val() ?? {};
  };
  const findProfileByChild = async (field, value) => {
    if (!value) return null;
    const snapshot = await database().ref('profiles')
      .orderByChild(field).equalTo(value).once('value');
    const profiles = snapshot.val();
    if (!profiles || typeof profiles !== 'object') return null;
    const [profileId, profile] = Object.entries(profiles)[0] ?? [];
    return profileId ? { profileId, profile } : null;
  };
  const findProfileByVerifiedEmail = async (email) => {
    const normalizedEmail = String(email ?? '').trim().toLowerCase();
    if (!normalizedEmail) return null;
    const exactEmail = String(email ?? '').trim();
    for (const field of ['google_email', 'email']) {
      for (const value of new Set([normalizedEmail, exactEmail])) {
        const match = await findProfileByChild(field, value);
        if (match) return match;
      }
    }

    const snapshot = await database()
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
    const normalizedUid = String(uid ?? '').trim();
    const normalizedEmail = String(email ?? '').trim().toLowerCase();
    if (!normalizedUid && !normalizedEmail) return null;
    const uidMatch = await findProfileByChild('google_uid', normalizedUid);
    if (uidMatch) return uidMatch;
    const emailMatch = await findProfileByChild(
      'google_email',
      normalizedEmail,
    );
    if (emailMatch) return emailMatch;

    const snapshot = await database().ref('profiles').once('value');
    const profiles = snapshot.val();
    if (!profiles || typeof profiles !== 'object') return null;
    for (const [profileId, profile] of Object.entries(profiles)) {
      const linkedUid = String(profile?.google_uid ?? '').trim();
      const linkedEmail = String(profile?.google_email ?? '')
        .trim()
        .toLowerCase();
      if (
        linkedUid === normalizedUid ||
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

      const normalizedUid = String(uid ?? '').trim();
      for (const field of ['auth_uid', 'authUid']) {
        const match = await findProfileByChild(field, normalizedUid);
        if (match) return { ...match, authIndex };
      }
      return { profileId: '', profile: null, authIndex };
    },
    findProfileByVerifiedEmail,
    findProfileByGoogleIdentity,
    verifyGoogleIdentityToken,
    findGoogleAuthUserByEmail,
    syncAuthIndex: (uid, profileId, profile) =>
      database().ref().update({
        [`auth_index/${uid}/phone`]: profile.phone ?? null,
        [`auth_index/${uid}/email`]: profile.email ?? null,
        [`auth_index/${uid}/profile_id`]: profileId,
        [`auth_index/${uid}/role`]:
          String(profile.role ?? 'customer').trim().toLowerCase(),
        [`profiles/${profileId}/id`]: profileId,
      }),
    storePhoneChangeVerification: (uid, verification) =>
      database()
        .ref(`phone_change_verifications/${uid}`)
        .set(verification),
    syncVerifiedEmail: (profileId, email) =>
      database().ref(`profiles/${profileId}`).update({
        email,
        email_verified: true,
        pending_email: null,
      }),
    updateGoogleLink: (profileId, uid, email) =>
      database().ref(`profiles/${profileId}`).update({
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
      database().ref(`profiles/${profileId}`)
        .update({ password_hash: passwordHash }),
    updateAuthPassword: (uid, password) =>
      getFirebaseAuth().updateUser(uid, { password }),
    sendOtpMessage: sendWevlixOtp,
    buildOtpChallenge: createOtpChallenge,
    storeOtpChallenge,
    storeOtpMessageId,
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
    storeOtpMessageId = async () => {},
    markOtpDeliveryFailed = async () => {},
    verifyOtpChallenge = async (_phoneKey, otp) => ({
      verified: otp === '123456',
      code: 'OTP_INVALID',
    }),
    sendOtpMessage = sendWevlixOtp,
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
      let sendResult;
      try {
        sendResult = await sendOtpMessage(phone, challenge.id);
        if (!String(sendResult?.messageId ?? '').trim()) {
          throw new OtpVerificationError(
            'Wevlix OTP send response did not include a message ID',
            'WEVLIX_INVALID_RESPONSE',
            502,
          );
        }
      } catch (error) {
        try {
          await markOtpDeliveryFailed(phoneKey, challenge);
        } catch (cleanupError) {
          console.error(
            'Failed to invalidate unsuccessful Wevlix OTP challenge:',
            cleanupError.message,
          );
        }
        throw error;
      }
      await storeOtpMessageId(
        phoneKey,
        challenge,
        String(sendResult.messageId).trim(),
      );
      console.info('Wevlix OTP request accepted', {
        phone_fingerprint: getOtpPhoneFingerprint(phoneKey),
        challenge_id: challenge.id,
        message_id: String(sendResult.messageId).trim(),
        status: sendResult.status ?? 'accepted',
      });
      return res.json({
        success: true,
        message: 'تم قبول طلب إرسال رمز التحقق عبر واتساب.',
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
          : code === 'WEVLIX_NOT_CONFIGURED'
            ? 'إعدادات خدمة Wevlix غير مكتملة على الخادم.'
            : code === 'WEVLIX_CONFIG_INVALID'
              ? 'عنوان خدمة Wevlix غير صالح على الخادم.'
            : code === 'WEVLIX_AUTH_FAILED'
              ? 'مفتاح Wevlix غير صالح. تحقق من إعداداته.'
              : code === 'WEVLIX_FORBIDDEN'
                ? 'مفتاح Wevlix لا يملك صلاحية الإرسال أو أن المشروع غير جاهز.'
              : code === 'WEVLIX_RATE_LIMITED' ||
                  code === 'OTP_RATE_LIMITED'
                ? 'تم طلب رمز تحقق مؤخرًا. انتظر قليلًا ثم حاول مرة أخرى.'
                : code === 'WEVLIX_HTTP_400'
                  ? 'رفضت خدمة Wevlix رقم الهاتف أو طلب الإرسال.'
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
        ...(isNewSignup
          ? {
              otp_signup: true,
              otp_signup_expires_at_ms:
                Date.now() + OTP_SIGNUP_SESSION_TTL_MS,
            }
          : {}),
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
            : code === 'WEVLIX_NOT_CONFIGURED'
              ? 'إعدادات خدمة Wevlix غير مكتملة على الخادم.'
              : code === 'WEVLIX_CONFIG_INVALID'
                ? 'عنوان خدمة Wevlix غير صالح على الخادم.'
                : code === 'WEVLIX_AUTH_FAILED'
                  ? 'مفتاح Wevlix غير صالح. تحقق من إعداداته.'
                  : code === 'WEVLIX_FORBIDDEN'
                    ? 'مفتاح Wevlix لا يملك صلاحية التحقق أو أن المشروع غير جاهز.'
              : code === 'WEVLIX_RATE_LIMITED'
                  ? 'تم تجاوز حد طلبات التحقق. حاول مرة أخرى لاحقًا.'
            : code === 'OTP_SESSION_FAILED'
              ? 'تعذر تهيئة جلسة الحساب بعد التحقق.'
              : code === 'OTP_MESSAGE_ID_MISSING'
                ? 'لم يكتمل تسجيل طلب رمز التحقق. اطلب رمزًا جديدًا.'
              : code === 'OTP_NOT_REQUESTED'
                ? 'لم يتم طلب رمز تحقق لهذا الرقم أو انتهت صلاحيته.'
                : code === 'OTP_ATTEMPTS_EXHAUSTED'
                  ? 'تجاوزت عدد محاولات التحقق. اطلب رمزًا جديدًا.'
                  : 'رمز التحقق غير صحيح أو انتهت صلاحيته.',
        });
    }
  });

  router.post('/prepare-signup', async (req, res) => {
    const authorization = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (!match) {
      return res.status(401).json({ error_code: 'authentication_required' });
    }

    try {
      const user = await verifyIdToken(match[1]);
      const profileId = String(user.profile_id ?? '').trim();
      const expiresAt = Number(user.otp_signup_expires_at_ms);
      if (
        !user.uid ||
        user.otp_signup !== true ||
        user.otp_verified !== true ||
        !profileId ||
        normalizeYemenPhoneKey(profileId) !== profileId ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= Date.now()
      ) {
        return res.status(403).json({
          error_code: 'signup_session_invalid',
        });
      }

      if (await readProfile(profileId)) {
        return res.status(409).json({ error_code: 'account_exists' });
      }

      await updateCustomClaims(user.uid, {
        profile_id: profileId,
        role: 'customer',
        otp_signup: true,
        otp_verified: true,
        otp_signup_expires_at_ms: expiresAt,
      });
      return res.json({ success: true });
    } catch (error) {
      console.error(
        'Signup session preparation failed:',
        error.code ?? 'unknown',
      );
      const status = error.code === 'FIREBASE_ADMIN_NOT_CONFIGURED' ? 503 : 500;
      return res.status(status).json({
        error_code: status === 503
          ? 'auth_not_configured'
          : 'signup_session_prepare_failed',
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
        otp_signup: false,
        otp_verified: false,
        otp_signup_expires_at_ms: 0,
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
router.sendWevlixOtp = sendWevlixOtp;
router.verifyOtpWithWevlix = verifyOtpWithWevlix;
router.createOtpChallenge = createOtpChallenge;
router.OtpVerificationError = OtpVerificationError;
module.exports = router;
