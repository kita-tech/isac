import { defineEnv, string, url } from 'void/env';

// SESSION_SECRET は optional にしている（Void 1.13.1 では、必須にしたキーに .env の値があると dev サーバーが起動しない）。
// その代わり、server/session.ts が使うときに「無い・32 文字未満」なら例外にする（既定の値には決して戻さない）。
// MEMORY_SERVICE_URL は、Service Binding（MEMORY_SERVICE）を使わないときの Memory Service の URL。
export default defineEnv({
  MEMORY_SERVICE_URL: url().optional(),
  SESSION_SECRET: string().optional(),
});
