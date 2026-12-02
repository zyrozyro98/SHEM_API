const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');

const mediaModulePath = require.resolve('../routes/media');
const nodeFetchPath = require.resolve('node-fetch');
const firebaseAdmin = require('../services/firebase_admin');
const originalNodeFetch = require(nodeFetchPath);
const maxVideoBytes = 12 * 1024 * 1024;
const validIdToken = 'test-firebase-id-token';

firebaseAdmin.getFirebaseAuth = () => ({});
firebaseAdmin.getFirebaseDatabase = () => ({});

async function postMedia({
  bytes,
  contentType = 'video/mp4',
  mediaType = 'products',
  fileName = 'sample.mp4',
  idToken = validIdToken,
  legacyUploadToken,
  nodeEnv = process.env.NODE_ENV,
  allowLocalUploads = false,
  firebaseStorageBucket = 'test-private-media',
  gcloudProject,
  firebaseUser = { uid: 'user-1' },
}) {
  const originalEnvironment = {
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    GCLOUD_PROJECT: process.env.GCLOUD_PROJECT,
    FIREBASE_STORAGE_BUCKET: process.env.FIREBASE_STORAGE_BUCKET,
    MEDIA_ALLOW_LOCAL_UPLOADS: process.env.MEDIA_ALLOW_LOCAL_UPLOADS,
    NODE_ENV: process.env.NODE_ENV,
  };
  let githubRequest;
  const storageBucketNames = [];
  const storageFilePaths = [];
  const storageFileMetadata = [];

  process.env.GITHUB_TOKEN = 'test-github-token';
  process.env.GITHUB_REPOSITORY = 'owner/repository';
  process.env.FIREBASE_STORAGE_BUCKET = firebaseStorageBucket;
  if (gcloudProject === undefined) {
    delete process.env.GCLOUD_PROJECT;
  } else {
    process.env.GCLOUD_PROJECT = gcloudProject;
  }
  process.env.MEDIA_ALLOW_LOCAL_UPLOADS = String(allowLocalUploads);
  if (nodeEnv === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = nodeEnv;
  }
  require.cache[nodeFetchPath].exports = async (url, options) => {
    githubRequest = { url: String(url), options, body: JSON.parse(options.body) };
    return new Response(JSON.stringify({ content: {} }), { status: 201 });
  };
  delete require.cache[mediaModulePath];

  const app = express();
  app.use(express.json());
  app.use('/media', require(mediaModulePath).createMediaRouter({
    readProfile: async (phoneKey) => ({
      id: phoneKey,
      password_hash: hashPassword('correct horse'),
    }),
    createCustomToken: async (uid) => `custom-token-${uid}`,
    verifyIdToken: async (token) => {
      if (token !== validIdToken) throw new Error('Invalid token');
      return firebaseUser;
    },
    database: () => ({
      ref: (path) => ({
        once: async () => ({
          val: () => path.startsWith('auth_index/')
            ? { profile_id: firebaseUser.profile_id }
            : null,
        }),
      }),
    }),
    storage: () => ({
      app: { options: { projectId: 'test-project' } },
      bucket: (bucketName) => {
        storageBucketNames.push(bucketName);
        return {
          file: (path) => {
            storageFilePaths.push(path);
            return {
            save: async (_bytes, options) => {
              storageFileMetadata.push(options.metadata);
            },
            getSignedUrl: async () => ['https://signed.example.test/media'],
            };
          },
        };
      },
    }),
    linkAuthUid: async () => {},
  }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  try {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: contentType }), fileName);
    form.append('media_type', mediaType);

    const headers = {};
    if (idToken) headers.Authorization = `Bearer ${idToken}`;
    if (legacyUploadToken) {
      headers['x-media-upload-token'] = legacyUploadToken;
    }
    const response = await fetch(`http://127.0.0.1:${port}/media/upload`, {
      method: 'POST',
      headers,
      body: form,
    });

    return {
      status: response.status,
      body: await response.json(),
      githubRequest,
      storageBucketNames,
      storageFilePaths,
      storageFileMetadata,
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
    delete require.cache[mediaModulePath];
    require.cache[nodeFetchPath].exports = originalNodeFetch;
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function replaceProfileImageRequest({
  oldImageUrl,
  oldImageSha256,
  newImageUrl,
  currentImageUrl = oldImageUrl,
  uid = 'user-1',
}) {
  const environmentKeys = [
    'GITHUB_TOKEN',
    'GITHUB_REPOSITORY',
    'GITHUB_BRANCH',
    'GITHUB_STOREFRONTS_DIRECTORY',
    'FIREBASE_STORAGE_BUCKET',
    'MEDIA_ALLOW_LOCAL_UPLOADS',
    'NODE_ENV',
  ];
  const originalEnvironment = Object.fromEntries(
    environmentKeys.map((key) => [key, process.env[key]]),
  );
  const githubRequests = [];
  const deletedStorageFiles = [];
  let profile = {
    id: 'profile-1',
    auth_uid: uid,
    role: 'merchant',
    profile_image: currentImageUrl,
  };
  process.env.GITHUB_TOKEN = 'test-github-token';
  process.env.GITHUB_REPOSITORY = 'owner/repository';
  process.env.GITHUB_BRANCH = 'main';
  process.env.GITHUB_STOREFRONTS_DIRECTORY = 'assets/storefronts';
  process.env.FIREBASE_STORAGE_BUCKET = 'test-media-bucket';
  process.env.MEDIA_ALLOW_LOCAL_UPLOADS = 'false';
  process.env.NODE_ENV = 'test';

  require.cache[nodeFetchPath].exports = async (url, options = {}) => {
    githubRequests.push({ url: String(url), options });
    const body = options.method === 'DELETE' ? { commit: { sha: 'deleted' } } : {
      sha: 'old-file-sha',
    };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  delete require.cache[mediaModulePath];

  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/media', require(mediaModulePath).createMediaRouter({
    verifyIdToken: async (token) => {
      if (token !== validIdToken) throw new Error('Invalid token');
      return { uid, profile_id: 'profile-1' };
    },
    database: () => ({
      ref: (path) => ({
        once: async () => ({
          val: () => path === `auth_index/${uid}`
            ? { profile_id: 'profile-1' }
            : { ...profile },
        }),
        transaction: async (update) => {
          const next = update({ ...profile });
          if (next === undefined) {
            return {
              committed: false,
              snapshot: { val: () => ({ ...profile }) },
            };
          }
          profile = { ...next };
          return {
            committed: true,
            snapshot: { val: () => ({ ...profile }) },
          };
        },
      }),
    }),
    storage: () => ({
      app: { options: { projectId: 'test-project' } },
      bucket: (bucketName) => ({
        file: (path) => ({
          delete: async (options) => {
            deletedStorageFiles.push({ bucketName, path, options });
          },
        }),
      }),
    }),
  }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/media/profile-image/replace`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${validIdToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          old_image_url: oldImageUrl,
          old_image_sha256: oldImageSha256,
          new_image_url: newImageUrl,
        }),
      },
    );
    return {
      status: response.status,
      body: await response.json(),
      profile,
      deletedStorageFiles,
      githubRequests,
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
    delete require.cache[mediaModulePath];
    require.cache[nodeFetchPath].exports = originalNodeFetch;
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function postSwitchSession({
  path,
  body,
  expired = false,
  refreshFails = false,
  attempts = 1,
  staleProfileId = false,
}) {
  const sessionId = '123e4567-e89b-12d3-a456-426614174000';
  const sessionSecret = 'a'.repeat(64);
  const hashSecret = (secret) => require('crypto').createHash('sha256')
    .update(secret)
    .digest('hex');
  const profile = {
    id: staleProfileId ? 'old-profile-id' : 'profile-1',
    auth_uid: 'user-1',
    role: 'merchant',
    full_name: 'Test Merchant',
  };
  const storedSession = {
    uid: 'user-1',
    profile_id: staleProfileId ? 'old-profile-id' : 'profile-1',
    secret_hash: hashSecret(sessionSecret),
    expires_at_ms: Date.now() + (expired ? -1_000 : 60_000),
    absolute_expires_at_ms: Date.now() + 60_000,
  };
  const calls = {};
  const app = express();
  app.use(express.json());
  app.use('/media', require(mediaModulePath).createMediaRouter({
    readProfile: async (profileId) =>
      profileId === 'profile-1' ? profile : null,
    resolveProfileByUid: async (uid) =>
      staleProfileId && uid === 'user-1'
        ? { profileId: 'profile-1', profile }
        : null,
    resolveProfile: async () => ({ profileId: 'profile-1', profile }),
    createCustomToken: async (uid) => `custom-token-${uid}`,
    verifyIdToken: async (token) => {
      if (token !== validIdToken) throw new Error('Invalid token');
      return { uid: 'user-1', profile_id: 'profile-1' };
    },
    createSwitchSession: async (input) => {
      calls.create = input;
      return {
        sessionId,
        sessionSecret,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    },
    readSwitchSession: async () => storedSession,
    refreshSwitchSession: async (input) => {
      calls.refresh = input;
      calls.refreshCount = (calls.refreshCount ?? 0) + 1;
      return refreshFails ? null : storedSession;
    },
    revokeSwitchSession: async (input) => {
      calls.revoke = input;
      return true;
    },
  }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));

  try {
    const responses = [];
    for (let attempt = 0; attempt < attempts; attempt++) {
      const response = await fetch(
        `http://127.0.0.1:${server.address().port}/media${path}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${validIdToken}`,
          },
          body: JSON.stringify(body),
        },
      );
      responses.push({
        status: response.status,
        body: await response.json(),
      });
    }
    return {
      ...responses[responses.length - 1],
      responses,
      calls,
      profile,
      sessionId,
      sessionSecret,
      hashSecret,
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function hashPassword(password) {
  return require('crypto').createHash('sha256')
    .update(password.trim())
    .digest('hex');
}

async function postSession({ phone, password, profileId = '967771234567' }) {
  let linkedAccount;
  let customTokenClaims;
  const app = express();
  app.use(express.json());
  app.use('/media', require(mediaModulePath).createMediaRouter({
    readProfile: async (phoneKey) => phoneKey === '967771234567'
      ? {
          id: profileId,
          password_hash: hashPassword('correct horse'),
          role: 'merchant',
        }
      : null,
    createCustomToken: async (uid, claims) => {
      customTokenClaims = claims;
      return `custom-token-${uid}`;
    },
    verifyIdToken: async () => ({ uid: 'user-1' }),
    linkAuthUid: async (phoneKey, uid) => {
      linkedAccount = { phoneKey, uid };
    },
  }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/media/session`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, password }),
      },
    );
    return {
      status: response.status,
      body: await response.json(),
      linkedAccount,
      customTokenClaims,
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('phone/password media session returns a Firebase custom token', async () => {
  const result = await postSession({
    phone: '٠٧٧١٢٣٤٥٦٧',
    password: 'correct horse',
  });

  test('phone/password media session uses the profile path as its canonical id', async () => {
    const result = await postSession({
      phone: '+967771234567',
      password: 'correct horse',
      profileId: 'stale-profile-id',
    });

    assert.equal(result.status, 200);
    assert.equal(result.linkedAccount.uid, '967771234567');
    assert.equal(result.customTokenClaims.profile_id, '967771234567');
  });

  assert.equal(result.status, 200);
  assert.deepEqual(result.body, {
    success: true,
    custom_token: 'custom-token-967771234567',
  });
  assert.deepEqual(result.linkedAccount, {
    phoneKey: '967771234567',
    uid: '967771234567',
  });
  assert.deepEqual(result.customTokenClaims, {
    profile_id: '967771234567',
    role: 'merchant',
    otp_verified: false,
  });
});

test('phone/password media session rejects invalid credentials', async () => {
  const result = await postSession({
    phone: '+967771234567',
    password: 'wrong password',
  });

  assert.equal(result.status, 401);
  assert.equal(result.body.error_code, 'invalid_credentials');
});

test('switch account session is bound to the authenticated profile', async () => {
  const result = await postSwitchSession({
    path: '/switch-sessions',
    body: {},
  });

  assert.equal(result.status, 201);
  assert.equal(result.body.success, true);
  assert.equal(result.body.session_id, result.sessionId);
  assert.equal(result.body.session_secret, result.sessionSecret);
  assert.deepEqual(result.calls.create, {
    uid: 'user-1',
    profileId: 'profile-1',
    role: 'merchant',
  });
});

test('restoring a saved account refreshes expiration without rotating its secret', async () => {
  const result = await postSwitchSession({
    path: '/switch-sessions/restore',
    body: {
      session_id: '123e4567-e89b-12d3-a456-426614174000',
      session_secret: 'a'.repeat(64),
    },
  });

  test('restoring a saved account resolves its canonical profile path', async () => {
    const result = await postSwitchSession({
      path: '/switch-sessions/restore',
      body: {
        session_id: '123e4567-e89b-12d3-a456-426614174000',
        session_secret: 'a'.repeat(64),
      },
      staleProfileId: true,
    });

    assert.equal(result.responses[0].status, 200);
    assert.equal(result.responses[0].body.profile_id, 'profile-1');
    assert.equal(result.responses[0].body.profile.id, 'profile-1');
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.success, true);
  assert.equal(result.body.custom_token, 'custom-token-user-1');
  assert.equal(result.body.session_secret, result.sessionSecret);
  assert.equal(
    result.calls.refresh.secretHash,
    result.hashSecret(result.sessionSecret),
  );
  assert.equal(result.calls.refreshCount, 1);
});

test('restoring a saved account can be retried with the same secret', async () => {
  const result = await postSwitchSession({
    path: '/switch-sessions/restore',
    body: {
      session_id: '123e4567-e89b-12d3-a456-426614174000',
      session_secret: 'a'.repeat(64),
    },
    attempts: 2,
  });

  assert.deepEqual(
    result.responses.map((response) => response.status),
    [200, 200],
  );
  assert.deepEqual(
    result.responses.map((response) => response.body.session_secret),
    [result.sessionSecret, result.sessionSecret],
  );
  assert.equal(result.calls.refreshCount, 2);
});

test('restoring a saved account rejects an incorrect secret without rotating', async () => {
  const result = await postSwitchSession({
    path: '/switch-sessions/restore',
    body: {
      session_id: '123e4567-e89b-12d3-a456-426614174000',
      session_secret: 'b'.repeat(64),
    },
  });

  assert.equal(result.status, 401);
  assert.equal(result.body.error_code, 'invalid_switch_session');
  assert.equal(result.body.reason, 'secret_mismatch');
  assert.equal(result.calls.refresh, undefined);
});

test('restoring an expired saved account does not issue a custom token', async () => {
  const result = await postSwitchSession({
    path: '/switch-sessions/restore',
    body: {
      session_id: '123e4567-e89b-12d3-a456-426614174000',
      session_secret: 'a'.repeat(64),
    },
    expired: true,
  });

  assert.equal(result.status, 401);
  assert.equal(result.body.error_code, 'invalid_switch_session');
  assert.equal(result.body.reason, 'session_expired');
  assert.equal(result.calls.refresh, undefined);
});

test('a failed session refresh is reported as retryable', async () => {
  const result = await postSwitchSession({
    path: '/switch-sessions/restore',
    body: {
      session_id: '123e4567-e89b-12d3-a456-426614174000',
      session_secret: 'a'.repeat(64),
    },
    refreshFails: true,
  });

  assert.equal(result.status, 401);
  assert.equal(result.body.error_code, 'invalid_switch_session');
  assert.equal(result.body.reason, 'refresh_failed');
});

test('session refresh waits for the Firebase value before starting its transaction', async () => {
  const sessionSecret = 'a'.repeat(64);
  const secretHash = require('crypto').createHash('sha256')
    .update(sessionSecret)
    .digest('hex');
  const now = Date.now();
  let storedSession = {
    uid: 'user-1',
    profile_id: 'profile-1',
    secret_hash: secretHash,
    expires_at_ms: now + 60_000,
    absolute_expires_at_ms: now + 120_000,
  };
  let listener;
  const reference = {
    on: (_event, callback) => {
      listener = callback;
      setImmediate(() => {
        callback({ val: () => null });
        setImmediate(() => callback({ val: () => storedSession }));
      });
    },
    off: (_event, callback) => {
      if (listener === callback) listener = null;
    },
    transaction: async (update) => {
      assert.ok(listener);
      const updated = update(storedSession);
      if (updated === undefined) {
        return { committed: false, snapshot: { val: () => storedSession } };
      }
      storedSession = updated;
      return { committed: true, snapshot: { val: () => storedSession } };
    },
  };
  const dependencies = require(mediaModulePath).createFirebaseDependencies({
    database: () => ({
      ref: (path) => {
        assert.equal(path, 'auth_switch_sessions/session-1');
        return reference;
      },
    }),
  });

  const refreshed = await dependencies.refreshSwitchSession({
    sessionId: 'session-1',
    secretHash,
    now,
  });

  assert.equal(refreshed.secret_hash, secretHash);
  assert.ok(refreshed.expires_at_ms > now + 60_000);
  assert.equal(listener, null);
});

test('media profile resolution uses auth index instead of scanning profiles', async () => {
  const reads = [];
  const values = {
    'auth_index/user-1': { profile_id: 'profile-1' },
    'profiles/profile-1': {
      id: 'profile-1',
      role: 'customer',
      auth_uid: 'user-1',
    },
  };
  const dependencies = require(mediaModulePath).createFirebaseDependencies({
    database: () => ({
      ref: (path) => ({
        once: async () => {
          reads.push(path);
          return { val: () => values[path] ?? null };
        },
      }),
    }),
  });

  const result = await dependencies.resolveProfileByUid('user-1');

  assert.equal(result.profileId, 'profile-1');
  assert.deepEqual(reads, [
    'auth_index/user-1',
    'profiles/profile-1',
  ]);
});

test('removing a saved account revokes its matching server session', async () => {
  const result = await postSwitchSession({
    path: '/switch-sessions/revoke',
    body: {
      session_id: '123e4567-e89b-12d3-a456-426614174000',
      session_secret: 'a'.repeat(64),
    },
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.success, true);
  assert.deepEqual(result.calls.revoke, {
    sessionId: result.sessionId,
    secretHash: result.hashSecret(result.sessionSecret),
  });
});

test('media upload rejects requests without a Firebase ID token', async () => {
  const bytes = Buffer.alloc(32);
  Buffer.from('ftyp').copy(bytes, 4);

  const result = await postMedia({ bytes, idToken: null });

  assert.equal(result.status, 401);
  assert.equal(result.body.error_code, 'authentication_required');
  assert.equal(result.githubRequest, undefined);
});

test('production media uploads cannot bypass Firebase authentication', async () => {
  const bytes = Buffer.alloc(32);
  Buffer.from('ftyp').copy(bytes, 4);

  const result = await postMedia({
    bytes,
    idToken: null,
    nodeEnv: 'production',
    allowLocalUploads: true,
  });

  assert.equal(result.status, 401);
  assert.equal(result.body.error_code, 'authentication_required');
  assert.equal(result.githubRequest, undefined);
});

test('media upload does not accept the former shared upload token', async () => {
  const bytes = Buffer.alloc(32);
  Buffer.from('ftyp').copy(bytes, 4);

  const result = await postMedia({
    bytes,
    idToken: null,
    legacyUploadToken: 'former-shared-token',
  });

  assert.equal(result.status, 401);
  assert.equal(result.githubRequest, undefined);
});

test('media upload stores validated MP4 videos with an MP4 URL', async () => {
  const bytes = Buffer.alloc(32);
  Buffer.from('ftyp').copy(bytes, 4);

  const result = await postMedia({ bytes });

  assert.equal(result.status, 201);
  assert.match(result.githubRequest.url, /assets\/products\/.+\.mp4$/);
  assert.match(result.body.url, /raw\.githubusercontent\.com.+\.mp4$/);
  assert.equal(
    Buffer.from(result.githubRequest.body.content, 'base64')
      .toString('ascii', 4, 8),
    'ftyp',
  );
});

test('media upload rejects videos larger than 12 MiB', async () => {
  const bytes = Buffer.alloc(maxVideoBytes + 1);
  Buffer.from('ftyp').copy(bytes, 4);

  const result = await postMedia({ bytes });

  assert.equal(result.status, 413);
  assert.equal(result.githubRequest, undefined);
});

test('media upload stores product images in the products directory', async () => {
  const result = await postMedia({
    bytes: Buffer.from('product image'),
    contentType: 'image/jpeg',
    fileName: 'product.jpg',
  });

  assert.equal(result.status, 201);
  assert.match(result.githubRequest.url, /assets\/products\/.+\.jpg$/);
  assert.match(result.body.url, /raw\.githubusercontent\.com.+\.jpg$/);
});

test('media upload stores payment proof images in private storage', async () => {
  const result = await postMedia({
    bytes: Buffer.from('payment proof'),
    contentType: 'image/jpeg',
    mediaType: 'receipts',
    fileName: 'receipt.jpg',
  });

  assert.equal(result.status, 201);
  assert.equal(result.githubRequest, undefined);
  assert.match(result.body.url, /^gs:\/\/test-private-media\/private\/receipts\/user-1\/.+\.jpg$/);
});

test('driver license uploads use a private path identifying the owner account', async () => {
  const result = await postMedia({
    bytes: Buffer.from('driver license'),
    contentType: 'image/webp',
    mediaType: 'driver-licenses',
    fileName: 'driver-license.webp',
    firebaseUser: {
      uid: 'driver-auth-uid',
      profile_id: 'driver-profile-123',
      otp_verified: true,
    },
  });

  assert.equal(result.status, 201);
  assert.equal(result.githubRequest, undefined);
  assert.match(
    result.body.url,
    /^gs:\/\/test-private-media\/private\/driver-licenses\/driver-profile-123\/driver-auth-uid\/license\.webp$/,
  );
  assert.match(
    result.storageFilePaths[0],
    /^private\/driver-licenses\/driver-profile-123\/driver-auth-uid\/license\.webp$/,
  );
  assert.equal(result.storageFileMetadata[0].cacheControl, 'private, no-store');
  assert.equal(
    result.storageFileMetadata[0].metadata.owner_profile_id,
    'driver-profile-123',
  );
});

test('driver license upload requires a verified driver profile or signup OTP', async () => {
  const result = await postMedia({
    bytes: Buffer.from('driver license'),
    contentType: 'image/webp',
    mediaType: 'driver-licenses',
    fileName: 'driver-license.webp',
    firebaseUser: {
      uid: 'customer-auth-uid',
      profile_id: 'customer-profile',
      otp_verified: false,
    },
  });

  assert.equal(result.status, 403);
  assert.equal(result.storageFilePaths.length, 0);
});

test('driver license signed URLs are limited to the owner and administrators', async () => {
  const objectKey =
    'gs://test-private-media/private/driver-licenses/driver-profile/driver-uid/license.webp';
  const previousStorageBucket = process.env.FIREBASE_STORAGE_BUCKET;
  process.env.FIREBASE_STORAGE_BUCKET = 'test-private-media';

  async function getSignedUrl(firebaseUser) {
    let signed = false;
    delete require.cache[mediaModulePath];
    const app = express();
    app.use('/media', require(mediaModulePath).createMediaRouter({
      verifyIdToken: async () => firebaseUser,
      database: () => ({
        ref: (path) => ({
          once: async () => ({
            val: () => path === `auth_index/${firebaseUser.uid}`
              ? { profile_id: firebaseUser.profile_id }
              : { role: firebaseUser.role || 'driver' },
          }),
        }),
      }),
      storage: () => ({
        app: { options: { projectId: 'test-project' } },
        bucket: () => ({
          file: () => ({
            getSignedUrl: async () => {
              signed = true;
              return ['https://signed.example.test/license'];
            },
          }),
        }),
      }),
    }));
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const response = await fetch(
        `http://127.0.0.1:${server.address().port}/media/signed-url?object=${
          encodeURIComponent(objectKey)
        }`,
        { headers: { Authorization: `Bearer ${validIdToken}` } },
      );
      const body = await response.json();
      return {
        status: response.status,
        signed,
        expiresIn: body.expires_in,
      };
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  try {
    const owner = await getSignedUrl({
      uid: 'driver-uid',
      profile_id: 'driver-profile',
      role: 'driver',
    });
    const unrelatedUser = await getSignedUrl({
      uid: 'other-uid',
      profile_id: 'other-profile',
      role: 'customer',
    });
    const admin = await getSignedUrl({
      uid: 'admin-uid',
      profile_id: 'admin-profile',
      role: 'admin',
    });

    assert.deepEqual(owner, { status: 200, signed: true, expiresIn: 300 });
    assert.deepEqual(unrelatedUser, {
      status: 403,
      signed: false,
      expiresIn: undefined,
    });
    assert.deepEqual(admin, { status: 200, signed: true, expiresIn: 300 });
  } finally {
    if (previousStorageBucket === undefined) {
      delete process.env.FIREBASE_STORAGE_BUCKET;
    } else {
      process.env.FIREBASE_STORAGE_BUCKET = previousStorageBucket;
    }
  }
});

test('media upload derives the Firebase bucket from GCLOUD_PROJECT', async () => {
  const result = await postMedia({
    bytes: Buffer.from('payment proof'),
    contentType: 'image/webp',
    mediaType: 'receipts',
    fileName: 'receipt.webp',
    firebaseStorageBucket: '',
    gcloudProject: 'she-m-8d0f5',
  });

  assert.equal(result.status, 201);
  assert.deepEqual(result.storageBucketNames, [
    'she-m-8d0f5.firebasestorage.app',
  ]);
  assert.match(
    result.body.url,
    /^gs:\/\/she-m-8d0f5\.firebasestorage\.app\/private\/receipts\/user-1\/.+\.webp$/,
  );
});

test('media upload stores promotion images in the promotions directory', async () => {
  const result = await postMedia({
    bytes: Buffer.from('promotion image'),
    contentType: 'image/png',
    mediaType: 'promotions',
    fileName: 'promotion.png',
  });

  assert.equal(result.status, 201);
  assert.match(result.githubRequest.url, /assets\/promotions\/.+\.png$/);
  assert.match(result.body.url, /raw\.githubusercontent\.com.+\.png$/);
});

test('media upload stores public storefront images in their own directory', async () => {
  const result = await postMedia({
    bytes: Buffer.from('shop banner'),
    contentType: 'image/webp',
    mediaType: 'storefronts',
    fileName: 'shop.webp',
  });

  assert.equal(result.status, 201);
  assert.match(result.githubRequest.url, /assets\/storefronts\/.+\.webp$/);
  assert.match(result.body.url, /raw\.githubusercontent\.com.+\.webp$/);
});

test('media upload rejects videos for promotion images', async () => {
  const bytes = Buffer.alloc(32);
  Buffer.from('ftyp').copy(bytes, 4);

  const result = await postMedia({ bytes, mediaType: 'promotions' });

  assert.equal(result.status, 400);
  assert.equal(result.githubRequest, undefined);
});

test('media upload stores wallet logos in private storage', async () => {
  const result = await postMedia({
    bytes: Buffer.from('wallet logo'),
    contentType: 'image/jpeg',
    mediaType: 'wallets',
    fileName: 'wallet-logo.jpg',
  });

  assert.equal(result.status, 201);
  assert.equal(result.githubRequest, undefined);
  assert.match(result.body.url, /^gs:\/\/test-private-media\/private\/wallets\/user-1\/.+\.jpg$/);
});

test('profile image replacement deletes the previous private image', async () => {
  const result = await replaceProfileImageRequest({
    oldImageUrl:
      'gs://test-media-bucket/private/profiles/user-1/old.webp',
    newImageUrl:
      'gs://test-media-bucket/private/profiles/user-1/new.webp',
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.profile_image_updated, true);
  assert.equal(result.body.old_image_deleted, true);
  assert.equal(
    result.profile.profile_image,
    'gs://test-media-bucket/private/profiles/user-1/new.webp',
  );
  assert.deepEqual(result.deletedStorageFiles, [{
    bucketName: 'test-media-bucket',
    path: 'private/profiles/user-1/old.webp',
    options: { ignoreNotFound: true },
  }]);
});

test('profile image replacement accepts a digest for a legacy Base64 image', async () => {
  const oldImage = `data:image/jpeg;base64,${'A'.repeat(5000)}`;
  const result = await replaceProfileImageRequest({
    oldImageUrl: null,
    oldImageSha256: crypto.createHash('sha256').update(oldImage).digest('hex'),
    currentImageUrl: oldImage,
    newImageUrl:
      'gs://test-media-bucket/private/profiles/user-1/new.webp',
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.profile_image_updated, true);
  assert.equal(result.body.old_image_deleted, true);
  assert.equal(
    result.profile.profile_image,
    'gs://test-media-bucket/private/profiles/user-1/new.webp',
  );
  assert.deepEqual(result.deletedStorageFiles, []);
});

test('profile image replacement supports existing clients with large Base64 images', async () => {
  const oldImage = `data:image/jpeg;base64,${'A'.repeat(160000)}`;
  const result = await replaceProfileImageRequest({
    oldImageUrl: oldImage,
    newImageUrl:
      'gs://test-media-bucket/private/profiles/user-1/new.webp',
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.profile_image_updated, true);
  assert.equal(result.body.old_image_deleted, true);
  assert.equal(
    result.profile.profile_image,
    'gs://test-media-bucket/private/profiles/user-1/new.webp',
  );
  assert.deepEqual(result.deletedStorageFiles, []);
});

test('profile image replacement rejects a stale legacy-image digest', async () => {
  const oldImage = `data:image/jpeg;base64,${'A'.repeat(5000)}`;
  const result = await replaceProfileImageRequest({
    oldImageUrl: null,
    oldImageSha256: crypto.createHash('sha256').update('stale image').digest('hex'),
    currentImageUrl: oldImage,
    newImageUrl:
      'gs://test-media-bucket/private/profiles/user-1/new.webp',
  });

  assert.equal(result.status, 409);
  assert.equal(result.body.error_code, 'profile_image_changed');
  assert.equal(result.profile.profile_image, oldImage);
  assert.deepEqual(result.deletedStorageFiles, []);
});

test('profile image replacement removes an owned storefront image from GitHub', async () => {
  const result = await replaceProfileImageRequest({
    oldImageUrl:
      'https://raw.githubusercontent.com/owner/repository/main/assets/storefronts/old.webp',
    newImageUrl:
      'https://raw.githubusercontent.com/owner/repository/main/assets/storefronts/new.webp',
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.old_image_deleted, true);
  assert.equal(result.githubRequests.length, 2);
  assert.match(result.githubRequests[0].url, /contents\/assets\/storefronts\/old\.webp\?ref=main$/);
  assert.equal(result.githubRequests[1].options.method, 'DELETE');
  assert.equal(
    JSON.parse(result.githubRequests[1].options.body).sha,
    'old-file-sha',
  );
});

test('profile image replacement rejects an image owned by another user', async () => {
  const result = await replaceProfileImageRequest({
    oldImageUrl:
      'gs://test-media-bucket/private/profiles/user-1/old.webp',
    newImageUrl:
      'gs://test-media-bucket/private/profiles/other-user/new.webp',
  });

  assert.equal(result.status, 400);
  assert.equal(
    result.profile.profile_image,
    'gs://test-media-bucket/private/profiles/user-1/old.webp',
  );
  assert.equal(result.deletedStorageFiles.length, 0);
});