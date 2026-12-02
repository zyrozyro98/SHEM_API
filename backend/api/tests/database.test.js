const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createDatabaseRouter } = require('../routes/database');

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function createDatabase(
  initial = {},
  {
    abortFirstTransaction = false,
    abortTransactionPath,
    authUidOnTransactionAbort,
  } = {},
) {
  const values = clone(initial);
  let shouldAbortFirstTransaction = abortFirstTransaction;
  const queries = [];
  const reads = [];
  const queryReads = [];
  const getAt = (path) => path
    ? path.split('/').reduce(
        (value, segment) => value?.[segment],
        values,
      )
    : values;
  const setAt = (path, next) => {
    const segments = path.split('/');
    let target = values;
    for (const segment of segments.slice(0, -1)) {
      target[segment] ??= {};
      target = target[segment];
    }
    if (next == null) {
      delete target[segments[segments.length - 1]];
    } else {
      target[segments[segments.length - 1]] = clone(next);
    }
  };
  return {
    values,
    queries,
    reads,
    queryReads,
    ref(path = '') {
      let childKey;
      let expectedValue;
      const reference = {
        once: async () => {
          reads.push(path);
          if (childKey) {
            queryReads.push({ path, field: childKey, value: expectedValue });
          }
          const value = getAt(path);
          const filtered = childKey && value && typeof value === 'object'
            ? Object.fromEntries(
                Object.entries(value).filter(([, entry]) =>
                  String(entry?.[childKey] ?? '') ===
                    String(expectedValue ?? ''),
                ),
              )
            : value;
          return { val: () => clone(filtered ?? null) };
        },
        orderByChild: (key) => {
          childKey = key;
          queries.push({ path, field: key });
          return reference;
        },
        equalTo: (value) => {
          expectedValue = value;
          return reference;
        },
        update: async (updates) => {
          for (const [updatePath, next] of Object.entries(updates)) {
            setAt(path ? `${path}/${updatePath}` : updatePath, next);
          }
        },
        transaction: async (update) => {
          const current = clone(getAt(path) ?? null);
          if (shouldAbortFirstTransaction &&
              (!abortTransactionPath || path === abortTransactionPath)) {
            shouldAbortFirstTransaction = false;
            if (authUidOnTransactionAbort && current) {
              setAt(path, {
                ...current,
                auth_uid: authUidOnTransactionAbort,
              });
            }
            return {
              committed: false,
              snapshot: { val: () => clone(current) },
            };
          }
          const next = update(current);
          if (next === undefined) {
            return {
              committed: false,
              snapshot: { val: () => clone(current) },
            };
          }
          setAt(path, next);
          return {
            committed: true,
            snapshot: { val: () => clone(next) },
          };
        },
      };
      return reference;
    },
  };
}

async function startDatabaseApp({
  initial = {},
  users = {},
  abortFirstTransaction = false,
  abortTransactionPath,
  authUidOnTransactionAbort,
  updateMerchantSearchReferences = async () => [],
  restoreMerchantSearchReferences = async () => {},
  runProductImageMigrationBatch = async () => ({}),
} = {}) {
  const store = createDatabase(initial, {
    abortFirstTransaction,
    abortTransactionPath,
    authUidOnTransactionAbort,
  });
  const app = express();
  app.use(express.json());
  app.use('/database', createDatabaseRouter({
    database: () => store,
    runProductImageMigrationBatch,
    updateMerchantSearchReferences,
    restoreMerchantSearchReferences,
    verifyIdToken: async (token) => {
      if (!users[token]) throw new Error('Invalid token');
      return users[token];
    },
  }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, store };
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function request(server, path, {
  method = 'GET',
  token,
  body,
} = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/database?path=${
      encodeURIComponent(path)
    }`,
    {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
  return { status: response.status, body: await response.json() };
}

async function merchantTransferRequest(server, {
  token = 'admin-token',
  sourceMerchantId = 'merchant-source',
  targetMerchantId = 'merchant-target',
} = {}) {
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/database/merchant-transfer`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        source_merchant_id: sourceMerchantId,
        target_merchant_id: targetMerchantId,
      }),
    },
  );
  return { status: response.status, body: await response.json() };
}

async function changePhoneRequest(server, {
  token = 'phone-change-token',
  phone = '+967772222222',
} = {}) {
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/database/phone-change`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ phone }),
    },
  );
  return { status: response.status, body: await response.json() };
}

async function productImageMaintenanceRequest(server, {
  token = 'admin-token',
  body = { dry_run: true },
} = {}) {
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}` +
      '/database/maintenance/product-images',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
  return { status: response.status, body: await response.json() };
}

async function createOrderRequest(server, {
  token,
  body,
} = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/database/orders`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    },
  );
  return { status: response.status, body: await response.json() };
}

test('phone migration preserves UID and moves customer data and references', async () => {
  const oldProfileId = '967771111111';
  const newProfileId = '967772222222';
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        [oldProfileId]: {
          id: oldProfileId,
          phone: '+967771111111',
          role: 'customer',
          auth_uid: 'customer-auth-uid',
        },
      },
      auth_index: {
        'customer-auth-uid': {
          profile_id: oldProfileId,
          phone: '+967771111111',
        },
      },
      phone_change_verifications: {
        'customer-auth-uid': {
          verification_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          uid: 'customer-auth-uid',
          profile_id: oldProfileId,
          phone: '+967772222222',
          phone_key: newProfileId,
          expires_at_ms: Date.now() + 60_000,
        },
      },
      customers: {
        [oldProfileId]: {
          orders: {
            order1: {
              customer_id: oldProfileId,
              customer_phone: '+967771111111',
            },
          },
        },
      },
      orders: {
        order1: { customer_id: oldProfileId },
      },
      notifications: {
        notice1: { profile_id: oldProfileId, recipient_role: 'customer' },
      },
      product_ratings: {
        product1: {
          [oldProfileId]: {
            customer_id: oldProfileId,
            rating: 5,
          },
        },
      },
      auth_switch_sessions: {
        session1: { uid: 'customer-auth-uid', profile_id: oldProfileId },
      },
    },
    users: {
      'phone-change-token': {
        uid: 'customer-auth-uid',
        profile_id: oldProfileId,
        role: 'customer',
      },
      'signup-token': {
        uid: 'new-customer-auth-uid',
        profile_id: oldProfileId,
        role: 'customer',
        otp_signup: true,
        otp_verified: true,
        otp_signup_expires_at_ms: Date.now() + 60_000,
      },
    },
  });

  try {
    const result = await changePhoneRequest(server);
    assert.equal(result.status, 200);
    assert.equal(result.body.profile.id, newProfileId);
    assert.equal(result.body.profile.auth_uid, 'customer-auth-uid');
    assert.equal(store.values.profiles[oldProfileId], undefined);
    assert.equal(store.values.profiles[newProfileId].phone, '+967772222222');
    assert.equal(
      store.values.auth_index['customer-auth-uid'].profile_id,
      newProfileId,
    );
    assert.equal(store.values.orders.order1.customer_id, newProfileId);
    assert.equal(
      store.values.customers[newProfileId].orders.order1.customer_phone,
      '+967772222222',
    );
    assert.equal(store.values.customers[oldProfileId], undefined);
    assert.equal(store.values.notifications.notice1.profile_id, newProfileId);
    assert.equal(
      store.values.product_ratings.product1[newProfileId].customer_id,
      newProfileId,
    );
    assert.equal(
      store.values.product_ratings.product1[oldProfileId],
      undefined,
    );
    assert.equal(
      store.values.auth_switch_sessions.session1.profile_id,
      newProfileId,
    );
    assert.equal(
      store.values.phone_change_verifications['customer-auth-uid'],
      undefined,
    );
    const oldPhoneSignup = await request(
      server,
      `profiles/${oldProfileId}`,
      {
        method: 'PUT',
        token: 'signup-token',
        body: {
          id: oldProfileId,
          phone: '+967771111111',
          role: 'customer',
          auth_uid: 'new-customer-auth-uid',
        },
      },
    );
    assert.equal(oldPhoneSignup.status, 200);
    assert.equal(
      store.values.profiles[oldProfileId].auth_uid,
      'new-customer-auth-uid',
    );
  } finally {
    await closeServer(server);
  }
});

test('admin merchant transfer moves operational and financial records safely', async () => {
  const sourceId = 'merchant-source';
  const targetId = 'merchant-target';
  let searchUpdate;
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'admin-profile': {
          id: 'admin-profile',
          role: 'admin',
          auth_uid: 'admin-uid',
        },
        [sourceId]: {
          id: sourceId,
          role: 'merchant',
          auth_uid: 'source-uid',
          shop_name: 'Source Store',
        },
        [targetId]: {
          id: targetId,
          role: 'merchant',
          auth_uid: 'target-uid',
          shop_name: 'Target Store',
        },
      },
      products: {
        product1: { id: 'product1', merchant_id: sourceId },
        product2: { id: 'product2', merchant_id: targetId },
      },
      promotions: {
        promotion1: { id: 'promotion1', merchant_id: sourceId },
      },
      orders: {
        order1: {
          id: 'order1',
          merchant_id: sourceId,
          items: [{ product_id: 'product1', merchant_id: sourceId }],
        },
      },
      customers: {
        customer1: {
          orders: {
            order1: {
              items: [{ product_id: 'product1', merchant_id: sourceId }],
            },
          },
        },
      },
      notifications: {
        sourceNotice: {
          profile_id: sourceId,
          recipient_role: 'merchant',
          order_id: 'order1',
        },
      },
      payments: {
        payment1: { order_id: 'order1', merchant_id: sourceId },
      },
      payment_proofs: {
        proof1: { order_id: 'order1', merchant_id: sourceId },
      },
      product_ratings: {
        product1: { merchant_id: sourceId, rating: 5 },
      },
      refund_requests: {
        refund1: { order_id: 'order1', merchant_id: sourceId },
      },
      support_requests: {
        support1: { merchant_id: sourceId },
      },
      merchant_withdrawal_requests: {
        withdrawal1: {
          id: 'withdrawal1',
          merchant_id: sourceId,
          status: 'pending',
        },
      },
      merchant_withdrawals: {
        [sourceId]: {
          withdrawal1: {
            id: 'withdrawal1',
            merchant_id: sourceId,
            status: 'pending',
          },
        },
        [targetId]: {
          existingWithdrawal: {
            id: 'existingWithdrawal',
            merchant_id: targetId,
            status: 'paid',
          },
        },
      },
    },
    users: {
      'admin-token': {
        uid: 'admin-uid',
        profile_id: 'admin-profile',
        role: 'admin',
      },
      'source-token': {
        uid: 'source-uid',
        profile_id: sourceId,
        role: 'merchant',
      },
      'target-token': {
        uid: 'target-uid',
        profile_id: targetId,
        role: 'merchant',
      },
    },
    updateMerchantSearchReferences: async (...args) => {
      searchUpdate = args;
      return ['product1'];
    },
  });

  try {
    const result = await merchantTransferRequest(server, {
      sourceMerchantId: sourceId,
      targetMerchantId: targetId,
    });

    assert.equal(result.status, 200);
    assert.equal(result.body.success, true);
    assert.deepEqual(searchUpdate, [sourceId, targetId]);
    assert.equal(store.values.profiles[sourceId].auth_uid, 'source-uid');
    assert.equal(store.values.profiles[targetId].auth_uid, 'target-uid');
    assert.equal(store.values.products.product1.merchant_id, targetId);
    assert.equal(store.values.products.product2.merchant_id, targetId);
    assert.equal(store.values.promotions.promotion1.merchant_id, targetId);
    assert.equal(store.values.orders.order1.merchant_id, targetId);
    assert.equal(
      store.values.customers.customer1.orders.order1.items[0].merchant_id,
      targetId,
    );
    assert.equal(store.values.notifications.sourceNotice.profile_id, targetId);
    assert.equal(store.values.payments.payment1.merchant_id, targetId);
    assert.equal(store.values.payment_proofs.proof1.merchant_id, targetId);
    assert.equal(store.values.refund_requests.refund1.merchant_id, targetId);
    assert.equal(store.values.support_requests.support1.merchant_id, targetId);
    assert.equal(
      store.values.merchant_withdrawal_requests.withdrawal1.merchant_id,
      targetId,
    );
    assert.equal(store.values.merchant_withdrawals[sourceId], undefined);
    assert.equal(
      store.values.merchant_withdrawals[targetId].withdrawal1.merchant_id,
      targetId,
    );
    assert.equal(
      store.values.merchant_withdrawals[targetId].existingWithdrawal.status,
      'paid',
    );

    const targetOrders = await request(server, 'orders', {
      token: 'target-token',
    });
    const sourceOrders = await request(server, 'orders', {
      token: 'source-token',
    });
    const targetProducts = await request(server, 'products', {
      token: 'target-token',
    });

    assert.equal(targetOrders.status, 200);
    assert.equal(targetOrders.body.order1.merchant_id, targetId);
    assert.deepEqual(sourceOrders.body, {});
    assert.equal(targetProducts.body.product1.merchant_id, targetId);
  } finally {
    await closeServer(server);
  }
});

test('merchant transfer is admin-only and does not overwrite withdrawal records', async () => {
  const sourceId = 'merchant-source';
  const targetId = 'merchant-target';
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'admin-profile': {
          id: 'admin-profile',
          role: 'admin',
          auth_uid: 'admin-uid',
        },
        [sourceId]: { id: sourceId, role: 'merchant', auth_uid: 'source-uid' },
        [targetId]: { id: targetId, role: 'merchant', auth_uid: 'target-uid' },
      },
      products: {
        product1: { id: 'product1', merchant_id: sourceId },
      },
      merchant_withdrawals: {
        [sourceId]: { request1: { id: 'request1', merchant_id: sourceId } },
        [targetId]: { request1: { id: 'request1', merchant_id: targetId } },
      },
    },
    users: {
      'admin-token': {
        uid: 'admin-uid',
        profile_id: 'admin-profile',
        role: 'admin',
      },
      'source-token': {
        uid: 'source-uid',
        profile_id: sourceId,
        role: 'merchant',
      },
    },
  });

  try {
    const denied = await merchantTransferRequest(server, {
      token: 'source-token',
      sourceMerchantId: sourceId,
      targetMerchantId: targetId,
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error_code, 'admin_required');

    const conflict = await merchantTransferRequest(server, {
      sourceMerchantId: sourceId,
      targetMerchantId: targetId,
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error_code, 'merchant_transfer_conflict');
    assert.equal(store.values.products.product1.merchant_id, sourceId);
    assert.equal(
      store.values.merchant_withdrawals[sourceId].request1.merchant_id,
      sourceId,
    );
  } finally {
    await closeServer(server);
  }
});

for (const role of ['merchant', 'driver']) {
  test(`verified signup may create a ${role} profile`, async () => {
    const phoneKey = '967771111111';
    const uid = `signup-${role}-uid`;
    const { server, store } = await startDatabaseApp({
      users: {
        'signup-token': {
          uid,
          profile_id: phoneKey,
          role: 'customer',
          otp_verified: true,
          otp_signup: true,
          otp_signup_expires_at_ms: Date.now() + 60_000,
        },
      },
    });

    try {
      const extra = role === 'merchant'
        ? {
            shop_category: 'fashion',
            shop_name: 'Test Shop',
            shop_location: 'Sanaa',
          }
        : {
            vehicle_type: 'motorcycle',
            plate_number: '12345',
            license_photo: 'gs://test-bucket/private/driver-licenses/license.webp',
          };
      const result = await request(server, `profiles/${phoneKey}`, {
        method: 'PUT',
        token: 'signup-token',
        body: {
          id: phoneKey,
          full_name: `Test ${role}`,
          phone: '+967771111111',
          role,
          city: 'Sanaa',
          address: 'Test address',
          auth_uid: uid,
          password_hash: 'test-password-hash',
          profile_image: null,
          is_verified: false,
          email_verified: false,
          created_at: new Date().toISOString(),
          ...extra,
        },
      });

      assert.equal(result.status, 200);
      assert.equal(store.values.profiles[phoneKey].role, role);
    } finally {
      await closeServer(server);
    }
  });
}

test('verified signup with a released phone may create a profile using a fresh UID', async () => {
  const phoneKey = '967771111111';
  const uid = '5f4dcc3b5aa765d61d8327deb882cf99';
  const { server, store } = await startDatabaseApp({
    users: {
      'signup-token': {
        uid,
        profile_id: phoneKey,
        role: 'customer',
        otp_verified: true,
        otp_signup: true,
        otp_signup_expires_at_ms: Date.now() + 60_000,
      },
    },
  });

  try {
    const result = await request(server, `profiles/${phoneKey}`, {
      method: 'PUT',
      token: 'signup-token',
      body: {
        id: phoneKey,
        full_name: 'Customer',
        phone: '+967771111111',
        email: null,
        role: 'customer',
        city: 'Sanaa',
        address: 'Test address',
        current_location: null,
        auth_uid: uid,
        password_hash: 'test-password-hash',
        profile_image: null,
        email_verified: false,
        is_verified: false,
        created_at: new Date().toISOString(),
      },
    });

    assert.equal(result.status, 200);
    assert.equal(store.values.profiles[phoneKey].auth_uid, uid);
  } finally {
    await closeServer(server);
  }
});

test('expired signup authorization cannot create a profile', async () => {
  const phoneKey = '967771111111';
  const { server, store } = await startDatabaseApp({
    users: {
      'expired-signup-token': {
        uid: 'expired-signup-uid',
        profile_id: phoneKey,
        role: 'customer',
        otp_verified: true,
        otp_signup: true,
        otp_signup_expires_at_ms: Date.now() - 1,
      },
    },
  });

  try {
    const result = await request(server, `profiles/${phoneKey}`, {
      method: 'PUT',
      token: 'expired-signup-token',
      body: {
        id: phoneKey,
        phone: '+967771111111',
        role: 'customer',
        auth_uid: 'expired-signup-uid',
      },
    });

    assert.equal(result.status, 401);
    assert.equal(store.values.profiles?.[phoneKey], undefined);
  } finally {
    await closeServer(server);
  }
});

test('Google profile creation requires the verified Google identity in the token', async () => {
  const phoneKey = '967771111111';
  const uid = 'google-auth-uid';
  const { server, store } = await startDatabaseApp({
    users: {
      'google-signup-token': {
        uid,
        profile_id: phoneKey,
        role: 'customer',
        otp_signup: true,
        otp_verified: true,
        otp_signup_expires_at_ms: Date.now() + 60_000,
        email: 'google@example.com',
        email_verified: true,
        firebase: {
          sign_in_provider: 'custom',
          identities: { 'google.com': ['google-subject'] },
        },
      },
    },
  });

  try {
    const result = await request(server, `profiles/${phoneKey}`, {
      method: 'PUT',
      token: 'google-signup-token',
      body: {
        id: phoneKey,
        full_name: 'Customer',
        phone: '+967771111111',
        role: 'customer',
        auth_uid: uid,
        auth_provider: 'google',
        google_uid: uid,
        google_email: 'google@example.com',
        email_verified: true,
        is_verified: false,
        created_at: new Date().toISOString(),
      },
    });

    assert.equal(result.status, 200);
    assert.equal(store.values.profiles[phoneKey].google_uid, uid);
  } finally {
    await closeServer(server);
  }
});

test('a verified signup UID cannot create another phone profile', async () => {
  const firstPhoneKey = '967771111111';
  const secondPhoneKey = '967772222222';
  const uid = 'same-auth-uid';
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        [firstPhoneKey]: {
          id: firstPhoneKey,
          phone: '+967771111111',
          role: 'customer',
          auth_uid: uid,
        },
      },
    },
    users: {
      'signup-token': {
        uid,
        profile_id: firstPhoneKey,
        role: 'customer',
        otp_signup: true,
        otp_verified: true,
        otp_signup_expires_at_ms: Date.now() + 60_000,
      },
    },
  });

  try {
    const result = await request(server, `profiles/${secondPhoneKey}`, {
      method: 'PUT',
      token: 'signup-token',
      body: {
        id: secondPhoneKey,
        full_name: 'Duplicate',
        phone: '+967772222222',
        role: 'customer',
        auth_uid: uid,
        is_verified: false,
      },
    });

    assert.equal(result.status, 403);
    assert.equal(store.values.profiles[secondPhoneKey], undefined);
  } finally {
    await closeServer(server);
  }
});

test('phone migration moves merchant and driver keyed references', async () => {
  for (const role of ['merchant', 'driver']) {
    const oldProfileId = role === 'merchant' ? 'merchant-old' : 'driver-old';
    const newProfileId = role === 'merchant'
      ? '967772222222'
      : '967773333333';
    const phone = role === 'merchant' ? '+967772222222' : '+967773333333';
    const uid = `${role}-auth-uid`;
    const keyedRoot = role === 'merchant'
      ? {
          merchant_withdrawals: {
            [oldProfileId]: { request1: { merchant_id: oldProfileId } },
          },
        }
      : {
          driver_preferences: {
            [oldProfileId]: { favorites: { order1: true } },
          },
        };
    const roleReferences = role === 'merchant'
      ? {
          products: { product1: { merchant_id: oldProfileId } },
          promotions: { promotion1: { merchant_id: oldProfileId } },
        }
      : {
          deliveries: { delivery1: { driver_id: oldProfileId } },
          delivery_updates: { update1: { driver_id: oldProfileId } },
        };
    const { server, store } = await startDatabaseApp({
      initial: {
        profiles: {
          [oldProfileId]: {
            id: oldProfileId,
            phone: role === 'merchant' ? '+967771111111' : '+967771111112',
            role,
            auth_uid: uid,
          },
        },
        auth_index: { [uid]: { profile_id: oldProfileId } },
        phone_change_verifications: {
          [uid]: {
            verification_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            uid,
            profile_id: oldProfileId,
            phone,
            phone_key: newProfileId,
            expires_at_ms: Date.now() + 60_000,
          },
        },
        ...keyedRoot,
        ...roleReferences,
      },
      users: {
        'phone-change-token': {
          uid,
          profile_id: oldProfileId,
          role,
        },
      },
    });

    try {
      const result = await changePhoneRequest(server, { phone });
      assert.equal(result.status, 200);
      assert.equal(store.values.profiles[newProfileId].auth_uid, uid);
      if (role === 'merchant') {
        assert.equal(store.values.products.product1.merchant_id, newProfileId);
        assert.equal(store.values.promotions.promotion1.merchant_id, newProfileId);
        assert.equal(
          store.values.merchant_withdrawals[newProfileId].request1.merchant_id,
          newProfileId,
        );
        assert.equal(store.values.merchant_withdrawals[oldProfileId], undefined);
      } else {
        assert.equal(store.values.deliveries.delivery1.driver_id, newProfileId);
        assert.equal(
          store.values.delivery_updates.update1.driver_id,
          newProfileId,
        );
        assert.deepEqual(
          store.values.driver_preferences[newProfileId].favorites,
          { order1: true },
        );
        assert.equal(store.values.driver_preferences[oldProfileId], undefined);
      }
    } finally {
      await closeServer(server);
    }
  }
});

test('phone migration removes owned merchant phone aliases and releases the old number', async () => {
  const oldPhoneKey = '967771111111';
  const oldProfileId = 'merchant-profile';
  const newProfileId = '967772222222';
  const uid = 'merchant-auth-uid';
  const searchReferenceUpdates = [];
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        [oldPhoneKey]: {
          id: oldPhoneKey,
          phone: `+${oldPhoneKey}`,
          role: 'merchant',
          auth_uid: uid,
          shop_name: 'Legacy alias',
          shop_description: 'Preserved legacy details',
        },
        [oldProfileId]: {
          id: oldProfileId,
          phone: `+${oldPhoneKey}`,
          role: 'merchant',
          auth_uid: uid,
          shop_name: 'Current shop',
        },
        'admin-profile': {
          id: 'admin-profile',
          role: 'admin',
          auth_uid: 'admin-uid',
        },
      },
      auth_index: {
        [uid]: { profile_id: oldProfileId, phone: `+${oldPhoneKey}` },
      },
      phone_change_verifications: {
        [uid]: {
          verification_id: 'cccccccccccccccccccccccccccccccc',
          uid,
          profile_id: oldProfileId,
          phone: '+967772222222',
          phone_key: newProfileId,
          expires_at_ms: Date.now() + 60_000,
        },
      },
      products: {
        product1: { merchant_id: oldProfileId },
        product2: { merchant_id: oldPhoneKey },
      },
      merchant_withdrawals: {
        [oldProfileId]: { request1: { merchant_id: oldProfileId } },
        [oldPhoneKey]: { request2: { merchant_id: oldPhoneKey } },
      },
      product_ratings: {
        product1: {
          [oldProfileId]: {
            rating1: { profile_id: oldProfileId, rating: 5 },
          },
          [oldPhoneKey]: {
            rating2: { profile_id: oldPhoneKey, rating: 4 },
          },
        },
      },
    },
    updateMerchantSearchReferences: async (sourceId, targetId) => {
      searchReferenceUpdates.push([sourceId, targetId]);
      return [];
    },
    users: {
      'phone-change-token': {
        uid,
        profile_id: oldProfileId,
        role: 'merchant',
      },
      'admin-token': {
        uid: 'admin-uid',
        profile_id: 'admin-profile',
        role: 'admin',
      },
    },
  });

  try {
    const result = await changePhoneRequest(server);
    assert.equal(result.status, 200);
    assert.equal(result.body.profile.id, newProfileId);
    assert.deepEqual(searchReferenceUpdates, [
      [oldProfileId, newProfileId],
      [oldPhoneKey, newProfileId],
    ]);
    assert.equal(store.values.profiles[oldProfileId], undefined);
    assert.equal(store.values.profiles[oldPhoneKey], undefined);
    assert.equal(store.values.profiles[newProfileId].id, newProfileId);
    assert.equal(
      store.values.profiles[newProfileId].shop_description,
      'Preserved legacy details',
    );
    assert.equal(store.values.products.product1.merchant_id, newProfileId);
    assert.equal(store.values.products.product2.merchant_id, newProfileId);
    assert.deepEqual(
      Object.keys(store.values.merchant_withdrawals[newProfileId]).sort(),
      ['request1', 'request2'],
    );
    assert.equal(store.values.merchant_withdrawals[oldProfileId], undefined);
    assert.equal(store.values.merchant_withdrawals[oldPhoneKey], undefined);
    assert.deepEqual(
      Object.keys(store.values.product_ratings.product1[newProfileId]).sort(),
      ['rating1', 'rating2'],
    );
    assert.equal(store.values.product_ratings.product1[oldProfileId], undefined);
    assert.equal(store.values.product_ratings.product1[oldPhoneKey], undefined);

    const replacementMerchant = await request(
      server,
      `profiles/${oldPhoneKey}`,
      {
        method: 'PUT',
        token: 'admin-token',
        body: {
          id: oldPhoneKey,
          full_name: 'New merchant',
          phone: `+${oldPhoneKey}`,
          role: 'merchant',
          is_verified: true,
        },
      },
    );
    assert.equal(replacementMerchant.status, 200);
    assert.equal(store.values.profiles[oldPhoneKey].role, 'merchant');
  } finally {
    await closeServer(server);
  }
});

test('phone migration refuses to remove a phone alias owned by another user', async () => {
  const oldPhoneKey = '967771111111';
  const oldProfileId = 'merchant-profile';
  const uid = 'merchant-auth-uid';
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        [oldProfileId]: {
          id: oldProfileId,
          phone: `+${oldPhoneKey}`,
          role: 'merchant',
          auth_uid: uid,
        },
        [oldPhoneKey]: {
          id: oldPhoneKey,
          phone: `+${oldPhoneKey}`,
          role: 'customer',
          auth_uid: 'another-user-uid',
        },
      },
      phone_change_verifications: {
        [uid]: {
          verification_id: 'dddddddddddddddddddddddddddddddd',
          uid,
          profile_id: oldProfileId,
          phone: '+967772222222',
          phone_key: '967772222222',
          expires_at_ms: Date.now() + 60_000,
        },
      },
    },
    users: {
      'phone-change-token': {
        uid,
        profile_id: oldProfileId,
        role: 'merchant',
      },
    },
  });

  try {
    const result = await changePhoneRequest(server);
    assert.equal(result.status, 409);
    assert.equal(store.values.profiles[oldProfileId].auth_uid, uid);
    assert.equal(
      store.values.profiles[oldPhoneKey].auth_uid,
      'another-user-uid',
    );
    assert.equal(store.values.profiles['967772222222'], undefined);
  } finally {
    await closeServer(server);
  }
});

async function submitPaymentProofRequest(server, {
  orderId = 'order-1',
  token = 'customer-token',
  body = {
    image_url:
      'https://raw.githubusercontent.com/owner/repository/main/assets/receipts/receipt-1.jpg',
    note: 'تحويل عبر المحفظة',
  },
} = {}) {
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/database/orders/${
      encodeURIComponent(orderId)
    }/payment-proof`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
  return { status: response.status, body: await response.json() };
}

async function updatePaymentMethodRequest(server, {
  orderId = 'order-1',
  token = 'customer-token',
  body = { payment_method: 'cash_on_delivery' },
} = {}) {
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/database/orders/${
      encodeURIComponent(orderId)
    }/payment-method`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
  return { status: response.status, body: await response.json() };
}

async function createRefundRequest(server, {
  token = 'customer-token',
  body = {
    order_id: 'order-1',
    item_index: 0,
    reason: 'المنتج تالف',
    customer_message: 'وصل المنتج متضررًا',
  },
} = {}) {
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/database/refund-requests`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
  return { status: response.status, body: await response.json() };
}

async function reviewRefundRequest(server, {
  requestId = 'refund-1',
  token = 'admin-token',
  body = {
    status: 'approved',
    approved_amount: 80,
    admin_note: 'اعتماد جزئي',
  },
} = {}) {
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/database/refund-requests/${
      encodeURIComponent(requestId)
    }/review`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
  return { status: response.status, body: await response.json() };
}

async function reviewPaymentProof(server, {
  proofId = 'proof-1',
  token = 'admin-token',
  body = { status: 'approved', review_note: 'تم التحقق من الإيصال' },
} = {}) {
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/database/payment-proofs/${
      encodeURIComponent(proofId)
    }/review`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
  return { status: response.status, body: await response.json() };
}

async function createMerchantWithdrawal(server, {
  token = 'merchant-token',
  body = {
    amount: 100,
    account_name: 'محفظة التاجر',
    account_number: '700123456',
  },
} = {}) {
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/database/merchant-withdrawals`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
  return { status: response.status, body: await response.json() };
}

async function reviewMerchantWithdrawal(server, {
  requestId,
  token = 'admin-token',
  body = { status: 'approved' },
} = {}) {
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/database/merchant-withdrawals/${
      encodeURIComponent(requestId)
    }/review`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
  return { status: response.status, body: await response.json() };
}

const customer = {
  uid: 'uid-customer',
  profile_id: 'customer-1',
  role: 'customer',
};

function checkoutDatabase({ addressCoordinates = '15,44' } = {}) {
  const address = {
    id: 'address-1',
    city: 'Sanaa',
    address: 'Test address',
  };
  if (addressCoordinates != null) {
    address.location_coordinates = addressCoordinates;
  }
  return {
    profiles: {
      'customer-1': {
        id: 'customer-1',
        role: 'customer',
        auth_uid: 'uid-customer',
        city: 'Sanaa',
        delivery_addresses: [address],
        selected_delivery_address_id: 'address-1',
      },
      'merchant-1': {
        id: 'merchant-1',
        role: 'merchant',
        shop_name: 'Shop',
        shop_region: 'Sanaa',
        shop_location: '15,44',
        is_verified: true,
      },
    },
    products: {
      'product-1': {
        id: 'product-1',
        name: 'Item',
        category: 'Care',
        description: 'Description',
        merchant_id: 'merchant-1',
        merchant_name: 'Shop',
        price: 100,
        currency_code: 'YER',
        currency_symbol: 'ر.ي',
        available: true,
        approval_status: 'approved',
        image_url: 'https://media.example.test/item.jpg',
      },
    },
    settings: {
      pricing: {
        commission_mode: 'percent',
        commission_value: 10,
        delivery_mode: 'fixed',
        delivery_value: 75,
      },
      currencies: {
        YER: {
          code: 'YER',
          enabled: true,
          rate_to_yer: 1,
        },
      },
      payment_wallets: {},
    },
  };
}

function checkoutBody(overrides = {}) {
  return {
    customer_id: 'customer-1',
    items: [{
      product_id: 'product-1',
      quantity: 1,
      unit_price: 0,
      merchant_id: 'attacker-controlled',
    }],
    payment_method: 'cash_on_delivery',
    subtotal: 110,
    shipping_fee: 75,
    commission: 10,
    ...overrides,
  };
}

test('database gateway allows anonymous catalog and public merchant reads only', async () => {
  const { server } = await startDatabaseApp({
    initial: {
      'products': { 'product-1': { id: 'product-1', name: 'Item' } },
      'profiles': {
        'merchant-1': {
          id: 'merchant-1',
          role: 'merchant',
          shop_name: 'Shop',
          is_verified: true,
          phone: '+967771234567',
          password_hash: 'secret',
        },
      },
    },
  });
  try {
    const products = await request(server, 'products');
    const profiles = await request(server, 'profiles');

    assert.equal(products.status, 200);
    assert.deepEqual(products.body, {
      'product-1': { id: 'product-1', name: 'Item' },
    });
    assert.deepEqual(profiles.body, {
      'merchant-1': {
        id: 'merchant-1',
        role: 'merchant',
        shop_name: 'Shop',
        is_verified: true,
      },
    });
  } finally {
    await closeServer(server);
  }
});

test('customer profile reads expose only public merchant fields for other profiles', async () => {
  const { server } = await startDatabaseApp({
    initial: {
      'profiles': {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
          phone: 'private',
        },
        'merchant-1': {
          id: 'merchant-1',
          role: 'merchant',
          shop_name: 'Shop',
          is_verified: true,
          phone: 'private',
          password_hash: 'secret',
        },
      },
    },
    users: { 'customer-token': customer },
  });
  try {
    const own = await request(server, 'profiles/customer-1', {
      token: 'customer-token',
    });
    const merchant = await request(server, 'profiles/merchant-1', {
      token: 'customer-token',
    });
    const allProfiles = await request(server, 'profiles', {
      token: 'customer-token',
    });

    assert.equal(own.body.phone, 'private');
    assert.deepEqual(merchant.body, {
      id: 'merchant-1',
      role: 'merchant',
      shop_name: 'Shop',
      is_verified: true,
    });
    assert.equal(
      allProfiles.body['merchant-1'].password_hash,
      undefined,
    );
    assert.equal(allProfiles.body['customer-1'], undefined);
  } finally {
    await closeServer(server);
  }
});

test('authenticated database reads resolve callers without scanning all profiles', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      auth_index: {
        'uid-customer': { profile_id: 'customer-1' },
      },
      profiles: {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
        },
        'another-customer': {
          id: 'another-customer',
          role: 'customer',
          profile_image: `data:image/jpeg;base64,${'A'.repeat(10000)}`,
        },
      },
      settings: { currencies: {} },
    },
    users: { 'customer-token': customer },
  });
  try {
    const result = await request(server, 'settings/currencies', {
      token: 'customer-token',
    });

    assert.equal(result.status, 200);
    assert.deepEqual(store.reads, [
      'auth_index/uid-customer',
      'profiles/customer-1',
      'settings/currencies',
    ]);
  } finally {
    await closeServer(server);
  }
});

test('legacy caller lookup repairs auth index using filtered profile queries',
  async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
        },
      },
    },
    users: {
      'legacy-customer-token': {
        uid: 'uid-customer',
        role: 'customer',
      },
    },
    },
  );
  try {
    const first = await request(server, 'settings/currencies', {
      token: 'legacy-customer-token',
    });
    const profileLookupCount = store.reads.filter(
      (path) => path === 'profiles',
    ).length;
    const second = await request(server, 'settings/currencies', {
      token: 'legacy-customer-token',
    });

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(profileLookupCount, 2);
    assert.equal(
      store.values.auth_index['uid-customer'].profile_id,
      'customer-1',
    );
    assert.equal(
      store.reads.filter((path) => path === 'profiles').length,
      2,
    );
    assert.deepEqual(
      store.queries.filter((query) => query.path === 'profiles')
        .map((query) => query.field),
      ['auth_uid', 'authUid'],
    );
  } finally {
    await closeServer(server);
  }
});

test('public merchant summaries read only requested profiles and omit images', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'merchant-1': {
          id: 'merchant-1',
          role: 'merchant',
          shop_name: 'Shop',
          full_name: 'Owner',
          is_verified: true,
          profile_image: `data:image/jpeg;base64,${'A'.repeat(10000)}`,
        },
        'merchant-2': {
          id: 'merchant-2',
          role: 'merchant',
          is_archived: true,
          profile_image: `data:image/jpeg;base64,${'B'.repeat(10000)}`,
        },
        'other-merchant': {
          id: 'other-merchant',
          role: 'merchant',
          shop_name: 'Not requested',
          is_verified: true,
        },
      },
    },
  });
  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}`
      + '/database/public-merchants?ids=merchant-1,merchant-2',
    );
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(body, {
      'merchant-1': {
        id: 'merchant-1',
        shop_name: 'Shop',
        full_name: 'Owner',
        is_archived: false,
      },
      'merchant-2': { id: 'merchant-2', is_archived: true },
    });
    assert.deepEqual(store.reads, [
      'profiles/merchant-1',
      'profiles/merchant-2',
    ]);
  } finally {
    await closeServer(server);
  }
});

test('public marketplace summary initializes once and tracks profile and product changes', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        admin: {
          id: 'admin',
          role: 'admin',
          auth_uid: 'admin-uid',
        },
        customer: { id: 'customer', role: 'customer' },
        merchant: { id: 'merchant', shop_category: 'Grocery' },
        'archived-merchant': {
          id: 'archived-merchant',
          role: 'merchant',
          is_archived: true,
        },
      },
      auth_index: {
        'admin-uid': { profile_id: 'admin', role: 'admin' },
      },
      products: {
        'product-1': {
          id: 'product-1',
          price: 100,
          category: 'Grocery',
          merchant_id: 'merchant',
          available: true,
        },
        'product-2': {
          id: 'product-2',
          price: 900,
          available: false,
        },
        'archived-product': {
          id: 'archived-product',
          price: 700,
          merchant_id: 'archived-merchant',
          available: true,
        },
      },
      settings: {
        pricing: {
          commission_mode: 'percent',
          commission_value: 10,
        },
      },
    },
    users: {
      'admin-token': {
        uid: 'admin-uid',
        role: 'admin',
        profile_id: 'admin',
      },
    },
  });
  const countsUrl = `http://127.0.0.1:${server.address().port}`
    + '/database/public-marketplace-counts';

  try {
    const firstCounts = await fetch(countsUrl);
    assert.equal(firstCounts.status, 200);
    assert.deepEqual(await firstCounts.json(), {
      customer_count: 1,
      merchant_count: 2,
      product_count: 1,
      product_value: 110,
    });

    const secondCounts = await fetch(countsUrl);
    assert.deepEqual(await secondCounts.json(), {
      customer_count: 1,
      merchant_count: 2,
      product_count: 1,
      product_value: 110,
    });
    assert.equal(
      store.reads.filter((path) => path === 'profiles').length,
      2,
    );
    assert.equal(
      store.queryReads.filter((query) =>
        query.path === 'profiles' && query.field === 'is_archived'
      ).length,
      1,
    );
    assert.equal(
      store.reads.filter((path) => path === 'products').length,
      1,
    );

    const profileUpdate = await request(server, 'profiles/customer', {
      method: 'PUT',
      token: 'admin-token',
      body: { id: 'customer', role: 'merchant', shop_name: 'New shop' },
    });
    assert.equal(profileUpdate.status, 200);

    const updatedCounts = await fetch(countsUrl);
    assert.deepEqual(await updatedCounts.json(), {
      customer_count: 0,
      merchant_count: 3,
      product_count: 1,
      product_value: 110,
    });

    const productUpdate = await request(server, 'products/product-1', {
      method: 'PUT',
      token: 'admin-token',
      body: {
        id: 'product-1',
        price: 200,
        category: 'Grocery',
        merchant_id: 'merchant',
        available: true,
      },
    });
    assert.equal(productUpdate.status, 200);

    const pricedCounts = await fetch(countsUrl);
    assert.deepEqual(await pricedCounts.json(), {
      customer_count: 0,
      merchant_count: 3,
      product_count: 1,
      product_value: 220,
    });

    const pricingUpdate = await request(server, 'settings/pricing', {
      method: 'PUT',
      token: 'admin-token',
      body: {
        commission_mode: 'percent',
        commission_value: 20,
      },
    });
    assert.equal(pricingUpdate.status, 200);

    const reconfiguredCounts = await fetch(countsUrl);
    assert.deepEqual(await reconfiguredCounts.json(), {
      customer_count: 0,
      merchant_count: 3,
      product_count: 1,
      product_value: 240,
    });

    const archiveMerchant = await request(
      server,
      'profiles/merchant',
      {
        method: 'PATCH',
        token: 'admin-token',
        body: { is_archived: true },
      },
    );
    assert.equal(archiveMerchant.status, 200);
    assert.equal(store.values.profiles.merchant.is_archived, true);
    assert.equal(
      store.reads.filter((path) => path === 'products').length,
      3,
    );

    const archivedCounts = await fetch(countsUrl);
    assert.deepEqual(await archivedCounts.json(), {
      customer_count: 0,
      merchant_count: 3,
      product_count: 0,
      product_value: 0,
    });
  } finally {
    await closeServer(server);
  }
});

test('drivers can read only their own preferences', async () => {
  const { server } = await startDatabaseApp({
    initial: {
      profiles: {
        'driver-1': {
          id: 'driver-1',
          role: 'driver',
          auth_uid: 'uid-driver-1',
        },
      },
      auth_index: {
        'uid-driver-1': { profile_id: 'driver-1', role: 'driver' },
      },
      driver_preferences: {
        'driver-1': { favorites: { 'order-1': true } },
        'driver-2': { favorites: { 'order-2': true } },
      },
    },
    users: {
      'driver-token': {
        uid: 'uid-driver-1',
        profile_id: 'driver-1',
        role: 'driver',
      },
    },
  });
  try {
    const ownPreferences = await request(
      server,
      'driver_preferences/driver-1/favorites',
      { token: 'driver-token' },
    );
    const otherPreferences = await request(
      server,
      'driver_preferences/driver-2/favorites',
      { token: 'driver-token' },
    );
    const allPreferences = await request(
      server,
      'driver_preferences',
      { token: 'driver-token' },
    );

    assert.equal(ownPreferences.status, 200);
    assert.deepEqual(ownPreferences.body, { 'order-1': true });
    assert.equal(otherPreferences.status, 403);
    assert.equal(allPreferences.status, 403);
  } finally {
    await closeServer(server);
  }
});

test('customer notifications accept profile and Firebase UID recipients', async () => {
  const { server } = await startDatabaseApp({
    initial: {
      profiles: {
        'customer-1': {
          id: 'customer-1',
          auth_uid: 'uid-customer',
          role: 'customer',
        },
      },
      auth_index: {
        'uid-customer': { profile_id: 'customer-1', role: 'customer' },
      },
      notifications: {
        'phone-recipient': {
          profile_id: 'customer-1',
          recipient_role: 'customer',
          is_read: false,
        },
        'uid-recipient': {
          profile_id: 'legacy-profile-id',
          user_id: 'uid-customer',
          recipient_role: 'customer',
          is_read: false,
        },
      },
    },
    users: { 'customer-token': customer },
  });
  try {
    const notifications = await request(
      server,
      'notifications',
      { token: 'customer-token' },
    );
    const uidRead = await request(
      server,
      'notifications/uid-recipient',
      { method: 'PATCH', token: 'customer-token', body: { is_read: true } },
    );
    const uidDelete = await request(
      server,
      'notifications/uid-recipient',
      { method: 'DELETE', token: 'customer-token' },
    );
    assert.deepEqual(Object.keys(notifications.body), [
      'phone-recipient',
      'uid-recipient',
    ]);
    assert.equal(uidRead.status, 200);
    assert.equal(uidRead.body.is_read, true);
    assert.equal(uidDelete.status, 200);
  } finally {
    await closeServer(server);
  }
});

test('admin deleting an order removes every matching notification', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'admin-1': {
          id: 'admin-1',
          auth_uid: 'uid-admin',
          role: 'admin',
        },
      },
      auth_index: {
        'uid-admin': { profile_id: 'admin-1', role: 'admin' },
      },
      orders: {
        'order-cod': { id: 'order-cod', status: 'delivered' },
      },
      notifications: {
        'customer-cod': {
          profile_id: 'customer-1',
          recipient_role: 'customer',
          order_id: 'order-cod',
          is_read: false,
        },
        'other-order': {
          profile_id: 'customer-1',
          recipient_role: 'customer',
          order_id: 'order-other',
          is_read: false,
        },
      },
    },
    users: {
      'admin-token': {
        uid: 'uid-admin',
        profile_id: 'admin-1',
        role: 'admin',
      },
    },
  });
  try {
    const deleted = await request(
      server,
      'orders/order-cod',
      { method: 'DELETE', token: 'admin-token' },
    );
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.equal(store.values.orders['order-cod'], undefined);
    assert.equal(store.values.notifications['customer-cod'], undefined);
    assert.ok(store.values.notifications['other-order']);
  } finally {
    await closeServer(server);
  }
});

test('notification recipients can only update their own read status', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
        },
      },
      auth_index: {
        'uid-customer': { profile_id: 'customer-1', role: 'customer' },
      },
      notifications: {
        'notification-1': {
          profile_id: 'customer-1',
          recipient_role: 'customer',
          title: 'Order update',
          is_read: false,
        },
        'notification-2': {
          profile_id: 'customer-2',
          recipient_role: 'customer',
          title: 'Private update',
          is_read: false,
        },
      },
    },
    users: { 'customer-token': customer },
  });
  try {
    const markAsRead = await request(server, 'notifications/notification-1', {
      method: 'PATCH',
      token: 'customer-token',
      body: { is_read: true },
    });
    const updateOtherNotification = await request(
      server,
      'notifications/notification-2',
      {
        method: 'PATCH',
        token: 'customer-token',
        body: { is_read: true },
      },
    );
    const editNotification = await request(
      server,
      'notifications/notification-1',
      {
        method: 'PATCH',
        token: 'customer-token',
        body: { title: 'Modified by customer' },
      },
    );
    assert.equal(markAsRead.status, 200);
    assert.equal(store.values.notifications['notification-1'].is_read, true);
    assert.equal(updateOtherNotification.status, 403);
    assert.equal(editNotification.status, 403);

    const deleteOwnNotification = await request(
      server,
      'notifications/notification-1',
      { method: 'DELETE', token: 'customer-token' },
    );
    const deleteOtherNotification = await request(
      server,
      'notifications/notification-2',
      { method: 'DELETE', token: 'customer-token' },
    );
    assert.equal(deleteOwnNotification.status, 200);
    assert.equal(store.values.notifications['notification-1'], undefined);
    assert.equal(deleteOtherNotification.status, 403);
  } finally {
    await closeServer(server);
  }
});

test('notification list query returns only the authenticated recipient records',
    async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
        },
      },
      auth_index: {
        'uid-customer': { profile_id: 'customer-1', role: 'customer' },
      },
      notifications: {
        own: { profile_id: 'customer-1', title: 'Own' },
        legacy: { user_id: 'uid-customer', title: 'Legacy own' },
        other: { profile_id: 'customer-2', title: 'Other' },
      },
    },
    users: { 'customer-token': customer },
  });
  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/database/notifications`,
      { headers: { Authorization: 'Bearer customer-token' } },
    );
    const result = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(result).sort(), ['legacy', 'own']);
    assert.ok(store.queries.some(
      (query) =>
        query.path === 'notifications' && query.field === 'profile_id',
    ));
    assert.ok(store.queries.some(
      (query) =>
        query.path === 'notifications' && query.field === 'user_id',
    ));
  } finally {
    await closeServer(server);
  }
});

test('notification actions use the authenticated recipient and preserve others',
    async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
        },
      },
      auth_index: {
        'uid-customer': { profile_id: 'customer-1', role: 'customer' },
      },
      notifications: {
        'profile-notification': {
          profile_id: 'customer-1',
          recipient_role: 'customer',
          is_read: false,
        },
        'legacy-uid-notification': {
          profile_id: 'old-profile-id',
          user_id: 'uid-customer',
          recipient_role: 'customer',
          is_read: false,
        },
        'other-notification': {
          profile_id: 'customer-2',
          recipient_role: 'customer',
          is_read: false,
        },
      },
    },
    users: { 'customer-token': customer },
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/database`;
  const send = async (path, method) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: 'Bearer customer-token' },
    });
    return { status: response.status, body: await response.json() };
  };

  try {
    const marked = await send(
      '/notifications/legacy-uid-notification/read',
      'PATCH',
    );
    assert.equal(marked.status, 200);
    assert.equal(
      store.values.notifications['legacy-uid-notification'].is_read,
      true,
    );
    const markedOther = await send(
      '/notifications/other-notification/read',
      'PATCH',
    );
    assert.equal(markedOther.status, 404);
    assert.equal(
      store.values.notifications['other-notification'].is_read,
      false,
    );

    const cleared = await send('/notifications', 'DELETE');
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.deleted_count, 2);
    assert.equal(store.values.notifications['profile-notification'], undefined);
    assert.equal(
      store.values.notifications['legacy-uid-notification'],
      undefined,
    );
    assert.ok(store.values.notifications['other-notification']);
  } finally {
    await closeServer(server);
  }
});

test('notification actions use the authenticated recipient and preserve others',
    async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
        },
      },
      auth_index: {
        'uid-customer': { profile_id: 'customer-1', role: 'customer' },
      },
      notifications: {
        'profile-notification': {
          profile_id: 'customer-1',
          recipient_role: 'customer',
          is_read: false,
        },
        'legacy-uid-notification': {
          profile_id: 'old-profile-id',
          user_id: 'uid-customer',
          recipient_role: 'customer',
          is_read: false,
        },
        'other-notification': {
          profile_id: 'customer-2',
          recipient_role: 'customer',
          is_read: false,
        },
      },
    },
    users: { 'customer-token': customer },
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/database`;
  const send = async (path, method) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: 'Bearer customer-token' },
    });
    return { status: response.status, body: await response.json() };
  };

  try {
    const marked = await send(
      '/notifications/legacy-uid-notification/read',
      'PATCH',
    );
    assert.equal(marked.status, 200);
    assert.equal(
      store.values.notifications['legacy-uid-notification'].is_read,
      true,
    );
    const markedOther = await send(
      '/notifications/other-notification/read',
      'PATCH',
    );
    assert.equal(markedOther.status, 404);
    assert.equal(
      store.values.notifications['other-notification'].is_read,
      false,
    );

    const cleared = await send('/notifications', 'DELETE');
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.deleted_count, 2);
    assert.equal(store.values.notifications['profile-notification'], undefined);
    assert.equal(
      store.values.notifications['legacy-uid-notification'],
      undefined,
    );
    assert.ok(store.values.notifications['other-notification']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('marking a notification read retries an aborted transaction', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
        },
      },
      auth_index: {
        'uid-customer': { profile_id: 'customer-1', role: 'customer' },
      },
      notifications: {
        'notification-1': {
          profile_id: 'customer-1',
          recipient_role: 'customer',
          is_read: false,
        },
      },
    },
    users: { 'customer-token': customer },
    abortFirstTransaction: true,
  });
  try {
    const baseUrl =
      `http://127.0.0.1:${server.address().port}/database`;
    const response = await fetch(
      `${baseUrl}/notifications/notification-1/read`,
      {
        method: 'PATCH',
        headers: { Authorization: 'Bearer customer-token' },
      },
    );
    assert.equal(response.status, 200);
    assert.equal(store.values.notifications['notification-1'].is_read, true);
  } finally {
    await closeServer(server);
  }
});

test('public product reads hide unpublished products and private fields', async () => {
  const { server } = await startDatabaseApp({
    initial: {
      'products': {
        'visible': {
          id: 'visible',
          name: 'Public',
          price: 12,
          available: true,
          supplier_cost: 5,
        },
        'pending': {
          id: 'pending',
          name: 'Pending',
          approval_status: 'pending',
          supplier_cost: 1,
        },
      },
    },
  });
  try {
    const result = await request(server, 'products');

    assert.deepEqual(result.body, {
      visible: {
        id: 'visible',
        name: 'Public',
        price: 12,
        available: true,
      },
    });
  } finally {
    await closeServer(server);
  }
});

test('public product rating reads expose only an aggregate summary', async () => {
  const { server } = await startDatabaseApp({
    initial: {
      product_ratings: {
        p1: {
          customer1: {
            rating: 5,
            comment: 'Great',
            customer_id: 'customer1',
          },
          customer2: { rating: '4', customer_id: 'customer2' },
          invalid: { rating: 8, customer_id: 'customer3' },
        },
      },
    },
  });
  try {
    const result = await request(server, 'product_ratings/p1');

    assert.deepEqual(result.body, { average: 4.5, count: 2 });
  } finally {
    await closeServer(server);
  }
});

test('customer can update their profile but cannot change protected identity fields', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      'profiles': {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
          password_hash: 'secret',
          full_name: 'Before',
        },
      },
    },
    users: { 'customer-token': customer },
  });
  try {
    const profileUpdate = await request(server, 'profiles/customer-1', {
      method: 'PATCH',
      token: 'customer-token',
      body: {
        full_name: 'After',
        city: 'Sanaa',
        address: 'Street 1',
        current_location: '15.3,44.2',
        delivery_addresses: [{ id: 'home', city: 'Sanaa', address: 'Street 1' }],
        selected_delivery_address_id: 'home',
        profile_image: 'https://example.test/avatar.webp',
      },
    });
    const roleUpdate = await request(server, 'profiles/customer-1', {
      method: 'PATCH',
      token: 'customer-token',
      body: { role: 'admin' },
    });
    const emailUpdate = await request(server, 'profiles/customer-1', {
      method: 'PATCH',
      token: 'customer-token',
      body: { email: 'unverified@example.com' },
    });
    const unrelatedProfileField = await request(
      server,
      'profiles/customer-1',
      {
        method: 'PATCH',
        token: 'customer-token',
        body: { shop_contact_phones: [] },
      },
    );
    const authIndexUpdate = await request(server, 'auth_index/uid-customer', {
      method: 'PUT',
      token: 'customer-token',
      body: { profile_id: 'customer-1', role: 'admin' },
    });

    assert.equal(profileUpdate.status, 200);
    assert.equal(store.values.profiles['customer-1'].full_name, 'After');
    assert.equal(store.values.profiles['customer-1'].city, 'Sanaa');
    assert.equal(
      store.values.profiles['customer-1'].profile_image,
      'https://example.test/avatar.webp',
    );
    assert.equal(roleUpdate.status, 403);
    assert.equal(emailUpdate.status, 403);
    assert.equal(unrelatedProfileField.status, 403);
    assert.equal(authIndexUpdate.status, 403);
  } finally {
    await closeServer(server);
  }
});

test('customer profile patch recovers from an aborted write transaction', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
          full_name: 'Customer',
          city: 'Old city',
        },
      },
    },
    users: { 'customer-token': customer },
    abortFirstTransaction: true,
    abortTransactionPath: 'profiles/customer-1',
  });
  try {
    const result = await request(server, 'profiles/customer-1', {
      method: 'PATCH',
      token: 'customer-token',
      body: {
        city: 'Sanaa',
        delivery_addresses: [{ id: 'home', city: 'Sanaa' }],
        profile_image: 'gs://bucket/private/profiles/avatar.webp',
      },
    });

    assert.equal(result.status, 200);
    assert.equal(store.values.profiles['customer-1'].city, 'Sanaa');
    assert.deepEqual(
      store.values.profiles['customer-1'].delivery_addresses,
      [{ id: 'home', city: 'Sanaa' }],
    );
    assert.equal(
      store.values.profiles['customer-1'].profile_image,
      'gs://bucket/private/profiles/avatar.webp',
    );
    assert.equal(store.values.profiles['customer-1'].auth_uid, 'uid-customer');
  } finally {
    await closeServer(server);
  }
});

test('profile patch rechecks ownership before recovering an aborted transaction', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
          city: 'Old city',
        },
      },
    },
    users: { 'customer-token': customer },
    abortFirstTransaction: true,
    abortTransactionPath: 'profiles/customer-1',
    authUidOnTransactionAbort: 'uid-other',
  });
  try {
    const result = await request(server, 'profiles/customer-1', {
      method: 'PATCH',
      token: 'customer-token',
      body: { city: 'Sanaa' },
    });

    assert.equal(result.status, 403);
    assert.equal(result.body.error_code, 'forbidden');
    assert.equal(store.values.profiles['customer-1'].city, 'Old city');
    assert.equal(store.values.profiles['customer-1'].auth_uid, 'uid-other');
  } finally {
    await closeServer(server);
  }
});

test('a profile owner can remove their linked Google identity fields', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: customer.uid,
          auth_provider: 'google',
          google_uid: customer.uid,
          google_email: 'customer@example.com',
          email: 'customer@example.com',
        },
      },
    },
    users: { 'customer-token': customer },
  });
  try {
    const result = await request(server, 'profiles/customer-1', {
      method: 'PATCH',
      token: 'customer-token',
      body: {
        auth_provider: null,
        google_uid: null,
        google_email: null,
      },
    });

    assert.equal(result.status, 200);
    assert.equal(store.values.profiles['customer-1'].auth_provider, undefined);
    assert.equal(store.values.profiles['customer-1'].google_uid, undefined);
    assert.equal(store.values.profiles['customer-1'].google_email, undefined);
    assert.equal(
      store.values.profiles['customer-1'].email,
      'customer@example.com',
    );
  } finally {
    await closeServer(server);
  }
});

test('Google identity removal cannot be combined with unrelated protected changes', async () => {
  const { server } = await startDatabaseApp({
    initial: {
      profiles: {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: customer.uid,
          auth_provider: 'google',
          google_uid: customer.uid,
          google_email: 'customer@example.com',
        },
      },
    },
    users: { 'customer-token': customer },
  });
  try {
    const result = await request(server, 'profiles/customer-1', {
      method: 'PATCH',
      token: 'customer-token',
      body: {
        auth_provider: null,
        google_uid: null,
        google_email: null,
        auth_uid: 'another-user',
      },
    });

    assert.equal(result.status, 403);
  } finally {
    await closeServer(server);
  }
});

test('customer profile updates use the auth-index profile despite a duplicate legacy alias', async () => {
  const uid = 'customer-auth-uid';
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'legacy-alias': {
          id: 'legacy-alias',
          role: 'customer',
          auth_uid: uid,
        },
        'current-profile': {
          id: 'current-profile',
          role: 'customer',
          auth_uid: uid,
          city: 'Old city',
        },
      },
      auth_index: {
        [uid]: { profile_id: 'current-profile' },
      },
    },
    users: {
      'stale-customer-token': {
        uid,
        profile_id: 'legacy-alias',
        role: 'customer',
      },
    },
  });

  try {
    const result = await request(server, 'profiles/current-profile', {
      method: 'PATCH',
      token: 'stale-customer-token',
      body: {
        city: 'New city',
        profile_image: 'https://example.test/customer.webp',
      },
    });

    assert.equal(result.status, 200);
    assert.equal(store.values.profiles['current-profile'].city, 'New city');
    assert.equal(
      store.values.profiles['current-profile'].profile_image,
      'https://example.test/customer.webp',
    );
    assert.equal(store.values.profiles['legacy-alias'].city, undefined);
  } finally {
    await closeServer(server);
  }
});

test('merchant can update store details when the stored profile id is stale', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'merchant-1': {
          id: 'legacy-profile-id',
          role: 'merchant',
          auth_uid: 'uid-merchant',
          shop_name: 'Old name',
        },
      },
    },
    users: {
      'merchant-token': {
        uid: 'uid-merchant',
        profile_id: 'merchant-1',
        role: 'merchant',
      },
    },
  });
  try {
    const update = await request(server, 'profiles/merchant-1', {
      method: 'PATCH',
      token: 'merchant-token',
      body: {
        shop_name: 'New name',
        shop_banner: 'gs://bucket/private/profiles/uid-merchant/banner.webp',
        profile_image: 'gs://bucket/private/profiles/uid-merchant/avatar.webp',
      },
    });
    const changeIdentity = await request(server, 'profiles/merchant-1', {
      method: 'PATCH',
      token: 'merchant-token',
      body: { id: 'another-profile-id' },
    });

    assert.equal(update.status, 200);
    assert.equal(store.values.profiles['merchant-1'].shop_name, 'New name');
    assert.equal(
      store.values.profiles['merchant-1'].shop_banner,
      'gs://bucket/private/profiles/uid-merchant/banner.webp',
    );
    assert.equal(
      store.values.profiles['merchant-1'].profile_image,
      'gs://bucket/private/profiles/uid-merchant/avatar.webp',
    );
    assert.equal(
      store.values.profiles['merchant-1'].id,
      'legacy-profile-id',
    );
    assert.equal(changeIdentity.status, 403);
  } finally {
    await closeServer(server);
  }
});

test('customer profile updates use the auth-index profile despite a duplicate legacy alias', async () => {
  const uid = 'customer-auth-uid';
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'legacy-alias': {
          id: 'legacy-alias',
          role: 'customer',
          auth_uid: uid,
        },
        'current-profile': {
          id: 'current-profile',
          role: 'customer',
          auth_uid: uid,
          city: 'Old city',
        },
      },
      auth_index: {
        [uid]: { profile_id: 'current-profile' },
      },
    },
    users: {
      'stale-customer-token': {
        uid,
        profile_id: 'legacy-alias',
        role: 'customer',
      },
    },
  });

  try {
    const result = await request(server, 'profiles/current-profile', {
      method: 'PATCH',
      token: 'stale-customer-token',
      body: {
        city: 'New city',
        profile_image: 'https://example.test/customer.webp',
      },
    });

    assert.equal(result.status, 200);
    assert.equal(store.values.profiles['current-profile'].city, 'New city');
    assert.equal(
      store.values.profiles['current-profile'].profile_image,
      'https://example.test/customer.webp',
    );
    assert.equal(store.values.profiles['legacy-alias'].city, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('merchant can update store details when the stored profile id is stale', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'merchant-1': {
          id: 'legacy-profile-id',
          role: 'merchant',
          auth_uid: 'uid-merchant',
          shop_name: 'Old name',
        },
      },
    },
    users: {
      'merchant-token': {
        uid: 'uid-merchant',
        profile_id: 'merchant-1',
        role: 'merchant',
      },
    },
  });
  try {
    const update = await request(server, 'profiles/merchant-1', {
      method: 'PATCH',
      token: 'merchant-token',
      body: {
        shop_name: 'New name',
        shop_banner: 'gs://bucket/private/profiles/uid-merchant/banner.webp',
        profile_image: 'gs://bucket/private/profiles/uid-merchant/avatar.webp',
      },
    });
    const changeIdentity = await request(server, 'profiles/merchant-1', {
      method: 'PATCH',
      token: 'merchant-token',
      body: { id: 'another-profile-id' },
    });

    assert.equal(update.status, 200);
    assert.equal(store.values.profiles['merchant-1'].shop_name, 'New name');
    assert.equal(
      store.values.profiles['merchant-1'].shop_banner,
      'gs://bucket/private/profiles/uid-merchant/banner.webp',
    );
    assert.equal(
      store.values.profiles['merchant-1'].profile_image,
      'gs://bucket/private/profiles/uid-merchant/avatar.webp',
    );
    assert.equal(
      store.values.profiles['merchant-1'].id,
      'legacy-profile-id',
    );
    assert.equal(changeIdentity.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('database gateway rejects stale or forged role claims', async () => {
  const { server } = await startDatabaseApp({
    initial: {
      'profiles': {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
        },
      },
    },
    users: {
      'forged-admin-token': {
        uid: 'uid-customer',
        profile_id: 'customer-1',
        role: 'admin',
      },
    },
  });
  try {
    const result = await request(server, 'orders', {
      token: 'forged-admin-token',
    });

    assert.equal(result.status, 401);
  } finally {
    await closeServer(server);
  }
});

test('Firebase users without verified signup claims cannot create a profile', async () => {
  const { server, store } = await startDatabaseApp({
    users: { 'google-token': { uid: 'google-uid' } },
  });
  try {
    const result = await request(server, 'profiles/google-uid', {
      method: 'PUT',
      token: 'google-token',
      body: {
        id: 'google-uid',
        auth_uid: 'google-uid',
        role: 'customer',
        phone: '+967771234567',
        full_name: 'Customer',
        is_verified: false,
      },
    });

    assert.equal(result.status, 403);
    assert.equal(store.values.profiles?.['google-uid'], undefined);
  } finally {
    await closeServer(server);
  }
});

test('customer order reads are limited to their own orders and omit delivery secrets', async () => {
  const { server } = await startDatabaseApp({
    initial: {
      'profiles': {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
        },
      },
      'orders': {
        'order-1': {
          id: 'order-1',
          customer_id: 'customer-1',
          pickup_otp: '123456',
          status: 'new',
        },
        'order-2': { id: 'order-2', customer_id: 'customer-2' },
      },
    },
    users: { 'customer-token': customer },
  });
  try {
    const result = await request(server, 'orders', {
      token: 'customer-token',
    });

    assert.deepEqual(result.body, {
      'order-1': {
        id: 'order-1',
        customer_id: 'customer-1',
        status: 'new',
      },
    });
  } finally {
    await closeServer(server);
  }
});

test('merchant order reads return an empty map when no orders exist', async () => {
  const { server } = await startDatabaseApp({
    initial: {
      profiles: {
        'merchant-1': {
          id: 'merchant-1',
          role: 'merchant',
          auth_uid: 'uid-merchant',
        },
      },
    },
    users: {
      'merchant-token': {
        uid: 'uid-merchant',
        profile_id: 'merchant-1',
        role: 'merchant',
      },
    },
  });
  try {
    const result = await request(server, 'orders', {
      token: 'merchant-token',
    });

    assert.equal(result.status, 200);
    assert.deepEqual(result.body, {});
  } finally {
    await closeServer(server);
  }
});

test('merchant order reads return an empty map when no orders exist', async () => {
  const { server } = await startDatabaseApp({
    initial: {
      profiles: {
        'merchant-1': {
          id: 'merchant-1',
          role: 'merchant',
          auth_uid: 'uid-merchant',
        },
      },
    },
    users: {
      'merchant-token': {
        uid: 'uid-merchant',
        profile_id: 'merchant-1',
        role: 'merchant',
      },
    },
  });
  try {
    const result = await request(server, 'orders', {
      token: 'merchant-token',
    });

    assert.equal(result.status, 200);
    assert.deepEqual(result.body, {});
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('public wallet data omits server-only fields and pending promotions', async () => {
  const { server } = await startDatabaseApp({
    initial: {
      'wallets': {
        'wallet-1': {
          provider: 'Test',
          account_number: '12345',
          access_token: 'private',
        },
      },
      'promotions': {
        visible: {
          title: 'Visible',
          image_url: 'https://example.test/banner.png',
          is_active: true,
          approval_status: 'approved',
        },
        pending: {
          title: 'Pending',
          image_url: 'https://example.test/pending.png',
          is_active: true,
          approval_status: 'pending',
        },
      },
    },
  });
  try {
    const wallets = await request(server, 'wallets');
    const promotions = await request(server, 'promotions');

    assert.deepEqual(wallets.body['wallet-1'], {
      provider: 'Test',
      account_number: '12345',
    });
    assert.deepEqual(Object.keys(promotions.body), ['visible']);
  } finally {
    await closeServer(server);
  }
});

test('checkout settings expose only public currency and payment-wallet fields',
  async () => {
    const { server } = await startDatabaseApp({
      initial: {
        settings: {
          currencies: {
            SAR: {
              code: 'SAR',
              title: 'Saudi Riyal',
              symbol: 'ر.س',
              enabled: true,
              rate_to_yer: 140,
              private_note: 'internal',
            },
          },
          payment_wallets: {
            jib: {
              provider: 'jib',
              name: 'Account name',
              account_number: '12345',
              enabled: true,
              access_token: 'secret',
            },
          },
        },
      },
    });
    try {
      const currencies = await request(server, 'settings/currencies');
      const wallets = await request(server, 'settings/payment_wallets');
      const jib = await request(server, 'settings/payment_wallets/jib');
      const privateWalletField = await request(
        server,
        'settings/payment_wallets/jib/access_token',
      );

      assert.equal(currencies.body.SAR.rate_to_yer, 140);
      assert.equal(currencies.body.SAR.private_note, undefined);
      assert.equal(wallets.body.jib.access_token, undefined);
      assert.equal(privateWalletField.status, 401);
      assert.deepEqual(jib.body, {
        provider: 'jib',
        name: 'Account name',
        account_number: '12345',
        enabled: true,
      });
    } finally {
      await closeServer(server);
    }
  },
);

test('customer cannot create an order through generic database writes', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      'profiles': {
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          auth_uid: 'uid-customer',
        },
      },
    },
    users: { 'customer-token': customer },
  });
  try {
    const result = await request(server, 'orders/order-1', {
      method: 'PUT',
      token: 'customer-token',
      body: {
        id: 'order-1',
        customer_id: 'customer-1',
        status: 'new',
        total: 0.01,
      },
    });

    assert.equal(result.status, 403);
    assert.equal(store.values.orders, undefined);
  } finally {
    await closeServer(server);
  }
});

test('merchant product creation always starts pending and unavailable', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'merchant-1': {
          id: 'merchant-1',
          role: 'merchant',
          auth_uid: 'uid-merchant',
        },
      },
    },
    users: {
      'merchant-token': {
        uid: 'uid-merchant',
        profile_id: 'merchant-1',
        role: 'merchant',
      },
    },
  });
  try {
    const result = await request(server, 'products/product-1', {
      method: 'PUT',
      token: 'merchant-token',
      body: {
        id: 'product-1',
        merchant_id: 'merchant-1',
        name: 'Product',
        category: 'Care',
        price: 25,
        stock: 5,
        requested_available: true,
        currency_code: 'SAR',
        image_urls: ['https://media.example.test/product.jpg'],
        available: true,
        approval_status: 'approved',
        commission_mode_override: 'fixed',
        commission_value_override: 99,
      },
    });

    assert.equal(result.status, 200);
    assert.equal(store.values.products['product-1'].approval_status, 'pending');
    assert.equal(store.values.products['product-1'].available, false);
    assert.equal(
      store.values.products['product-1'].requested_available,
      true,
    );
    assert.equal(
      store.values.products['product-1'].commission_value_override,
      null,
    );
    assert.equal(
      store.values.products['product-1'].merchant_id,
      'merchant-1',
    );
  } finally {
    await closeServer(server);
  }
});

test('merchant product creation rejects mismatched ownership and invalid prices', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'merchant-1': {
          id: 'merchant-1',
          role: 'merchant',
          auth_uid: 'uid-merchant',
        },
      },
    },
    users: {
      'merchant-token': {
        uid: 'uid-merchant',
        profile_id: 'merchant-1',
        role: 'merchant',
      },
    },
  });
  const product = {
    id: 'product-1',
    merchant_id: 'merchant-1',
    name: 'Product',
    category: 'Care',
    price: 25,
    stock: 5,
    requested_available: true,
    currency_code: 'SAR',
    image_urls: ['https://media.example.test/product.jpg'],
  };
  try {
    const mismatchedOwner = await request(server, 'products/product-1', {
      method: 'PUT',
      token: 'merchant-token',
      body: { ...product, merchant_id: 'merchant-2' },
    });
    const invalidPrice = await request(server, 'products/product-2', {
      method: 'PUT',
      token: 'merchant-token',
      body: { ...product, id: 'product-2', price: -1 },
    });

    assert.equal(mismatchedOwner.status, 403);
    assert.equal(invalidPrice.status, 403);
    assert.equal(store.values.products, undefined);
  } finally {
    await closeServer(server);
  }
});

test('merchant product updates reject negative stock', async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'merchant-1': {
          id: 'merchant-1',
          role: 'merchant',
          auth_uid: 'uid-merchant',
        },
      },
      products: {
        'product-1': {
          id: 'product-1',
          merchant_id: 'merchant-1',
          stock: 5,
        },
      },
    },
    users: {
      'merchant-token': {
        uid: 'uid-merchant',
        profile_id: 'merchant-1',
        role: 'merchant',
      },
    },
  });
  try {
    const result = await request(server, 'products/product-1', {
      method: 'PATCH',
      token: 'merchant-token',
      body: { stock: -1 },
    });

    assert.equal(result.status, 403);
    assert.equal(store.values.products['product-1'].stock, 5);
  } finally {
    await closeServer(server);
  }
});

test('checkout creates a server-priced order and customer mirror atomically',
  async () => {
    const initial = checkoutDatabase();
    initial.profiles['admin-1'] = {
      id: 'admin-1',
      role: 'admin',
      full_name: 'Admin',
    };
    const { server, store } = await startDatabaseApp({
      initial,
      users: { 'customer-token': customer },
    });
    try {
      const result = await createOrderRequest(server, {
        token: 'customer-token',
        body: checkoutBody(),
      });

      assert.equal(result.status, 201);
      assert.equal(result.body.customer_id, 'customer-1');
      assert.equal(result.body.status, 'new');
      assert.equal(result.body.subtotal, 110);
      assert.equal(result.body.shipping_fee, 75);
      assert.equal(result.body.commission, 10);
      assert.equal(result.body.total, 185);
      assert.equal(result.body.items[0].unit_price, 110);
      assert.equal(result.body.items[0].merchant_id, 'merchant-1');
      assert.deepEqual(
        store.values.customers['customer-1'].orders[result.body.id],
        result.body,
      );
      assert.equal(store.values.orders[result.body.id].status, 'new');
      assert.equal(
        store.values.notifications[`order-${result.body.id}-new`]
          .profile_id,
        'customer-1',
      );
      const safeOrderId = result.body.id.replace(/[^a-zA-Z0-9_-]/g, '_');
      assert.equal(
        store.values.notifications[
          `profile-admin-1-order-${safeOrderId}-created`
        ].recipient_role,
        'admin',
      );
      assert.equal(
        store.reads.filter((path) => path === 'products').length,
        0,
      );
      assert.equal(
        store.queries.filter((query) => query.path === 'profiles').length,
        3,
      );
      assert.equal(
        store.reads.filter((path) => path === 'profiles').length,
        3,
      );
      assert.ok(store.reads.includes('products/product-1'));
      assert.ok(store.reads.includes('profiles/merchant-1'));
    } finally {
      await closeServer(server);
    }
  },
);

test('checkout rejects when the selected address has no saved coordinates',
  async () => {
    const { server, store } = await startDatabaseApp({
      initial: checkoutDatabase({ addressCoordinates: null }),
      users: { 'customer-token': customer },
    });
    try {
      const result = await createOrderRequest(server, {
        token: 'customer-token',
        body: checkoutBody(),
      });

      assert.equal(result.status, 422);
      assert.equal(result.body.error_code, 'delivery_coordinates_required');
      assert.equal(store.values.orders, undefined);
    } finally {
      await closeServer(server);
    }
  },
);

test('checkout rejects client price changes and does not create an order',
  async () => {
    const { server, store } = await startDatabaseApp({
      initial: checkoutDatabase(),
      users: { 'customer-token': customer },
    });
    try {
      const result = await createOrderRequest(server, {
        token: 'customer-token',
        body: checkoutBody({ subtotal: 1 }),
      });

      assert.equal(result.status, 409);
      assert.equal(result.body.error_code, 'checkout_price_changed');
      assert.equal(store.values.orders, undefined);
    } finally {
      await closeServer(server);
    }
  },
);

test('checkout validates wallet settings and creates pending-payment orders',
  async () => {
    const initial = checkoutDatabase();
    initial.settings.payment_wallets.bank = {
      provider: 'Test Bank',
      name: 'Account name',
      account_number: '12345',
      enabled: true,
    };
    const { server } = await startDatabaseApp({
      initial,
      users: { 'customer-token': customer },
    });
    try {
      const result = await createOrderRequest(server, {
        token: 'customer-token',
        body: checkoutBody({
          payment_method: 'wallet',
          payment_wallet_id: 'bank',
        }),
      });

      assert.equal(result.status, 201);
      assert.equal(result.body.status, 'pending_payment');
      assert.equal(result.body.payment_wallet_id, 'bank');
      assert.equal(result.body.payment_wallet_name, 'Test Bank');
    } finally {
      await closeServer(server);
    }
  },
);

test('checkout converts fixed discounts and commissions using the saved rate',
  async () => {
    const initial = checkoutDatabase();
    initial.products['product-1'].currency_code = 'SAR';
    initial.products['product-1'].discount_mode = 'fixed';
    initial.products['product-1'].discount_value = 5;
    initial.settings.currencies.SAR = {
      code: 'SAR',
      enabled: true,
      rate_to_yer: 140,
      symbol: 'ر.س',
    };
    const { server } = await startDatabaseApp({
      initial,
      users: { 'customer-token': customer },
    });
    try {
      const result = await createOrderRequest(server, {
        token: 'customer-token',
        body: checkoutBody({
          subtotal: 14630,
          commission: 1330,
        }),
      });

      assert.equal(result.status, 201);
      assert.equal(result.body.items[0].unit_price, 104.5);
      assert.equal(result.body.items[0].total_yer, 14630);
      assert.equal(result.body.commission, 1330);
    } finally {
      await closeServer(server);
    }
  },
);

test('payment proof submission updates the proof and order atomically', async () => {
  const initial = checkoutDatabase();
  initial.orders = {
    'order-1': {
      id: 'order-1',
      order_number: '123456',
      customer_id: 'customer-1',
      status: 'pending_payment',
      payment_method: 'wallet',
      payment_wallet_id: 'wallet-1',
    },
  };
  initial.customers = {
    'customer-1': {
      orders: { 'order-1': initial.orders['order-1'] },
    },
  };
  const originalRepository = process.env.GITHUB_REPOSITORY;
  process.env.GITHUB_REPOSITORY = 'owner/repository';
  const { server, store } = await startDatabaseApp({
    initial,
    users: { 'customer-token': customer },
  });
  try {
    const result = await submitPaymentProofRequest(server);

    assert.equal(result.status, 201);
    assert.equal(result.body.data.uploaded_by, 'customer-1');
    assert.equal(result.body.data.status, 'pending');
    assert.equal(result.body.order.status, 'awaiting_confirmation');
    assert.equal(result.body.order.payment_proof_id, result.body.data.id);
    assert.deepEqual(
      store.values.payment_proofs[result.body.data.id],
      result.body.data,
    );
    assert.equal(
      store.values.customers['customer-1'].orders['order-1'].status,
      'awaiting_confirmation',
    );
    assert.equal(
      store.values.notifications['order-order-1-awaiting-confirmation']
        .profile_id,
      'customer-1',
    );
  } finally {
    await closeServer(server);
    if (originalRepository === undefined) {
      delete process.env.GITHUB_REPOSITORY;
    } else {
      process.env.GITHUB_REPOSITORY = originalRepository;
    }
  }
});

test('product image maintenance is admin-only and validates batch requests',
  async () => {
    let migrationArguments;
    const { server } = await startDatabaseApp({
      initial: {
        auth_index: {
          'admin-uid': { profile_id: 'admin-profile' },
          'customer-uid': { profile_id: 'customer-profile' },
        },
        profiles: {
          'admin-profile': {
            id: 'admin-profile',
            auth_uid: 'admin-uid',
            role: 'admin',
          },
          'customer-profile': {
            id: 'customer-profile',
            auth_uid: 'customer-uid',
            role: 'customer',
          },
        },
      },
      users: {
        'admin-token': {
          uid: 'admin-uid',
          profile_id: 'admin-profile',
          role: 'admin',
        },
        'customer-token': {
          uid: 'customer-uid',
          profile_id: 'customer-profile',
          role: 'customer',
        },
      },
      runProductImageMigrationBatch: async (options) => {
        migrationArguments = options;
        return {
          dry_run: options.dryRun,
          scanned_products: 10,
          legacy_images_found: 2,
          migrated_products: 0,
          failures: 0,
          failed_products: [],
          next_cursor: 'product-10',
          done: false,
        };
      },
    });

    try {
      const preview = await productImageMaintenanceRequest(server, {
        body: { dry_run: true, cursor: 'product-0' },
      });
      assert.equal(preview.status, 200);
      assert.equal(preview.body.success, true);
      assert.equal(preview.body.legacy_images_found, 2);
      assert.equal(migrationArguments.cursor, 'product-0');
      assert.equal(migrationArguments.dryRun, true);

      const forbidden = await productImageMaintenanceRequest(server, {
        token: 'customer-token',
      });
      assert.equal(forbidden.status, 403);

      const invalid = await productImageMaintenanceRequest(server, {
        body: { dry_run: 'false' },
      });
      assert.equal(invalid.status, 400);
    } finally {
      await closeServer(server);
    }
  },
);

test('payment proof submission rejects untrusted images and orders', async () => {
  const initial = checkoutDatabase();
  initial.orders = {
    'order-1': {
      id: 'order-1',
      customer_id: 'another-customer',
      status: 'pending_payment',
      payment_method: 'wallet',
      payment_wallet_id: 'wallet-1',
    },
  };
  const originalRepository = process.env.GITHUB_REPOSITORY;
  process.env.GITHUB_REPOSITORY = 'owner/repository';
  const { server, store } = await startDatabaseApp({
    initial,
    users: { 'customer-token': customer },
  });
  try {
    const untrustedImage = await submitPaymentProofRequest(server, {
      body: { image_url: 'https://example.test/receipt.jpg' },
    });
    assert.equal(untrustedImage.status, 400);
    assert.equal(untrustedImage.body.error_code, 'invalid_receipt_image');

    const unownedOrder = await submitPaymentProofRequest(server);
    assert.equal(unownedOrder.status, 403);
    assert.equal(unownedOrder.body.error_code, 'order_not_owned');
    assert.equal(store.values.payment_proofs, undefined);
  } finally {
    await closeServer(server);
    if (originalRepository === undefined) {
      delete process.env.GITHUB_REPOSITORY;
    } else {
      process.env.GITHUB_REPOSITORY = originalRepository;
    }
  }
});

test('customer payment method changes update the order and mirror', async () => {
  const initial = checkoutDatabase();
  initial.orders = {
    'order-1': {
      id: 'order-1',
      order_number: '123456',
      customer_id: 'customer-1',
      status: 'pending_payment',
      payment_method: 'wallet',
      payment_wallet_id: 'wallet-1',
      payment_wallet_name: 'محفظة الهاتف',
    },
  };
  initial.customers = {
    'customer-1': {
      orders: { 'order-1': initial.orders['order-1'] },
    },
  };
  const { server, store } = await startDatabaseApp({
    initial,
    users: { 'customer-token': customer },
  });
  try {
    const result = await updatePaymentMethodRequest(server, {
      body: {
        payment_method: 'cash_on_delivery',
        status: 'delivered',
      },
    });

    assert.equal(result.status, 200);
    assert.equal(result.body.status, 'new');
    assert.equal(result.body.payment_method, 'cash_on_delivery');
    assert.equal(result.body.payment_wallet_id, null);
    assert.equal(result.body.payment_wallet_name, null);
    assert.equal(
      store.values.customers['customer-1'].orders['order-1'].status,
      'new',
    );
    assert.equal(store.values.orders['order-1'].status, 'new');
    assert.equal(
      store.values.notifications['order-order-1-new'].profile_id,
      'customer-1',
    );
  } finally {
    await closeServer(server);
  }
});

test('customer payment method changes validate wallet and proof state', async () => {
  const initial = checkoutDatabase();
  initial.settings.payment_wallets.wallet1 = {
    provider: 'Test Wallet',
    name: 'Account name',
    account_number: '12345',
    enabled: true,
  };
  initial.orders = {
    'order-1': {
      id: 'order-1',
      customer_id: 'customer-1',
      status: 'new',
      payment_method: 'cash_on_delivery',
    },
    'order-2': {
      id: 'order-2',
      customer_id: 'customer-1',
      status: 'pending_payment',
      payment_method: 'wallet',
      payment_wallet_id: 'wallet1',
      payment_proof_id: 'proof-1',
    },
  };
  const { server, store } = await startDatabaseApp({
    initial,
    users: { 'customer-token': customer },
  });
  try {
    const selectedWallet = await updatePaymentMethodRequest(server, {
      body: {
        payment_method: 'wallet',
        payment_wallet_id: 'wallet1',
      },
    });
    assert.equal(selectedWallet.status, 200);
    assert.equal(selectedWallet.body.status, 'pending_payment');
    assert.equal(selectedWallet.body.payment_wallet_name, 'Test Wallet');

    const invalidWallet = await updatePaymentMethodRequest(server, {
      body: {
        payment_method: 'wallet',
        payment_wallet_id: 'missing',
      },
    });
    assert.equal(invalidWallet.status, 400);
    assert.equal(invalidWallet.body.error_code, 'payment_wallet_unavailable');

    const lockedOrder = await updatePaymentMethodRequest(server, {
      orderId: 'order-2',
    });
    assert.equal(lockedOrder.status, 409);
    assert.equal(lockedOrder.body.error_code, 'payment_method_locked');
    assert.equal(
      store.values.orders['order-2'].payment_method,
      'wallet',
    );
  } finally {
    await closeServer(server);
  }
});

test('refund requests are server-snapshotted and written to both indexes', async () => {
  const initial = checkoutDatabase();
  initial.profiles['customer-1'] = {
    ...initial.profiles['customer-1'],
    full_name: 'عميل الاختبار',
    phone: '+967700000001',
    address: 'شارع التحرير',
  };
  initial.profiles['merchant-1'] = {
    ...initial.profiles['merchant-1'],
    full_name: 'صاحب المتجر',
    phone: '+967700000002',
    email: 'merchant@example.com',
    is_verified: true,
  };
  initial.products['product-1'].merchant_claimed_original_price = 90;
  initial.orders = {
    'order-1': {
      id: 'order-1',
      customer_id: 'customer-1',
      status: 'delivered',
      created_at: '2026-10-01T10:00:00.000Z',
      payment_method: 'cash_on_delivery',
      subtotal: 300,
      shipping_fee: 20,
      total: 320,
      delivery_address: 'شارع التحرير',
      items: [{
        product_id: 'product-1',
        product_name: 'قميص وقت الشراء',
        product_category: 'ملابس',
        product_description: 'وصف وقت الشراء',
        merchant_id: 'merchant-1',
        merchant_name: 'متجر النخبة',
        unit_price: 150,
        merchant_claimed_original_price: 90,
        quantity: 2,
        total: 300,
        currency_symbol: 'ر.ي',
      }],
    },
  };
  const { server, store } = await startDatabaseApp({
    initial,
    users: { 'customer-token': customer },
  });
  try {
    const result = await createRefundRequest(server);

    assert.equal(result.status, 201);
    assert.equal(result.body.data.customer_id, 'customer-1');
    assert.equal(result.body.data.customer_claimed_amount, 300);
    assert.equal(result.body.data.merchant_claimed_total, 180);
    assert.equal(result.body.data.product_snapshot.name, 'قميص وقت الشراء');
    assert.equal(result.body.data.merchant_snapshot.shop_name, 'متجر النخبة');
    assert.deepEqual(
      store.values.refund_requests[result.body.data.id],
      result.body.data,
    );
    assert.deepEqual(
      store.values.customers['customer-1'].refund_requests[result.body.data.id],
      result.body.data,
    );

    const duplicate = await createRefundRequest(server);
    assert.equal(duplicate.status, 409);

    const forgedWrite = await request(
      server,
      'customers/customer-1/refund_requests/forged',
      {
        method: 'PUT',
        token: 'customer-token',
        body: { customer_id: 'another-customer', status: 'approved' },
      },
    );
    assert.equal(forgedWrite.status, 403);
    assert.equal(
      store.values.customers['customer-1'].refund_requests.forged,
      undefined,
    );
  } finally {
    await closeServer(server);
  }
});

test('refund creation rejects unowned orders and invalid item indexes', async () => {
  const initial = checkoutDatabase();
  initial.orders = {
    'order-1': {
      id: 'order-1',
      customer_id: 'another-customer',
      items: [{ product_id: 'product-1', quantity: 1 }],
    },
    'order-2': {
      id: 'order-2',
      customer_id: 'customer-1',
      items: [{ product_id: 'product-1', quantity: 1 }],
    },
  };
  const { server, store } = await startDatabaseApp({
    initial,
    users: { 'customer-token': customer },
  });
  try {
    const unowned = await createRefundRequest(server, {
      body: {
        order_id: 'order-1',
        item_index: 0,
        reason: 'المنتج تالف',
      },
    });
    assert.equal(unowned.status, 403);

    const invalidIndex = await createRefundRequest(server, {
      body: {
        order_id: 'order-2',
        item_index: 3,
        reason: 'المنتج تالف',
      },
    });
    assert.equal(invalidIndex.status, 400);
    assert.equal(store.values.refund_requests, undefined);
  } finally {
    await closeServer(server);
  }
});

test('admin refund review validates amount and updates both indexes', async () => {
  const initial = {
    profiles: {
      'admin-1': {
        id: 'admin-1',
        role: 'admin',
        auth_uid: 'uid-admin',
      },
      'customer-1': {
        id: 'customer-1',
        role: 'customer',
        auth_uid: 'uid-customer',
      },
    },
    refund_requests: {
      'refund-1': {
        id: 'refund-1',
        customer_id: 'customer-1',
        customer_claimed_amount: 100,
        status: 'pending',
      },
    },
    customers: {
      'customer-1': {
        refund_requests: {
          'refund-1': {
            id: 'refund-1',
            customer_id: 'customer-1',
            customer_claimed_amount: 100,
            status: 'pending',
          },
        },
      },
    },
  };
  const { server, store } = await startDatabaseApp({
    initial,
    users: {
      'customer-token': customer,
      'admin-token': {
        uid: 'uid-admin',
        profile_id: 'admin-1',
        role: 'admin',
      },
    },
  });
  try {
    const customerReview = await reviewRefundRequest(server, {
      token: 'customer-token',
    });
    assert.equal(customerReview.status, 403);

    const genericAdminWrite = await request(
      server,
      'refund_requests/refund-1',
      {
        method: 'PUT',
        token: 'admin-token',
        body: { status: 'approved', approved_amount: 1000 },
      },
    );
    assert.equal(genericAdminWrite.status, 403);

    const excessiveAmount = await reviewRefundRequest(server, {
      body: {
        status: 'approved',
        approved_amount: 101,
        admin_note: 'مبلغ زائد',
        reviewed_by: 'forged-admin',
      },
    });
    assert.equal(excessiveAmount.status, 400);
    assert.equal(store.values.refund_requests['refund-1'].status, 'pending');

    const inReview = await reviewRefundRequest(server, {
      body: { status: 'under_review', admin_note: 'قيد الفحص' },
    });
    assert.equal(inReview.status, 200);
    assert.equal(inReview.body.data.status, 'under_review');

    const approved = await reviewRefundRequest(server);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.data.status, 'approved');
    assert.equal(approved.body.data.approved_amount, 80);
    assert.equal(approved.body.data.reviewed_by, 'admin-1');
    assert.equal(
      store.values.customers['customer-1'].refund_requests['refund-1']
        .approved_amount,
      80,
    );

    const repeated = await reviewRefundRequest(server);
    assert.equal(repeated.status, 409);
  } finally {
    await closeServer(server);
  }
});

test('admin payment proof review validates and updates all records', async () => {
  const initial = {
    profiles: {
      'admin-1': {
        id: 'admin-1',
        role: 'admin',
        auth_uid: 'uid-admin',
      },
      'customer-1': {
        id: 'customer-1',
        role: 'customer',
        auth_uid: 'uid-customer',
      },
    },
    payment_proofs: {
      'proof-1': {
        id: 'proof-1',
        order_id: 'order-1',
        uploaded_by: 'customer-1',
        status: 'pending',
        image_url: 'https://example.test/receipt.png',
      },
      'proof-2': {
        id: 'proof-2',
        order_id: 'order-2',
        uploaded_by: 'customer-1',
        status: 'pending',
      },
      'proof-3': {
        id: 'proof-3',
        order_id: 'order-3',
        uploaded_by: 'customer-1',
        status: 'pending',
      },
    },
    orders: {
      'order-1': {
        id: 'order-1',
        customer_id: 'customer-1',
        payment_proof_id: 'proof-1',
        status: 'awaiting_confirmation',
      },
      'order-2': {
        id: 'order-2',
        customer_id: 'customer-1',
        payment_proof_id: 'proof-2',
        status: 'awaiting_confirmation',
      },
      'order-3': {
        id: 'order-3',
        customer_id: 'customer-1',
        payment_proof_id: 'different-proof',
        status: 'awaiting_confirmation',
      },
    },
    customers: {
      'customer-1': {
        orders: {
          'order-1': { id: 'order-1', status: 'awaiting_confirmation' },
          'order-2': { id: 'order-2', status: 'awaiting_confirmation' },
          'order-3': { id: 'order-3', status: 'awaiting_confirmation' },
        },
      },
    },
  };
  const { server, store } = await startDatabaseApp({
    initial,
    users: {
      'customer-token': customer,
      'admin-token': {
        uid: 'uid-admin',
        profile_id: 'admin-1',
        role: 'admin',
      },
    },
  });
  try {
    const customerReview = await reviewPaymentProof(server, {
      token: 'customer-token',
    });
    assert.equal(customerReview.status, 403);

    const genericAdminWrite = await request(
      server,
      'payment_proofs/proof-1',
      {
        method: 'PUT',
        token: 'admin-token',
        body: { status: 'approved' },
      },
    );
    assert.equal(genericAdminWrite.status, 403);

    const invalidStatus = await reviewPaymentProof(server, {
      body: { status: 'approved;admin' },
    });
    assert.equal(invalidStatus.status, 400);

    const approved = await reviewPaymentProof(server);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.data.status, 'approved');
    assert.equal(approved.body.data.reviewed_by, 'admin-1');
    assert.equal(approved.body.order.status, 'new');
    assert.equal(
      store.values.customers['customer-1'].orders['order-1'].status,
      'new',
    );
    assert.equal(
      store.values.notifications['order-order-1-new'].profile_id,
      'customer-1',
    );

    const repeated = await reviewPaymentProof(server);
    assert.equal(repeated.status, 409);

    const rejected = await reviewPaymentProof(server, {
      proofId: 'proof-2',
      body: { status: 'rejected', review_note: 'الإيصال غير واضح' },
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.order.status, 'cancelled');
    assert.equal(rejected.body.order.cancelled_by, 'admin');
    assert.equal(
      store.values.customers['customer-1'].orders['order-2'].status,
      'cancelled',
    );

    const mismatchedOrder = await reviewPaymentProof(server, {
      proofId: 'proof-3',
    });
    assert.equal(mismatchedOrder.status, 409);
    assert.equal(store.values.payment_proofs['proof-3'].status, 'pending');
  } finally {
    await closeServer(server);
  }
});

test('merchant withdrawals use server balance and admin-only status transitions', async () => {
  const fourDaysAgo = new Date(
    Date.now() - 4 * 24 * 60 * 60 * 1000,
  ).toISOString();
  const initial = {
    profiles: {
      'merchant-1': {
        id: 'merchant-1',
        role: 'merchant',
        auth_uid: 'uid-merchant',
      },
      'merchant-2': {
        id: 'merchant-2',
        role: 'merchant',
        auth_uid: 'uid-merchant-2',
      },
      'admin-1': {
        id: 'admin-1',
        role: 'admin',
        auth_uid: 'uid-admin',
      },
      'customer-1': {
        id: 'customer-1',
        role: 'customer',
        auth_uid: 'uid-customer',
      },
    },
    products: {
      'product-1': { id: 'product-1', merchant_id: 'merchant-1' },
    },
    orders: {
      'delivered-order': {
        id: 'delivered-order',
        status: 'delivered',
        created_at: fourDaysAgo,
        items: [
          {
            product_id: 'product-1',
            quantity: 1,
            base_unit_price_yer: 200,
            total_yer: 230,
          },
        ],
      },
      'new-order': {
        id: 'new-order',
        status: 'new',
        items: [
          {
            product_id: 'product-1',
            quantity: 1,
            base_unit_price_yer: 1000,
            total_yer: 1200,
          },
        ],
      },
    },
    merchant_withdrawals: {
      'merchant-1': {
        'old-pending': {
          id: 'old-pending',
          merchant_id: 'merchant-1',
          amount: 30,
          status: 'pending',
        },
        'old-rejected': {
          id: 'old-rejected',
          merchant_id: 'merchant-1',
          amount: 70,
          status: 'rejected',
        },
      },
    },
    merchant_withdrawal_requests: {
      'old-pending': {
        id: 'old-pending',
        merchant_id: 'merchant-1',
        amount: 30,
        status: 'pending',
      },
    },
  };
  const { server, store } = await startDatabaseApp({
    initial,
    users: {
      'merchant-token': {
        uid: 'uid-merchant',
        profile_id: 'merchant-1',
        role: 'merchant',
      },
      'customer-token': customer,
      'admin-token': {
        uid: 'uid-admin',
        profile_id: 'admin-1',
        role: 'admin',
      },
    },
  });
  try {
    const ownWithdrawals = await request(
      server,
      'merchant_withdrawals/merchant-1',
      { token: 'merchant-token' },
    );
    assert.equal(ownWithdrawals.status, 200);
    const otherWithdrawals = await request(
      server,
      'merchant_withdrawals/merchant-2',
      { token: 'merchant-token' },
    );
    assert.equal(otherWithdrawals.status, 403);

    const insufficient = await createMerchantWithdrawal(server, {
      body: {
        amount: 171,
        account_name: 'محفظة التاجر',
        account_number: '700123456',
      },
    });
    assert.equal(insufficient.status, 409);

    const customerRequest = await createMerchantWithdrawal(server, {
      token: 'customer-token',
    });
    assert.equal(customerRequest.status, 403);

    const genericAdminWrite = await request(
      server,
      'merchant_withdrawal_requests/old-pending',
      {
        method: 'PUT',
        token: 'admin-token',
        body: { status: 'paid' },
      },
    );
    assert.equal(genericAdminWrite.status, 403);
    const genericMerchantWrite = await request(
      server,
      'merchant_withdrawals/merchant-1/old-pending',
      {
        method: 'PUT',
        token: 'merchant-token',
        body: { status: 'paid' },
      },
    );
    assert.equal(genericMerchantWrite.status, 403);

    const unauthorizedReview = await reviewMerchantWithdrawal(server, {
      requestId: 'old-pending',
      token: 'merchant-token',
    });
    assert.equal(unauthorizedReview.status, 403);

    const created = await createMerchantWithdrawal(server, {
      body: {
        amount: 100,
        account_name: ' محفظة التاجر ',
        account_number: ' 700123456 ',
        merchant_id: 'merchant-2',
        currency_symbol: 'ر.س',
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.merchant_id, 'merchant-1');
    assert.equal(created.body.data.currency_symbol, 'ر.ي');
    assert.equal(created.body.data.amount, 100);
    assert.equal(created.body.withdrawable_balance, 70);
    assert.equal(created.body.data.account_name, 'محفظة التاجر');
    const requestId = created.body.data.id;
    assert.deepEqual(
      store.values.merchant_withdrawals['merchant-1'][requestId],
      store.values.merchant_withdrawal_requests[requestId],
    );

    const approved = await reviewMerchantWithdrawal(server, {
      requestId,
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.data.status, 'approved');
    assert.equal(approved.body.data.reviewed_by, 'admin-1');

    const rejectedAfterApproval = await reviewMerchantWithdrawal(server, {
      requestId,
      body: { status: 'rejected' },
    });
    assert.equal(rejectedAfterApproval.status, 409);

    const paid = await reviewMerchantWithdrawal(server, {
      requestId,
      body: { status: 'paid' },
    });
    assert.equal(paid.status, 200);
    assert.equal(paid.body.data.paid_by, 'admin-1');
    assert.equal(
      store.values.merchant_withdrawals['merchant-1'][requestId].status,
      'paid',
    );

    const repeated = await reviewMerchantWithdrawal(server, {
      requestId,
      body: { status: 'paid' },
    });
    assert.equal(repeated.status, 409);

    const concurrentRequests = await Promise.all([
      createMerchantWithdrawal(server, {
        body: {
          amount: 40,
          account_name: 'محفظة التاجر',
          account_number: '700123456',
        },
      }),
      createMerchantWithdrawal(server, {
        body: {
          amount: 40,
          account_name: 'محفظة التاجر',
          account_number: '700123456',
        },
      }),
    ]);
    assert.deepEqual(
      concurrentRequests.map((result) => result.status).sort(),
      [201, 409],
    );
  } finally {
    await closeServer(server);
  }
});

test('dispatchers resolve their server profile and receive scoped dispatch access',
    async () => {
  const { server, store } = await startDatabaseApp({
    initial: {
      profiles: {
        'dispatcher-profile': {
          id: 'dispatcher-profile',
          role: 'manager',
          auth_uid: 'uid-dispatcher',
          full_name: 'Dispatch Manager',
        },
        'central-profile': {
          id: 'central-profile',
          role: 'central_dispatcher',
          auth_uid: 'uid-central',
          full_name: 'Central Dispatcher',
        },
        'driver-1': {
          id: 'driver-1',
          role: 'driver',
          full_name: 'Available Driver',
          phone: '+967700000001',
          is_available: true,
          vehicle_type: 'motorcycle',
          license_photo: 'private-license-url',
        },
        'driver-2': {
          id: 'driver-2',
          role: 'driver',
          full_name: 'Unavailable Driver',
          phone: '+967700000002',
          is_available: false,
        },
        'driver-archived': {
          id: 'driver-archived',
          role: 'driver',
          full_name: 'Archived Driver',
          phone: '+967700000006',
          is_available: true,
          is_archived: true,
        },
        'customer-1': {
          id: 'customer-1',
          role: 'customer',
          full_name: 'Order Customer',
          phone: '+967700000003',
          address: 'Dispatch address',
          password_hash: 'private-customer-data',
        },
        'unrelated-customer': {
          id: 'unrelated-customer',
          role: 'customer',
          full_name: 'Unrelated Customer',
          phone: '+967700000004',
        },
        'merchant-1': {
          id: 'merchant-1',
          role: 'merchant',
          full_name: 'Order Merchant',
          phone: '+967700000005',
          shop_name: 'Shop',
          password_hash: 'private-merchant-data',
        },
      },
      auth_index: {
        'uid-dispatcher': {
          profile_id: 'dispatcher-profile',
          role: 'manager',
        },
        'uid-central': {
          profile_id: 'central-profile',
          role: 'central_dispatcher',
        },
      },
      orders: {
        'order-1': {
          id: 'order-1',
          status: 'preparing',
          customer_id: 'customer-1',
          merchant_id: 'merchant-1',
          driver_id: '',
          driver_phone: '',
          driver_name: 'غير مخصص',
          courier_name: 'غير مخصص',
        },
        'order-2': {
          id: 'order-2',
          status: 'accepted',
          customer_id: 'customer-1',
          driver_id: '',
          driver_phone: '',
          driver_name: 'غير مخصص',
          courier_name: 'غير مخصص',
        },
        'order-3': {
          id: 'order-3',
          status: 'confirmed',
          customer_id: 'customer-1',
          driver_id: '',
          driver_phone: '',
          driver_name: 'غير مخصص',
          courier_name: 'غير مخصص',
        },
      },
      dispatcher_starred_orders: {
        'dispatcher-profile': {},
      },
    },
    users: {
      'dispatcher-token': {
        uid: 'uid-dispatcher',
        profile_id: 'stale-local-dispatcher-id',
        role: 'manager',
      },
      'central-token': {
        uid: 'uid-central',
        profile_id: 'stale-central-id',
        role: 'central_dispatcher',
      },
    },
  });

  try {
    const orders = await request(server, 'orders', {
      token: 'dispatcher-token',
    });
    assert.equal(orders.status, 200);
    assert.ok(orders.body['order-1']);

    const profiles = await request(server, 'profiles', {
      token: 'dispatcher-token',
    });
    assert.equal(profiles.status, 200);
    assert.deepEqual(Object.keys(profiles.body).sort(), [
      'customer-1',
      'driver-1',
      'driver-2',
      'merchant-1',
    ]);
    assert.equal(profiles.body['driver-1'].license_photo, undefined);
    assert.equal(profiles.body['customer-1'].password_hash, undefined);
    assert.equal(profiles.body['merchant-1'].password_hash, undefined);
    assert.equal(profiles.body['unrelated-customer'], undefined);

    const ownStars = await request(
      server,
      'dispatcher_starred_orders/dispatcher-profile',
      { token: 'dispatcher-token' },
    );
    const otherStars = await request(
      server,
      'dispatcher_starred_orders/central-profile',
      { token: 'dispatcher-token' },
    );
    assert.equal(ownStars.status, 200);
    assert.equal(otherStars.status, 403);

    const starOtherDispatcher = await request(
      server,
      'dispatcher_starred_orders/central-profile',
      {
        method: 'PATCH',
        token: 'dispatcher-token',
        body: { 'order-1': true },
      },
    );
    assert.equal(starOtherDispatcher.status, 403);

    const starred = await request(
      server,
      'dispatcher_starred_orders/dispatcher-profile',
      {
        method: 'PATCH',
        token: 'dispatcher-token',
        body: { 'order-1': true },
      },
    );
    assert.equal(starred.status, 200);
    assert.equal(
      store.values.dispatcher_starred_orders['dispatcher-profile']['order-1'],
      true,
    );

    const originalOrder = store.values.orders['order-1'];
    const assigned = await request(server, 'orders/order-1', {
      method: 'PUT',
      token: 'dispatcher-token',
      body: {
        ...originalOrder,
        driver_id: 'driver-1',
        driver_phone: 'forged-phone',
        driver_name: 'Forged Name',
        courier_name: 'Forged Name',
        driver_status: 'assigned',
        driver_assigned_at: 'client-time',
        dispatcher_id: 'stale-local-dispatcher-id',
        dispatcher_name: 'Forged Dispatcher',
        dispatcher_assigned_at: 'client-time',
        eta: 'soon',
      },
    });
    assert.equal(assigned.status, 200);
    assert.equal(store.values.orders['order-1'].dispatcher_id,
      'dispatcher-profile');
    assert.equal(store.values.orders['order-1'].dispatcher_name,
      'Dispatch Manager');
    assert.equal(store.values.orders['order-1'].driver_name,
      'Available Driver');
    assert.equal(store.values.orders['order-1'].driver_phone,
      '+967700000001');
    assert.notEqual(
      store.values.orders['order-1'].dispatcher_assigned_at,
      'client-time',
    );

    const unavailableAssignment = await request(server, 'orders/order-2', {
      method: 'PUT',
      token: 'dispatcher-token',
      body: {
        ...store.values.orders['order-2'],
        driver_id: 'driver-2',
        driver_phone: '+967700000002',
        driver_name: 'Unavailable Driver',
        courier_name: 'Unavailable Driver',
        driver_status: 'assigned',
      },
    });
    assert.equal(unavailableAssignment.status, 403);
    assert.equal(store.values.orders['order-2'].driver_id, '');

    const archivedAssignment = await request(server, 'orders/order-3', {
      method: 'PUT',
      token: 'dispatcher-token',
      body: {
        ...store.values.orders['order-3'],
        driver_id: 'driver-archived',
        driver_phone: '+967700000006',
        driver_name: 'Archived Driver',
        courier_name: 'Archived Driver',
        driver_status: 'assigned',
      },
    });
    assert.equal(archivedAssignment.status, 403);
    assert.equal(store.values.orders['order-3'].driver_id, '');

    const centralOrders = await request(server, 'orders', {
      token: 'central-token',
    });
    assert.equal(centralOrders.status, 200);
  } finally {
    await closeServer(server);
  }
});
