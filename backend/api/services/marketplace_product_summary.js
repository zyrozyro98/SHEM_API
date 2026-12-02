const productSummaryPath = 'marketplace_stats/product_summary';
const initializationPromises = new WeakMap();
const summaryFields = [
  'price',
  'discount_mode',
  'discountMode',
  'discount_value',
  'discountValue',
  'available',
  'is_available',
  'status',
  'is_archived',
  'merchant_id',
  'merchantId',
  'category',
  'commission_mode_override',
  'commission_value_override',
];

function finiteNumber(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function numberMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, entry]) => [key, finiteNumber(entry)])
      .filter(([, entry]) => entry !== null),
  );
}

function isAvailable(product) {
  for (const candidate of [
    product.available,
    product.is_available,
    product.status,
  ]) {
    if (candidate == null) continue;
    if (typeof candidate === 'boolean') return candidate;
    if (typeof candidate === 'number') return candidate !== 0;
    if (typeof candidate !== 'string') continue;
    const normalized = candidate.trim().toLowerCase();
    if (['true', '1', 'yes', 'active', 'available'].includes(normalized)) {
      return true;
    }
    if (
      ['false', '0', 'no', 'inactive', 'unavailable', 'hidden', 'archived', 'draft']
        .includes(normalized)
    ) {
      return false;
    }
  }
  return true;
}

function productContribution(
  product,
  pricing = {},
  archivedMerchantIds = new Set(),
) {
  if (
    !product ||
    typeof product !== 'object' ||
    Array.isArray(product) ||
    product.is_archived === true ||
    !isAvailable(product)
  ) {
    return { count: 0, value: 0 };
  }
  const merchantId = String(product.merchant_id ?? product.merchantId ?? '');
  if (archivedMerchantIds.has(merchantId)) return { count: 0, value: 0 };

  const price = finiteNumber(product.price) ?? 0;
  const discountValue = finiteNumber(
    product.discount_value ?? product.discountValue,
  ) ?? 0;
  const discountMode = String(
    product.discount_mode ?? product.discountMode ?? '',
  );
  const discount = discountMode === 'fixed'
    ? Math.min(Math.max(0, discountValue), price)
    : discountMode === 'percent'
      ? price * Math.min(100, Math.max(0, discountValue)) / 100
      : 0;
  const salePrice = Math.max(0, price - discount);

  const category = String(product.category ?? '');
  const merchantCommissions = numberMap(pricing.commission_by_merchant);
  const categoryCommissions = numberMap(pricing.commission_by_category);
  const overrideValue = finiteNumber(product.commission_value_override);
  const hasOverride = product.commission_mode_override != null &&
    overrideValue != null;
  const commissionMode = hasOverride
    ? String(product.commission_mode_override)
    : String(pricing.commission_mode ?? 'percent');
  const commissionValue = hasOverride
    ? overrideValue
    : merchantCommissions[merchantId] ??
      categoryCommissions[category] ??
      finiteNumber(pricing.commission_value) ??
      10;
  const commission = !Number.isFinite(commissionValue) || commissionValue < 0
    ? 0
    : commissionMode === 'fixed'
      ? commissionValue
      : commissionMode === 'percent'
        ? salePrice * commissionValue / 100
        : 0;

  return { count: 1, value: salePrice + commission };
}

function summarizeProducts(products, pricing, archivedMerchantIds) {
  const summary = { count: 0, value: 0 };
  if (!products || typeof products !== 'object' || Array.isArray(products)) {
    return summary;
  }
  for (const product of Object.values(products)) {
    const contribution = productContribution(
      product,
      pricing,
      archivedMerchantIds,
    );
    summary.count += contribution.count;
    summary.value += contribution.value;
  }
  return summary;
}

function isInitialized(value) {
  return value?.initialized === true &&
    Number.isInteger(value.product_count) &&
    Number.isFinite(value.product_value);
}

async function writeMarketplaceProductSummary(database, summary, onlyIfMissing) {
  const result = await database.ref(productSummaryPath).transaction((current) => {
    if (onlyIfMissing && isInitialized(current)) return undefined;
    return {
      product_count: summary.count,
      product_value: summary.value,
      initialized: true,
      updated_at: new Date().toISOString(),
    };
  }, undefined, false);
  const value = result.snapshot.val();
  if (!isInitialized(value)) {
    const error = new Error('Marketplace product summary write failed');
    error.code = 'MARKETPLACE_PRODUCT_SUMMARY_WRITE_FAILED';
    throw error;
  }
  return value;
}

async function readSummaryInputs(database) {
  const [productsSnapshot, pricingSnapshot, archivedProfilesSnapshot] =
    await Promise.all([
    database.ref('products').once('value'),
    database.ref('settings/pricing').once('value'),
    database.ref('profiles')
      .orderByChild('is_archived')
      .equalTo(true)
      .once('value'),
  ]);
  const archivedProfiles = archivedProfilesSnapshot.val() ?? {};
  return {
    products: productsSnapshot.val(),
    pricing: pricingSnapshot.val() ?? {},
    archivedMerchantIds: new Set(
      Object.entries(archivedProfiles)
        .filter(([, profile]) => profile?.is_archived === true)
        .map(([profileId, profile]) =>
          String(profile?.id ?? profileId)
        ),
    ),
  };
}

async function rebuildMarketplaceProductSummary(database) {
  const { products, pricing, archivedMerchantIds } =
    await readSummaryInputs(database);
  return writeMarketplaceProductSummary(
    database,
    summarizeProducts(products, pricing, archivedMerchantIds),
    false,
  );
}

async function getMarketplaceProductSummary(database) {
  const reference = database.ref(productSummaryPath);
  const existing = (await reference.once('value')).val();
  if (isInitialized(existing)) return existing;

  let initialization = initializationPromises.get(database);
  if (!initialization) {
    initialization = (async () => {
      const { products, pricing, archivedMerchantIds } =
        await readSummaryInputs(database);
      return writeMarketplaceProductSummary(
        database,
        summarizeProducts(products, pricing, archivedMerchantIds),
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

function relevantFieldsChanged(previous, next) {
  if (previous == null || next == null) return previous !== next;
  return summaryFields.some((field) =>
    JSON.stringify(previous?.[field] ?? null) !==
      JSON.stringify(next?.[field] ?? null)
  );
}

function affectsMarketplaceProductSummaryField(field) {
  return summaryFields.includes(field);
}

async function archivedMerchantIdsForChanges(database, changes) {
  const merchantIds = new Set();
  for (const [previous, next] of changes) {
    for (const product of [previous, next]) {
      const merchantId = String(
        product?.merchant_id ?? product?.merchantId ?? '',
      ).trim();
      if (merchantId) merchantIds.add(merchantId);
    }
  }
  const snapshots = await Promise.all(
    [...merchantIds].map((merchantId) =>
      database.ref(`profiles/${merchantId}`).once('value')
    ),
  );
  return new Set(
    [...merchantIds].filter((merchantId, index) =>
      snapshots[index].val()?.is_archived === true
    ),
  );
}

async function updateMarketplaceProductSummary(database, before, after) {
  const changes = Array.isArray(before) ? before : [[before, after]];
  const relevantChanges = changes.filter(([previous, next]) =>
    relevantFieldsChanged(previous, next)
  );
  if (relevantChanges.length === 0) return;

  const [pricingSnapshot, archivedMerchantIds] = await Promise.all([
    database.ref('settings/pricing').once('value'),
    archivedMerchantIdsForChanges(database, relevantChanges),
  ]);
  const pricing = pricingSnapshot.val() ?? {};
  const delta = relevantChanges.reduce(
    (result, [previous, next]) => {
      const previousContribution = productContribution(
        previous,
        pricing,
        archivedMerchantIds,
      );
      const nextContribution = productContribution(
        next,
        pricing,
        archivedMerchantIds,
      );
      return {
        count: result.count + nextContribution.count - previousContribution.count,
        value: result.value + nextContribution.value - previousContribution.value,
      };
    },
    { count: 0, value: 0 },
  );
  if (delta.count === 0 && Math.abs(delta.value) < 1e-9) return;

  await getMarketplaceProductSummary(database);
  let result;
  try {
    result = await database.ref(productSummaryPath).transaction((current) => {
      if (!isInitialized(current)) return undefined;
      return {
        ...current,
        product_count: Math.max(0, current.product_count + delta.count),
        product_value: Math.max(0, current.product_value + delta.value),
        updated_at: new Date().toISOString(),
      };
    }, undefined, false);
  } catch (error) {
    console.error(
      'Marketplace product summary update failed; rebuilding:',
      error.code ?? error.message,
    );
    await rebuildMarketplaceProductSummary(database);
    return;
  }

  if (!result.committed || !isInitialized(result.snapshot.val())) {
    await rebuildMarketplaceProductSummary(database);
  }
}

module.exports = {
  getMarketplaceProductSummary,
  affectsMarketplaceProductSummaryField,
  isAvailable,
  productContribution,
  rebuildMarketplaceProductSummary,
  summarizeProducts,
  updateMarketplaceProductSummary,
};
