import { readFileSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const [directory, notes] = process.argv.slice(2);
if (!directory || !notes) throw new Error("用法：node scripts/release-manifest.mjs <安装包目录> <更新说明>");
const root = fileURLToPath(new URL("../", import.meta.url));
const readJson = path => JSON.parse(readFileSync(resolve(root, path), "utf8"));
const { version } = readJson("package.json");
const config = readJson("src-tauri/tauri.conf.json");
if (config.version !== version) throw new Error("package.json 与 tauri.conf.json 的版本必须一致");
const base = new URL(`./${version}/`, config.plugins.updater.endpoints[0]);
const dmg = `GitDeck_${version}_aarch64.dmg`;
const mac = `GitDeck_${version}_aarch64.app.tar.gz`;
const windows = `GitDeck_${version}_x64-setup.exe`;

function installer(name) {
  if (!statSync(join(directory, name)).size) throw new Error(`文件为空：${name}`);
  return new URL(name, base).href;
}

function signed(name) {
  const signature = readFileSync(join(directory, name + ".sig"), "utf8").trim();
  if (!signature) throw new Error(`缺少签名：${name}`);
  return { url: installer(name), signature };
}

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: { "darwin-aarch64": signed(mac), "windows-x86_64": signed(windows) },
  installers: { "darwin-aarch64": installer(dmg), "windows-x86_64": installer(windows) },
};
console.log(JSON.stringify(manifest, null, 2));
