"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.query = exports.pool = void 0;
const pg_1 = require("pg");
const env_1 = require("./env");
const getSslConfig = (dbUrl) => {
    if (!dbUrl)
        return undefined;
    const isRemote = dbUrl.includes('neon.tech') || dbUrl.includes('pooler') || env_1.ENV.NODE_ENV === 'production';
    if (!isRemote)
        return undefined;
    if (process.env.DATABASE_SSL_CA) {
        return {
            ca: process.env.DATABASE_SSL_CA,
            rejectUnauthorized: true,
        };
    }
    if (process.env.DB_SSL_STRICT === 'true') {
        return { rejectUnauthorized: true };
    }
    return { rejectUnauthorized: false };
};
exports.pool = new pg_1.Pool({
    connectionString: env_1.ENV.DATABASE_URL || undefined,
    ssl: getSslConfig(env_1.ENV.DATABASE_URL),
    max: 15,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000, // 10s query timeout prevents runaway queries from locking database tables
    query_timeout: 10000,
});
exports.pool.on('error', (err) => {
    console.error('Unexpected error on idle PostgreSQL client:', err);
});
const query = async (text, params) => {
    if (!env_1.ENV.DATABASE_URL) {
        throw new Error('Database connection not configured: DATABASE_URL environment variable is missing.');
    }
    const start = Date.now();
    const res = await exports.pool.query(text, params);
    const duration = Date.now() - start;
    if (env_1.ENV.NODE_ENV === 'development' && duration > 100) {
        console.log(`Executed query in ${duration}ms: ${text.slice(0, 80)}`);
    }
    return res;
};
exports.query = query;
