/**
 * Augmented-DSH — 平台适配器表。
 *
 * 每个平台声明：可用在哪些功能（search / fetch）、密钥引用、免费额度说明、
 * 获取密钥的官方地址，以及真正的调用实现。
 *
 * 约定：适配器只返回结果，或抛出 {@link PlatformFailure}。
 * 上层（chain.js）按「首选 → 候选」顺序调用，任何 PlatformFailure 都意味着
 * 「这家现在用不了，换下一家」；只有调用方主动取消才不降级。
 */
import { WebError } from "@deepseek-ai/dsh-web";
import { endpoint, errorDetail } from "./config.js";
import { getJSON, postJSON } from "./http.js";
import { isSparse, looksBlocked } from "./heuristics.js";

/** 单条结果摘录的截断长度。 */
const SNIPPET_CHARS = 1200;
/** 返回给工具层的正文上限。 */
const MAX_BODY_CHARS = 200000;

/** 一次不可用尝试：kind 决定上层怎么处理。 */
export class PlatformFailure extends Error {
  /**
   * @param kind - credential / quota / rate-limit / blocked / not-found / empty / error。
   * @param message - 面向用户的一行说明。
   * @param status - 相关 HTTP 状态码（可空）。
   */
  constructor(kind, message, status) {
    super(message);
    this.name = "PlatformFailure";
    this.kind = kind;
    this.status = status;
  }
}

/** 额度类状态码：402/432/433 表示本月套餐额度已经用光。 */
const QUOTA_STATUSES = new Set([402, 432, 433]);

/** 把 HTTP 状态码归到「下一步该做什么」。 */
function classifyStatus(status) {
  if (QUOTA_STATUSES.has(status)) return "quota";
  if (status === 429) return "rate-limit";
  if (status === 401 || status === 407) return "credential";
  if (status === 403) return "blocked";
  if (status === 404 || status === 410) return "not-found";
  return "error";
}

/** 缺少密钥。 */
function credentialFailure(label, envName) {
  return new PlatformFailure(
    "credential",
    `${label} 没有可用 API Key；请在 设置 → 功能增强 里填写，或设置环境变量 ${envName}`,
  );
}

/** 统一把「非 2xx」变成 PlatformFailure。 */
function httpFailure(label, response) {
  const kind = classifyStatus(response.status);
  return new PlatformFailure(kind, `${label} 请求失败（HTTP ${response.status}）${errorDetail(response)}`, response.status);
}

/** 把多条摘录拼成一段并按上限截断。 */
function excerptText(excerpts) {
  if (!Array.isArray(excerpts)) return undefined;
  const joined = excerpts
    .filter((part) => typeof part === "string" && part.trim().length > 0)
    .join("\n\n")
    .trim();
  if (joined.length === 0) return undefined;
  return joined.length <= SNIPPET_CHARS ? joined : `${joined.slice(0, SNIPPET_CHARS)}…`;
}

/** 截断字符串值。 */
function clip(text, limit = SNIPPET_CHARS) {
  if (typeof text !== "string" || text.length === 0) return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}…`;
}

/** 归一成 seam 认识的结果。 */
function fetchResult(url, statusCode, content) {
  const text = typeof content === "string" ? content : "";
  const truncated = text.length > MAX_BODY_CHARS;
  return {
    url,
    statusCode,
    // 拿到手的就是 markdown，必须声明成 text：工具层只对 kind === "html" 跑转换。
    body: { kind: "text", content: truncated ? text.slice(0, MAX_BODY_CHARS) : text },
    truncated,
  };
}

/** 页面确实不存在：返回结果而不是抛错，避免再花一个 credit 去别的平台。 */
function notFoundResult(url, statusCode = 404) {
  return { url, statusCode, body: { kind: "text", content: "" }, truncated: false, notFound: true };
}

//#region DeepSeek 官方
/**
 * DeepSeek 官方不在本插件里直连 API：DSH 自带的
 *   - 搜索  @deepseek-ai/dsh-web-search-deepseek  (provider id: deepseek-official)
 *   - 抓取  @deepseek-ai/dsh-web-fetch-http       (provider id: http)
 * 已经处理好了凭据（API Key / DeepSeek 账号令牌）与端点，本插件只把它当成链上
 * 的第一家来调用，因此设置页不需要、也不应该再让用户填一次 DeepSeek 的 key。
 */
const DEEPSEEK_SEARCH_PROVIDER_IDS = ["deepseek-official", "deepseek-search-api"];
const DEEPSEEK_API_SEARCH_PROVIDER_IDS = ["deepseek-search-api", "deepseek-official"];
const DEEPSEEK_FETCH_PROVIDER_IDS = ["http", "deepseek-fetch-api"];

/** 取宿主已注册的内置 provider（按候选顺序找第一个存在且可用的）。 */
function builtinProvider(ctx, registryKey, providerIds) {
  const registry = ctx?.web?.[registryKey];
  if (!(registry instanceof Map)) return undefined;
  for (const id of providerIds) {
    const provider = registry.get(id);
    if (provider === undefined) continue;
    try {
      if (provider.available?.() === false) continue;
    } catch {
      continue;
    }
    return provider;
  }
  return undefined;
}

/** 转交给内置 provider：请求与响应原样透传，不做任何加工。 */
async function delegate(ctx, registryKey, providerIds, fn, request, signal) {
  const provider = builtinProvider(ctx, registryKey, providerIds);
  if (provider === undefined) {
    throw new PlatformFailure("error", `宿主没有注册内置提供方 ${providerIds.join(" / ")}`);
  }
  return provider[fn](request, signal);
}

const deepseek = {
  id: "deepseek",
  label: "DeepSeek 官方",
  quota: "由 DSH 内置「网页搜索与获取」设置管理",
  keyUrl: "https://platform.deepseek.com/api_keys",
  keyRef: "DEEPSEEK_API_KEY",
  /** 该平台的 key 由宿主插件管理，设置页不再单列配置栏。 */
  managed: true,
  functions: ["search", "fetch"],
  defaultBaseURL: "https://api.deepseek.com/v1/tools",

  async search(ctx, request, _options, signal) {
    // 与 dsh-web 的无显式配置默认一致：DeepSeek 模型路线优先官方 Messages 搜索，
    // 其他路线优先 Search API，再互为候选。
    const route = request?.llmProvider;
    const ids = route === "deepseek-official" || route === "deepseek-account"
      ? DEEPSEEK_SEARCH_PROVIDER_IDS
      : DEEPSEEK_API_SEARCH_PROVIDER_IDS;
    return delegate(ctx, "searchProviders", ids, "search", request, signal);
  },

  async fetch(ctx, request, _options, signal) {
    return delegate(ctx, "fetchProviders", DEEPSEEK_FETCH_PROVIDER_IDS, "fetch", request, signal);
  },
};
//#endregion

//#region Parallel（搜索 + 抓取）
const PARALLEL_DEFAULT_BASE_URL = "https://api.parallel.ai";

const parallel = {
  id: "parallel",
  label: "Parallel",
  quota: "5,000次/月（共用）；搜索1次/次、抓取1次/次",
  keyUrl: "https://platform.parallel.ai/",
  keyRef: "PARALLEL_API_KEY",
  functions: ["search", "fetch"],
  defaultBaseURL: PARALLEL_DEFAULT_BASE_URL,
  async search(ctx, request, options, signal) {
    const limit = Math.max(1, Math.min(options.maxResults, request.maxResults ?? options.maxResults));
    const response = await postJSON(endpoint(options.baseURL, "/v1/search"), {
      headers: { "x-api-key": options.apiKey },
      body: {
        search_queries: [request.query],
        mode: "basic",
        advanced_settings: { max_results: limit },
      },
      signal,
      timeoutMs: options.timeoutMs,
      what: "Parallel 搜索",
      fetchImpl: options.fetchImpl,
    });
    if (!response.ok) throw httpFailure("Parallel 搜索", response);
    const results = Array.isArray(response.json?.results) ? response.json.results : [];
    return {
      sources: results.slice(0, limit).map((item) => {
        if (item === null || typeof item !== "object" || typeof item.url !== "string" || item.url.length === 0) return undefined;
        const snippet = excerptText(item.excerpts);
        return {
          url: item.url,
          ...(clip(item.title) !== undefined ? { title: clip(item.title) } : {}),
          ...(snippet !== undefined ? { snippet } : {}),
          ...(typeof item.publish_date === "string" && item.publish_date.length > 0 ? { publishedAt: item.publish_date } : {}),
        };
      }).filter(Boolean),
      truncated: false,
    };
  },

  async fetch(ctx, request, options, signal) {
    // Extract API：fast 模式（$1/1k URLs，advanced 为 $5/1k 且更慢）；不传 objective，
    // 要求 full_content，拿整页 Markdown。fetch_policy 要求缓存超过 10 分钟即实时抓取，
    // 且实时抓取失败时不回退旧缓存——宁可抛错让链换下一家，也不静默返回过时内容。
    const response = await postJSON(endpoint(options.baseURL, "/v1/extract"), {
      headers: { "x-api-key": options.apiKey },
      body: {
        urls: [request.url],
        mode: "fast",
        advanced_settings: {
          full_content: true,
          fetch_policy: { max_age_seconds: 600, timeout_seconds: 10, disable_cache_fallback: true },
        },
      },
      signal,
      timeoutMs: options.timeoutMs,
      what: "Parallel 抓取",
      fetchImpl: options.fetchImpl,
    });
    if (!response.ok) {
      const failure = httpFailure("Parallel 抓取", response);
      if (failure.kind === "not-found") return notFoundResult(request.url, response.status);
      throw failure;
    }
    const results = Array.isArray(response.json?.results) ? response.json.results : [];
    const hit = results.find((item) => item?.url === request.url)
      ?? results.find((item) => item?.final_url === request.url)
      ?? results[0];
    if (hit !== undefined) {
      // full_content 是完整正文；个别响应未带时退回 excerpts。
      let content = typeof hit.full_content === "string" ? hit.full_content : "";
      if (content.length === 0 && Array.isArray(hit.excerpts)) {
        content = hit.excerpts.filter((part) => typeof part === "string" && part.trim().length > 0).join("\n\n");
      }
      if (looksBlocked(content)) throw new PlatformFailure("blocked", "Parallel 返回的是反爬/登录页");
      if (content.trim().length === 0 || isSparse(content, options.minChars)) {
        throw new PlatformFailure("empty", "Parallel 没有取到可用正文");
      }
      const finalUrl = typeof hit.final_url === "string" && hit.final_url.length > 0
        ? hit.final_url
        : (typeof hit.url === "string" && hit.url.length > 0 ? hit.url : request.url);
      return fetchResult(finalUrl, 200, content);
    }
    // 单 URL 失败在 errors[] 中返回（HTTP 仍是 200）。
    const errors = Array.isArray(response.json?.errors) ? response.json.errors : [];
    const miss = errors.find((item) => item?.url === request.url) ?? errors[0];
    if (miss !== undefined) {
      const status = Number.isInteger(miss.http_status_code) ? miss.http_status_code : undefined;
      if (status === 404 || status === 410) return notFoundResult(request.url, status);
      const type = typeof miss.error_type === "string" && miss.error_type.length > 0 ? miss.error_type : "error";
      const kind = status !== undefined ? classifyStatus(status) : "error";
      const suffix = status !== undefined ? `（HTTP ${status}）` : "";
      throw new PlatformFailure(kind, `Parallel 抓取失败：${type}${suffix}`);
    }
    throw new PlatformFailure("empty", "Parallel 没有返回该页面的内容");
  },
};
//#endregion

//#region Tavily（搜索 + 抓取）
const TAVILY_DEFAULT_BASE_URL = "https://api.tavily.com";

const tavily = {
  id: "tavily",
  label: "Tavily",
  quota: "1,000credits/月；搜索1c/次、抓取0.2c/次",
  keyUrl: "https://app.tavily.com/home",
  keyRef: "TAVILY_API_KEY",
  functions: ["search", "fetch"],
  defaultBaseURL: TAVILY_DEFAULT_BASE_URL,
  async search(ctx, request, options, signal) {
    const limit = Math.max(1, Math.min(options.maxResults, request.maxResults ?? options.maxResults));
    const response = await postJSON(endpoint(options.baseURL, "/search"), {
      headers: { authorization: `Bearer ${options.apiKey}` },
      body: {
        query: request.query,
        max_results: limit,
        search_depth: "basic",
        include_answer: false,
        include_raw_content: false,
      },
      signal,
      timeoutMs: options.timeoutMs,
      what: "Tavily 搜索",
      fetchImpl: options.fetchImpl,
    });
    if (!response.ok) throw httpFailure("Tavily 搜索", response);
    const results = Array.isArray(response.json?.results) ? response.json.results : [];
    return {
      sources: results.slice(0, limit).map((item) => {
        if (item === null || typeof item !== "object" || typeof item.url !== "string" || item.url.length === 0) return undefined;
        const snippet = clip(item.content);
        return {
          url: item.url,
          ...(clip(item.title) !== undefined ? { title: clip(item.title) } : {}),
          ...(snippet !== undefined ? { snippet } : {}),
          ...(typeof item.published_date === "string" && item.published_date.length > 0 ? { publishedAt: item.published_date } : {}),
        };
      }).filter(Boolean),
      truncated: false,
    };
  },

  async fetch(ctx, request, options, signal) {
    const response = await postJSON(endpoint(options.baseURL, "/extract"), {
      headers: { authorization: `Bearer ${options.apiKey}` },
      body: {
        urls: [request.url],
        extract_depth: "basic",
        format: "markdown",
        include_images: false,
      },
      signal,
      timeoutMs: options.timeoutMs,
      what: "Tavily 抓取",
      fetchImpl: options.fetchImpl,
    });
    if (!response.ok) {
      const failure = httpFailure("Tavily 抓取", response);
      if (failure.kind === "not-found") return notFoundResult(request.url, response.status);
      throw failure;
    }
    const results = Array.isArray(response.json?.results) ? response.json.results : [];
    const hit = results.find((item) => item?.url === request.url) ?? results[0];
    if (hit !== undefined) {
      const content = typeof hit.raw_content === "string" ? hit.raw_content : "";
      if (looksBlocked(content)) throw new PlatformFailure("blocked", "Tavily 返回的是反爬/登录页");
      if (isSparse(content, options.minChars)) throw new PlatformFailure("empty", "Tavily 没有取到可用正文");
      return fetchResult(typeof hit.url === "string" && hit.url.length > 0 ? hit.url : request.url, 200, content);
    }
    const failed = Array.isArray(response.json?.failed_results) ? response.json.failed_results : [];
    const miss = failed.find((item) => item?.url === request.url) ?? failed[0];
    const message = typeof miss?.error === "string" && miss.error.length > 0 ? miss.error : "Tavily 未能抓取该地址";
    if (/(404|410)|not found/iu.test(message)) return notFoundResult(request.url, 404);
    throw new PlatformFailure("error", `Tavily 抓取失败: ${message}`);
  },
};
//#endregion

//#region Firecrawl（搜索 + 抓取）
const FIRECRAWL_DEFAULT_BASE_URL = "https://api.firecrawl.dev";

/** Firecrawl 的搜索响应在不同版本里既可能是数组也可能挂在 data.web 上。 */
function firecrawlSearchItems(json) {
  const data = json?.data;
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.web)) return data.web;
  if (Array.isArray(json?.results)) return json.results;
  return [];
}

const firecrawl = {
  id: "firecrawl",
  label: "Firecrawl",
  quota: "1,000credits/月；搜索2c/次、抓取1c/次",
  keyUrl: "https://www.firecrawl.dev/app/api-keys",
  keyRef: "FIRECRAWL_API_KEY",
  functions: ["search", "fetch"],
  defaultBaseURL: FIRECRAWL_DEFAULT_BASE_URL,
  async search(ctx, request, options, signal) {
    const limit = Math.max(1, Math.min(options.maxResults, request.maxResults ?? options.maxResults));
    const response = await postJSON(endpoint(options.baseURL, "/v2/search"), {
      headers: { authorization: `Bearer ${options.apiKey}` },
      body: { query: request.query, limit },
      signal,
      timeoutMs: options.timeoutMs,
      what: "Firecrawl 搜索",
      fetchImpl: options.fetchImpl,
    });
    if (!response.ok) throw httpFailure("Firecrawl 搜索", response);
    if (response.json?.success === false) {
      throw new PlatformFailure("error", `Firecrawl 搜索失败${errorDetail(response)}`);
    }
    return {
      sources: firecrawlSearchItems(response.json).slice(0, limit).map((item) => {
        if (item === null || typeof item !== "object" || typeof item.url !== "string" || item.url.length === 0) return undefined;
        const snippet = clip(item.description ?? item.snippet);
        return {
          url: item.url,
          ...(clip(item.title) !== undefined ? { title: clip(item.title) } : {}),
          ...(snippet !== undefined ? { snippet } : {}),
        };
      }).filter(Boolean),
      truncated: false,
    };
  },

  async fetch(ctx, request, options, signal) {
    const body = {
      url: request.url,
      // 显式锁定 formats，避免命中加价选项。
      formats: ["markdown"],
      onlyMainContent: options.onlyMainContent !== false,
    };
    const response = await postJSON(endpoint(options.baseURL, "/v2/scrape"), {
      headers: { authorization: `Bearer ${options.apiKey}` },
      body,
      signal,
      timeoutMs: options.timeoutMs,
      what: "Firecrawl 抓取",
      fetchImpl: options.fetchImpl,
    });
    if (!response.ok) {
      const failure = httpFailure("Firecrawl 抓取", response);
      if (failure.kind === "not-found") return notFoundResult(request.url, response.status);
      throw failure;
    }
    if (response.json?.success !== true) {
      const detail = errorDetail(response);
      if (/(404|410)|not found/iu.test(detail)) return notFoundResult(request.url, 404);
      throw new PlatformFailure("error", `Firecrawl 抓取失败（HTTP ${response.status}）${detail}`);
    }
    const data = response.json.data ?? {};
    const metadata = data.metadata ?? {};
    const statusCode = Number.isInteger(metadata.statusCode) ? metadata.statusCode : 200;
    const finalUrl = typeof metadata.url === "string" && metadata.url.length > 0 ? metadata.url : request.url;
    const content = typeof data.markdown === "string" ? data.markdown : "";
    if (statusCode >= 400) return fetchResult(finalUrl, statusCode, content);
    if (content.length === 0 || isSparse(content, options.minChars)) {
      throw new PlatformFailure("empty", "Firecrawl 返回了空文档");
    }
    return fetchResult(finalUrl, 200, content);
  },
};
//#endregion

//#region TinyFish（搜索 + 抓取）
/** TinyFish 的搜索与抓取是两个不同的主机，分别配置基础地址。 */
const TINYFISH_SEARCH_DEFAULT_BASE_URL = "https://api.search.tinyfish.ai";
const TINYFISH_FETCH_DEFAULT_BASE_URL = "https://api.fetch.tinyfish.ai";

/** TinyFish 单 URL 失败（HTTP 200 + errors[]）到 PlatformFailure 的映射。 */
function tinyfishFetchFailure(miss, label) {
  const code = typeof miss?.error === "string" && miss.error.length > 0 ? miss.error : "error";
  const status = Number.isInteger(miss?.status) ? miss.status : undefined;
  if (code === "page_not_found" || status === 404 || status === 410) return notFoundResult(miss?.url ?? label, status ?? 404);
  if (code === "bot_blocked" || code === "login_required") {
    return new PlatformFailure("blocked", `TinyFish 抓取被拦截：${code}`);
  }
  if (code === "empty_content") return new PlatformFailure("empty", "TinyFish 没有取到可用正文");
  const kind = status !== undefined ? classifyStatus(status) : "error";
  const suffix = status !== undefined ? `（HTTP ${status}）` : "";
  return new PlatformFailure(kind, `TinyFish 抓取失败：${code}${suffix}`);
}

const tinyfish = {
  id: "tinyfish",
  label: "TinyFish",
  quota: "搜索500次/时、抓取1,000URL/天；搜索1次/次、抓取1URL/次",
  keyUrl: "https://agent.tinyfish.ai/api-keys",
  keyRef: "TINYFISH_API_KEY",
  functions: ["search", "fetch"],
  defaultBaseURL: TINYFISH_SEARCH_DEFAULT_BASE_URL,
  defaultFetchBaseURL: TINYFISH_FETCH_DEFAULT_BASE_URL,

  async search(ctx, request, options, signal) {
    const limit = Math.max(1, Math.min(options.maxResults, request.maxResults ?? options.maxResults));
    // TinySearch 是 GET ?query=...；结果条数由服务端决定，本地再按上限截取。
    const url = new URL(options.baseURL);
    url.searchParams.set("query", request.query);
    const response = await getJSON(url.href, {
      headers: { "X-API-Key": options.apiKey },
      signal,
      timeoutMs: options.timeoutMs,
      what: "TinyFish 搜索",
      fetchImpl: options.fetchImpl,
    });
    if (!response.ok) throw httpFailure("TinyFish 搜索", response);
    const results = Array.isArray(response.json?.results) ? response.json.results : [];
    return {
      sources: results.slice(0, limit).map((item) => {
        if (item === null || typeof item !== "object" || typeof item.url !== "string" || item.url.length === 0) return undefined;
        const snippet = clip(item.snippet);
        return {
          url: item.url,
          ...(clip(item.title) !== undefined ? { title: clip(item.title) } : {}),
          ...(snippet !== undefined ? { snippet } : {}),
          ...(typeof item.date === "string" && item.date.length > 0 ? { publishedAt: item.date } : {}),
        };
      }).filter(Boolean),
      truncated: false,
    };
  },

  async fetch(ctx, request, options, signal) {
    const response = await postJSON(options.fetchBaseURL, {
      headers: { "X-API-Key": options.apiKey },
      body: { urls: [request.url], format: "markdown", ttl: 0 },
      signal,
      timeoutMs: options.timeoutMs,
      what: "TinyFish 抓取",
      fetchImpl: options.fetchImpl,
    });
    if (!response.ok) {
      const failure = httpFailure("TinyFish 抓取", response);
      if (failure.kind === "not-found") return notFoundResult(request.url, response.status);
      throw failure;
    }
    const results = Array.isArray(response.json?.results) ? response.json.results : [];
    const hit = results.find((item) => item?.url === request.url)
      ?? results.find((item) => item?.final_url === request.url)
      ?? results[0];
    if (hit !== undefined) {
      const content = typeof hit.text === "string" ? hit.text : "";
      if (looksBlocked(content)) throw new PlatformFailure("blocked", "TinyFish 返回的是反爬/登录页");
      if (content.length === 0 || isSparse(content, options.minChars)) {
        throw new PlatformFailure("empty", "TinyFish 没有取到可用正文");
      }
      const finalUrl = typeof hit.final_url === "string" && hit.final_url.length > 0 ? hit.final_url : request.url;
      return fetchResult(finalUrl, 200, content);
    }
    const errors = Array.isArray(response.json?.errors) ? response.json.errors : [];
    const miss = errors.find((item) => item?.url === request.url) ?? errors[0];
    if (miss !== undefined) {
      const failure = tinyfishFetchFailure(miss, request.url);
      if (failure instanceof PlatformFailure) throw failure;
      if (failure?.notFound === true) return failure;
    }
    throw new PlatformFailure("empty", "TinyFish 没有返回该页面的内容");
  },
};
//#endregion

//#region Exa（搜索 + 抓取）
const EXA_DEFAULT_BASE_URL = "https://api.exa.ai";

const exa = {
  id: "exa",
  label: "Exa",
  quota: "$10/月；搜索$0.007/次、抓取$0.001/次",
  keyUrl: "https://dashboard.exa.ai/api-keys",
  keyRef: "EXA_API_KEY",
  functions: ["search", "fetch"],
  defaultBaseURL: EXA_DEFAULT_BASE_URL,

  async search(ctx, request, options, signal) {
    const limit = Math.max(1, Math.min(options.maxResults, request.maxResults ?? options.maxResults));
    const response = await postJSON(endpoint(options.baseURL, "/search"), {
      headers: { "x-api-key": options.apiKey },
      // auto 是默认模式；搜索带上 highlights 用于生成 snippet，基础价内包含该内容。
      // 不请求 summary（按页另行计费）。
      body: { query: request.query, numResults: limit, type: "auto", contents: { highlights: true } },
      signal,
      timeoutMs: options.timeoutMs,
      what: "Exa 搜索",
      fetchImpl: options.fetchImpl,
    });
    if (!response.ok) throw httpFailure("Exa 搜索", response);
    const results = Array.isArray(response.json?.results) ? response.json.results : [];
    return {
      sources: results.slice(0, limit).map((item) => {
        if (item === null || typeof item !== "object" || typeof item.url !== "string" || item.url.length === 0) return undefined;
        const snippet = excerptText(item.highlights) ?? clip(item.summary ?? item.text);
        return {
          url: item.url,
          ...(clip(item.title) !== undefined ? { title: clip(item.title) } : {}),
          ...(snippet !== undefined ? { snippet } : {}),
          ...(typeof item.publishedDate === "string" && item.publishedDate.length > 0 ? { publishedAt: item.publishedDate } : {}),
        };
      }).filter(Boolean),
      truncated: false,
    };
  },

  async fetch(ctx, request, options, signal) {
    const response = await postJSON(endpoint(options.baseURL, "/contents"), {
      headers: { "x-api-key": options.apiKey },
      // /contents 的选项在顶层：text 取 markdown 正文，maxAgeHours=0 要求实时抓取。
      body: { urls: [request.url], text: true, maxAgeHours: 0 },
      signal,
      timeoutMs: options.timeoutMs,
      what: "Exa 抓取",
      fetchImpl: options.fetchImpl,
    });
    if (!response.ok) {
      const failure = httpFailure("Exa 抓取", response);
      if (failure.kind === "not-found") return notFoundResult(request.url, response.status);
      throw failure;
    }
    const results = Array.isArray(response.json?.results) ? response.json.results : [];
    const hit = results.find((item) => item?.url === request.url || item?.id === request.url) ?? results[0];
    const content = typeof hit?.text === "string" ? hit.text : "";
    if (content.length > 0) {
      if (looksBlocked(content)) throw new PlatformFailure("blocked", "Exa 返回的是反爬/登录页");
      if (isSparse(content, options.minChars)) throw new PlatformFailure("empty", "Exa 没有取到可用正文");
      const finalUrl = typeof hit.url === "string" && hit.url.length > 0 ? hit.url : request.url;
      return fetchResult(finalUrl, 200, content);
    }
    // 单 URL 失败不会让 HTTP 非 2xx：读 statuses 定位原因（error.tag / error.httpStatusCode）。
    const statuses = Array.isArray(response.json?.statuses) ? response.json.statuses : [];
    const hitStatus = statuses.find((item) => item?.id === request.url || item?.id === hit?.id) ?? statuses[0];
    if (hitStatus !== undefined && hitStatus.status === "error") {
      const httpStatus = Number.isInteger(hitStatus.error?.httpStatusCode) ? hitStatus.error.httpStatusCode : undefined;
      if (httpStatus === 404 || httpStatus === 410) return notFoundResult(request.url, httpStatus);
      const tag = typeof hitStatus.error?.tag === "string" ? hitStatus.error.tag : "error";
      const kind = httpStatus !== undefined ? classifyStatus(httpStatus) : "error";
      const suffix = httpStatus !== undefined ? `（HTTP ${httpStatus}）` : "";
      throw new PlatformFailure(kind, `Exa 抓取失败：${tag}${suffix}`);
    }
    throw new PlatformFailure("empty", "Exa 没有取到可用正文");
  },
};
//#endregion

/** 平台表；顺序即设置页里的展示顺序。 */
export const PLATFORMS = [deepseek, parallel, tavily, firecrawl, tinyfish, exa];
/** id → 平台。 */
export const PLATFORM_BY_ID = new Map(PLATFORMS.map((platform) => [platform.id, platform]));

/** 平台是否支持某个功能。 */
export function platformSupports(platform, fn) {
  return platform.functions.includes(fn);
}

/** 建设置页/README 用的平台元信息（不含实现）。 */
export function platformMeta() {
  return PLATFORMS.map(({ id, label, quota, keyUrl, keyRef, managed, functions, defaultBaseURL, defaultFetchBaseURL }) => ({
    id, label, quota, keyUrl, keyRef, managed: managed === true, functions, defaultBaseURL,
    ...(defaultFetchBaseURL === undefined ? {} : { defaultFetchBaseURL }),
  }));
}

/**
 * 解析平台密钥；没有则抛出「缺少密钥」。
 * @param resolver - 该平台一次操作用的凭据解析器。
 * @param platform - 平台描述。
 */
async function requireKey(resolver, platform) {
  const value = await resolver.resolve();
  if (typeof value !== "string" || value.length === 0) throw credentialFailure(platform.label, resolver.envName);
  return value;
}

/**
 * 构造一次操作里某个平台要用的选项。
 * 由宿主自家凭据管理的平台（DeepSeek 官方）不需要本插件解析密钥。
 * @param ctx - 插件上下文。
 * @param platform - 平台描述。
 * @param config - 已快照的配置。
 */
export async function platformOptions(ctx, platform, config) {
  const apiKey = platform.managed === true
    ? undefined
    : await requireKey(config.resolverFor(platform.id), platform);
  return {
    apiKey,
    baseURL: config.baseURLFor(platform.id),
    fetchBaseURL: config.fetchBaseURLFor(platform.id),
    minChars: config.minChars,
    maxResults: config.maxResults,
    timeoutMs: config.timeoutMsFor(platform.id),
    onlyMainContent: config.onlyMainContent,
    fetchImpl: config.fetchImpl,
  };
}

/** 让 WebError 在跨平台失败里也能保留语义。 */
export function chainFailure(label, attempts) {
  return new WebError(`${label}失败：${attempts.join("；")}`, "WEB_PROVIDER_ERROR");
}
