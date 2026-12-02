const profileCountsPath = 'marketplace_stats/profile_counts';
const initializationPromises = new WeakMap();

function profileContribution(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    return { customers: 0, merchants: 0 };
  }
  const role = String(profile.role ?? '');
  const isMerchant = role === 'merchant' ||
    String(profile.shop_name ?? profile.shopName ?? '').length > 0 ||
    String(profile.shop_category ?? profile.shopCategory ?? '').length > 0;
  return {
    customers: role === 'customer' ? 1 : 0,
    merchants: isMerchant ? 1 : 0,
  };
}

function countProfiles(profiles) {
  const counts = { customers: 0, merchants: 0 };
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) {
    return counts;
  }
  for (const profile of Object.values(profiles)) {
    const contribution = profileContribution(profile);
    counts.customers += contribution.customers;
    counts.merchants += contribution.merchants;
  }
  return counts;
}

function isInitialized(value) {
  return value?.initialized === true &&
    Number.isInteger(value.customer_count) &&
    Number.isInteger(value.merchant_count);
}

async function writeMarketplaceProfileCounts(database, counts, onlyIfMissing) {
  const result = await database.ref(profileCountsPath).transaction((current) => {
    if (onlyIfMissing && isInitialized(current)) return undefined;
    return {
      customer_count: counts.customers,
      merchant_count: counts.merchants,
      initialized: true,
      updated_at: new Date().toISOString(),
    };
  }, undefined, false);
  const value = result.snapshot.val();
  if (!isInitialized(value)) {
    const error = new Error('Marketplace profile counts write failed');
    error.code = 'MARKETPLACE_COUNTS_WRITE_FAILED';
    throw error;
  }
  return value;
}

async function rebuildMarketplaceProfileCounts(database) {
  const profiles = (await database.ref('profiles').once('value')).val();
  return writeMarketplaceProfileCounts(
    database,
    countProfiles(profiles),
    false,
  );
}

async function getMarketplaceProfileCounts(database) {
  const reference = database.ref(profileCountsPath);
  const existing = (await reference.once('value')).val();
  if (isInitialized(existing)) return existing;

  let initialization = initializationPromises.get(database);
  if (!initialization) {
    initialization = (async () => {
      const profiles = (await database.ref('profiles').once('value')).val();
      return writeMarketplaceProfileCounts(
        database,
        countProfiles(profiles),
        true,
      );
    })();
    initializationPromises.set(database, initialization);
  }

  try {
    return await initialization;
  } finally {
    if (initializationPromises.get(database) === initialization) {
      initializationPromises.delete(database);
    }
  }
}

async function updateMarketplaceProfileCounts(database, before, after) {
  const changes = Array.isArray(before) ? before : [[before, after]];
  const { customerDelta, merchantDelta } = changes.reduce(
    (delta, [previousProfile, nextProfile]) => {
      const previous = profileContribution(previousProfile);
      const next = profileContribution(nextProfile);
      return {
        customerDelta: delta.customerDelta + next.customers - previous.customers,
        merchantDelta: delta.merchantDelta + next.merchants - previous.merchants,
      };
    },
    { customerDelta: 0, merchantDelta: 0 },
  );
  if (customerDelta === 0 && merchantDelta === 0) return;

  await getMarketplaceProfileCounts(database);
  const result = await database.ref(profileCountsPath).transaction((current) => {
    if (!isInitialized(current)) return undefined;
    return {
      ...current,
      customer_count: Math.max(0, current.customer_count + customerDelta),
      merchant_count: Math.max(0, current.merchant_count + merchantDelta),
      updated_at: new Date().toISOString(),
    };
  }, undefined, false);
  if (!result.committed || !isInitialized(result.snapshot.val())) {
    const error = new Error('Marketplace profile count update failed');
    error.code = 'MARKETPLACE_COUNTS_UPDATE_FAILED';
    throw error;
  }
}

module.exports = {
  countProfiles,
  getMarketplaceProfileCounts,
  profileContribution,
  rebuildMarketplaceProfileCounts,
  updateMarketplaceProfileCounts,
};
