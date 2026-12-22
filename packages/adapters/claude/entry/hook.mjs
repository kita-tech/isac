// 古い Node では本体の構文解析も行わない。通常の Hook は失敗しても会話を止めない。
const maintenance = process.argv[2] === "diagnose" || process.argv[2] === "recover";
if (Number(process.versions.node.split(".")[0]) >= 24) {
  import("./hook-body.mjs").catch(function () {
    process.exitCode = process.argv[2] === "--self-test" ? 1 : maintenance ? 2 : 0;
  });
} else if (maintenance) process.exitCode = 2;
