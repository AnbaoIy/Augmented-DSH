/**
 * TinyFish 与 Exa 两个第三方平台的接入测试：
 * 请求形状（端点、方法、鉴权头、请求体）、结果映射、单页/整请求失败回退，
 * 以及新增配置字段与凭据解析。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { apply, Config } from "../lib/index.js";
import { buildRuntime, hasAnyThirdPartyApi } from "../lib/chain.js";
import { platformMeta } from "../lib/platforms.js";

/** cordis 交给 apply 的 config 里，叶子字段是 reactive 的。 */
const field = (value) => ({ get: () => value });

function makeConfig(overrides = {}) {
  return {
    enableDelete: field(true),
    enableMove: field(true),
    enableSearch: field(true),
    enableFetch: field(true),
    searchChain: field("deepseek,parallel"),
    fetchChain: field("deepseek,tavily"),
    totalTimeoutMs: field(28000),
    platformTimeoutMs: field(15000),
    minChars: field(500),
    maxResults: field(8),
    onlyMainContent: field(true),
    ...overrides,
  };
}

/** 造一个带内置 provider 的假宿主。 */
function makeCtx() {
  const searchProviders = new Map();
  const fetchProviders = new Map();
  const ctx = {
    get: () => undefined,
    inject(keys, callback) {
      if (keys.includes("webServer")) return () => {};
      if (keys.includes("web") || keys.includes("settings")) callback(ctx);
      return () => {};
    },
    logger: { warn() {} },
    web: {
      searchProviders,
      fetchProviders,
      registerSearchProvider(provider) { searchProviders.set(provider.id, provider); return () => {}; },
      registerFetchProvider(provider) { fetchProviders.set(provider.id, provider); return () => {}; },
    },
  };
  return { ctx, searchProviders, fetchProviders };
}

/** 替换 globalThis.fetch 并在回调结束后恢复。 */
async function withFetch(handler, work) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await work();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("新增平台元信息与 Config 字段齐全，默认链为空", () => {
  const meta = platformMeta();
  const tinyfish = meta.find((platform) => platform.id === "tinyfish");
  const exa = meta.find((platform) => platform.id === "exa");
  assert.deepEqual(tinyfish.functions, ["search", "fetch"]);
  assert.deepEqual(exa.functions, ["search", "fetch"]);
  assert.equal(tinyfish.keyRef, "TINYFISH_API_KEY");
  assert.equal(exa.keyRef, "EXA_API_KEY");
  assert.equal(tinyfish.defaultBaseURL, "https://api.search.tinyfish.ai");
  assert.equal(tinyfish.defaultFetchBaseURL, "https://api.fetch.tinyfish.ai");
  assert.equal(exa.defaultBaseURL, "https://api.exa.ai");

  const shape = Config.meta.shape;
  for (const key of ["tinyfishApiKey", "tinyfishKeyEnv", "tinyfishBaseURL", "tinyfishFetchBaseURL", "tinyfishTimeoutMs",
    "exaApiKey", "exaKeyEnv", "exaBaseURL", "exaTimeoutMs"]) {
    assert.ok(key in shape, `缺少配置字段 ${key}`);
  }
  assert.equal(shape.tinyfishKeyEnv.meta.default, "TINYFISH_API_KEY");
  assert.equal(shape.tinyfishFetchBaseURL.meta.default, "https://api.fetch.tinyfish.ai");
  assert.equal(shape.exaKeyEnv.meta.default, "EXA_API_KEY");
  // 插件不预选平台：默认链留空，由用户在设置页自行选择。
  assert.equal(shape.searchChain.meta.default, "");
  assert.equal(shape.fetchChain.meta.default, "");
});

test("新增平台的基础地址可分别覆盖；第三方 API 判定覆盖两家新平台", async () => {
  const runtime = buildRuntime({}, {
    tinyfishApiKey: field("tf-key"),
    tinyfishFetchBaseURL: field("https://fetch.proxy.example/"),
    exaApiKey: field("exa-key"),
    exaBaseURL: field("https://exa.proxy.example/v1/"),
  });
  assert.equal(runtime.baseURLFor("tinyfish"), "https://api.search.tinyfish.ai");
  assert.equal(runtime.fetchBaseURLFor("tinyfish"), "https://fetch.proxy.example");
  assert.equal(runtime.baseURLFor("exa"), "https://exa.proxy.example/v1");
  assert.equal(runtime.fetchBaseURLFor("exa"), "https://exa.proxy.example/v1");
  assert.equal(await hasAnyThirdPartyApi(runtime), true);

  const tinyfishOnly = buildRuntime({}, { tinyfishApiKey: field("tf-key") });
  assert.equal(await hasAnyThirdPartyApi(tinyfishOnly), true);
  const none = buildRuntime({}, {});
  assert.equal(await hasAnyThirdPartyApi(none), false);

  // 只覆盖搜索地址时，TinyFish 抓取仍走自己的默认主机，不跟着搜索地址走。
  const searchOnly = buildRuntime({}, { tinyfishBaseURL: field("https://search.proxy.example") });
  assert.equal(searchOnly.baseURLFor("tinyfish"), "https://search.proxy.example");
  assert.equal(searchOnly.fetchBaseURLFor("tinyfish"), "https://api.fetch.tinyfish.ai");
});

test("TinyFish 搜索：GET 查询、X-API-Key 鉴权并映射 snippet/date", async () => {
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({
      query: "hello world",
      results: [
        { position: 1, site_name: "a.example", title: "A 标题", snippet: "一段摘要", url: "https://a.example/1", date: "2026-12-01" },
        { position: 2, title: "B", snippet: "B 摘要", url: "https://b.example/2" },
      ],
      total_results: 2,
    }), { status: 200 });
  }, async () => {
    const { ctx } = makeCtx();
    apply(ctx, makeConfig({ searchChain: field("tinyfish"), tinyfishApiKey: field("tf-secret") }));
    const provider = ctx.web.searchProviders.get("augmented-dsh");
    const result = await provider.search({ query: "hello world", maxResults: 1 });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.method, "GET");
    const target = new URL(calls[0].url);
    assert.equal(target.origin + target.pathname, "https://api.search.tinyfish.ai/");
    assert.equal(target.searchParams.get("query"), "hello world");
    assert.equal(calls[0].init.headers["X-API-Key"], "tf-secret");
    assert.equal(calls[0].init.headers["content-type"], undefined);
    assert.deepEqual(result.sources, [
      { url: "https://a.example/1", title: "A 标题", snippet: "一段摘要", publishedAt: "2026-12-01" },
    ]);
  });
});

test("TinyFish 抓取：POST 独立抓取主机、请求 markdown 并返回 final_url", async () => {
  const longText = `# 正文\n${"页面内容".repeat(200)}`;
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({
      results: [{ url: "https://target.example/page", final_url: "https://target.example/final", title: "页面", text: longText }],
      errors: [],
    }), { status: 200 });
  }, async () => {
    const { ctx } = makeCtx();
    apply(ctx, makeConfig({ fetchChain: field("tinyfish"), tinyfishApiKey: field("tf-secret") }));
    const provider = ctx.web.fetchProviders.get("augmented-dsh");
    const result = await provider.fetch({ url: "https://target.example/page" });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.fetch.tinyfish.ai");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers["X-API-Key"], "tf-secret");
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      urls: ["https://target.example/page"], format: "markdown", ttl: 0,
    });
    assert.equal(result.statusCode, 200);
    assert.equal(result.url, "https://target.example/final");
    assert.equal(result.body.kind, "text");
    assert.equal(result.body.content, longText);
    assert.equal(result.truncated, false);
  });
});

test("TinyFish 抓取：单 URL 404 直接返回 notFound，不继续消耗候补额度", async () => {
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({
      results: [],
      errors: [{ url: "https://gone.example", error: "page_not_found", status: 404 }],
    }), { status: 200 });
  }, async () => {
    const { ctx } = makeCtx();
    apply(ctx, makeConfig({
      fetchChain: field("tinyfish,exa"),
      tinyfishApiKey: field("tf-secret"),
      exaApiKey: field("exa-secret"),
    }));
    const provider = ctx.web.fetchProviders.get("augmented-dsh");
    const result = await provider.fetch({ url: "https://gone.example" });
    assert.equal(calls.length, 1);
    assert.equal(result.statusCode, 404);
    assert.equal(result.notFound, true);
    assert.equal(result.body.content, "");
  });
});

test("TinyFish 被反爬拦截时按链换到 Exa 抓取", async () => {
  const calls = [];
  const longText = `# 正文\n${"页面内容".repeat(200)}`;
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith("https://api.fetch.tinyfish.ai")) {
      return new Response(JSON.stringify({
        results: [],
        errors: [{ url: "https://target.example/page", error: "bot_blocked" }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      results: [{ id: "https://target.example/page", url: "https://target.example/page", text: longText }],
      statuses: [{ id: "https://target.example/page", status: "success", source: "crawled" }],
    }), { status: 200 });
  }, async () => {
    const { ctx } = makeCtx();
    apply(ctx, makeConfig({
      fetchChain: field("tinyfish,exa"),
      tinyfishApiKey: field("tf-secret"),
      exaApiKey: field("exa-secret"),
    }));
    const provider = ctx.web.fetchProviders.get("augmented-dsh");
    const result = await provider.fetch({ url: "https://target.example/page" });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, "https://api.exa.ai/contents");
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.content, longText);
  });
});

test("Exa 搜索：POST /search、x-api-key、auto+highlights 并映射摘录", async () => {
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({
      results: [
        {
          id: "https://r.example/1", title: "R", url: "https://r.example/1",
          publishedDate: "2026-11-02T00:00:00.000Z", highlights: ["摘录一", "摘录二"],
        },
        { title: "缺 url" },
      ],
      costDollars: { total: 0.007 },
    }), { status: 200 });
  }, async () => {
    const { ctx } = makeCtx();
    apply(ctx, makeConfig({ searchChain: field("exa"), exaApiKey: field("exa-secret") }));
    const provider = ctx.web.searchProviders.get("augmented-dsh");
    const result = await provider.search({ query: "semantic question" });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.exa.ai/search");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers["x-api-key"], "exa-secret");
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      query: "semantic question", numResults: 8, type: "auto", contents: { highlights: true },
    });
    assert.deepEqual(result.sources, [{
      url: "https://r.example/1",
      title: "R",
      snippet: "摘录一\n\n摘录二",
      publishedAt: "2026-11-02T00:00:00.000Z",
    }]);
  });
});

test("Exa 抓取：POST /contents、顶层 text、maxAgeHours=0 并返回正文", async () => {
  const longText = `# 文章\n${"正文内容".repeat(200)}`;
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({
      results: [{ id: "https://target.example/article", url: "https://target.example/article", title: "文章", text: longText }],
      statuses: [{ id: "https://target.example/article", status: "success", source: "crawled" }],
    }), { status: 200 });
  }, async () => {
    const { ctx } = makeCtx();
    apply(ctx, makeConfig({ fetchChain: field("exa"), exaApiKey: field("exa-secret") }));
    const provider = ctx.web.fetchProviders.get("augmented-dsh");
    const result = await provider.fetch({ url: "https://target.example/article" });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.exa.ai/contents");
    assert.equal(calls[0].init.headers["x-api-key"], "exa-secret");
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      urls: ["https://target.example/article"], text: true, maxAgeHours: 0,
    });
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.kind, "text");
    assert.equal(result.body.content, longText);
    assert.equal(result.truncated, false);
  });
});

test("Exa 抓取：statuses 里的 404 直接返回 notFound", async () => {
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({
      results: [],
      statuses: [{ id: "https://gone.example", status: "error", error: { tag: "CRAWL_NOT_FOUND", httpStatusCode: 404 } }],
    }), { status: 200 });
  }, async () => {
    const { ctx } = makeCtx();
    apply(ctx, makeConfig({ fetchChain: field("exa"), exaApiKey: field("exa-secret") }));
    const provider = ctx.web.fetchProviders.get("augmented-dsh");
    const result = await provider.fetch({ url: "https://gone.example" });
    assert.equal(calls.length, 1);
    assert.equal(result.statusCode, 404);
    assert.equal(result.notFound, true);
    assert.equal(result.body.content, "");
  });
});

test("Exa 搜索额度耗尽（402）时回退到 TinyFish", async () => {
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith("https://api.exa.ai")) {
      return new Response(JSON.stringify({ error: "insufficient credits", tag: "PAYMENT_REQUIRED" }), { status: 402 });
    }
    return new Response(JSON.stringify({
      results: [{ title: "备用", snippet: "候补结果", url: "https://fallback.example/1" }],
    }), { status: 200 });
  }, async () => {
    const { ctx } = makeCtx();
    apply(ctx, makeConfig({
      searchChain: field("exa,tinyfish"),
      exaApiKey: field("exa-secret"),
      tinyfishApiKey: field("tf-secret"),
    }));
    const provider = ctx.web.searchProviders.get("augmented-dsh");
    const result = await provider.search({ query: "fallback" });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].init.method, "GET");
    assert.equal(result.sources[0].url, "https://fallback.example/1");
  });
});

test("未填 TinyFish key 时跳过它，使用已配置的 Exa", async () => {
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({
      results: [{ title: "Exa", url: "https://exa.example/1", highlights: ["摘要"] }],
    }), { status: 200 });
  }, async () => {
    const { ctx } = makeCtx();
    apply(ctx, makeConfig({
      searchChain: field("tinyfish,exa"),
      exaApiKey: field("exa-secret"),
    }));
    const provider = ctx.web.searchProviders.get("augmented-dsh");
    const result = await provider.search({ query: "hello" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.exa.ai/search");
    assert.equal(result.sources[0].url, "https://exa.example/1");
  });
});

test("Parallel 抓取：POST /v1/extract fast + full_content，使用完整正文", async () => {
  const fullText = `# 页面标题\n${"正文内容".repeat(200)}`;
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({
      extract_id: "extract_test",
      results: [{ url: "https://target.example/page", final_url: "https://target.example/final", title: "标题", excerpts: ["简短摘录"], full_content: fullText }],
      errors: [],
      usage: [{ name: "sku_extract_full_content", count: 1 }],
    }), { status: 200 });
  }, async () => {
    const { ctx } = makeCtx();
    apply(ctx, makeConfig({ fetchChain: field("parallel"), parallelApiKey: field("p-secret") }));
    const provider = ctx.web.fetchProviders.get("augmented-dsh");
    const result = await provider.fetch({ url: "https://target.example/page" });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.parallel.ai/v1/extract");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers["x-api-key"], "p-secret");
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      urls: ["https://target.example/page"],
      mode: "fast",
      advanced_settings: {
        full_content: true,
        fetch_policy: { max_age_seconds: 600, timeout_seconds: 10, disable_cache_fallback: true },
      },
    });
    assert.equal(result.statusCode, 200);
    assert.equal(result.url, "https://target.example/final");
    assert.equal(result.body.kind, "text");
    assert.equal(result.body.content, fullText);
    assert.equal(result.truncated, false);
  });
});

test("Parallel 抓取：没有 full_content 时退回 excerpts，errors[] 404 直接 notFound", async () => {
  let mode = "excerpts";
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), init });
    if (mode === "excerpts") {
      return new Response(JSON.stringify({
        results: [{ url: "https://a.example/x", title: "A", excerpts: ["第一段摘录".repeat(80), "第二段摘录".repeat(80)] }],
        errors: [],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      results: [],
      errors: [{ url: "https://gone.example", error_type: "http_error", http_status_code: 404, content: "not found" }],
    }), { status: 200 });
  }, async () => {
    const { ctx } = makeCtx();
    apply(ctx, makeConfig({ fetchChain: field("parallel"), parallelApiKey: field("p-secret") }));
    const provider = ctx.web.fetchProviders.get("augmented-dsh");

    const first = await provider.fetch({ url: "https://a.example/x" });
    assert.equal(first.statusCode, 200);
    assert.equal(first.body.content, `${"第一段摘录".repeat(80)}\n\n${"第二段摘录".repeat(80)}`);

    mode = "notfound";
    const second = await provider.fetch({ url: "https://gone.example" });
    assert.equal(calls.length, 2);
    assert.equal(second.statusCode, 404);
    assert.equal(second.notFound, true);
    assert.equal(second.body.content, "");
  });
});

test("Parallel 搜索与抓取共用同一把 Key，能力表两项都在", () => {
  const meta = platformMeta().find((platform) => platform.id === "parallel");
  assert.deepEqual(meta.functions, ["search", "fetch"]);
});
