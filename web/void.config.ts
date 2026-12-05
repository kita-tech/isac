import { defineConfig } from 'void/config';

// 管理画面は D1 を持たない（void/db を import しない）。
// Memory Service を Service Binding で呼ぶ場合は、本番の設定で次を足す（ローカルの dev では届かないので既定では書かない。⚠️ 本番は未確認）:
//   cloudflare: { services: [{ binding: 'MEMORY_SERVICE', service: 'isac-memory' }] },
export default defineConfig({
  routing: { typedRoutes: true },
  worker: {
    compatibility_date: '2026-03-24',
    // 同じアカウントの *.workers.dev（Memory Service）への fetch を、公開のインターネット経由で送る。
    // 無いと Cloudflare が 404（error 1042）を返し、ログインが「Memory Service から想定外の応答」の 502 になる（本番で確認）
    compatibility_flags: ['global_fetch_strictly_public'],
  },
  head: {
    title: 'ISAC 管理画面',
    htmlAttrs: { lang: 'ja' },
    meta: [
      { charset: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { name: 'robots', content: 'noindex' },
    ],
  },
});
