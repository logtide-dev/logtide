import type { EngineType, StorageConfig } from '@logtide/reservoir';

export const STORAGE_ENGINE: EngineType =
  (process.env.STORAGE_ENGINE as EngineType) || 'timescale';

export function getClickHouseConfig(): StorageConfig {
  return {
    host: process.env.CLICKHOUSE_HOST || 'localhost',
    port: parseInt(process.env.CLICKHOUSE_PORT || '8123', 10),
    database: process.env.CLICKHOUSE_DATABASE || 'logtide',
    username: process.env.CLICKHOUSE_USERNAME || 'default',
    password: process.env.CLICKHOUSE_PASSWORD || '',
  };
}

export function getMongoDBConfig(): StorageConfig {
  // Parse URI or use individual env vars
  const uri = process.env.MONGODB_URI;
  if (uri) {
    // Extract host/port/database from URI for StorageConfig compatibility
    try {
      const url = new URL(uri);
      const uriAuthSource = url.searchParams.get('authSource');
      return {
        host: url.hostname || 'localhost',
        port: parseInt(url.port || '27017', 10),
        database: url.pathname.replace('/', '') || process.env.MONGODB_DATABASE || 'logtide',
        username: decodeURIComponent(url.username || ''),
        password: decodeURIComponent(url.password || ''),
        ...(uriAuthSource ? { options: { authSource: uriAuthSource } } : {}),
      };
    } catch {
      // Fallback for non-standard URIs (e.g. replica set URIs)
    }
  }

  const authSource = process.env.MONGODB_AUTH_SOURCE;
  const noAuth = process.env.MONGODB_AUTH === 'none';
  return {
    host: process.env.MONGODB_HOST || 'localhost',
    port: parseInt(process.env.MONGODB_PORT || '27017', 10),
    database: process.env.MONGODB_DATABASE || 'logtide',
    username: noAuth ? '' : process.env.MONGODB_USERNAME || '',
    password: noAuth ? '' : process.env.MONGODB_PASSWORD || '',
    ...(authSource ? { options: { authSource } } : {}),
  };
}

export function validateStorageConfig(): void {
  if (!['timescale', 'clickhouse', 'mongodb'].includes(STORAGE_ENGINE)) {
    throw new Error(`Invalid STORAGE_ENGINE: "${STORAGE_ENGINE}". Must be "timescale", "clickhouse", or "mongodb".`);
  }
  if (STORAGE_ENGINE === 'clickhouse') {
    if (!process.env.CLICKHOUSE_HOST) {
      throw new Error('Missing CLICKHOUSE_HOST (required when STORAGE_ENGINE=clickhouse)');
    }
    if (!process.env.CLICKHOUSE_DATABASE) {
      throw new Error('Missing CLICKHOUSE_DATABASE (required when STORAGE_ENGINE=clickhouse)');
    }
  }
  if (STORAGE_ENGINE === 'mongodb') {
    if (!process.env.MONGODB_URI && !process.env.MONGODB_HOST) {
      throw new Error('Missing MONGODB_URI or MONGODB_HOST (required when STORAGE_ENGINE=mongodb)');
    }
    const auth = process.env.MONGODB_AUTH;
    if (auth && auth !== 'none') {
      throw new Error(`Invalid MONGODB_AUTH: "${auth}". Leave it empty, or set "none" for a MongoDB without authentication.`);
    }
    // A MONGODB_URI is a whole address: one without a user says there is none.
    if (!process.env.MONGODB_URI && auth !== 'none') {
      const missing = ['MONGODB_USERNAME', 'MONGODB_PASSWORD'].filter((name) => !process.env[name]);
      if (missing.length > 0) {
        throw new Error(
          `Missing ${missing.join(' and ')} (required when STORAGE_ENGINE=mongodb). Set them in .env: ` +
          'with the mongodb profile of docker compose the user is created at the first start. ' +
          'For a MongoDB that runs without authentication set MONGODB_AUTH=none.',
        );
      }
    }
  }
}
