/**
 * 浏览器端保存密钥的回归测试。
 *
 * 背景：SettingsFormModel.save() 把 secret spec 的 write() 返回值当作「这一步是否
 * 保存成功」。旧实现用 setTimeout(0) 读本地缓存，describe 还没返回就判失败，
 * 导致密钥实际已写入却提示「本部署没有接受这些值」。这里用异步 describe 的替身
 * 复现时序，确认 write() 会等到 describe 返回 configured=true 才判定成功。
 */
import assert from "node:assert/strict";
import test from "node:test";

class FakeSettingsFormModel {
  static instances = [];
  constructor(scope, specs, secretSpecs = []) {
    this.scope = scope;
    this.specs = new Map(specs.map((spec) => [spec.field, spec]));
    this.secretSpecs = new Map(secretSpecs.map((spec) => [spec.field, spec]));
    FakeSettingsFormModel.instances.push(this);
  }
  bind(project) {
    return {
      value: project(),
      listeners: new Set(),
      set(next) {
        this.value = next;
        for (const listener of this.listeners) listener();
      },
      getSnapshot() { return this.value; },
      subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); },
    };
  }
  shell() { return { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false }; }
  field(name) {
    const value = this.scope.getSnapshot().value?.[name];
    return { text: value === undefined ? "" : String(value), invalid: false, overridden: false };
  }
  actions() { return {}; }
  dispose() {}
}

test("填写新平台 Key 后，保存结果等待 describe 返回真实状态，不误报失败", async () => {
  const previousWindow = globalThis.window;
  const stored = new Map();
  const setCalls = [];
  const describeCalls = [];
  const mutateCalls = [];
  const state = {
    status: "ready",
    writable: true,
    revision: 1,
    value: {
      enableDelete: true, enableMove: true, enableSearch: true, enableFetch: true,
      searchChain: "parallel,deepseek", fetchChain: "tavily,firecrawl,deepseek",
    },
    base: {},
    user: {},
  };
  const scope = {
    getSnapshot: () => state,
    subscribe: () => () => {},
    async mutate(ops, revision) { mutateCalls.push({ ops, revision }); return true; },
  };
  const remote = {
    credentials: {
      async set(ref, value) {
        setCalls.push({ ref, value });
        stored.set(ref, value);
        return { ok: true };
      },
      async describe(refs) {
        describeCalls.push([...refs]);
        // 模拟真实 RPC：describe 比 setTimeout(0) 晚得多才返回。
        await new Promise((resolve) => setTimeout(resolve, 25));
        return {
          ok: true,
          value: Object.fromEntries(refs.map((ref) => [ref, { configured: stored.has(ref), writable: true }])),
        };
      },
    },
  };
  const configForms = {
    get: () => scope,
    whileServed: () => () => {},
  };
  const ctx = {
    locale: { bind: () => (key) => key, register: () => () => {} },
    effect: () => () => {},
    slots: { inject: () => () => {}, register: () => () => {} },
    get(name) {
      if (name === "remote") return remote;
      if (name === "configForms") return configForms;
      return undefined;
    },
    configForms,
    logger: { warn() {} },
  };

  let plugin = null;
  const fakeRequire = (id) => {
    if (id === "react") {
      return {
        createElement: () => null,
        useSyncExternalStore: () => null,
        useState: (initial) => [initial, () => {}],
        useRef: (initial) => ({ current: initial }),
        useEffect: () => {},
        Fragment: "Fragment",
      };
    }
    if (id === "react-dom") throw new Error("test 环境不提供 react-dom");
    if (id === "@deepseek-ai/dsh-client-ui-primitives") {
      return { SettingsFormModel: FakeSettingsFormModel };
    }
    throw new Error("unexpected require: " + id);
  };

  try {
    globalThis.window = {
      __ModuleLoader__: {
        load(definition) {
          assert.equal(definition.id, "augmented-dsh");
          plugin = definition.factory(fakeRequire);
        },
      },
    };
    await import("../lib/client.js");
    assert.equal(typeof plugin?.apply, "function");

    FakeSettingsFormModel.instances.length = 0;
    plugin.apply(ctx);
    assert.equal(FakeSettingsFormModel.instances.length, 1, "设置页应创建一份配置表单");
    const form = FakeSettingsFormModel.instances[0];

    const tinyfish = form.secretSpecs.get("tinyfishApiKey");
    const exa = form.secretSpecs.get("exaApiKey");
    assert.equal(typeof tinyfish?.write, "function");
    assert.equal(typeof exa?.write, "function");

    // 依次写入两家新 Key，模拟 SettingsFormModel.save() 的 landed = await run() && landed。
    let landed = true;
    landed = (await tinyfish.write("tf-test-key")) && landed;
    landed = (await exa.write("exa-test-key")) && landed;
    assert.equal(landed, true, "密钥已成功写入时 write() 必须返回 true");
    assert.deepEqual(setCalls.map((call) => call.ref), ["TINYFISH_API_KEY", "EXA_API_KEY"]);
    assert.equal(stored.get("TINYFISH_API_KEY"), "tf-test-key");
    assert.equal(stored.get("EXA_API_KEY"), "exa-test-key");
    // 两次写入都应实际等到 describe（含各平台初始化时 readAllCredentials 的调用）。
    assert.ok(describeCalls.filter((refs) => refs.includes("TINYFISH_API_KEY")).length >= 2);
    assert.ok(describeCalls.filter((refs) => refs.includes("EXA_API_KEY")).length >= 2);
    assert.equal(mutateCalls.length, 0, "只填 Key 不改链时不应有配置 mutate");
  } finally {
    FakeSettingsFormModel.instances.length = 0;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
