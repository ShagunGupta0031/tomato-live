import 'dotenv/config';

export const config = {
  port: Number(process.env.PORT) || 3000,
  databaseUrl: process.env.DATABASE_URL || '',
  jwtSecret: process.env.JWT_SECRET || '',
  webhookSecret: process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  evalMode: process.env.EVAL_MODE === 'true',
  radiusKm: Number(process.env.DISPATCH_RADIUS_KM) || 5,
  offerSeconds: Number(process.env.OFFER_SECONDS) || 30,
  adminEmail: process.env.ADMIN_EMAIL,
  adminPassword: process.env.ADMIN_PASSWORD,
  llmBaseUrl: process.env.LLM_BASE_URL,
  llmApiKey: process.env.LLM_API_KEY,
  llmModel: process.env.LLM_MODEL,
};

if (!config.databaseUrl) throw new Error('DATABASE_URL is missing (see .env.example)');
if (config.jwtSecret.length < 16) throw new Error('JWT_SECRET must be at least 16 characters');
