const crypto = require('crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const accountsRouter = require('../routes/accounts');

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

function normalizeTestPhone(phone) {
  return String(phone ?? '').replace(/\D/g, '');
}

async function requestDeletion(
  data,
  profileId,
  requesterPhone,
  password,
  deleteAuthUser,
) {
  const authDeletions = [];
  const mediaDeletions = [];
  const updates = [];
  const dependencies = {
    verifyIdToken: async () => {
      const requester = Object.entries(data.profiles ?? {})
        .find(([, value]) => normalizeTestPhone(value.phone) ===
          normalizeTestPhone(requesterPhone));
      const [requesterKey, profile] = requester ?? [];
      return {
        uid: String(profile?.auth_uid ?? profile?.authUid ?? requesterKey ?? '')
          .trim(),
      };
    },
    read: async (path) => structuredClone(pathValue(data, path) ?? {}),
    update: async (changes) => {
      updates.push(changes);
      for (const [path, value] of Object.entries(changes)) {
        setPath(data, path, value);
      }
    },
    deleteAuthUser: deleteAuthUser ?? (async (uid) => authDeletions.push(uid)),
    deleteAccountMedia: async (account) => mediaDeletions.push(account),
  };
  const app = express();
  app.use(express.json());
  app.use('/accounts', accountsRouter.createAccountsRouter(dependencies));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));

  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/accounts/${profileId}`,
      {
        method: 'DELETE',
        headers: {
          'Authorization': 'Bearer test-account-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requester_phone: requesterPhone,
          requester_password: password,
        }),
      },
    );
    return {
      status: response.status,
      body: await response.json(),
      authDeletions,
      mediaDeletions,
      updates,
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function submitPublicDeletionRequests(payloads, submit) {
  const dependencies = {
    read: async () => {
      throw new Error('Public deletion requests must not look up accounts');
    },
    update: async () => {},
    deleteAuthUser: async () => {},
    submitDeletionRequest: submit,
  };
  const app = express();
  app.use(express.json());
  app.use('/accounts', accountsRouter.createAccountsRouter(dependencies));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));

  try {
    const responses = [];
    for (const payload of payloads) {
      const response = await fetch(
        `http://127.0.0.1:${server.address().port}/accounts/deletion-requests`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      responses.push({
        status: response.status,
        body: await response.json(),
      });
    }
    return responses;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function pathValue(root, path) {
  return path.split('/').reduce((value, key) => value?.[key], root);
}

function setPath(root, path, value) {
  const keys = path.split('/');
  const last = keys.pop();
  let parent = root;
  for (const key of keys) parent = parent[key] ??= {};
  if (value === null) delete parent[last];
  else parent[last] = value;
}

function profiles(requesterRole, targetRole = requesterRole) {
  return {
    requester: {
      id: 'requester',
      phone: '771111111',
      role: requesterRole,
      password_hash: hashPassword('correct horse'),
    },
    target: {
      id: 'target',
      phone: '772222222',
      role: targetRole,
      password_hash: hashPassword('target password'),
      auth_uid: 'target-auth-uid',
    },
  };
}

test('customer deletion is blocked while any order is not delivered or cancelled', async () => {
  const data = {
    profiles: {
      customer: {
        id: 'customer',
        phone: '771111111',
        role: 'customer',
        password_hash: hashPassword('correct horse'),
      },
    },
    orders: {
      order1: { customer_id: 'customer', status: 'new' },
    },
  };

  const result = await requestDeletion(data, 'customer', '771111111', 'correct horse');

  assert.equal(result.status, 409);
  assert.equal(result.body.error_code, 'customer_active_orders');
  assert.ok(data.profiles.customer);
  assert.deepEqual(result.authDeletions, []);
});

test('customer can delete after all orders are delivered or cancelled', async () => {
  const data = {
    profiles: {
      customer: {
        id: 'customer',
        phone: '771111111',
        role: 'customer',
        password_hash: hashPassword('correct horse'),
        auth_uid: 'customer-auth-uid',
      },
    },
    auth_index: {
      'customer-auth-uid': { phone: '771111111' },
    },
    customers: {
      customer: {
        orders: {
          order1: { customer_id: 'customer', status: 'cancelled' },
        },
      },
    },
    orders: {
      order2: { customer_id: 'customer', status: 'delivered' },
    },
    notifications: {
      customerNotification: {
        profile_id: 'customer',
        order_id: 'order2',
      },
      otherNotification: {
        profile_id: 'other',
        order_id: 'order2',
      },
    },
    auth_switch_sessions: {
      session1: { uid: 'customer-auth-uid', profile_id: 'customer' },
      otherSession: { uid: 'other-auth-uid', profile_id: 'other' },
    },
    refund_requests: {
      refund1: { customer_id: 'customer', reason: 'Damaged' },
      refund2: { customer_id: 'other', reason: 'Other' },
    },
    product_ratings: {
      product1: {
        customer: {
          customer_id: 'customer',
          rating: 5,
          comment: 'Personal comment',
        },
        other: {
          customer_id: 'other',
          rating: 4,
          comment: 'Keep',
        },
      },
    },
    account_deletion_requests: {
      request1: {
        phone: '+967771111111',
        account_type: 'customer',
        reason: 'No longer use',
        status: 'identity_verified',
      },
    },
  };

  const result = await requestDeletion(
    data,
    'customer',
    '771111111',
    'correct horse',
  );

  assert.equal(result.status, 200);
  assert.equal(data.profiles.customer, undefined);
  assert.equal(data.customers.customer, undefined);
  assert.equal(data.notifications.customerNotification, undefined);
  assert.deepEqual(data.notifications.otherNotification, {
    profile_id: 'other',
    order_id: 'order2',
  });
  assert.equal(data.auth_switch_sessions.session1, undefined);
  assert.ok(data.auth_switch_sessions.otherSession);
  assert.equal(data.refund_requests.refund1, undefined);
  assert.ok(data.refund_requests.refund2);
  assert.equal(
    data.product_ratings.product1.customer.customer_id,
    undefined,
  );
  assert.equal(data.product_ratings.product1.customer.comment, undefined);
  assert.equal(data.product_ratings.product1.customer.rating, 5);
  assert.equal(data.account_deletion_requests.request1.phone, undefined);
  assert.equal(data.account_deletion_requests.request1.reason, undefined);
  assert.equal(data.account_deletion_requests.request1.status, 'completed');
  assert.deepEqual(result.authDeletions, ['customer-auth-uid']);
});

test('merchant deletion is blocked by a non-rejected item in a new order', async () => {
  const data = {
    profiles: profiles('admin', 'merchant'),
    products: {
      product1: { id: 'product1', merchant_id: 'target', available: true },
    },
    orders: {
      order1: {
        status: 'new',
        items: [{ product_id: 'product1', status: 'available' }],
      },
    },
  };

  const result = await requestDeletion(data, 'target', '771111111', 'correct horse');

  assert.equal(result.status, 409);
  assert.equal(result.body.error_code, 'merchant_active_orders');
  assert.ok(data.profiles.target);
  assert.equal(data.products.product1.available, true);
  assert.deepEqual(result.authDeletions, []);
});

test('driver can delete their own account when no delivery is active', async () => {
  const data = {
    profiles: {
      driver: {
        id: 'driver',
        phone: '771111111',
        role: 'driver',
        password_hash: hashPassword('correct horse'),
        auth_uid: 'driver-auth-uid',
      },
    },
    auth_index: {
      'driver-auth-uid': { phone: '771111111' },
    },
    orders: {
      delivered: { driver_id: 'driver', status: 'delivered' },
    },
  };

  const result = await requestDeletion(
    data,
    'driver',
    '771111111',
    'correct horse',
  );

  assert.equal(result.status, 200);
  assert.equal(data.profiles.driver, undefined);
  assert.deepEqual(result.authDeletions, ['driver-auth-uid']);
  assert.deepEqual(result.mediaDeletions, [{
    profileId: 'driver',
    profileIdAlias: 'driver',
    uid: 'driver-auth-uid',
  }]);
});

test('admin can delete an eligible merchant and archived listings retain history', async () => {
  const data = {
    profiles: profiles('admin', 'merchant'),
    auth_index: {
      'target-auth-uid': { phone: '772222222' },
    },
    products: {
      product1: { id: 'product1', merchant_id: 'target', available: true },
    },
    orders: {
      order1: {
        status: 'delivered',
        items: [{ product_id: 'product1', status: 'available' }],
      },
    },
  };

  const result = await requestDeletion(data, 'target', '771111111', 'correct horse');

  assert.equal(result.status, 200);
  assert.equal(data.profiles.target, undefined);
  assert.equal(data.auth_index['target-auth-uid'], undefined);
  assert.equal(data.products.product1.available, false);
  assert.equal(data.products.product1.is_archived, true);
  assert.equal(data.orders.order1.status, 'delivered');
  assert.deepEqual(result.authDeletions, ['target-auth-uid']);
});

test('invalid reauthentication cannot delete an account', async () => {
  const data = {
    profiles: profiles('admin', 'customer'),
    orders: {},
  };

  const result = await requestDeletion(data, 'target', '771111111', 'wrong password');

  assert.equal(result.status, 401);
  assert.equal(result.body.error_code, 'invalid_credentials');
  assert.ok(data.profiles.target);
  assert.deepEqual(result.updates, []);
});

test('database changes are restored when Firebase Auth deletion fails', async () => {
  const data = {
    profiles: profiles('admin', 'merchant'),
    auth_index: {
      'target-auth-uid': { phone: '772222222' },
    },
    products: {
      product1: { id: 'product1', merchant_id: 'target', available: true },
    },
    orders: {},
  };

  const result = await requestDeletion(
    data,
    'target',
    '771111111',
    'correct horse',
    async () => {
      throw new Error('Firebase Auth unavailable');
    },
  );

  assert.equal(result.status, 500);
  assert.ok(data.profiles.target);
  assert.deepEqual(data.auth_index['target-auth-uid'], {
    phone: '772222222',
  });
  assert.equal(data.products.product1.available, true);
  assert.equal(data.products.product1.is_archived, undefined);
});

test('public deletion request is stored for identity verification', async () => {
  const submitted = [];
  const [result] = await submitPublicDeletionRequests(
    [{
      phone: '+967771234567',
      account_type: 'driver',
      reason: 'لم أعد أستخدم التطبيق',
    }],
    async (request) => {
      submitted.push(request);
      return 'request-1';
    },
  );

  assert.equal(result.status, 202);
  assert.deepEqual(result.body, {
    success: true,
    request_id: 'request-1',
  });
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].phone, '+967771234567');
  assert.equal(submitted[0].account_type, 'driver');
  assert.equal(submitted[0].reason, 'لم أعد أستخدم التطبيق');
  assert.equal(submitted[0].status, 'pending_verification');
  assert.equal(submitted[0].identity_verified, false);
  assert.equal(submitted[0].source, 'web');
});

test('public deletion request validates phone, role and honeypot', async () => {
  let submissions = 0;
  const results = await submitPublicDeletionRequests(
    [
      { phone: '0771234567', account_type: 'customer' },
      { phone: '+967771234567', account_type: 'admin' },
      {
        phone: '+967771234567',
        account_type: 'merchant',
        website: 'spam.example',
      },
    ],
    async () => {
      submissions++;
      return 'unused';
    },
  );

  assert.deepEqual(results.map((result) => result.status), [400, 400, 400]);
  assert.equal(submissions, 0);
});

test('public deletion requests are rate limited per phone and IP', async () => {
  let submissions = 0;
  const results = await submitPublicDeletionRequests(
    Array.from({ length: 4 }, () => ({
      phone: '+967771234567',
      account_type: 'customer',
    })),
    async () => `request-${++submissions}`,
  );

  assert.deepEqual(results.map((result) => result.status), [
    202,
    202,
    202,
    429,
  ]);
  assert.equal(submissions, 3);
});

test('driver cannot be deleted while an assigned delivery is active', async () => {
  const data = {
    profiles: {
      requester: {
        id: 'requester',
        phone: '771111111',
        role: 'admin',
        password_hash: hashPassword('correct horse'),
      },
      driver: {
        id: 'driver',
        phone: '772222222',
        role: 'driver',
        password_hash: hashPassword('driver password'),
        auth_uid: 'driver-auth-uid',
      },
    },
    orders: {
      order1: {
        driver_id: 'driver',
        driver_status: 'picked_up',
        status: 'shipped',
      },
    },
  };

  const result = await requestDeletion(
    data,
    'driver',
    '771111111',
    'correct horse',
  );

  assert.equal(result.status, 409);
  assert.equal(result.body.error_code, 'driver_active_orders');
  assert.ok(data.profiles.driver);
  assert.deepEqual(result.authDeletions, []);
});