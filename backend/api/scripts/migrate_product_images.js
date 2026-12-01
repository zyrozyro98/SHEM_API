require('dotenv').config();
const crypto = require('crypto');
const fetch = require('node-fetch');
const { getFirebaseDatabase } = require('../services/firebase_admin');

const pageSize = 10;
const maxImageBytes = 2 * 1024 * 1024;
const scalarImageFields = [
  'image_url',
  'imageUrl',
  'image',
  'cover_image_url',
  'coverImageUrl',
];
const listImageFields = [
  'image_urls',
  'imageUrls',
  'images',
  'cover_images',
  'coverImageUrls',
];
const colorImageFields = ['color_image_urls', 'colorImageUrls'];

function imageTypeForBytes(bytes) {
  if (bytes.length >= 3 &&
      bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { extension: 'jpg', contentType: 'image/jpeg' };
  }
  if (bytes.length >= 8 &&
      bytes.subarray(0, 8).equals(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      )) {
    return { extension: 'png', contentType: 'image/png' };
  }
  if (bytes.length >= 12 &&
      bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP') {
    return { extension: 'webp', contentType: 'image/webp' };
  }
  if (bytes.length >= 12 &&
      bytes.toString('ascii', 0, 4) === 'GIF8') {
    return { extension: 'gif', contentType: 'image/gif' };
  }
  if (bytes.length >= 12 &&
      bytes.toString('ascii', 4, 8) === 'ftyp' &&
      /^(avif|avis)$/i.test(bytes.toString('ascii', 8, 12))) {
    return { extension: 'avif', contentType: 'image/avif' };
  }
  return null;
}

function decodeLegacyImageSource(value) {
  if (typeof value !== 'string') return null;
  const source = value.trim();
  if (!source) return null;

  const dataUri = source.match(
    /^data:image\/(?:jpeg|jpg|png|webp|avif|gif)(?:;[^,]*)?;base64,([\s\S]*)$/i,
  );
  const hasBase64Prefix = /^base64,/i.test(source);
  let encoded;
  if (dataUri) {
    encoded = dataUri[1];
  } else if (hasBase64Prefix) {
    encoded = source.substring('base64,'.length);
  } else if (/^data:image\//i.test(source)) {
    const error = new Error('Unsupported or invalid legacy image data URI');
    error.code = 'LEGACY_IMAGE_UNSUPPORTED';
    throw error;
  } else if (/^[A-Za-z0-9+/=\r\n\s]+$/.test(source)) {
    encoded = source;
  } else {
    return null;
  }

  encoded = encoded.replace(/\s/g, '');
  if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    if (dataUri || hasBase64Prefix) {
      const error = new Error('Legacy image data is not valid base64');
      error.code = 'LEGACY_IMAGE_INVALID';
      throw error;
    }
    return null;
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length ||
      bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
    if (dataUri || hasBase64Prefix) {
      const error = new Error('Legacy image data is not valid base64');
      error.code = 'LEGACY_IMAGE_INVALID';
      throw error;
    }
    return null;
  }
  const imageType = imageTypeForBytes(bytes);
  if (!imageType) {
    if (dataUri || hasBase64Prefix) {
      const error = new Error('Legacy image data is not a supported raster image');
      error.code = 'LEGACY_IMAGE_UNSUPPORTED';
      throw error;
    }
    return null;
  }
  if (bytes.length > maxImageBytes) {
    const error = new Error('Legacy product image exceeds the 2 MiB upload limit');
    error.code = 'LEGACY_IMAGE_TOO_LARGE';
    throw error;
  }

  return { bytes, ...imageType };
}

function collectLegacyImageSources(product) {
  const sources = new Set();
  const add = (value) => {
    if (typeof value === 'string' && decodeLegacyImageSource(value)) {
      sources.add(value.trim());
    }
  };
  const addList = (value) => {
    if (Array.isArray(value)) {
      value.forEach(add);
      return;
    }
    add(value);
  };

  for (const field of scalarImageFields) add(product?.[field]);
  for (const field of listImageFields) addList(product?.[field]);
  for (const field of colorImageFields) {
    const colorImages = product?.[field];
    if (!colorImages || typeof colorImages !== 'object') continue;
    Object.values(colorImages).forEach(add);
  }
  return [...sources];
}

function replaceImageValue(value, urlsBySource) {
  if (typeof value !== 'string') return value;
  return urlsBySource.get(value.trim()) || value;
}

function replaceImageList(value, urlsBySource) {
  if (Array.isArray(value)) {
    return value.map((item) => replaceImageValue(item, urlsBySource));
  }
  if (typeof value !== 'string') return value;
  if (decodeLegacyImageSource(value)) {
    return replaceImageValue(value, urlsBySource);
  }
  return value
    .split(/[\r\n,]+/)
    .map((item) => replaceImageValue(item, urlsBySource))
    .join(',');
}

function buildProductImageUpdates(product, urlsBySource) {
  const updates = {};
  for (const field of scalarImageFields) {
    const value = product?.[field];
    const replacement = replaceImageValue(value, urlsBySource);
    if (replacement !== value) updates[field] = replacement;
  }
  for (const field of listImageFields) {
    const value = product?.[field];
    const replacement = replaceImageList(value, urlsBySource);
    if (replacement !== value) updates[field] = replacement;
  }
  for (const field of colorImageFields) {
    const value = product?.[field];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const replacement = Object.fromEntries(
      Object.entries(value).map(([color, image]) => [
        color,
        replaceImageValue(image, urlsBySource),
      ]),
    );
    if (Object.entries(replacement).some(([color, image]) =>
      image !== value[color])) {
      updates[field] = replacement;
    }
  }
  return updates;
}

function githubConfiguration() {
  const repository = process.env.GITHUB_REPOSITORY?.trim() || '';
  const [owner, name] = repository.split('/');
  if (!process.env.GITHUB_TOKEN || !owner || !name || repository.split('/').length !== 2) {
    const error = new Error(
      'GITHUB_TOKEN and GITHUB_REPOSITORY (owner/repository) are required',
    );
    error.code = 'IMAGE_MIGRATION_NOT_CONFIGURED';
    throw error;
  }
  return {
    token: process.env.GITHUB_TOKEN,
    owner,
    repository: name,
    branch: process.env.GITHUB_BRANCH?.trim() || 'main',
    directory: (process.env.GITHUB_PRODUCTS_DIRECTORY?.trim() ||
      'assets/products').replace(/^\/+|\/+$/g, ''),
  };
}

function githubRawUrl(config, path) {
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  return `https://raw.githubusercontent.com/${config.owner}/${config.repository}/${
    encodeURIComponent(config.branch)
  }/${encodedPath}`;
}

async function uploadLegacyImage(image, config) {
  const digest = crypto.createHash('sha256').update(image.bytes).digest('hex');
  const path = `${config.directory}/legacy-${digest}.${image.extension}`;
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  const apiUrl =
    `https://api.github.com/repos/${config.owner}/${config.repository}` +
    `/contents/${encodedPath}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${config.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const existing = await fetch(
    `${apiUrl}?ref=${encodeURIComponent(config.branch)}`,
    { headers },
  );
  if (existing.ok) return githubRawUrl(config, path);
  if (existing.status !== 404) {
    throw new Error(`GitHub image lookup failed with HTTP ${existing.status}`);
  }

  const response = await fetch(apiUrl, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: `Migrate legacy product image ${digest}`,
      content: image.bytes.toString('base64'),
      branch: config.branch,
    }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    if (response.status === 422) {
      const retry = await fetch(
        `${apiUrl}?ref=${encodeURIComponent(config.branch)}`,
        { headers },
      );
      if (retry.ok) return githubRawUrl(config, path);
    }
    throw new Error(
      `GitHub image upload failed with HTTP ${response.status}: ` +
      `${payload.message || 'unknown error'}`,
    );
  }
  return githubRawUrl(config, path);
}

async function migrateProductImageBatch({
  cursor = null,
  dryRun = false,
  database = getFirebaseDatabase(),
  github = dryRun ? null : githubConfiguration(),
  uploadImage = uploadLegacyImage,
} = {}) {
  const productsRef = database.ref('products');
  let scanned = 0;
  let legacyImages = 0;
  let migratedProducts = 0;
  let failures = 0;
  const failedProducts = [];
  let query = productsRef.orderByKey();
  if (cursor) query = query.startAt(cursor);
  const snapshot = await query
    .limitToFirst(pageSize + (cursor ? 1 : 0))
    .once('value');
  const entries = Object.entries(snapshot.val() || {})
    .filter(([productId]) => !cursor || productId !== cursor);

  for (const [productId, product] of entries) {
    scanned++;
    let sources;
    try {
      sources = collectLegacyImageSources(product);
    } catch (error) {
      failures++;
      failedProducts.push({
        product_id: productId,
        error_code: error.code || 'legacy_image_invalid',
      });
      continue;
    }
    if (!sources.length) continue;
    legacyImages += sources.length;
    if (dryRun) continue;

    try {
      const urlsBySource = new Map();
      const uploadedByDigest = new Map();
      for (const source of sources) {
        const image = decodeLegacyImageSource(source);
        const digest = crypto.createHash('sha256')
          .update(image.bytes)
          .digest('hex');
        let url = uploadedByDigest.get(digest);
        if (!url) {
          url = await uploadImage(image, github);
          uploadedByDigest.set(digest, url);
        }
        urlsBySource.set(source, url);
      }

      const result = await productsRef.child(productId).transaction(
        (current) => {
          if (!current || typeof current !== 'object') return;
          const updates = buildProductImageUpdates(current, urlsBySource);
          if (!Object.keys(updates).length) return;
          return { ...current, ...updates };
        },
      );
      if (result.committed) migratedProducts++;
    } catch (error) {
      failures++;
      failedProducts.push({
        product_id: productId,
        error_code: error.code || 'image_migration_failed',
      });
    }
  }

  const nextCursor = entries.length
    ? entries[entries.length - 1][0]
    : null;
  return {
    dry_run: dryRun,
    scanned_products: scanned,
    legacy_images_found: legacyImages,
    migrated_products: migratedProducts,
    failures,
    failed_products: failedProducts,
    next_cursor: nextCursor,
    done: entries.length < pageSize,
  };
}

async function migrateProductImages({ dryRun = false } = {}) {
  let cursor = null;
  let scanned = 0;
  let legacyImages = 0;
  let migratedProducts = 0;
  let failures = 0;
  let done = false;

  while (!done) {
    const batch = await migrateProductImageBatch({ cursor, dryRun });
    scanned += batch.scanned_products;
    legacyImages += batch.legacy_images_found;
    migratedProducts += batch.migrated_products;
    failures += batch.failures;
    for (const failed of batch.failed_products) {
      console.error(
        `Image migration failed for product ${failed.product_id}: ` +
        failed.error_code,
      );
    }
    cursor = batch.next_cursor;
    done = batch.done;
  }

  console.log(JSON.stringify({
    dry_run: dryRun,
    scanned_products: scanned,
    legacy_images_found: legacyImages,
    migrated_products: migratedProducts,
    failures,
  }, null, 2));
  if (failures) process.exitCode = 1;
}

if (require.main === module) {
  migrateProductImages({ dryRun: process.argv.includes('--dry-run') })
    .catch((error) => {
      console.error('Product image migration failed:', error.message);
      process.exitCode = 1;
    });
}

module.exports = {
  buildProductImageUpdates,
  collectLegacyImageSources,
  decodeLegacyImageSource,
  migrateProductImageBatch,
};
