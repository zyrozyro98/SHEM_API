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
    sendOtpMessage: async () => {},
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

test('production auth dependencies wire the OTP.dev sender and challenge builder', () => {
  const dependencies = authRouter.createFirebaseDependencies();

  assert.equal(dependencies.sendOtpMessage, authRouter.sendWhatsAppOtp);
  assert.equal(dependencies.buildOtpChallenge, authRouter.createOtpChallenge);
});

function hashPassword(password) {
  return crypto.createHash('sha256').update(password.trim()).digest('hex');
}

test('request-otp creates a provider-generated WhatsApp OTP with OTP.dev', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.OTP_DEV_API_KEY;
  let requestUrl;
  let requestPayload;
  let requestApiKey;
  let savedChallenge;
  let updatedChallenge;

  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.otp.dev/')) {
      return originalFetch(url, options);
    }
    requestUrl = String(url);
    requestPayload = JSON.parse(options.body);
    requestApiKey = options.headers['X-OTP-Key'];
    return new Response(JSON.stringify({
      account_id: 'account-1',
      message_id: 'message-42',
      phone: '967771234567',
      create_date: '2026-11-30 10:00:00',
      expire_date: '2026-11-30 12:00:00',
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  process.env.OTP_DEV_API_KEY = 'test-otp-dev-key';

  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWhatsAppOtp,
    buildOtpChallenge: () => authRouter.createOtpChallenge(),
    storeOtpChallenge: async (_phoneKey, challenge) => {
      savedChallenge = challenge;
    },
    updateOtpChallenge: async (phoneKey, challengeId, delivery) => {
      updatedChallenge = { phoneKey, challengeId, delivery };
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
    assert.equal(url.pathname, '/v1/verifications');
    assert.deepEqual(requestPayload, {
      data: {
        channel: 'whatsapp',
        phone: '967771234567',
        code_length: 6,
      },
    });
    assert.equal(requestApiKey, 'test-otp-dev-key');
    assert.equal(savedChallenge.status, 'pending');
    assert.equal(savedChallenge.otp_hash, undefined);
    assert.equal(savedChallenge.salt, undefined);
    assert.deepEqual(updatedChallenge, {
      phoneKey: '967771234567',
      challengeId: savedChallenge.id,
      delivery: { id: 'message-42', accountId: 'account-1' },
    });
  } finally {
    server.close();
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.OTP_DEV_API_KEY;
    else process.env.OTP_DEV_API_KEY = originalApiKey;
  }
});

test('request-otp accepts a full international Yemeni phone number', async () => {
  let sentPhone;
  const server = await startAuthApp({
    sendOtpMessage: async (phone) => {
      sentPhone = phone;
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
      { profile_id: 'merchant-profile', role: 'merchant' },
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
    throw new Error('The injected verifier must not call OTP.dev');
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

test('request-otp reports OTP.dev authorization failures', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.OTP_DEV_API_KEY;
  process.env.OTP_DEV_API_KEY = 'demo-otp-dev-key';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.otp.dev/')) {
      return originalFetch(url, options);
    }
    return new Response(JSON.stringify({ message: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWhatsAppOtp,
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
    assert.equal(json.error_code, 'OTP_DEV_AUTH_FAILED');
  } finally {
    server.close();
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.OTP_DEV_API_KEY;
    else process.env.OTP_DEV_API_KEY = originalApiKey;
  }
});

test('OTP.dev transport failures log a safe network code', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.OTP_DEV_API_KEY;
  process.env.OTP_DEV_API_KEY = 'test-otp-dev-key';
  global.fetch = async () => {
    const error = new TypeError('fetch failed');
    error.cause = { code: 'ENOTFOUND' };
    throw error;
  };

  try {
    await assert.rejects(
      authRouter.sendWhatsAppOtp('+967771234567'),
      (error) => {
        assert.equal(error.code, 'OTP_DEV_REQUEST_FAILED');
        assert.match(error.message, /ENOTFOUND/);
        assert.equal(error.message.includes('test-otp-dev-key'), false);
        return true;
      },
    );
  } finally {
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.OTP_DEV_API_KEY;
    else process.env.OTP_DEV_API_KEY = originalApiKey;
  }
});

test('request-otp rejects OTP.dev responses without a verification ID', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.OTP_DEV_API_KEY;
  process.env.OTP_DEV_API_KEY = 'demo-otp-dev-key';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.otp.dev/')) {
      return originalFetch(url, options);
    }
    return new Response(JSON.stringify({}), {
      status: 200,
    });
  };

  let invalidatedChallenge;
  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWhatsAppOtp,
    markOtpDeliveryFailed: async (phoneKey, challengeId) => {
      invalidatedChallenge = { phoneKey, challengeId };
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
    assert.equal(json.error_code, 'OTP_DEV_INVALID_RESPONSE');
    assert.equal(invalidatedChallenge.phoneKey, '967771234567');
  } finally {
    server.close();
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.OTP_DEV_API_KEY;
    else process.env.OTP_DEV_API_KEY = originalApiKey;
  }
});

test('request-otp reports an accepted provider request if challenge persistence fails', async () => {
  let invalidatedChallenge;
  const server = await startAuthApp({
    sendOtpMessage: async () => ({ id: 'message-accepted' }),
    updateOtpChallenge: async () => {
      throw new authRouter.OtpVerificationError(
        'Could not associate OTP.dev verification',
        'OTP_CHALLENGE_UPDATE_FAILED',
        503,
        { providerMessageId: 'message-accepted' },
      );
    },
    markOtpDeliveryFailed: async (phoneKey, challengeId) => {
      invalidatedChallenge = { phoneKey, challengeId };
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
    assert.equal(json.error_code, 'OTP_CHALLENGE_UPDATE_FAILED');
    assert.equal(json.provider_message_id, 'message-accepted');
    assert.match(json.error, /قبلت OTP\.dev/);
    assert.equal(invalidatedChallenge.phoneKey, '967771234567');
  } finally {
    server.close();
  }
});

test('request-otp reports OTP.dev rate limits and invalidates the challenge', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.OTP_DEV_API_KEY;
  process.env.OTP_DEV_API_KEY = 'demo-otp-dev-key';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.otp.dev/')) {
      return originalFetch(url, options);
    }
    return new Response(JSON.stringify({ message: 'Rate limited' }), {
      status: 429,
    });
  };

  let invalidatedChallenge;
  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWhatsAppOtp,
    markOtpDeliveryFailed: async (phoneKey, challengeId) => {
      invalidatedChallenge = { phoneKey, challengeId };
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
    assert.equal(json.error_code, 'OTP_DEV_RATE_LIMITED');
    assert.equal(invalidatedChallenge.phoneKey, '967771234567');
    assert.ok(invalidatedChallenge.challengeId);
  } finally {
    server.close();
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.OTP_DEV_API_KEY;
    else process.env.OTP_DEV_API_KEY = originalApiKey;
  }
});

test('request-otp reports when OTP.dev rejects the request', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.OTP_DEV_API_KEY;
  process.env.OTP_DEV_API_KEY = 'demo-otp-dev-key';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.otp.dev/')) {
      return originalFetch(url, options);
    }
    return new Response(JSON.stringify({ message: 'Invalid phone' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWhatsAppOtp,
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
    assert.equal(json.error_code, 'OTP_DEV_HTTP_400');
    assert.match(json.error, /رفضت خدمة OTP\.dev/);
  } finally {
    server.close();
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.OTP_DEV_API_KEY;
    else process.env.OTP_DEV_API_KEY = originalApiKey;
  }
});

test('request-otp reports a missing OTP.dev key without sending', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.OTP_DEV_API_KEY;
  delete process.env.OTP_DEV_API_KEY;
  global.fetch = async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) {
      return originalFetch(url, options);
    }
    throw new Error('Fetch must not be called without an OTP.dev API key');
  };

  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWhatsAppOtp,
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
    assert.equal(json.error_code, 'OTP_DEV_NOT_CONFIGURED');
  } finally {
    server.close();
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.OTP_DEV_API_KEY;
    else process.env.OTP_DEV_API_KEY = originalApiKey;
  }
});

test('request-otp rejects a non-JSON OTP.dev success response', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.OTP_DEV_API_KEY;
  process.env.OTP_DEV_API_KEY = 'demo-otp-dev-key';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.otp.dev/')) {
      return originalFetch(url, options);
    }
    return new Response('verification created', { status: 200 });
  };

  const server = await startAuthApp({
    sendOtpMessage: authRouter.sendWhatsAppOtp,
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
    assert.equal(json.error_code, 'OTP_DEV_INVALID_RESPONSE');
  } finally {
    server.close();
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.OTP_DEV_API_KEY;
    else process.env.OTP_DEV_API_KEY = originalApiKey;
  }
});

test('verifyOtpWithOtpDev requires a matching phone and verification message ID', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.OTP_DEV_API_KEY;
  let requestUrl;
  let requestApiKey;
  process.env.OTP_DEV_API_KEY = 'demo-otp-dev-key';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.otp.dev/')) {
      return originalFetch(url, options);
    }
    requestUrl = String(url);
    requestApiKey = options.headers['X-OTP-Key'];
    return new Response(JSON.stringify({
      data: [
        { message_id: 'old-message', phone: '967771234567' },
        { message_id: 'message-42', phone: '967771234568' },
        { message_id: 'message-42', phone: '967771234567' },
      ],
      pagination: { number: 1, size: 3, total: 3 },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const verified = await authRouter.verifyOtpWithOtpDev(
      '967771234567',
      '123456',
      'message-42',
    );
    const url = new URL(requestUrl);
    assert.equal(url.pathname, '/v1/verifications');
    assert.equal(url.searchParams.get('code'), '123456');
    assert.equal(url.searchParams.get('phone'), '967771234567');
    assert.equal(requestApiKey, 'demo-otp-dev-key');
    assert.equal(verified, true);
  } finally {
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.OTP_DEV_API_KEY;
    else process.env.OTP_DEV_API_KEY = originalApiKey;
  }
});

test('verifyOtpWithOtpDev treats an empty result as an invalid code', async () => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.OTP_DEV_API_KEY;
  process.env.OTP_DEV_API_KEY = 'demo-otp-dev-key';
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.otp.dev/')) {
      return originalFetch(url, options);
    }
    return new Response(JSON.stringify({
      data: [],
      pagination: { number: 1, size: 1, total: 0 },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const verified = await authRouter.verifyOtpWithOtpDev(
      '967771234567',
      '123456',
      'message-42',
    );
    assert.equal(verified, false);
  } finally {
    global.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.OTP_DEV_API_KEY;
    else process.env.OTP_DEV_API_KEY = originalApiKey;
  }
});
