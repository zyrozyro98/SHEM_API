const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildProductImageUpdates,
  collectLegacyImageSources,
  decodeLegacyImageSource,
  migrateProductImageBatch,
} = require('../scripts/migrate_product_images');

const legacyPng =
  'data:image/png;base64,' +
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jk0YAAAAASUVORK5CYII=';

test('legacy image migration identifies and deduplicates inline product images', () => {
  const product = {
    image_url: legacyPng,
    imageUrl: legacyPng,
    image_urls: [legacyPng, 'https://example.test/other.jpg'],
    color_image_urls: { Red: legacyPng },
  };

  assert.deepEqual(collectLegacyImageSources(product), [legacyPng]);
  assert.equal(decodeLegacyImageSource(legacyPng).contentType, 'image/png');
  assert.equal(
    decodeLegacyImageSource(legacyPng.substring('data:image/png;base64,'.length))
      .contentType,
    'image/png',
  );
});

test('legacy image migration replaces embedded data while preserving URLs', () => {
  const product = {
    image_url: legacyPng,
    image_urls: [legacyPng, 'https://example.test/other.jpg'],
    color_image_urls: { Red: legacyPng },
  };
  const publicUrl = 'https://raw.githubusercontent.com/org/repo/main/assets/products/legacy.png';
  const updates = buildProductImageUpdates(
    product,
    new Map([[legacyPng, publicUrl]]),
  );

  assert.equal(updates.image_url, publicUrl);
  assert.deepEqual(updates.image_urls, [
    publicUrl,
    'https://example.test/other.jpg',
  ]);
  assert.deepEqual(updates.color_image_urls, { Red: publicUrl });
  assert.equal(JSON.stringify(updates).includes('data:image'), false);
});

test('legacy image migration reports unsupported inline images and oversized data',
  () => {
    assert.throws(
      () => decodeLegacyImageSource('data:image/svg+xml;base64,PHN2Zz4='),
      (error) => error.code === 'LEGACY_IMAGE_UNSUPPORTED',
    );

    const oversizedPng = Buffer.alloc(2 * 1024 * 1024 + 1);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      .copy(oversizedPng);
    assert.throws(
      () => decodeLegacyImageSource(oversizedPng.toString('base64')),
      (error) => error.code === 'LEGACY_IMAGE_TOO_LARGE',
    );
  });

test('legacy image migration scans safely and updates products by batch', async () => {
  const product = { image_url: legacyPng };
  const products = { product_1: product };
  const productRef = {
    transaction: async (update) => {
      const next = update(products.product_1);
      if (!next) return { committed: false };
      products.product_1 = next;
      return { committed: true };
    },
  };
  const productsRef = {
    orderByKey: () => productsRef,
    startAt: () => productsRef,
    limitToFirst: () => productsRef,
    once: async () => ({ val: () => products }),
    child: () => productRef,
  };
  const database = { ref: () => productsRef };
  let uploadCount = 0;

  const preview = await migrateProductImageBatch({
    cursor: null,
    dryRun: true,
    database,
    uploadImage: async () => {
      uploadCount++;
      return 'https://example.test/legacy.png';
    },
  });
  assert.equal(preview.scanned_products, 1);
  assert.equal(preview.legacy_images_found, 1);
  assert.equal(preview.done, true);
  assert.equal(products.product_1.image_url, legacyPng);
  assert.equal(uploadCount, 0);

  const repaired = await migrateProductImageBatch({
    cursor: null,
    dryRun: false,
    database,
    github: {},
    uploadImage: async () => {
      uploadCount++;
      return 'https://example.test/legacy.png';
    },
  });
  assert.equal(repaired.migrated_products, 1);
  assert.equal(products.product_1.image_url, 'https://example.test/legacy.png');
  assert.equal(uploadCount, 1);
});
