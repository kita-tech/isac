// 試験用の別プロセス。引数の鍵のファイルで BEGIN IMMEDIATE を取り、止められるまで持ち続ける。
// 起動したらすぐ「pid <n>」を、取れたら「locked」を、それぞれ 1 行で標準出力に書く。ビルドしない素の ESM。
process.stdout.write(`pid ${process.pid}\n`);
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(process.argv[2]);
db.exec("PRAGMA busy_timeout=0");
db.exec("BEGIN IMMEDIATE");
process.stdout.write("locked\n");
setInterval(() => {}, 1 << 30);
