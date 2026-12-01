const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildProductImageUpdates,
  collectLegacyImageSources,
  decodeLegacyImageSource,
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
