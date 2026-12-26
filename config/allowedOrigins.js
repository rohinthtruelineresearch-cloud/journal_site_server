// Frontend origins allowed to call the API with credentials (CORS) and to receive users
// after Google sign-in. Only exact https origins of our own sites; localhost only outside
// production. FRONTEND_URL (and an optional comma-separated EXTRA_ALLOWED_ORIGINS) are added.
const PRODUCTION_ORIGINS = [
  'https://jaieid.com',
  'https://www.jaieid.com',
  'https://jaeid.com',
  'https://www.jaeid.com',
];
const DEVELOPMENT_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000'];

const toOrigin = (url) => {
  try {
    const { origin, protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:' ? origin : null;
  } catch {
    return null;
  }
};

const configuredOrigins = () => {
  const isProduction = process.env.NODE_ENV === 'production';
  const extra = [process.env.FRONTEND_URL, ...(process.env.EXTRA_ALLOWED_ORIGINS || '').split(',')]
    .map(s => (s || '').trim())
    .filter(Boolean)
    .map(toOrigin)
    .filter(Boolean)
    // Never let a misconfigured variable open production up to plain http sites
    .filter(origin => !isProduction || origin.startsWith('https://'));
  return [...new Set([...PRODUCTION_ORIGINS, ...(isProduction ? [] : DEVELOPMENT_ORIGINS), ...extra])];
};

const allowedOrigins = configuredOrigins();

const isAllowedOrigin = (url) => {
  if (!url || typeof url !== 'string') return false;
  const origin = toOrigin(url);
  return !!origin && allowedOrigins.includes(origin);
};

module.exports = { allowedOrigins, isAllowedOrigin };
