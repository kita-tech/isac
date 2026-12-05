import { defineEnv, string, url } from 'void/env';

export default defineEnv({
  MEMORY_SERVICE_URL: url().default('http://127.0.0.1:8212'),
  SESSION_SECRET: string().optional(),
});
