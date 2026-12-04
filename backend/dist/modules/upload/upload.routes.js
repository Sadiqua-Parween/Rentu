"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const crypto_1 = __importDefault(require("crypto"));
const express_1 = require("express");
const env_1 = require("../../config/env");
const response_1 = require("../../middleware/response");
const auth_1 = require("../../middleware/auth");
const router = (0, express_1.Router)();
const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25MB max upload limit matching chat attachments
const ALLOWED_MIME_TYPES = [
    // Images (Standard web + mobile camera image formats for listings, avatars, and proof photos)
    'image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'image/svg+xml', 'image/heic', 'image/heif', 'image/avif',
    // Documents (Safe rental agreements, receipts, or verification documents)
    'application/pdf',
];
const ALLOWED_FOLDERS = [
    'items', 'gear', 'avatars', 'banners', 'requests', 'wishes',
    'chat', 'chat_videos', 'chat_photos', 'chat_files', 'chat_docs',
];
function createSignedCloudinaryParams(folder) {
    const safeFolder = ALLOWED_FOLDERS.includes(folder) ? folder : 'items';
    const timestamp = Math.floor(Date.now() / 1000);
    const strToSign = `folder=${safeFolder}&timestamp=${timestamp}${env_1.ENV.CLOUDINARY_API_SECRET}`;
    const signature = crypto_1.default.createHash('sha1').update(strToSign).digest('hex');
    return { safeFolder, timestamp, signature };
}
router.post('/', auth_1.authMiddleware, async (req, res) => {
    try {
        const { data: base64Data, filename, contentType = 'image/jpeg', folder = 'items' } = req.body;
        if (!base64Data) {
            return (0, response_1.sendError)(res, 'BAD_REQUEST', 'File data is required', 400);
        }
        const rawMime = String(contentType).toLowerCase().trim();
        const cleanContentType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
        if (!ALLOWED_MIME_TYPES.includes(cleanContentType)) {
            return (0, response_1.sendError)(res, 'BAD_REQUEST', 'Unsupported file type. Please upload images or PDF documents up to 25 MB.', 400);
        }
        // Strip data URL prefix if present (e.g. data:image/jpeg;base64, data:video/mp4;base64, etc.)
        const cleanBase64 = base64Data.replace(/^data:[a-zA-Z0-9/+-]+;base64,/i, '');
        const buffer = Buffer.from(cleanBase64, 'base64');
        if (buffer.length > MAX_FILE_SIZE_BYTES) {
            return (0, response_1.sendError)(res, 'BAD_REQUEST', 'File exceeds the maximum upload limit of 25 MB', 400);
        }
        // Cryptographic magic byte verification for standard raster/SVG images (skip for HEIC/AVIF ISOBMFF containers)
        if (cleanContentType.startsWith('image/') &&
            cleanContentType !== 'image/heic' &&
            cleanContentType !== 'image/heif' &&
            cleanContentType !== 'image/avif') {
            const isJpeg = buffer.length >= 3 && buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF;
            const isPng = buffer.length >= 4 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47;
            const isGif = buffer.length >= 4 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38;
            const isWebp = buffer.length >= 12 && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50;
            const isSvg = cleanContentType === 'image/svg+xml' && buffer.toString('utf8', 0, Math.min(buffer.length, 100)).includes('<svg');
            const isBmp = buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4D;
            if (!isJpeg && !isPng && !isGif && !isWebp && !isSvg && !isBmp) {
                return (0, response_1.sendError)(res, 'BAD_REQUEST', 'Invalid file contents: Uploaded file does not contain genuine image bytes', 400);
            }
            // XSS Prevention: Disallow scripts and executable event handlers inside SVG images
            if (cleanContentType === 'image/svg+xml') {
                const svgContent = buffer.toString('utf8');
                if (/<script\b/i.test(svgContent) ||
                    /javascript\s*:/i.test(svgContent) ||
                    /\bon[a-zA-Z]+\s*=/i.test(svgContent) ||
                    /<foreignObject\b/i.test(svgContent) ||
                    /<use\b[^>]*href\s*=\s*["']?data:/i.test(svgContent) ||
                    /<animate\b/i.test(svgContent) ||
                    /<set\b/i.test(svgContent)) {
                    return (0, response_1.sendError)(res, 'BAD_REQUEST', 'Security policy violation: SVG contains executable or dynamic script content', 400);
                }
            }
        }
        // Cloudinary Upload
        if (!env_1.ENV.CLOUDINARY_CLOUD_NAME || !env_1.ENV.CLOUDINARY_API_KEY || !env_1.ENV.CLOUDINARY_API_SECRET) {
            return (0, response_1.sendError)(res, 'INTERNAL_SERVER_ERROR', 'Cloudinary media storage is not configured', 500);
        }
        const { safeFolder, timestamp, signature } = createSignedCloudinaryParams(folder);
        const formData = new URLSearchParams();
        formData.append('file', `data:${cleanContentType};base64,${cleanBase64}`);
        formData.append('api_key', env_1.ENV.CLOUDINARY_API_KEY);
        formData.append('timestamp', timestamp.toString());
        formData.append('signature', signature);
        formData.append('folder', safeFolder);
        const resCloudinary = await fetch(`https://api.cloudinary.com/v1_1/${env_1.ENV.CLOUDINARY_CLOUD_NAME}/auto/upload`, {
            method: 'POST',
            body: formData,
        });
        const dataCloudinary = await resCloudinary.json();
        if (dataCloudinary.secure_url) {
            return (0, response_1.sendSuccess)(res, {
                publicUrl: dataCloudinary.secure_url,
                url: dataCloudinary.secure_url,
                path: dataCloudinary.public_id,
            });
        }
        console.error('Cloudinary upload failure:', dataCloudinary.error?.message || dataCloudinary);
        const isProd = env_1.ENV.NODE_ENV === 'production';
        const uploadErrMsg = isProd ? 'Media upload failed' : (dataCloudinary.error?.message || 'Media upload failed');
        return (0, response_1.sendError)(res, 'UPLOAD_FAILED', uploadErrMsg, 500);
    }
    catch (err) {
        console.error('Backend upload handler error:', err);
        const isProd = env_1.ENV.NODE_ENV === 'production';
        return (0, response_1.sendError)(res, 'INTERNAL_SERVER_ERROR', isProd ? 'An error occurred during file upload.' : (err.message || 'Upload failed'), 500);
    }
});
/**
 * Issue a signed Cloudinary upload token so large files (>2.5 MB) upload directly via FormData
 * without hitting serverless JSON body payload limits (HTTP 413).
 */
router.post('/signature', auth_1.authMiddleware, async (req, res) => {
    try {
        const { folder = 'items', contentType = 'image/jpeg', sizeBytes } = req.body || {};
        const cleanContentType = String(contentType).toLowerCase().trim();
        if (cleanContentType && !ALLOWED_MIME_TYPES.includes(cleanContentType) && !cleanContentType.startsWith('image/')) {
            return (0, response_1.sendError)(res, 'BAD_REQUEST', 'Unsupported file type.', 400);
        }
        if (typeof sizeBytes === 'number' && sizeBytes > MAX_FILE_SIZE_BYTES) {
            return (0, response_1.sendError)(res, 'BAD_REQUEST', 'File exceeds the maximum upload limit of 25 MB', 400);
        }
        if (!env_1.ENV.CLOUDINARY_CLOUD_NAME || !env_1.ENV.CLOUDINARY_API_KEY || !env_1.ENV.CLOUDINARY_API_SECRET) {
            return (0, response_1.sendError)(res, 'INTERNAL_SERVER_ERROR', 'Cloudinary media storage is not configured', 500);
        }
        const { safeFolder, timestamp, signature } = createSignedCloudinaryParams(folder);
        return (0, response_1.sendSuccess)(res, {
            signature,
            timestamp,
            folder: safeFolder,
            apiKey: env_1.ENV.CLOUDINARY_API_KEY,
            cloudName: env_1.ENV.CLOUDINARY_CLOUD_NAME,
        });
    }
    catch (err) {
        return (0, response_1.sendError)(res, 'INTERNAL_SERVER_ERROR', 'Failed to generate upload signature', 500);
    }
});
exports.default = router;
