import { createHash } from 'node:crypto';
import { sendError } from '../errors.js';

export async function uploadImage(req, res) {
  const { CLOUDINARY_CLOUD_NAME: cloud, CLOUDINARY_API_KEY: key, CLOUDINARY_API_SECRET: secret } = process.env;
  if (!cloud || !key || !secret) return sendError(res, 503, 'IMAGES_UNAVAILABLE', 'Cloudinary is not configured.');
  const bytes = req.body;
  if (!Buffer.isBuffer(bytes) || !bytes.length) return sendError(res, 400, 'INVALID_IMAGE', 'Supply a JPEG, PNG or WebP image.');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const form = new FormData();
  const formats = 'jpg,jpeg,png,webp';
  form.set('allowed_formats', formats);
  form.set('timestamp', timestamp);
  form.set('api_key', key);
  form.set('signature', createHash('sha256').update('allowed_formats=' + formats + '&timestamp=' + timestamp + secret).digest('hex'));
  form.set('file', new Blob([bytes], { type: req.get('content-type') }), 'product');
  try {
    const result = await fetch('https://api.cloudinary.com/v1_1/' + encodeURIComponent(cloud) + '/image/upload', {
      method: 'POST', body: form, signal: AbortSignal.timeout(20000), redirect: 'error'
    });
    if (result.ok) {
      const { secure_url: imageUrl } = await result.json();
      if (typeof imageUrl === 'string' && imageUrl.startsWith('https://')) return res.status(201).json({ imageUrl });
    }
  } catch { /* Return an actionable error without exposing credentials. */ }
  sendError(res, 502, 'UPLOAD_FAILED', 'Cloudinary could not store the image.');
}
