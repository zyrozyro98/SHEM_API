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
    verifyGoogleIdentityToken: async () => ({
      sub: 'google-subject',
      email: 'google@example.com',
      email_verified: true,
      name: 'Google User',
    }),
    findGoogleAuthUserByEmail: async () => null,
    updateCustomClaims: async () => {},
    updateProfilePassword: async () => {},
    updateAuthPassword: async () => {},
    ...dependencies,
  }));

  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server));
  });
}

test('production auth dependencies wire the Wevlix OTP sender and challenge builder', () => {
  const dependencies = authRouter.createFirebaseDependencies();

  assert.equal(dependencies.sendOtpMessage, authRouter.sendWevlixOtp);
  assert.equal(dependencies.buildOtpChallenge, authRouter.createOtpChallenge);
  assert.equal(typeof dependencies.storeOtpChallenge, 'function');
  assert.equal(typeof dependencies.storeOtpMessageId, 'function');
  assert.equal(typeof dependencies.verifyOtpChallenge, 'function');
  assert.equal(typeof dependencies.verifyGoogleIdentityToken, 'function');
  assert.equal(typeof dependencies.findGoogleAuthUserByEmail, 'function');
});

test('legacy auth profile resolution uses filtered UID queries', async () => {
  const reads = [];
  const values = {
    'auth_index/user-1': {},
    'profiles/profile-1': null,
    profiles: {
      'profile-1': {
        id: 'profile-1',
        role: 'customer',
        auth_uid: 'user-1',
      },
    },
  };
  const database = {
    ref: (path = '') => {
      let childKey;
      let expectedValue;
      const reference = {
        once: async () => {
          reads.push({ path, childKey, expectedValue });
          const value = values[path];
          const filtered = childKey && value && typeof value === 'object'
            ? Object.fromEntries(
                Object.entries(value).filter(([, entry]) =>
                  String(entry?.[childKey] ?? '') ===
                    String(expectedValue ?? ''),
                ),
              )
            : value;
          return { val: () => filtered ?? null };
        },
        orderByChild: (key) => {
          childKey = key;
          return reference;
        },
        equalTo: (value) => {
          expectedValue = value;
          return reference;
        },
      };
      return reference;
    },
  };
  const dependencies = authRouter.createFirebaseDependencies({
    database: () => database,
  });

  const result = await dependencies.resolveProfile('user-1', {});

  assert.equal(result.profileId, 'profile-1');
  assert.equal(
    reads.some((read) => read.path === 'profiles' && !read.childKey),
    false,
  );
  assert.ok(reads.some(
    (read) =>
      read.path === 'profiles' &&
      read.childKey === 'auth_uid' &&
      read.expectedValue === 'user-1',
  ));
});

test('message ID persistence uses the challenge snapshot when transaction cache is empty', async () => {
  const challenge = {
    id: 'existing-challenge',
    status: 'pending',
    attempts: 0,
    cooldown_until_ms: Date.now() + 60_000,
  };
  let storedChallenge = challenge;
  const database = {
    ref: (path) => {
      assert.equal(path, 'auth_otp_challenges/967771234567');
      return {
        transaction: async (update) => {
          assert.ok(update(null));
          const serverUpdate = update(storedChallenge);
          assert.ok(serverUpdate);
          storedChallenge = serverUpdate;
          return {
            committed: true,
            snapshot: { val: () => storedChallenge },
          };
        },
      };
    },
  };
  const dependencies = authRouter.createFirebaseDependencies({
    getOtpDatabase: () => database,
    verifyOtp: async () => true,
  });

  await dependencies.storeOtpMessageId(
    '967771234567',
    challenge,
    'wevlix-message-id',
  );

  assert.equal(storedChallenge.provider_message_id, 'wevlix-message-id');
});

test('OTP verification falls back to the read challenge when transaction cache is empty', async () => {
  const challenge = {
    id: 'existing-challenge',
    status: 'pending',
    attempts: 0,
    provider_message_id: 'wevlix-message-id',
  };
  let storedChallenge = challenge;
  let transactionCalls = 0;
  const database = {
    ref: (path) => {
      assert.equal(path, 'auth_otp_challenges/967771234567');
      return {
        once: async () => ({ val: () => challenge }),
        transaction: async (update) => {
          transactionCalls += 1;
          const cachedUpdate = update(null);
          assert.ok(cachedUpdate);
          const serverUpdate = update(storedChallenge);
          if (serverUpdate === undefined) {
            return { committed: false, snapshot: { val: () => storedChallenge } };
          }
          storedChallenge = serverUpdate;
          return { committed: true, snapshot: { val: () => storedChallenge } };
        },
      };
    },
  };
  const dependencies = authRouter.createFirebaseDependencies({
    getOtpDatabase: () => database,
    verifyOtp: async (messageId, code) => {
      assert.equal(messageId, 'wevlix-message-id');
      assert.equal(code, '123456');
      return true;
    },
  });

  const result = await dependencies.verifyOtpChallenge(
    '967771234567',
    '123456',
  );

  assert.deepEqual(result, { verified: true });
  assert.equal(storedChallenge.status, 'verified');
  assert.equal(transactionCalls, 1);
});

test('OTP transaction fallback does not overwrite a newer challenge', async () => {
  const originalChallenge = {
    id: 'original-challenge',
    status: 'pending',
    attempts: 0,
    provider_message_id: 'old-wevlix-message-id',
  };
  const newerChallenge = {
    ...originalChallenge,
    id: 'newer-challenge',
  };
  let storedChallenge = newerChallenge;
  const database = {
    ref: () => ({
      once: async () => ({ val: () => originalChallenge }),
      transaction: async (update) => {
        assert.ok(update(null));
        const serverUpdate = update(storedChallenge);
        assert.equal(serverUpdate, undefined);
        return { committed: false, snapshot: { val: () => storedChallenge } };
      },
    }),
  };
  const dependencies = authRouter.createFirebaseDependencies({
    getOtpDatabase: () => database,
    verifyOtp: async () => true,
  });

  const result = await dependencies.verifyOtpChallenge(
    '967771234567',
    '123456',
  );

  assert.deepEqual(result, { verified: false, code: 'OTP_INVALID' });
  assert.equal(storedChallenge.id, 'newer-challenge');
});

test('Google preflight returns verified signup details without creating an auth user', async () => {
  let authLookupAttempted = false;
  const server = await startAuthApp({
    verifyGoogleIdentityToken: async (idToken) => {
      assert.equal(idToken, 'verified-google-token');
      return {
        sub: 'google-subject',
        email: 'google@example.com',
        email_verified: true,
        name: 'Google User',
      };
    },
    findGoogleAuthUserByEmail: async () => {
      authLookupAttempted = true;
      return null;
    },
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/google/preflight`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: 'verified-google-token' }),
      },
    );
    const result = await response.json();

    assert.equal(response.status, 404);
    assert.equal(result.error_code, 'account_not_found');
    assert.equal(result.name, 'Google User');
    assert.equal(result.email, 'google@example.com');
    assert.equal(authLookupAttempted, false);
  } finally {
    server.close();
  }
});

test('Google preflight allows only an existing linked Firebase account', async () => {
  const server = await startAuthApp({
    findProfileByGoogleIdentity: async () => ({
      profileId: 'profile-1',
      profile: { auth_uid: 'firebase-google-uid' },
    }),
    findGoogleAuthUserByEmail: async () => ({
      uid: 'firebase-google-uid',
      providerData: [{ providerId: 'google.com' }],
    }),
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/google/preflight`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: 'verified-google-token' }),
      },
    );
    const result = await response.json();

    assert.equal(response.status, 200);
    assert.equal(result.success, true);
  } finally {
    server.close();
  }
});

test('Google preflight rejects a SHEM profile without a linked Google provider', async () => {
  const server = await startAuthApp({
    findProfileByGoogleIdentity: async () => ({
      profileId: 'profile-1',
      profile: { auth_uid: 'phone-user' },
    }),
    findGoogleAuthUserByEmail: async () => ({
      uid: 'phone-user',
      providerData: [{ providerId: 'password' }],
    }),
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/google/preflight`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_token: 'verified-google-token' }),
      },
    );
    const result = await response.json();

    assert.equal(response.status, 409);
    assert.equal(result.error_code, 'google_account_link_required');
  } finally {
    server.close();
  }
});

function hashPassword(password) {
  return crypto.createHash('sha256').update(password.trim()).digest('hex');
}

test('request-otp sends a generated OTP through Wevlix and stores its message ID', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.WEVLIX_API_KEY;
  const originalBaseUrl = process.env.WEVLIX_BASE_URL;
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
    return new Response(
      JSON.stringify({
        success: true,
        data: { messageId: 'wevlix-message-123', status: 'queued' },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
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
    assert.match(json.message, /طلب إرسال/i);
    const url = new URL(requestUrl);
    assert.equal(url.pathname, '/v1/otp/send');
    assert.deepEqual(requestPayload, {
      to: '+967771234567',
      clientMessageId: savedChallenge.id,
      locale: 'ar',
    });
    assert.equal(requestApiKey, 'test-wevlix-api-key');
    assert.equal(savedChallenge.status, 'pending');
    assert.equal(savedChallenge.provider_message_id, 'wevlix-message-123');
    assert.equal(storedMessageId, 'wevlix-message-123');
    assert.equal(Object.prototype.hasOwnProperty.call(requestPayload, 'code'), false);
    assert.equal(savedChallenge.otp_hash, undefined);
    assert.equal(savedChallenge.salt, undefined);
  } finally {
    server.close();
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.WEVLIX_API_KEY;
    else process.env.WEVLIX_API_KEY = originalApiKey;
    if (originalBaseUrl === undefined) delete process.env.WEVLIX_BASE_URL;
    else process.env.WEVLIX_BASE_URL = originalBaseUrl;
  }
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

test('verify-otp delegates the normalized phone and code to the verifier', async () => {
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
    assert.ok(tokenRequest.claims.otp_signup_expires_at_ms > Date.now());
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
    assert.ok(tokenRequest.claims.otp_signup_expires_at_ms > Date.now());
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

test('signup preparation persists only a valid, unexpired OTP signup grant', async () => {
  const expiresAt = Date.now() + 60_000;
  let updatedClaims;
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'new-signup-user',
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
      'new-signup-user',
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

test('signup preparation rejects an expired OTP signup grant', async () => {
  const server = await startAuthApp({
    verifyIdToken: async () => ({
      uid: 'expired-signup-user',
      profile_id: '967771234567',
      otp_signup: true,
      otp_verified: true,
      otp_signup_expires_at_ms: Date.now() - 1,
    }),
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/auth/prepare-signup`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer expired-signup-token' },
      },
    );
    const result = await response.json();

    assert.equal(response.status, 403);
    assert.equal(result.error_code, 'signup_session_invalid');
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
    assert.deepEqual(updatedLinks, [
      ['customer-profile', 'phone-user', 'google@example.com'],
    ]);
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

test('verify-otp rejects a code the verifier marks invalid', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) {
      return originalFetch(url, options);
    }
    throw new Error('The injected verifier must not call Wevlix');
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

test('request-otp reports Wevlix API key authorization failures', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.WEVLIX_API_KEY;
  const originalBaseUrl = process.env.WEVLIX_BASE_URL;
  process.env.WEVLIX_API_KEY = 'demo-wevlix-api-key';
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.wevlix.com/')) {
      return originalFetch(url, options);
    }
    assert.equal(options.headers['X-API-Key'], 'demo-wevlix-api-key');
    return new Response(null, { status: 401 });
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
    if (originalApiKey === undefined) delete process.env.WEVLIX_API_KEY;
    else process.env.WEVLIX_API_KEY = originalApiKey;
    if (originalBaseUrl === undefined) delete process.env.WEVLIX_BASE_URL;
    else process.env.WEVLIX_BASE_URL = originalBaseUrl;
  }
});

test('Wevlix transport failures expose safe nested network codes', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.WEVLIX_API_KEY;
  const originalBaseUrl = process.env.WEVLIX_BASE_URL;
  process.env.WEVLIX_API_KEY = 'test-wevlix-api-key';
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';
  global.fetch = async () => {
    const error = new TypeError('fetch failed');
    error.cause = {
      errors: [{ code: 'ETIMEDOUT' }, { code: 'ENETUNREACH' }],
    };
    throw error;
  };

  try {
    await assert.rejects(
      authRouter.sendWevlixOtp('+967771234567', 'attempt-123'),
      (error) => {
        assert.equal(error.code, 'WEVLIX_REQUEST_FAILED');
        assert.match(error.message, /ETIMEDOUT/);
        assert.match(error.message, /ENETUNREACH/);
        assert.equal(error.message.includes('test-wevlix-api-key'), false);
        return true;
      },
    );
  } finally {
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.WEVLIX_API_KEY;
    else process.env.WEVLIX_API_KEY = originalApiKey;
    if (originalBaseUrl === undefined) delete process.env.WEVLIX_BASE_URL;
    else process.env.WEVLIX_BASE_URL = originalBaseUrl;
  }
});

test('request-otp reports when the Wevlix project is not ready', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.WEVLIX_API_KEY;
  const originalBaseUrl = process.env.WEVLIX_BASE_URL;
  process.env.WEVLIX_API_KEY = 'demo-wevlix-api-key';
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.wevlix.com/')) {
      return originalFetch(url, options);
    }
    return new Response(null, { status: 403 });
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

    assert.equal(response.status, 503);
    assert.equal(json.success, false);
    assert.equal(json.error_code, 'WEVLIX_FORBIDDEN');
    assert.equal(invalidatedChallenge.phoneKey, '967771234567');
    assert.ok(invalidatedChallenge.challenge.id);
  } finally {
    server.close();
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.WEVLIX_API_KEY;
    else process.env.WEVLIX_API_KEY = originalApiKey;
    if (originalBaseUrl === undefined) delete process.env.WEVLIX_BASE_URL;
    else process.env.WEVLIX_BASE_URL = originalBaseUrl;
  }
});

test('request-otp reports Wevlix rate limits and invalidates the challenge', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.WEVLIX_API_KEY;
  const originalBaseUrl = process.env.WEVLIX_BASE_URL;
  process.env.WEVLIX_API_KEY = 'demo-wevlix-api-key';
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.wevlix.com/')) {
      return originalFetch(url, options);
    }
    return new Response(null, { status: 429 });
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

    assert.equal(response.status, 429);
    assert.equal(json.success, false);
    assert.equal(json.error_code, 'WEVLIX_RATE_LIMITED');
    assert.equal(invalidatedChallenge.phoneKey, '967771234567');
    assert.ok(invalidatedChallenge.challenge.id);
  } finally {
    server.close();
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.WEVLIX_API_KEY;
    else process.env.WEVLIX_API_KEY = originalApiKey;
    if (originalBaseUrl === undefined) delete process.env.WEVLIX_BASE_URL;
    else process.env.WEVLIX_BASE_URL = originalBaseUrl;
  }
});

test('request-otp reports when Wevlix rejects the send payload', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.WEVLIX_API_KEY;
  const originalBaseUrl = process.env.WEVLIX_BASE_URL;
  process.env.WEVLIX_API_KEY = 'demo-wevlix-api-key';
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.wevlix.com/')) {
      return originalFetch(url, options);
    }
    return new Response(null, { status: 400 });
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
    assert.equal(json.error_code, 'WEVLIX_HTTP_400');
    assert.match(json.error, /رفضت خدمة Wevlix/);
  } finally {
    server.close();
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.WEVLIX_API_KEY;
    else process.env.WEVLIX_API_KEY = originalApiKey;
    if (originalBaseUrl === undefined) delete process.env.WEVLIX_BASE_URL;
    else process.env.WEVLIX_BASE_URL = originalBaseUrl;
  }
});

test('request-otp reports a missing Wevlix API key without sending', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.WEVLIX_API_KEY;
  const originalBaseUrl = process.env.WEVLIX_BASE_URL;
  delete process.env.WEVLIX_API_KEY;
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';
  global.fetch = async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) {
      return originalFetch(url, options);
    }
    throw new Error('Fetch must not be called without a Wevlix API key');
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
    if (originalApiKey === undefined) delete process.env.WEVLIX_API_KEY;
    else process.env.WEVLIX_API_KEY = originalApiKey;
    if (originalBaseUrl === undefined) delete process.env.WEVLIX_BASE_URL;
    else process.env.WEVLIX_BASE_URL = originalBaseUrl;
  }
});

test('verify-otp sends Wevlix message ID and code', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.WEVLIX_API_KEY;
  const originalBaseUrl = process.env.WEVLIX_BASE_URL;
  let requestUrl;
  let requestPayload;
  let requestApiKey;
  let requestMethod;
  process.env.WEVLIX_API_KEY = 'demo-wevlix-api-key';
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.wevlix.com/')) {
      return originalFetch(url, options);
    }
    requestUrl = String(url);
    requestPayload = JSON.parse(options.body);
    requestApiKey = options.headers['X-API-Key'];
    requestMethod = options.method;
    return new Response(
      JSON.stringify({
        success: true,
        data: { verified: true, messageId: 'wevlix-message-123' },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  try {
    const verified = await authRouter.verifyOtpWithWevlix(
      'wevlix-message-123',
      '123456',
    );
    assert.equal(requestUrl, 'https://api.wevlix.com/v1/otp/verify');
    assert.equal(requestMethod, 'POST');
    assert.deepEqual(requestPayload, {
      messageId: 'wevlix-message-123',
      code: '123456',
    });
    assert.equal(requestApiKey, 'demo-wevlix-api-key');
    assert.equal(verified, true);
  } finally {
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.WEVLIX_API_KEY;
    else process.env.WEVLIX_API_KEY = originalApiKey;
    if (originalBaseUrl === undefined) delete process.env.WEVLIX_BASE_URL;
    else process.env.WEVLIX_BASE_URL = originalBaseUrl;
  }
});

test('verify-otp treats Wevlix HTTP 400 as an invalid or expired code', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.WEVLIX_API_KEY;
  const originalBaseUrl = process.env.WEVLIX_BASE_URL;
  process.env.WEVLIX_API_KEY = 'demo-wevlix-api-key';
  process.env.WEVLIX_BASE_URL = 'https://api.wevlix.com';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.wevlix.com/')) {
      return originalFetch(url, options);
    }
    return new Response(null, { status: 400 });
  };

  try {
    const verified = await authRouter.verifyOtpWithWevlix(
      'wevlix-message-123',
      '123456',
    );
    assert.equal(verified, false);
  } finally {
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.WEVLIX_API_KEY;
    else process.env.WEVLIX_API_KEY = originalApiKey;
    if (originalBaseUrl === undefined) delete process.env.WEVLIX_BASE_URL;
    else process.env.WEVLIX_BASE_URL = originalBaseUrl;
  }
});
