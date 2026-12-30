import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
const client = readFileSync(new URL("lib/client.js", root), "utf8");

test("设置页注册到最新版插件页的 bundle 设置槽", () => {
  assert.ok(
    pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-plugin-manager"),
    "客户端清单应声明依赖插件页模块",
  );
  assert.match(client, /ctx\.slots\.inject\("plugins\.bundle\.config"/);
  assert.match(client, /name: "plugins\.bundle\.config",\s*key: NS,/);
  assert.doesNotMatch(client, /name: "settings\.section"/, "旧设置页入口应已移除");
});
