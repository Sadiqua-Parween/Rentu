import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import dotenv from 'dotenv';

// Attempt to load .env from multiple potential working directories / locations
const possibleEnvPaths = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), 'backend/.env'),
  path.resolve(__dirname, '../../.env'),
  path.resolve(__dirname, '../../../.env'),
  path.resolve(__dirname, '../../../backend/.env'),
];

for (const envPath of possibleEnvPaths) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
  }
}
dotenv.config(); // fallback default

const rawGeminiKey = (process.env.GEMINI_API_KEY || '').trim().replace(/^["']|["']$/g, '');
const isPlaceholderKey =
  rawGeminiKey.includes('your_key_here') ||
  rawGeminiKey.includes('your_gemini_api_key_here') ||
  rawGeminiKey === '';

const isProd = (process.env.NODE_ENV || 'production') === 'production' || Boolean(process.env.VERCEL);

const databaseUrl = (process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim();
if (isProd && !databaseUrl) {
  console.error('FATAL CONFIGURATION ERROR: DATABASE_URL environment variable is missing.');
}

// Generate an ephemeral per-process secret only if JWT_SECRET is missing (never use a static hardcoded secret)
const fallbackSecret = crypto.randomBytes(32).toString('hex');
const jwtSecret = (process.env.JWT_SECRET || '').trim();
if (isProd && !jwtSecret) {
  console.error('FATAL SECURITY ERROR: JWT_SECRET environment variable is missing in production. Set a strong secret in environment variables.');
}

const vapidPublicKey = (process.env.VAPID_PUBLIC_KEY || '').trim();
const vapidPrivateKey = (process.env.VAPID_PRIVATE_KEY || '').trim();
if (isProd && (!vapidPublicKey || !vapidPrivateKey)) {
  console.warn('CONFIGURATION WARNING: VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are not pinned in environment variables. Push subscriptions may invalidate across cold starts.');
}

export const ENV = {
  PORT: process.env.PORT ? parseInt(process.env.PORT, 10) : 5001,
  DATABASE_URL: databaseUrl,
  JWT_SECRET: jwtSecret || fallbackSecret,
  NODE_ENV: process.env.NODE_ENV || (process.env.VERCEL ? 'production' : 'development'),
  FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID || 'rentu-732b7',
  GEMINI_API_KEY: isPlaceholderKey ? '' : rawGeminiKey,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || '',
  CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME || '',
  CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY || '',
  CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET || '',
  VAPID_PUBLIC_KEY: vapidPublicKey,
  VAPID_PRIVATE_KEY: vapidPrivateKey,
  VAPID_SUBJECT: (process.env.VAPID_SUBJECT || 'mailto:support@rentu.site').trim(),
};
