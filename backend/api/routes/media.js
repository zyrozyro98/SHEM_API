const express = require('express');
const crypto = require('crypto');
const multer = require('multer');
const fetch = require('node-fetch');
const { v4: uuidv4 } = require('uuid');
const {
  getFirebaseAuth,
  getFirebaseDatabase,
  getFirebaseStorage,
} = require('../services/firebase_admin');
const {
  normalizeYemenPhoneKey,
  passwordMatches,
} = require('../services/auth_utils');

const maxImageBytes = 2 * 1024 * 1024;
const maxVideoBytes = 12 * 1024 * 1024;
const maxLegacyProfileImageLength = 4 * 1024 * 1024;
const mediaDirectories = {
  products: process.env.GITHUB_PRODUCTS_DIRECTORY?.trim() || 'assets/products',
  promotions:
    process.env.GITHUB_PROMOTIONS_DIRECTORY?.trim() || 'assets/promotions',
  storefronts:
    process.env.GITHUB_STOREFRONTS_DIRECTORY?.trim() || 'assets/storefronts',
  receipts: process.env.GITHUB_RECEIPTS_DIRECTORY?.trim() || 'assets/receipts',
  profiles: process.env.GITHUB_PROFILES_DIRECTORY?.trim() || 'assets/profiles',
  wallets: process.env.GITHUB_WALLETS_DIRECTORY?.trim() || 'assets/wallets',
};
const privateMediaTypes = new Set([
  'profiles',
  'receipts',
  'wallets',
  'driver-licenses',
]);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxVideoBytes },
  fileFilter: (_req, file, callback) => {
    callback(
      null,
      /^image\/(jpeg|png|webp|avif)$/i.test(file.mimetype) ||
        file.mimetype === 'video/mp4',
    );
  },
});

const switchSessionIdleLifetimeMs = 30 * 24 * 60 * 60 * 1000;
const switchSessionAbsoluteLifetimeMs = 180 * 24 * 60 * 60 * 1000;

function getStorageBucketName(storage) {
  const configuredBucket = process.env.FIREBASE_STORAGE_BUCKET?.trim();
  if (configuredBucket) return configuredBucket;

  const projectId =
    process.env.GCLOUD_PROJECT?.trim() || storage.app.options.projectId?.trim();
  if (projectId) return `${projectId}.firebasestorage.app`;

  const appBucket = storage.app.options.storageBucket?.trim();
  if (appBucket && appBucket !== 'undefined.firebasestorage.app') {
    return appBucket;
  }

  throw new Error('Firebase Storage bucket is not configured');
}

function profileImageAsset(imageUrl, uid) {
  if (typeof imageUrl !== 'string' || !imageUrl.trim()) return null;
  const value = imageUrl.trim();
  const storageMatch = /^gs:\/\/([^/]+)\/(.+)$/.exec(value);
  if (storageMatch) {
    const ownerPrefix = `private/profiles/${uid}/`;
    const objectPath = storageMatch[2];
    if (
      objectPath.startsWith(ownerPrefix) &&
      /^[A-Za-z0-9_.-]+$/.test(objectPath.slice(ownerPrefix.length))
    ) {
      return {
        type: 'firebase',
        bucketName: storageMatch[1],
        objectPath,
      };
    }
    return null;
  }

  const repository = process.env.GITHUB_REPOSITORY?.trim() || '';
  const [owner, repositoryName] = repository.split('/');
  if (!owner || !repositoryName || repository.split('/').length !== 2) {
    return null;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' ||
        url.hostname !== 'raw.githubusercontent.com') {
      return null;
    }
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length < 4) return null;
    const urlOwner = decodeURIComponent(segments.shift());
    const urlRepository = decodeURIComponent(segments.shift());
    const branch = decodeURIComponent(segments.shift());
    const pathSegments = segments.map((segment) => decodeURIComponent(segment));
    const directory = mediaDirectories.storefronts
      .replace(/^\/+|\/+$/g, '')
      .split('/');
    if (
      urlOwner !== owner ||
      urlRepository !== repositoryName ||
      !branch ||
      pathSegments.length !== directory.length + 1 ||
      !directory.every((segment, index) =>
        pathSegments[index] === segment) ||
      !/^[A-Za-z0-9_.-]+$/.test(pathSegments[pathSegments.length - 1])
    ) {
      return null;
    }
    return {
      type: 'github',
      owner,
      repository: repositoryName,
      branch,
      path: pathSegments.join('/'),
    };
  } catch (_) {
    return null;
  }
}

async function deleteGitHubProfileImage(asset) {
  const token = process.env.GITHUB_TOKEN?.trim();
  if (!token) throw new Error('GitHub media deletion is not configured');
  const encodedPath = asset.path.split('/').map(encodeURIComponent).join('/');
  const apiUrl =
    `https://api.github.com/repos/${asset.owner}/${asset.repository}` +
    `/contents/${encodedPath}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const lookup = await fetch(
    `${apiUrl}?ref=${encodeURIComponent(asset.branch)}`,
    { headers },
  );
  if (lookup.status === 404) return;
  if (!lookup.ok) {
    throw new Error(`GitHub media lookup failed with HTTP ${lookup.status}`);
  }
  const file = await lookup.json();
  if (!file?.sha) throw new Error('GitHub media SHA is missing');

  const response = await fetch(apiUrl, {
    method: 'DELETE',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: `Delete replaced profile image ${asset.path}`,
      sha: file.sha,
      branch: asset.branch,
    }),
  });
  if (!response.ok) {
    throw new Error(`GitHub media deletion failed with HTTP ${response.status}`);
  }
}

function hashSwitchSecret(secret) {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

function hashesMatch(first, second) {
  if (!/^[a-f0-9]{64}$/i.test(first) || !/^[a-f0-9]{64}$/i.test(second)) {
    return false;
  }
  return crypto.timingSafeEqual(
    Buffer.from(first, 'hex'),
    Buffer.from(second, 'hex'),
  );
}

function publicProfile(profile) {
  const safeProfile = { ...profile };
  delete safeProfile.password_hash;
  delete safeProfile.passwordHash;
  delete safeProfile.auth_uid;
  delete safeProfile.authUid;
  return safeProfile;
}

function createFirebaseDependencies({
  auth = getFirebaseAuth,
  database = getFirebaseDatabase,
  storage = getFirebaseStorage,
} = {}) {
  return {
    storage,
    database,
    readProfile: async (phoneKey) => {
      const snapshot = await database()
        .ref(`profiles/${phoneKey}`).once('value');
      return snapshot.val();
    },
    resolveProfileByUid: async (uid) => {
      const normalizedUid = String(uid ?? '').trim();
      if (!normalizedUid) return null;
      const db = database();
      const authIndex = (await db.ref(`auth_index/${normalizedUid}`)
        .once('value')).val() ?? {};
      const indexedProfileId = String(
        authIndex.profile_id ??
          normalizeYemenPhoneKey(authIndex.phone) ??
          normalizedUid,
      ).trim();
      const indexedProfile = (await db.ref(`profiles/${indexedProfileId}`)
        .once('value')).val();
      const indexedUid = String(
        indexedProfile?.auth_uid ?? indexedProfile?.authUid ?? '',
      ).trim();
      if (
        indexedProfile &&
        (!indexedUid || indexedUid === normalizedUid)
      ) {
        return { profileId: indexedProfileId, profile: indexedProfile };
      }

      for (const field of ['auth_uid', 'authUid']) {
        const snapshot = await db.ref('profiles').orderByChild(field)
          .equalTo(normalizedUid).once('value');
        const profiles = snapshot.val();
        if (!profiles || typeof profiles !== 'object') continue;
        for (const [profileId, profile] of Object.entries(profiles)) {
          const linkedUid = String(
            profile?.auth_uid ?? profile?.authUid ?? '',
          ).trim();
          if (linkedUid !== normalizedUid) continue;
          try {
            await db.ref(`auth_index/${normalizedUid}`)
              .update({ profile_id: profileId });
          } catch (error) {
            console.error(
              'Auth profile index repair failed:',
              error.code ?? error.message,
            );
          }
          return { profileId, profile };
        }
      }
      return null;
    },
    resolveProfile: async (uid, claims) => {
      const db = database();
      const authIndexSnapshot = await db.ref(`auth_index/${uid}`)
        .once('value');
      const authIndex = authIndexSnapshot.val() ?? {};
      const profileId = String(
        claims.profile_id ||
        authIndex.profile_id ||
        normalizeYemenPhoneKey(authIndex.phone) ||
        uid,
      ).trim();
      return {
        profileId,
        profile: await (async () => {
          const snapshot = await db.ref(`profiles/${profileId}`)
            .once('value');
          return snapshot.val();
        })(),
      };
    },
    createCustomToken: (uid, claims) =>
      auth().createCustomToken(uid, claims),
    verifyIdToken: (token) => auth().verifyIdToken(token),
    linkAuthUid: async (phoneKey, uid, profile) => {
      const updates = {
        [`auth_index/${uid}`]: {
          phone: profile.phone ?? `+${phoneKey}`,
          email: profile.email ?? null,
          profile_id: phoneKey,
          role: String(profile.role ?? 'customer').trim().toLowerCase(),
        },
        [`profiles/${phoneKey}/id`]: phoneKey,
      };
      if (!profile.auth_uid && !profile.authUid) {
        updates[`profiles/${phoneKey}/auth_uid`] = uid;
      }
      await database().ref().update(updates);
    },
    createSwitchSession: async ({ uid, profileId, role }) => {
      const db = database();
      const sessionId = uuidv4();
      const sessionSecret = crypto.randomBytes(32).toString('hex');
      const now = Date.now();
      const expiresAt = now + switchSessionIdleLifetimeMs;
      const absoluteExpiresAt = now + switchSessionAbsoluteLifetimeMs;
      await db.ref(`auth_switch_sessions/${sessionId}`).set({
        uid,
        profile_id: profileId,
        role,
        secret_hash: hashSwitchSecret(sessionSecret),
        created_at: new Date(now).toISOString(),
        last_used_at: new Date(now).toISOString(),
        expires_at_ms: expiresAt,
        absolute_expires_at_ms: absoluteExpiresAt,
      });
      return {
        sessionId,
        sessionSecret,
        expiresAt: new Date(expiresAt).toISOString(),
      };
    },
    readSwitchSession: async (sessionId) => {
      const snapshot = await database()
        .ref(`auth_switch_sessions/${sessionId}`).once('value');
      return snapshot.val();
    },
    refreshSwitchSession: async ({ sessionId, secretHash, now }) => {
      const reference = database()
        .ref(`auth_switch_sessions/${sessionId}`);
      let listener;
      let readTimeout;
      try {
        const currentSession = await new Promise((resolve, reject) => {
          listener = (snapshot) => {
            const current = snapshot.val();
            if (current &&
                hashesMatch(current.secret_hash ?? '', secretHash) &&
                Number(current.expires_at_ms) > now &&
                Number(current.absolute_expires_at_ms) > now) {
              resolve(current);
            }
          };
          reference.on('value', listener, reject);
          readTimeout = setTimeout(() => resolve(null), 10000);
        });
        if (!currentSession) return null;

        const result = await reference.transaction((current) => {
          if (!current ||
              !hashesMatch(current.secret_hash ?? '', secretHash) ||
              Number(current.expires_at_ms) <= now ||
              Number(current.absolute_expires_at_ms) <= now) {
            return;
          }
          return {
            ...current,
            last_used_at: new Date(now).toISOString(),
            expires_at_ms: Math.min(
              now + switchSessionIdleLifetimeMs,
              Number(current.absolute_expires_at_ms),
            ),
          };
        }, undefined, false);
        return result.committed ? result.snapshot.val() : null;
      } finally {
        clearTimeout(readTimeout);
        if (listener) reference.off('value', listener);
      }
    },
    revokeSwitchSession: async ({ sessionId, secretHash }) => {
      const reference = database()
        .ref(`auth_switch_sessions/${sessionId}`);
      const result = await reference.transaction((current) => {
        if (!current ||
            !hashesMatch(current.secret_hash ?? '', secretHash)) {
          return;
        }
        return null;
      }, undefined, false);
      return result.committed && result.snapshot.val() == null;
    },
  };
}

function createMediaRouter(dependencies = createFirebaseDependencies()) {
  const router = express.Router();
  const failedSessions = new Map();
  const {
    readProfile,
    resolveProfileByUid,
    createCustomToken,
    verifyIdToken,
    resolveProfile,
    storage: storageProvider = getFirebaseStorage,
    database: databaseProvider = getFirebaseDatabase,
    linkAuthUid = async () => {},
    createSwitchSession,
    readSwitchSession,
    refreshSwitchSession,
    revokeSwitchSession,
  } = dependencies;

  router.post('/session', async (req, res) => {
    const phoneKey = normalizeYemenPhoneKey(req.body?.phone);
    const password = String(req.body?.password ?? '');
    if (!phoneKey || !password.trim()) {
      return res.status(400).json({ error_code: 'invalid_request' });
    }

    const attemptKey = `${req.ip}:${phoneKey}`;
    const now = Date.now();
    const previousAttempts = failedSessions.get(attemptKey);
    if (previousAttempts && now - previousAttempts.startedAt < 15 * 60 * 1000 &&
        previousAttempts.count >= 5) {
      return res.status(429).json({ error_code: 'too_many_attempts' });
    }

    try {
      const profile = await readProfile(phoneKey);
      if (!profile || !passwordMatches(
        profile.password_hash ?? profile.passwordHash,
        password,
      )) {
        const attempts = previousAttempts &&
            now - previousAttempts.startedAt < 15 * 60 * 1000
          ? previousAttempts
          : { startedAt: now, count: 0 };
        failedSessions.set(attemptKey, {
          startedAt: attempts.startedAt,
          count: attempts.count + 1,
        });
        return res.status(401).json({ error_code: 'invalid_credentials' });
      }

      const uid = String(
        profile.auth_uid || profile.authUid || phoneKey,
      ).trim();
      if (!uid || uid.length > 128) {
        return res.status(401).json({ error_code: 'invalid_credentials' });
      }

      failedSessions.delete(attemptKey);
      const customToken = await createCustomToken(uid, {
        profile_id: phoneKey,
        role: String(profile.role ?? 'customer').trim().toLowerCase(),
        otp_verified: false,
      });
      await linkAuthUid(phoneKey, uid, profile);
      return res.json({ success: true, custom_token: customToken });
    } catch (error) {
      console.error('Media session creation failed:', error.code ?? 'unknown');
      const status = error.code === 'FIREBASE_ADMIN_NOT_CONFIGURED' ? 503 : 500;
      return res.status(status).json({
        error_code: status === 503
          ? 'media_auth_not_configured'
          : 'media_session_failed',
      });
    }
  });

  router.post('/switch-sessions', async (req, res) => {
    const authorization = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (!match) {
      return res.status(401).json({ error_code: 'authentication_required' });
    }

    try {
      const user = await verifyIdToken(match[1]);
      const { profileId, profile } = await resolveProfile(user.uid, user);
      if (!profile || !profileId) {
        return res.status(404).json({ error_code: 'account_not_found' });
      }

      const linkedUid = String(profile.auth_uid || profile.authUid || '').trim();
      if (
        (linkedUid && linkedUid !== user.uid) ||
        (user.uid !== profileId && String(user.profile_id ?? '') !== profileId)
      ) {
        return res.status(403).json({ error_code: 'forbidden' });
      }
      if (typeof createSwitchSession !== 'function') {
        return res.status(503).json({ error_code: 'switch_sessions_unavailable' });
      }

      const role = String(profile.role ?? 'customer').trim().toLowerCase();
      const session = await createSwitchSession({
        uid: user.uid,
        profileId,
        role,
      });
      return res.status(201).json({
        success: true,
        session_id: session.sessionId,
        session_secret: session.sessionSecret,
        expires_at: session.expiresAt,
      });
    } catch (error) {
      console.error('Persistent account session creation failed:',
        error.code ?? 'unknown');
      const status = error.code === 'FIREBASE_ADMIN_NOT_CONFIGURED' ? 503 : 500;
      return res.status(status).json({
        error_code: status === 503
          ? 'media_auth_not_configured'
          : 'switch_session_creation_failed',
      });
    }
  });

  router.post('/switch-sessions/restore', async (req, res) => {
    const sessionId = String(req.body?.session_id ?? '').trim();
    const sessionSecret = String(req.body?.session_secret ?? '').trim();
    if (
      !/^[0-9a-f-]{36}$/i.test(sessionId) ||
      !/^[0-9a-f]{64}$/i.test(sessionSecret)
    ) {
      return res.status(400).json({ error_code: 'invalid_switch_session' });
    }
    if (
      typeof readSwitchSession !== 'function' ||
      typeof refreshSwitchSession !== 'function'
    ) {
      return res.status(503).json({ error_code: 'switch_sessions_unavailable' });
    }

    try {
      const session = await readSwitchSession(sessionId);
      const now = Date.now();
      if (!session) {
        return res.status(401).json({
          error_code: 'invalid_switch_session',
          reason: 'session_not_found',
        });
      }
      if (
        Number(session.expires_at_ms) <= now ||
        Number(session.absolute_expires_at_ms) <= now
      ) {
        return res.status(401).json({
          error_code: 'invalid_switch_session',
          reason: 'session_expired',
        });
      }
      if (!hashesMatch(
        String(session.secret_hash ?? ''),
        hashSwitchSecret(sessionSecret),
      )) {
        return res.status(401).json({
          error_code: 'invalid_switch_session',
          reason: 'secret_mismatch',
        });
      }

      const profileId = String(session.profile_id ?? '').trim();
      const uid = String(session.uid ?? '').trim();
      let resolvedProfile = typeof resolveProfileByUid === 'function'
        ? await resolveProfileByUid(uid)
        : null;
      let canonicalProfileId = String(resolvedProfile?.profileId ?? '').trim();
      let profile = resolvedProfile?.profile ??
        (profileId ? await readProfile(profileId) : null);
      if (!canonicalProfileId && profile) canonicalProfileId = profileId;
      if (!profile || !uid) {
        return res.status(401).json({ error_code: 'account_not_found' });
      }

      const linkedUid = String(profile.auth_uid || profile.authUid || '').trim();
      if (linkedUid && linkedUid !== uid && uid !== canonicalProfileId) {
        return res.status(401).json({
          error_code: 'invalid_switch_session',
          reason: 'account_identity_mismatch',
        });
      }

      const refreshed = await refreshSwitchSession({
        sessionId,
        secretHash: hashSwitchSecret(sessionSecret),
        now,
      });
      if (!refreshed) {
        return res.status(401).json({
          error_code: 'invalid_switch_session',
          reason: 'refresh_failed',
        });
      }

      const role = String(profile.role ?? 'customer').trim().toLowerCase();
      const customToken = await createCustomToken(uid, {
        profile_id: canonicalProfileId,
        role,
        otp_verified: false,
      });

      return res.json({
        success: true,
        custom_token: customToken,
        profile_id: canonicalProfileId,
        role,
        session_secret: sessionSecret,
        expires_at: new Date(Number(refreshed.expires_at_ms)).toISOString(),
        profile: { ...publicProfile(profile), id: canonicalProfileId },
      });
    } catch (error) {
      console.error('Persistent account session restore failed:',
        error.code ?? 'unknown');
      const status = error.code === 'FIREBASE_ADMIN_NOT_CONFIGURED' ? 503 : 500;
      return res.status(status).json({
        error_code: status === 503
          ? 'media_auth_not_configured'
          : 'switch_session_restore_failed',
      });
    }
  });

  router.post('/switch-sessions/revoke', async (req, res) => {
    const sessionId = String(req.body?.session_id ?? '').trim();
    const sessionSecret = String(req.body?.session_secret ?? '').trim();
    if (
      !/^[0-9a-f-]{36}$/i.test(sessionId) ||
      !/^[0-9a-f]{64}$/i.test(sessionSecret)
    ) {
      return res.status(400).json({ error_code: 'invalid_switch_session' });
    }
    if (typeof revokeSwitchSession !== 'function') {
      return res.status(503).json({ error_code: 'switch_sessions_unavailable' });
    }

    try {
      const revoked = await revokeSwitchSession({
        sessionId,
        secretHash: hashSwitchSecret(sessionSecret),
      });
      if (!revoked) {
        return res.status(401).json({ error_code: 'invalid_switch_session' });
      }
      return res.json({ success: true });
    } catch (error) {
      console.error('Persistent account session revocation failed:',
        error.code ?? 'unknown');
      const status = error.code === 'FIREBASE_ADMIN_NOT_CONFIGURED' ? 503 : 500;
      return res.status(status).json({
        error_code: status === 503
          ? 'media_auth_not_configured'
          : 'switch_session_revoke_failed',
      });
    }
  });

  async function requireFirebaseUser(req, res, next) {
    if (
      process.env.NODE_ENV !== 'production' &&
      process.env.MEDIA_ALLOW_LOCAL_UPLOADS === 'true'
    ) {
      return next();
    }

    const authorization = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (!match) {
      return res.status(401).json({ error_code: 'authentication_required' });
    }

    try {
      req.firebaseUser = await verifyIdToken(match[1]);
      return next();
    } catch (_) {
      return res.status(401).json({ error_code: 'invalid_authentication' });
    }
  }

  function parseUpload(req, res, next) {
    upload.single('file')(req, res, (error) => {
      if (error instanceof multer.MulterError) {
        const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        return res.status(status).json({ error: 'Invalid or oversized media file' });
      }
      if (error) {
        return res.status(400).json({ error: 'Invalid media file' });
      }
      next();
    });
  }

  router.get('/signed-url', requireFirebaseUser, async (req, res) => {
    const rawObjectKey = String(req.query.object || '').trim();
    let bucketName;
    let objectPath;
    try {
      const match = /^gs:\/\/([^/]+)\/(.+)$/.exec(rawObjectKey);
      if (!match) return res.status(400).json({ error_code: 'invalid_object_key' });
      bucketName = match[1];
      objectPath = match[2];
    } catch (_) {
      return res.status(400).json({ error_code: 'invalid_object_key' });
    }

    const storage = storageProvider();
    const configuredBucket = getStorageBucketName(storage);
    if (bucketName !== configuredBucket) {
      return res.status(403).json({ error_code: 'object_not_authorized' });
    }

    const uid = req.firebaseUser?.uid;
    const privateMatch =
      /^private\/(profiles|receipts|wallets)\/([^/]+)\//.exec(objectPath);
    const licenseMatch =
      /^private\/driver-licenses\/([^/]+)\/([^/]+)\//.exec(objectPath);
    if (!uid || (!privateMatch && !licenseMatch)) {
      return res.status(403).json({ error_code: 'object_not_authorized' });
    }

    const ownerUid = licenseMatch ? licenseMatch[2] : privateMatch[2];
    let isAdmin = false;
    try {
      const db = databaseProvider();
      const authIndexSnapshot = await db.ref(`auth_index/${uid}`).once('value');
      const authProfileId =
        authIndexSnapshot.val()?.profile_id || req.firebaseUser.profile_id || uid;
      const profileSnapshot = await db.ref(`profiles/${authProfileId}`).once('value');
      isAdmin =
        String(profileSnapshot.val()?.role || '').trim().toLowerCase() === 'admin';
    } catch (_) {
      isAdmin = false;
    }
    const ownerProfileId = licenseMatch?.[1];
    const requesterProfileId = String(
      req.firebaseUser.profile_id || uid,
    ).trim();
    if (!isAdmin &&
        (ownerUid !== uid ||
          (ownerProfileId && ownerProfileId !== requesterProfileId))) {
      return res.status(403).json({ error_code: 'object_not_authorized' });
    }

    try {
      const expiresIn = licenseMatch ? 5 * 60 : 15 * 60;
      const [signedUrl] = await storage
        .bucket(configuredBucket)
        .file(objectPath)
        .getSignedUrl({
          version: 'v4',
          action: 'read',
          expires: Date.now() + expiresIn * 1000,
          responseType: 'application/octet-stream',
        });
      return res.json({ url: signedUrl, expires_in: expiresIn });
    } catch (error) {
      console.error('Private media signed URL error', error);
      return res.status(502).json({ error_code: 'signed_url_failed' });
    }
  });

  router.post(
    '/profile-image/replace',
    requireFirebaseUser,
    async (req, res) => {
      const uid = String(req.firebaseUser?.uid ?? '').trim();
      const oldImageInput = req.body?.old_image_url;
      const oldImageHashInput = req.body?.old_image_sha256;
      const newImageInput = req.body?.new_image_url;
      if (
        oldImageInput != null && typeof oldImageInput !== 'string' ||
        oldImageHashInput != null && typeof oldImageHashInput !== 'string' ||
        newImageInput != null && typeof newImageInput !== 'string'
      ) {
        return res.status(400).json({ error_code: 'invalid_profile_image' });
      }
      const oldImage = oldImageInput?.trim() || null;
      const oldImageSha256 = oldImageHashInput?.trim().toLowerCase() || null;
      const newImage = newImageInput?.trim() || null;
      const oldImageTooLong = oldImage?.length > 4096 &&
        (!oldImage.toLowerCase().startsWith('data:image/') ||
          oldImage.length > maxLegacyProfileImageLength);
      if (
        !uid ||
        oldImageSha256 && !/^[a-f0-9]{64}$/.test(oldImageSha256) ||
        oldImageSha256 && oldImageInput != null ||
        oldImageTooLong ||
        newImage?.length > 4096
      ) {
        return res.status(400).json({ error_code: 'invalid_profile_image' });
      }
      const matchesOldImage = (value) => oldImageSha256
        ? crypto.createHash('sha256')
          .update(String(value ?? ''))
          .digest('hex') === oldImageSha256
        : String(value ?? '') === (oldImage ?? '');

      try {
        const db = databaseProvider();
        const authIndexSnapshot = await db.ref(`auth_index/${uid}`)
          .once('value');
        const profileId = String(
          authIndexSnapshot.val()?.profile_id ||
          req.firebaseUser.profile_id ||
          '',
        ).trim();
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(profileId)) {
          return res.status(404).json({ error_code: 'profile_not_found' });
        }

        const profileRef = db.ref(`profiles/${profileId}`);
        const profileSnapshot = await profileRef.once('value');
        const profile = profileSnapshot.val();
        const linkedUid = String(
          profile?.auth_uid ?? profile?.authUid ?? '',
        ).trim();
        if (!profile || linkedUid !== uid) {
          return res.status(403).json({ error_code: 'forbidden' });
        }
        if (!matchesOldImage(profile.profile_image)) {
          return res.status(409).json({
            error_code: 'profile_image_changed',
          });
        }

        if (newImage && !profileImageAsset(newImage, uid)) {
          return res.status(400).json({
            error_code: 'invalid_profile_image',
          });
        }
        if (!oldImageSha256 && oldImage === newImage) {
          return res.json({
            success: true,
            profile_image_updated: true,
            old_image_deleted: true,
          });
        }

        const updateResult = await profileRef.transaction((current) => {
          const currentUid = String(
            current?.auth_uid ?? current?.authUid ?? '',
          ).trim();
          if (!current || currentUid !== uid ||
              !matchesOldImage(current.profile_image)) {
            return;
          }
          return { ...current, profile_image: newImage };
        }, undefined, false);
        if (!updateResult.committed) {
          return res.status(409).json({
            error_code: 'profile_image_changed',
          });
        }

        let oldImageDeleted = Boolean(oldImageSha256) || !oldImage ||
          oldImage.startsWith('data:image/');
        const oldAsset = profileImageAsset(oldImage, uid);
        if (oldAsset) {
          try {
            if (oldAsset.type === 'firebase') {
              const storage = storageProvider();
              if (oldAsset.bucketName !== getStorageBucketName(storage)) {
                return res.json({
                  success: true,
                  profile_image_updated: true,
                  old_image_deleted: false,
                });
              }
              await storage.bucket(oldAsset.bucketName)
                .file(oldAsset.objectPath)
                .delete({ ignoreNotFound: true });
            } else {
              await deleteGitHubProfileImage(oldAsset);
            }
            oldImageDeleted = true;
          } catch (error) {
            console.error(
              'Old profile image deletion failed:',
              error.code ?? error.message,
            );
          }
        }

        return res.json({
          success: true,
          profile_image_updated: true,
          old_image_deleted: oldImageDeleted,
        });
      } catch (error) {
        console.error(
          'Profile image replacement failed:',
          error.code ?? error.message,
        );
        return res.status(500).json({
          error_code: 'profile_image_replace_failed',
        });
      }
    },
  );

  router.post('/upload', requireFirebaseUser, parseUpload, async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'A supported media file is required' });
    }

    const mediaType = (req.body.media_type || req.body.mediaType || 'products')
      .toString()
      .trim()
      .toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(mediaDirectories, mediaType) &&
        !privateMediaTypes.has(mediaType)) {
      return res.status(400).json({ error: 'Invalid media type' });
    }

    const isVideo = req.file.mimetype === 'video/mp4';
    if (isVideo && mediaType !== 'products') {
      return res.status(400).json({ error: 'Videos are only allowed for products' });
    }
    if (isVideo && req.file.buffer.toString('ascii', 4, 8) !== 'ftyp') {
      return res.status(400).json({ error: 'The uploaded file is not a valid MP4' });
    }
    if (!isVideo && req.file.size > maxImageBytes) {
      return res.status(413).json({ error: 'Image exceeds the 2 MiB limit' });
    }

    try {
      const extension = isVideo
        ? 'mp4'
        : req.file.mimetype.split('/')[1].replace('jpeg', 'jpg');

      if (['profiles', 'receipts', 'wallets', 'driver-licenses']
          .includes(mediaType)) {
        const storage = storageProvider();
        const bucketName = getStorageBucketName(storage);
        const bucket = storage.bucket(bucketName);
        const uid = req.firebaseUser?.uid;
        if (!uid) {
          return res.status(401).json({ error_code: 'invalid_authentication' });
        }
        let path;
        let ownerProfileId;
        if (mediaType === 'driver-licenses') {
          const database = databaseProvider();
          const authIndexSnapshot = await database
            .ref(`auth_index/${uid}`)
            .once('value');
          const authIndex = authIndexSnapshot.val() ?? {};
          ownerProfileId = String(
            authIndex.profile_id || req.firebaseUser.profile_id || '',
          ).trim();
          if (!/^[A-Za-z0-9_-]{1,128}$/.test(ownerProfileId)) {
            return res.status(403).json({
              error_code: 'driver_profile_not_linked',
            });
          }

          const profileSnapshot = await database
            .ref(`profiles/${ownerProfileId}`)
            .once('value');
          const profile = profileSnapshot.val();
          if (profile &&
              String(profile.role || '').trim().toLowerCase() !== 'driver') {
            return res.status(403).json({
              error_code: 'driver_profile_required',
            });
          }
          if (!profile && req.firebaseUser.otp_verified !== true) {
            return res.status(403).json({
              error_code: 'driver_profile_required',
            });
          }
          path = `private/driver-licenses/${ownerProfileId}/${uid}/license.${extension}`;
        } else {
          path = `private/${mediaType}/${uid}/${uuidv4()}.${extension}`;
        }
        await bucket.file(path).save(req.file.buffer, {
          resumable: false,
          metadata: {
            contentType: req.file.mimetype,
            ...(mediaType === 'driver-licenses'
              ? { cacheControl: 'private, no-store' }
              : {}),
            metadata: {
              owner_uid: uid,
              media_type: mediaType,
              ...(ownerProfileId
                ? { owner_profile_id: ownerProfileId }
                : {}),
            },
          },
        });
        const objectKey = `gs://${bucketName}/${path}`;
        return res.status(201).json({ url: objectKey, object_key: objectKey });
      }

      if (!process.env.GITHUB_TOKEN || !process.env.GITHUB_REPOSITORY) {
        return res.status(503).json({ error: 'GitHub image storage is not configured' });
      }
      const directory = mediaDirectories[mediaType]
        .replace(/^\/+|\/+$/g, '');
      const path = `${directory}/${uuidv4()}.${extension}`;
      const encodedPath = path.split('/').map(encodeURIComponent).join('/');
      const response = await fetch(
        `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/contents/${encodedPath}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            message: `Upload media ${path}`,
            content: req.file.buffer.toString('base64'),
            branch: process.env.GITHUB_BRANCH || 'main',
          }),
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
          },
        },
      );
      const payload = await response.json();
      const [owner, repository] = process.env.GITHUB_REPOSITORY.split('/');
      const url = `https://raw.githubusercontent.com/${owner}/${repository}/${
        encodeURIComponent(process.env.GITHUB_BRANCH || 'main')
      }/${encodedPath}`;
      if (!response.ok || !url) {
        console.error('GitHub upload error', response.status, payload);
        return res.status(502).json({
          error: 'GitHub media upload failed',
          provider_status: response.status,
          provider_message: payload?.message || 'Unknown GitHub error',
        });
      }

      return res.status(201).json({ url });
    } catch (error) {
      console.error('Media upload error', error);
      return res.status(502).json({ error: 'Media provider unavailable' });
    }
  });

  return router;
}

const router = createMediaRouter();
router.createMediaRouter = createMediaRouter;
router.createFirebaseDependencies = createFirebaseDependencies;
module.exports = router;
