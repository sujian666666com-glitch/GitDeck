import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw new Error("无效的发布版本");
for (const file of ["package.json", "src-tauri/tauri.conf.json"]) {
  const data = JSON.parse(readFileSync(file, "utf8"));
  data.version = version;
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}
const cargo = "src-tauri/Cargo.toml";
const source = readFileSync(cargo, "utf8");
const packageVersion = /(^\[package\]\s*\n(?:[^\[]*?\n)?)version = "[^"]+"/m;
if (!packageVersion.test(source)) throw new Error("未找到 Cargo 包版本");
writeFileSync(cargo, source.replace(packageVersion, `$1version = "${version}"`));
