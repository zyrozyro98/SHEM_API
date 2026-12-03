const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');

const authRouter = require('../routes/auth');

async function startAuthApp(dependencies = {}) {
  const app = express();
  app.use(express.json());
  app.use('/auth', authRouter.createAuthRouter({
    readProfile: async () => null,
    createCustomToken: async (uid) => `custom-token-${uid}`,
    verifyIdToken: async () => ({ uid: 'test-user' }),
    resolveProfile: async () => ({ profileId: '', profile: null }),
    syncAuthIndex: async () => {},
    storeOtpChallenge: async () => {},
    markOtpDeliveryFailed: async () => {},
    verifyOtpChallenge: async (_phoneKey, otp) => ({
      verified: otp === '123456',
      code: 'OTP_INVALID',
    }),
    sendOtpMessage: async () => ({
      messageId: 'test-wevlix-message',
      status: 'queued',
    }),
    storeOtpMessageId: async () => {},
    buildOtpChallenge: () => ({ id: 'test-challenge' }),
    syncVerifiedEmail: async () => {},
    updateGoogleLink: async () => {},
    findProfileByGoogleIdentity: async () => null,
    updateCustomClaims: async () => {},
    updateProfilePassword: async () => {},
    updateAuthPassword: async () => {},
    ...dependencies,
  }));

  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server));
  });
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(password.trim()).digest('hex');
}

test('request-otp sends a Wevlix OTP and stores its message ID', async () => {
  const originalFetch = global.fetch;
  const originalEnvironment = Object.fromEntries([
    'WEVLIX_API_KEY',
    'WEVLIX_BASE_URL',
  ].map((key) => [key, process.env[key]]));

  let requestUrl;
  let requestPayload;
  let requestApiKey;
  let savedChallenge;
  let storedMessageId;

  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.wevlix.com/')) {
      return originalFetch(url, options);
    }
    requestUrl = String(url);
    requestPayload = JSON.parse(options.body);
    requestApiKey = options.headers['X-API-Key'];
    return new Response(JSON.stringify({
      success: true,
      data: { messageId: 'wevlix-message-42', status: 'queued' },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  process.env.WEVLIX_API_KEY = 'test-wevlix-api-key';
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';

  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWevlixOtp,
    buildOtpChallenge: () => authRouter.createOtpChallenge(),
    storeOtpChallenge: async (_phoneKey, challenge) => {
      savedChallenge = challenge;
    },
    storeOtpMessageId: async (_phoneKey, challenge, messageId) => {
      challenge.provider_message_id = messageId;
      storedMessageId = messageId;
    },
  });
  const { port } = server.address();

  try {
    const response = await fetch(`http://127.0.0.1:${port}/auth/request-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0771234567' }),
    });

    const json = await response.json();
    assert.equal(response.status, 200);
    assert.equal(json.success, true);
    assert.match(json.message, /تم قبول/i);
    assert.equal(new URL(requestUrl).pathname, '/v1/otp/send');
    assert.equal(requestPayload.to, '+967771234567');
    assert.equal(requestPayload.clientMessageId, savedChallenge.id);
    assert.equal(requestPayload.locale, 'ar');
    assert.equal(requestApiKey, 'test-wevlix-api-key');
    assert.equal(json.otp, undefined);
    assert.equal(savedChallenge.status, 'pending');
    assert.equal(savedChallenge.otp_hash, undefined);
    assert.equal(storedMessageId, 'wevlix-message-42');
  } finally {
    server.close();
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('verifyOtpWithWevlix posts the message ID and code to the verify endpoint',
  async () => {
    const originalFetch = global.fetch;
    const originalApiKey = process.env.WEVLIX_API_KEY;
    const originalBaseUrl = process.env.WEVLIX_BASE_URL;
    let requestUrl;
    let requestPayload;
    let requestApiKey;
    global.fetch = async (url, options) => {
      requestUrl = String(url);
      requestPayload = JSON.parse(options.body);
      requestApiKey = options.headers['X-API-Key'];
      return new Response(JSON.stringify({
        success: true,
        data: { verified: true },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    process.env.WEVLIX_API_KEY = 'test-wevlix-api-key';
    process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';

    try {
      assert.equal(
        await authRouter.verifyOtpWithWevlix('wevlix-message-42', '123456'),
        true,
      );
      assert.equal(new URL(requestUrl).pathname, '/v1/otp/verify');
      assert.deepEqual(requestPayload, {
        messageId: 'wevlix-message-42',
        code: '123456',
      });
      assert.equal(requestApiKey, 'test-wevlix-api-key');
    } finally {
      global.fetch = originalFetch;
      if (originalApiKey === undefined) delete process.env.WEVLIX_API_KEY;
      else process.env.WEVLIX_API_KEY = originalApiKey;
      if (originalBaseUrl === undefined) delete process.env.WEVLIX_BASE_URL;
      else process.env.WEVLIX_BASE_URL = originalBaseUrl;
    }
  });

test('the OTP challenge verifier uses its stored Wevlix message ID', async () => {
  let challenge = {
    id: 'test-challenge',
    status: 'pending',
    attempts: 0,
    provider_message_id: 'wevlix-message-42',
  };
  let verifiedMessageId;
  let verifiedCode;
  const database = {
    ref: () => ({
      once: async () => ({ val: () => challenge }),
      transaction: async (update) => {
        const next = update(challenge);
        if (next === undefined) return { committed: false };
        challenge = next;
        return { committed: true };
      },
    }),
  };
  const dependencies = authRouter.createFirebaseDependencies({
    getOtpDatabase: () => database,
    verifyOtp: async (messageId, code) => {
      verifiedMessageId = messageId;
      verifiedCode = code;
      return true;
    },
  });

  const result = await dependencies.verifyOtpChallenge(
    '967771234567',
    '123456',
  );

  assert.deepEqual(result, { verified: true });
  assert.equal(verifiedMessageId, 'wevlix-message-42');
  assert.equal(verifiedCode, '123456');
  assert.equal(challenge.status, 'verified');
});

test('request-otp accepts a full international Yemeni phone number', async () => {
  let sentPhone;
  const server = await startAuthApp({
    sendOtpMessage: async (phone) => {
      sentPhone = phone;
      return { messageId: 'international-phone-message' };
    },
  });
  const { port } = server.address();

  try {
    const response = await fetch(`http://127.0.0.1:${port}/auth/request-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '967771831482' }),
    });
    const json = await response.json();

    assert.equal(response.status, 200);
    assert.equal(json.success, true);
    assert.equal(json.phone, '+967771831482');
    assert.equal(sentPhone, '+967771831482');
  } finally {
    server.close();
  }
});

test('signup OTP requests reject an existing profile before contacting the service', async () => {
  let requestedProfileKey;
  const server = await startAuthApp({
    readProfile: async (profileKey) => {
      requestedProfileKey = profileKey;
      return { id: profileKey };
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/request-otp`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: '0771234567',
          for_signup: true,
        }),
      },
    );
    const json = await response.json();

    assert.equal(response.status, 409);
    assert.equal(json.error_code, 'account_exists');
    assert.equal(requestedProfileKey, '967771234567');
  } finally {
    server.close();
  }
});

test('verify-otp delegates the normalized phone and code to the challenge verifier', async () => {
  let tokenRequest;
  let verifiedChallenge;
  const server = await startAuthApp({
    readProfile: async () => ({
      id: 'stale-profile-id',
      role: 'customer',
    }),
    verifyOtpChallenge: async (phoneKey, code) => {
      verifiedChallenge = { phoneKey, code };
      return { verified: true };
    },
    createCustomToken: async (uid, claims) => {
      tokenRequest = { uid, claims };
      return 'otp-custom-token';
    },
  });
  const { port } = server.address();

  try {
    const response = await fetch(`http://127.0.0.1:${port}/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '771234567', otp: '123456' }),
    });

    const json = await response.json();
    assert.equal(response.status, 200);
    assert.equal(json.success, true);
    assert.equal(json.phone, '+967771234567');
    assert.equal(json.custom_token, 'otp-custom-token');
    assert.deepEqual(verifiedChallenge, {
      phoneKey: '967771234567',
      code: '123456',
    });
    assert.deepEqual(tokenRequest, {
      uid: '967771234567',
      claims: {
        profile_id: '967771234567',
        role: 'customer',
        otp_verified: true,
      },
    });
  } finally {
    server.close();
  }
});

test('signup OTP creates a new Firebase UID independent of the phone number', async () => {
  let tokenRequest;
  const server = await startAuthApp({
    createCustomToken: async (uid, claims) => {
      tokenRequest = { uid, claims };
      return 'new-signup-token';
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/verify-otp`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: '+967771234567',
          otp: '123456',
          for_signup: true,
        }),
      },
    );
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json();
    assert.equal(result.custom_token, 'new-signup-token');
    assert.match(tokenRequest.uid, /^[a-f0-9]{32}$/);
    assert.notEqual(tokenRequest.uid, '967771234567');
    assert.equal(tokenRequest.claims.profile_id, '967771234567');
    assert.equal(tokenRequest.claims.otp_signup, true);
    assert.equal(tokenRequest.claims.otp_verified, true);
    assert.ok(tokenRequest.claims.otp_signup_expires_at_ms > Date.now());
    assert.ok(
      tokenRequest.claims.otp_signup_expires_at_ms <=
        Date.now() + 15 * 60 * 1000,
    );
  } finally {
    server.close();
  }
});

test('prepare-signup validates and renews the temporary signup claims', async () => {
  const expiresAt = Date.now() + 60_000;
  let updatedClaims;
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'new-signup-uid',
      profile_id: '967771234567',
      otp_signup: true,
      otp_verified: true,
      otp_signup_expires_at_ms: expiresAt,
    }),
    updateCustomClaims: async (...args) => {
      updatedClaims = args;
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/prepare-signup`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer signup-id-token' },
      },
    );
    const result = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(result, { success: true });
    assert.deepEqual(updatedClaims, [
      'new-signup-uid',
      {
        profile_id: '967771234567',
        role: 'customer',
        otp_signup: true,
        otp_verified: true,
        otp_signup_expires_at_ms: expiresAt,
      },
    ]);
  } finally {
    server.close();
  }
});

test('prepare-signup rejects an expired OTP signup grant', async () => {
  let updated = false;
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'expired-signup-uid',
      profile_id: '967771234567',
      otp_signup: true,
      otp_verified: true,
      otp_signup_expires_at_ms: Date.now() - 1,
    }),
    updateCustomClaims: async () => {
      updated = true;
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/prepare-signup`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer signup-id-token' },
      },
    );
    const result = await response.json();

    assert.equal(response.status, 403);
    assert.equal(result.error_code, 'signup_session_invalid');
    assert.equal(updated, false);
  } finally {
    server.close();
  }
});

test('Google signup keeps its Firebase UID through phone verification', async () => {
  const googleUid = 'verified-google-uid';
  let tokenRequest;
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: googleUid,
      email: 'google@example.com',
      email_verified: true,
      firebase: { sign_in_provider: 'google.com' },
    }),
    createCustomToken: async (uid, claims) => {
      tokenRequest = { uid, claims };
      return 'google-signup-token';
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/verify-otp`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer google-id-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          phone: '+967771234567',
          otp: '123456',
          for_signup: true,
          for_google_signup: true,
        }),
      },
    );
    const result = await response.json();

    assert.equal(response.status, 200);
    assert.equal(result.custom_token, 'google-signup-token');
    assert.equal(result.user.uid, googleUid);
    assert.equal(tokenRequest.uid, googleUid);
    assert.equal(tokenRequest.claims.profile_id, '967771234567');
    assert.equal(tokenRequest.claims.otp_signup, true);
  } finally {
    server.close();
  }
});

test('Google signup refuses an email already used by another profile', async () => {
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'new-google-uid',
      email: 'existing@example.com',
      email_verified: true,
      firebase: { sign_in_provider: 'google.com' },
    }),
    findProfileByVerifiedEmail: async () => ({
      profileId: 'existing-phone-key',
      profile: { auth_uid: 'existing-uid' },
    }),
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/verify-otp`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer google-id-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          phone: '+967771234567',
          otp: '123456',
          for_signup: true,
          for_google_signup: true,
        }),
      },
    );
    const result = await response.json();

    assert.equal(response.status, 409);
    assert.equal(result.error_code, 'google_account_link_required');
  } finally {
    server.close();
  }
});

test('phone-change OTP stores a short-lived proof bound to the signed-in profile', async () => {
  let savedProof;
  const server = await startAuthApp({
    verifyIdToken: async (token) => {
      assert.equal(token, 'valid-id-token');
      return { uid: 'customer-uid', profile_id: '967771234567' };
    },
    resolveProfile: async () => ({
      profileId: '967771234567',
      profile: {
        id: '967771234567',
        auth_uid: 'customer-uid',
        phone: '+967771234567',
        role: 'customer',
      },
    }),
    storePhoneChangeVerification: async (uid, proof) => {
      savedProof = { uid, proof };
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/verify-otp`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-id-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          phone: '+967772222222',
          otp: '123456',
          update_phone_on_current_user: true,
        }),
      },
    );
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json();
    assert.equal(result.custom_token, undefined);
    assert.equal(savedProof.uid, 'customer-uid');
    assert.equal(savedProof.proof.profile_id, '967771234567');
    assert.equal(savedProof.proof.phone, '+967772222222');
    assert.equal(savedProof.proof.phone_key, '967772222222');
    assert.ok(savedProof.proof.expires_at_ms > Date.now());
  } finally {
    server.close();
  }
});

test('password change requires a valid Firebase session and current password', async () => {
  const profile = {
    id: '967771234567',
    auth_uid: 'test-user',
    password_hash: hashPassword('old-password'),
  };
  let savedHash;
  let savedAuthPassword;
  const server = await startAuthApp({
    verifyIdToken: async (token) => {
      assert.equal(token, 'valid-id-token');
      return { uid: 'test-user', profile_id: '967771234567' };
    },
    resolveProfile: async () => ({
      profileId: '967771234567',
      profile,
    }),
    updateProfilePassword: async (_profileId, passwordHash) => {
      savedHash = passwordHash;
    },
    updateAuthPassword: async (_uid, password) => {
      savedAuthPassword = password;
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/password/change`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-id-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          current_password: 'old-password',
          new_password: 'new-password',
        }),
      },
    );
    const json = await response.json();

    assert.equal(response.status, 200);
    assert.equal(json.success, true);
    assert.equal(savedHash, hashPassword('new-password'));
    assert.equal(savedAuthPassword, 'new-password');
  } finally {
    server.close();
  }
});

test('password change rejects an incorrect current password', async () => {
  let updated = false;
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'test-user',
      profile_id: '967771234567',
    }),
    resolveProfile: async () => ({
      profileId: '967771234567',
      profile: {
        id: '967771234567',
        auth_uid: 'test-user',
        password_hash: hashPassword('old-password'),
      },
    }),
    updateProfilePassword: async () => {
      updated = true;
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/password/change`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-id-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          current_password: 'incorrect-password',
          new_password: 'new-password',
        }),
      },
    );

    assert.equal(response.status, 401);
    assert.equal(updated, false);
  } finally {
    server.close();
  }
});

test('OTP-authenticated password change does not require the old password', async () => {
  let updated = false;
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'test-user',
      profile_id: '967771234567',
      otp_verified: true,
    }),
    resolveProfile: async () => ({
      profileId: '967771234567',
      profile: {
        id: '967771234567',
        auth_uid: 'test-user',
        password_hash: hashPassword('old-password'),
      },
    }),
    updateProfilePassword: async () => {
      updated = true;
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/password/change`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-id-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ new_password: 'new-password' }),
      },
    );

    assert.equal(response.status, 200);
    assert.equal(updated, true);
  } finally {
    server.close();
  }
});

test('session sync grants claims only for a profile linked to the Firebase UID', async () => {
  let syncedIndex;
  let syncedClaims;
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'linked-user',
      profile_id: 'merchant-profile',
    }),
    resolveProfile: async () => ({
      profileId: 'merchant-profile',
      profile: {
        id: 'merchant-profile',
        auth_uid: 'linked-user',
        phone: '+967771234567',
        role: 'merchant',
      },
    }),
    syncAuthIndex: async (...args) => {
      syncedIndex = args;
    },
    updateCustomClaims: async (...args) => {
      syncedClaims = args;
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/sync-session`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-id-token' },
      },
    );
    const json = await response.json();

    assert.equal(response.status, 200);
    assert.equal(json.profile_id, 'merchant-profile');
    assert.equal(json.role, 'merchant');
    assert.deepEqual(syncedIndex, [
      'linked-user',
      'merchant-profile',
      {
        id: 'merchant-profile',
        auth_uid: 'linked-user',
        phone: '+967771234567',
        role: 'merchant',
      },
    ]);
    assert.deepEqual(syncedClaims, [
      'linked-user',
      {
        profile_id: 'merchant-profile',
        role: 'merchant',
        otp_signup: false,
        otp_verified: false,
        otp_signup_expires_at_ms: 0,
      },
    ]);
  } finally {
    server.close();
  }
});

test('Google session sync detects a Google identity linked to another profile', async () => {
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'unlinked-google-uid',
      email: 'existing@example.com',
      email_verified: true,
      firebase: { sign_in_provider: 'google.com' },
    }),
    resolveProfile: async () => ({ profileId: '', profile: null }),
    findProfileByGoogleIdentity: async () => ({
      profileId: 'existing-phone-key',
      profile: {
        auth_uid: 'phone-account-uid',
        google_uid: 'unlinked-google-uid',
      },
    }),
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/sync-session`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer google-id-token' },
      },
    );
    const result = await response.json();

    assert.equal(response.status, 409);
    assert.equal(result.error_code, 'google_account_link_required');
  } finally {
    server.close();
  }
});

test('Google session sync directs a user with a matching phone profile to link Google', async () => {
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'new-google-uid',
      email: 'customer@example.com',
      email_verified: true,
      firebase: { sign_in_provider: 'google.com' },
    }),
    resolveProfile: async () => ({ profileId: '', profile: null }),
    findProfileByGoogleIdentity: async () => null,
    findProfileByVerifiedEmail: async () => ({
      profileId: 'phone-profile',
      profile: { auth_uid: 'phone-user', email: 'customer@example.com' },
    }),
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/sync-session`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer unlinked-google-token' },
      },
    );
    const result = await response.json();

    assert.equal(response.status, 409);
    assert.equal(result.error_code, 'google_account_link_required');
  } finally {
    server.close();
  }
});

test('Google linking stores the verified identity on the signed-in profile', async () => {
  const updatedLinks = [];
  const profile = {
    id: 'customer-profile',
    auth_uid: 'phone-user',
    role: 'customer',
  };
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'phone-user',
      email: 'google@example.com',
      email_verified: true,
      firebase: {
        sign_in_provider: 'custom',
        identities: { 'google.com': ['google-user'] },
      },
    }),
    resolveProfile: async () => ({
      profileId: 'customer-profile',
      profile,
    }),
    findProfileByGoogleIdentity: async () => null,
    updateGoogleLink: async (...args) => updatedLinks.push(args),
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/link-google`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer linked-google-token' },
      },
    );
    const result = await response.json();

    assert.equal(response.status, 200);
    assert.equal(result.success, true);
    assert.equal(updatedLinks.length, 1);
    assert.deepEqual(updatedLinks[0], [
      'customer-profile',
      'phone-user',
      'google@example.com',
      {
        ...profile,
        auth_provider: 'google',
        google_uid: 'phone-user',
        google_email: 'google@example.com',
        email: 'google@example.com',
        email_verified: true,
        pending_email: null,
      },
    ]);
    assert.equal(result.profile_id, 'customer-profile');
  } finally {
    server.close();
  }
});

test('Google linking rejects an identity already used by another profile', async () => {
  let updateCalled = false;
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'phone-user',
      email: 'google@example.com',
      email_verified: true,
      firebase: {
        identities: { 'google.com': ['google-user'] },
      },
    }),
    resolveProfile: async () => ({
      profileId: 'customer-profile',
      profile: { auth_uid: 'phone-user', role: 'customer' },
    }),
    findProfileByGoogleIdentity: async () => ({
      profileId: 'another-profile',
      profile: { auth_uid: 'another-user' },
    }),
    updateGoogleLink: async () => {
      updateCalled = true;
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/link-google`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer linked-google-token' },
      },
    );
    const result = await response.json();

    assert.equal(response.status, 409);
    assert.equal(result.error_code, 'google_account_already_linked');
    assert.equal(updateCalled, false);
  } finally {
    server.close();
  }
});

test('Google linking requires a verified Google identity', async () => {
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'phone-user',
      email: 'google@example.com',
      email_verified: false,
      firebase: { sign_in_provider: 'password' },
    }),
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/link-google`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer phone-token' },
      },
    );
    const result = await response.json();

    assert.equal(response.status, 403);
    assert.equal(result.error_code, 'verified_google_account_required');
  } finally {
    server.close();
  }
});

test('session sync persists a verified Firebase email on its linked profile', async () => {
  const profile = {
    id: 'customer-profile',
    auth_uid: 'linked-user',
    phone: '+967771234567',
    email: 'old@example.com',
    email_verified: false,
    pending_email: 'new@example.com',
    role: 'customer',
  };
  let syncedProfileEmail;
  let syncedIndex;
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'linked-user',
      email: 'New@Example.com',
      email_verified: true,
    }),
    resolveProfile: async () => ({
      profileId: 'customer-profile',
      profile,
    }),
    syncVerifiedEmail: async (...args) => {
      syncedProfileEmail = args;
    },
    syncAuthIndex: async (...args) => {
      syncedIndex = args;
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/sync-session`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-id-token' },
      },
    );

    assert.equal(response.status, 200);
    assert.deepEqual(syncedProfileEmail, [
      'customer-profile',
      'new@example.com',
    ]);
    assert.deepEqual(syncedIndex, [
      'linked-user',
      'customer-profile',
      {
        ...profile,
        email: 'new@example.com',
        email_verified: true,
        pending_email: null,
      },
    ]);
  } finally {
    server.close();
  }
});

test('session sync ignores email claims that Firebase has not verified', async () => {
  let emailSynced = false;
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'linked-user',
      email: 'unverified@example.com',
      email_verified: false,
    }),
    resolveProfile: async () => ({
      profileId: 'customer-profile',
      profile: {
        id: 'customer-profile',
        auth_uid: 'linked-user',
        email: 'current@example.com',
        email_verified: true,
        role: 'customer',
      },
    }),
    syncVerifiedEmail: async () => {
      emailSynced = true;
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/sync-session`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-id-token' },
      },
    );

    assert.equal(response.status, 200);
    assert.equal(emailSynced, false);
  } finally {
    server.close();
  }
});

test('session sync rejects an auth-index mapping without a verified profile link', async () => {
  let synced = false;
  const server = await startAuthApp({
    verifyIdToken: async () => ({ uid: 'attacker' }),
    resolveProfile: async () => ({
      profileId: 'victim-profile',
      profile: {
        id: 'victim-profile',
        phone: '+967771234567',
        role: 'admin',
      },
    }),
    syncAuthIndex: async () => {
      synced = true;
    },
    updateCustomClaims: async () => {
      synced = true;
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/sync-session`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-id-token' },
      },
    );

    assert.equal(response.status, 403);
    assert.equal(synced, false);
  } finally {
    server.close();
  }
});

test('verify-otp rejects a locally invalid code', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) {
      return originalFetch(url, options);
    }
    throw new Error('OTP verification must not call the messaging API');
  };
  const server = await startAuthApp({
    verifyOtpChallenge: async () => ({ verified: false, code: 'OTP_INVALID' }),
  });
  const { port } = server.address();

  try {
    const response = await fetch(`http://127.0.0.1:${port}/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0771234567', otp: '123456' }),
    });
    const json = await response.json();

    assert.equal(response.status, 400);
    assert.equal(json.success, false);
    assert.equal(json.error_code, 'OTP_INVALID');
    assert.match(json.error, /غير صحيح/);
  } finally {
    server.close();
    global.fetch = originalFetch;
  }
});

test('request-otp reports Wevlix authorization failures', async () => {
  const originalFetch = global.fetch;
  const originalEnvironment = Object.fromEntries([
    'WEVLIX_API_KEY',
    'WEVLIX_BASE_URL',
  ].map((key) => [key, process.env[key]]));
  process.env.WEVLIX_API_KEY = 'demo-token';
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.wevlix.com/')) {
      return originalFetch(url, options);
    }
    return new Response(JSON.stringify({ message: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWevlixOtp,
  });
  const { port } = server.address();

  try {
    const response = await fetch(`http://127.0.0.1:${port}/auth/request-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0771234567' }),
    });

    const json = await response.json();
    assert.equal(response.status, 503);
    assert.equal(json.success, false);
    assert.equal(json.error_code, 'WEVLIX_AUTH_FAILED');
  } finally {
    server.close();
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('request-otp rejects a Wevlix response without a message ID', async () => {
  const originalFetch = global.fetch;
  const originalEnvironment = Object.fromEntries([
    'WEVLIX_API_KEY',
    'WEVLIX_BASE_URL',
  ].map((key) => [key, process.env[key]]));
  process.env.WEVLIX_API_KEY = 'demo-token';
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.wevlix.com/')) {
      return originalFetch(url, options);
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };

  let invalidatedChallenge;
  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWevlixOtp,
    markOtpDeliveryFailed: async (phoneKey, challenge) => {
      invalidatedChallenge = { phoneKey, challenge };
    },
  });
  const { port } = server.address();

  try {
    const response = await fetch(`http://127.0.0.1:${port}/auth/request-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0771234567' }),
    });
    const json = await response.json();

    assert.equal(response.status, 502);
    assert.equal(json.success, false);
    assert.equal(json.error_code, 'WEVLIX_INVALID_RESPONSE');
    assert.equal(invalidatedChallenge.phoneKey, '967771234567');
    assert.equal(invalidatedChallenge.challenge.id, 'test-challenge');
  } finally {
    server.close();
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('request-otp reports a queued Wevlix request without claiming delivery', async () => {
  const originalFetch = global.fetch;
  const originalEnvironment = Object.fromEntries([
    'WEVLIX_API_KEY',
    'WEVLIX_BASE_URL',
  ].map((key) => [key, process.env[key]]));
  process.env.WEVLIX_API_KEY = 'demo-token';
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.wevlix.com/')) {
      return originalFetch(url, options);
    }
    return new Response(JSON.stringify({
      success: true,
      data: { messageId: 'wevlix-message-44', status: 'queued' },
    }), {
      status: 200,
    });
  };

  let invalidatedChallenge = false;
  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWevlixOtp,
    markOtpDeliveryFailed: async () => {
      invalidatedChallenge = true;
    },
  });
  const { port } = server.address();

  try {
    const response = await fetch(`http://127.0.0.1:${port}/auth/request-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0771234567' }),
    });
    const json = await response.json();

    assert.equal(response.status, 200);
    assert.equal(json.success, true);
    assert.equal(json.provider_delivery_status, undefined);
    assert.equal(invalidatedChallenge, false);
  } finally {
    server.close();
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('request-otp reports a missing Wevlix endpoint', async () => {
  const originalFetch = global.fetch;
  const originalEnvironment = Object.fromEntries([
    'WEVLIX_API_KEY',
    'WEVLIX_BASE_URL',
  ].map((key) => [key, process.env[key]]));
  process.env.WEVLIX_API_KEY = 'demo-token';
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.wevlix.com/')) {
      return originalFetch(url, options);
    }
    return new Response(JSON.stringify({ message: 'Not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWevlixOtp,
  });
  const { port } = server.address();

  try {
    const response = await fetch(`http://127.0.0.1:${port}/auth/request-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0771234567' }),
    });
    const json = await response.json();

    assert.equal(response.status, 502);
    assert.equal(json.success, false);
    assert.equal(json.error_code, 'WEVLIX_HTTP_404');
  } finally {
    server.close();
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('request-otp reports missing Wevlix credentials without sending', async () => {
  const originalFetch = global.fetch;
  const originalEnvironment = Object.fromEntries([
    'WEVLIX_API_KEY',
    'WEVLIX_BASE_URL',
  ].map((key) => [key, process.env[key]]));
  for (const key of Object.keys(originalEnvironment)) delete process.env[key];
  global.fetch = async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) {
      return originalFetch(url, options);
    }
    throw new Error('Fetch must not be called without Wevlix config');
  };

  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWevlixOtp,
  });
  const { port } = server.address();

  try {
    const response = await fetch(`http://127.0.0.1:${port}/auth/request-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0771234567' }),
    });
    const json = await response.json();

    assert.equal(response.status, 503);
    assert.equal(json.success, false);
    assert.equal(json.error_code, 'WEVLIX_NOT_CONFIGURED');
  } finally {
    server.close();
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('request-otp rejects a non-JSON successful Wevlix response', async () => {
  const originalFetch = global.fetch;
  const originalEnvironment = Object.fromEntries([
    'WEVLIX_API_KEY',
    'WEVLIX_BASE_URL',
  ].map((key) => [key, process.env[key]]));
  process.env.WEVLIX_API_KEY = 'demo-token';
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.wevlix.com/')) {
      return originalFetch(url, options);
    }
    return new Response('message sent', { status: 202 });
  };

  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWevlixOtp,
  });
  const { port } = server.address();

  try {
    const response = await fetch(`http://127.0.0.1:${port}/auth/request-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0771234567' }),
    });
    const json = await response.json();

    assert.equal(response.status, 502);
    assert.equal(json.success, false);
    assert.equal(json.error_code, 'WEVLIX_INVALID_RESPONSE');
  } finally {
    server.close();
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
