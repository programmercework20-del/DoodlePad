//
import { Storage } from '@google-cloud/storage';

const storage = new Storage();
const bucketName = process.env.GCP_BUCKET_NAME || 'doodlepad-media-staging';
const bucket = storage.bucket(bucketName);

export const CACHE_CONTROL_IMMUTABLE = 'public, max-age=31536000';

export const getCdnBaseUrl = () =>
  (process.env.CDN_BASE_URL || 'https://cdn.doodlepad.in').replace(/\/+$/, '');

export const getMediaUrl = (gcsFilePath) => {
  const cleanPath = String(gcsFilePath || '').replace(/^\/+/, '');
  return `${getCdnBaseUrl()}/${cleanPath}`;
};

export const extractGcsFilePath = (url) => {
  if (!url || typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    const cleanPath = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
    if (parsed.hostname === 'storage.googleapis.com') {
      const prefix = `${bucketName}/`;
      return cleanPath.startsWith(prefix) ? cleanPath.slice(prefix.length) : null;
    }
    const cdnHost = new URL(getCdnBaseUrl()).hostname;
    if (parsed.hostname === cdnHost || parsed.hostname === '34.160.65.14') {
      return cleanPath || null;
    }
    return null;
  } catch {
    return null;
  }
};

export const uploadToGCS = (file, folder = 'misc') => {
  return new Promise((resolve, reject) => {
    if (!file) {
      return reject(new Error('No file provided'));
    }

    const safeName = String(file.originalname || 'file').replace(/\s+/g, '_');
    const gcsFileName = `${folder}/${Date.now()}-${safeName}`;
    const blob = bucket.file(gcsFileName);
    const isCompressible = /^(text\/|application\/json|image\/svg\+xml)/.test(file.mimetype || '');

    const blobStream = blob.createWriteStream({
      resumable: false,
      gzip: isCompressible,
      metadata: {
        contentType: file.mimetype,
        cacheControl: CACHE_CONTROL_IMMUTABLE,
        metadata: {
          category: folder,
        },
      },
    });

    blobStream.on('error', (err) => reject(err));

    blobStream.on('finish', () => {
      resolve(getMediaUrl(gcsFileName));
    });

    blobStream.end(file.buffer);
  });
};