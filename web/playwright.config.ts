// 通しのテスト（Playwright）の設定。tests/test_web.sh が、Memory Service と管理画面を起動してから、
// 公式の Playwright のイメージの中で流す（WEB_URL などの環境変数はそこから渡す）。
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  // テストは同じ Memory Service の状態（利用者・記憶）を使うので、1 つずつ順に流す
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  reporter: 'list',
  use: {
    baseURL: process.env.WEB_URL ?? 'http://localhost:5320',
    trace: 'off',
    acceptDownloads: true,
  },
});
