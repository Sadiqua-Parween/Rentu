const API_BASE = import.meta.env.VITE_API_URL 
  ? `${import.meta.env.VITE_API_URL.replace(/\/$/, '')}/api` 
  : '/api';

// Vercel serverless JSON body cap is 4.5 MB; keep raw binary <= 2.4 MB (~3.2 MB base64) for proxy uploads
const MAX_PROXY_BINARY_BYTES = 2.4 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 1600;

/**
 * Convert a File or Blob into a base64 data string
 */
function fileToBase64(file: File | Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = (err) => reject(err);
    reader.readAsDataURL(file);
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

/**
 * Resize and compress camera / high-res raster images in browser before upload
 * so 5-15MB mobile photos shrink to ~250-600KB crisp JPEGs without hitting 413 limits.
 */
async function compressImageIfNeeded(file: File): Promise<{ blob: Blob; contentType: string; filename: string }> {
  const rawMime = (file.type || '').toLowerCase().trim();
  const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  const isCompressibleImage =
    (mime.startsWith('image/') && mime !== 'image/svg+xml' && mime !== 'image/gif') ||
    (!mime && /\.(jpe?g|png|webp|heic|heif|avif|bmp)$/i.test(file.name));

  if (!isCompressibleImage || typeof document === 'undefined') {
    return { blob: file, contentType: mime || 'application/octet-stream', filename: file.name };
  }

  // Already small standard web image under 900KB: keep original quality as-is
  if (file.size <= 900 * 1024 && (mime === 'image/jpeg' || mime === 'image/webp' || mime === 'image/png')) {
    return { blob: file, contentType: mime, filename: file.name };
  }

  let objectUrl: string | null = null;
  let bitmap: ImageBitmap | null = null;

  try {
    let srcWidth = 0;
    let srcHeight = 0;
    let drawSource: CanvasImageSource | null = null;

    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(file);
        srcWidth = bitmap.width;
        srcHeight = bitmap.height;
        drawSource = bitmap;
      } catch {
        // Fallback to HTMLImageElement below
      }
    }

    if (!drawSource) {
      objectUrl = URL.createObjectURL(file);
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = (e) => reject(e);
        el.src = objectUrl!;
      });
      srcWidth = img.naturalWidth || img.width;
      srcHeight = img.naturalHeight || img.height;
      drawSource = img;
    }

    if (!srcWidth || !srcHeight) {
      return { blob: file, contentType: mime || 'image/jpeg', filename: file.name };
    }

    const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(srcWidth, srcHeight));
    const targetWidth = Math.max(1, Math.round(srcWidth * scale));
    const targetHeight = Math.max(1, Math.round(srcHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { blob: file, contentType: mime || 'image/jpeg', filename: file.name };
    }

    // Fill white background in case PNG has transparent pixels when converting to JPEG
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetWidth, targetHeight);
    ctx.drawImage(drawSource, 0, 0, targetWidth, targetHeight);

    let compressed = await canvasToBlob(canvas, 'image/jpeg', 0.82);
    if (compressed && compressed.size > MAX_PROXY_BINARY_BYTES) {
      compressed = await canvasToBlob(canvas, 'image/jpeg', 0.65);
    }

    if (compressed && (compressed.size < file.size || file.size > MAX_PROXY_BINARY_BYTES)) {
      const safeName = file.name.replace(/\.[^.]+$/, '') + '.jpg';
      return { blob: compressed, contentType: 'image/jpeg', filename: safeName };
    }
  } catch (err) {
    console.warn('Client-side image compression skipped, falling back to original file:', err);
  } finally {
    if (bitmap && typeof bitmap.close === 'function') bitmap.close();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }

  return { blob: file, contentType: mime || 'image/jpeg', filename: file.name };
}

/**
 * Signed direct upload to Cloudinary via multipart/form-data (bypasses serverless body limits for large media).
 */
async function uploadDirectToCloudinary(
  blob: Blob,
  filename: string,
  contentType: string,
  folder: string,
  headers: Record<string, string>
): Promise<string> {
  const sigRes = await fetch(`${API_BASE}/upload/signature`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      folder,
      contentType,
      sizeBytes: blob.size,
    }),
  });

  if (!sigRes.ok) {
    const errJson = await sigRes.json().catch(() => ({}));
    throw new Error(errJson.error?.message || errJson.message || `Failed to authorize upload (status ${sigRes.status})`);
  }

  const sigJson = await sigRes.json();
  const { signature, timestamp, apiKey, cloudName, folder: safeFolder } = sigJson.data || {};
  if (!signature || !apiKey || !cloudName) {
    throw new Error('Server returned incomplete upload signature.');
  }

  const formData = new FormData();
  formData.append('file', blob, filename);
  formData.append('api_key', apiKey);
  formData.append('timestamp', String(timestamp));
  formData.append('signature', signature);
  formData.append('folder', safeFolder || folder);

  const cloudRes = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/auto/upload`, {
    method: 'POST',
    body: formData,
  });

  const cloudJson = await cloudRes.json().catch(() => ({}));
  if (!cloudRes.ok || !cloudJson.secure_url) {
    throw new Error(cloudJson.error?.message || `Direct media upload failed with status ${cloudRes.status}`);
  }

  return cloudJson.secure_url;
}

/**
 * Upload an image or file securely to Cloudinary.
 * Automatically compresses high-resolution phone photos and falls back to signed direct upload if needed.
 */
export async function uploadItemPhoto(file: File, folder: string = 'items'): Promise<string> {
  if (!file || file.size === 0) {
    throw new Error('Selected photo is empty (0 bytes). Please capture or select another image.');
  }

  const token = localStorage.getItem('borrowflex_token');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const prepared = await compressImageIfNeeded(file);

  // If binary exceeds safe serverless proxy size or is a special mobile format (HEIC/AVIF), use signed direct upload
  const useDirectUpload =
    prepared.blob.size > MAX_PROXY_BINARY_BYTES ||
    ['image/heic', 'image/heif', 'image/avif', 'application/octet-stream'].includes(prepared.contentType);

  if (useDirectUpload) {
    return await uploadDirectToCloudinary(prepared.blob, prepared.filename, prepared.contentType, folder, headers);
  }

  const base64Data = await fileToBase64(prepared.blob);
  const res = await fetch(`${API_BASE}/upload`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      filename: prepared.filename,
      contentType: prepared.contentType,
      folder,
      data: base64Data,
    }),
  });

  if (res.status === 413) {
    return await uploadDirectToCloudinary(prepared.blob, prepared.filename, prepared.contentType, folder, headers);
  }

  if (!res.ok) {
    const errJson = await res.json().catch(() => ({}));
    // Retry via signed direct upload if proxy rejected a valid camera image format
    if (res.status === 400 && prepared.contentType.startsWith('image/') && !errJson.error?.message?.includes('SVG')) {
      try {
        return await uploadDirectToCloudinary(prepared.blob, prepared.filename, prepared.contentType, folder, headers);
      } catch {
        // Fall through to original error message if direct upload also fails
      }
    }
    throw new Error(errJson.error?.message || errJson.message || `Media upload returned status ${res.status}`);
  }

  const json = await res.json();
  const url = json.data?.publicUrl || json.data?.url;
  if (!url) {
    throw new Error('Upload endpoint did not return an image URL');
  }
  return url;
}
