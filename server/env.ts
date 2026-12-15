import 'dotenv/config'
import { z } from 'zod'

const schema = z.object({
  DATABASE_PATH: z.string().trim().min(1).default('./data/telecrm.sqlite'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  APP_ORIGINS: z.string().default('http://127.0.0.1:5173,http://localhost:5173'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(12),
  BOOTSTRAP_ADMIN_EMAIL: z.string().email().optional(),
  BOOTSTRAP_ADMIN_NAME: z.string().trim().min(1).max(120).default('Administrator'),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().min(12).max(200).optional(),
  TELEGRAM_API_ID: z.preprocess((value) => value === '' ? undefined : value, z.coerce.number().int().positive().optional()),
  TELEGRAM_API_HASH: z.preprocess((value) => value === '' ? undefined : value, z.string().trim().min(1).optional()),
  TELEGRAM_SESSION_ENCRYPTION_KEY: z.preprocess((value) => value === '' ? undefined : value, z.string().trim().optional()),
  TELEGRAM_PROXY_URL: z.preprocess((value) => value === '' ? undefined : value, z.string().trim().url().optional()),
})

export const env = schema.parse(process.env)
