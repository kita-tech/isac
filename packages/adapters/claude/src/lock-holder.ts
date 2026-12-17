// 排他の判定用。親がプロセスを止めるまで鍵を持つ。
import { installSqliteWarningFilter } from "../../../runtime/src/turn/lock";

installSqliteWarningFilter();
process.stdout.write(`pid ${process.pid}\n`);
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(process.argv[2]);
db.exec("PRAGMA busy_timeout=0");
db.exec("BEGIN IMMEDIATE");
process.stdout.write("locked\n");
setInterval(() => {}, 1 << 30);
