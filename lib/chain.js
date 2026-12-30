/**
 * Augmented-DSH — 首选/候选链。
 *
 * 一次搜索（或抓取）从「首选」平台开始，任何不可用的失败——key 失效、
 * 额度不足、被反爬、超时、抓不到正文——都直接换成下一个候选平台，直到某一个
 * 成功或全部失败。只有调用方主动取消时不降级。
 * 链为空时不做替换，把请求原样交给宿主默认 provider。
 *
 * 关闭「搜索功能替换」后，本 provider 把请求原样转交给宿主里注册的其它
 * provider（内置的 DeepSeek 官方搜索 / HTTP 抓取），等于恢复原状。
 */
import { WebError } from "@deepseek-ai/dsh-web";
import { createCredentialResolver, describeError, normaliseBaseURL } from "./config.js";
import { abortError, isAborted } from "./http.js";
import {
  PLATFORM_BY_ID,
  PLATFORMS,
  PlatformFailure,
  chainFailure,
  platformOptions,
  platformSupports,
} from "./platforms.js";

/** 本插件在 seam 注册表里的 id（搜索与抓取各一个注册表，可同名）。 */
export const PROVIDER_ID = "augmented-dsh";

/** 链的默认值：插件不预选任何平台，由用户在设置页自行选择。 */
export const DEFAULT_SEARCH_CHAIN = "";
export const DEFAULT_FETCH_CHAIN = "";

/** 平台 id 全表。 */
const PLATFORM_IDS = new Set(PLATFORM_BY_ID.keys());

/** 读一个 schemastery 字段的当前值；兼容 reactive（.get()）与普通值。 */
export function readField(config, key) {
  const field = config?.[key];
  if (field === undefined || field === null) return undefined;
  return typeof field.get === "function" ? field.get() : field;
}

/** 布尔字段：认不出时用兜底值。 */
function readBoolean(config, key, fallback) {
  const value = readField(config, key);
  return typeof value === "boolean" ? value : fallback;
}

/**
 * 解析「首选,候选,候选,候选」形式的链。
 * 未知平台与重复项被丢弃；空串只是占位，不参与链。
 */
export function parseChain(value, fallback = "") {
  const raw = typeof value === "string" && value.trim().length > 0
    ? value
    : (typeof fallback === "string" ? fallback : "");
  const seen = new Set();
  const ids = [];
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (id.length === 0 || !PLATFORM_IDS.has(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * 宿主是否配置了可用的 DeepSeek Search API（deepseek-search-api）。
 * 设置页据此决定是否显示「DeepSeek 官方」选项；只看宿主提供的配置状态，不发网络请求。
 * @param ctx - 宿主上下文。
 */
export function hasDeepSeekSearchApi(ctx) {
  try {
    const registry = ctx?.web?.searchProviders;
    if (!(registry instanceof Map)) return false;
    const provider = registry.get("deepseek-search-api");
    if (provider === undefined) return false;
    if (typeof provider.available === "function") return provider.available() === true;
    return true;
  } catch {
    return false;
  }
}

/**
 * 把插件配置快照成一次操作要用的运行时选项。
 * @param ctx - 插件上下文。
 * @param config - schemastery 配置对象。
 */
export function buildRuntime(ctx, config) {
  const platformTimeoutMs = readField(config, "platformTimeoutMs") ?? 15000;

  /** 单平台超时：不超过整链剩余预算。 */
  const timeoutMsFor = (platformId, remaining) => {
    const configured = readField(config, `${platformId}TimeoutMs`);
    const base = Number.isInteger(configured) && configured > 0 ? configured : platformTimeoutMs;
    return Number.isInteger(remaining) && remaining > 0 ? Math.min(base, remaining) : base;
  };

  return {
    ctx,
    deleteEnabled: readBoolean(config, "enableDelete", true),
    moveEnabled: readBoolean(config, "enableMove", true),
    searchEnabled: readBoolean(config, "enableSearch", true),
    fetchEnabled: readBoolean(config, "enableFetch", true),
    searchChain: parseChain(readField(config, "searchChain"), DEFAULT_SEARCH_CHAIN),
    fetchChain: parseChain(readField(config, "fetchChain"), DEFAULT_FETCH_CHAIN),
    minChars: readField(config, "minChars") ?? 500,
    maxResults: readField(config, "maxResults") ?? 8,
    totalTimeoutMs: readField(config, "totalTimeoutMs") ?? 28000,
    platformTimeoutMs,
    onlyMainContent: readField(config, "onlyMainContent") !== false,
    fetchImpl: undefined,
    timeoutMsFor,
    /** 平台基础地址（可被配置覆盖）。 */
    baseURLFor(platformId) {
      const platform = PLATFORM_BY_ID.get(platformId);
      return normaliseBaseURL(readField(config, `${platformId}BaseURL`), platform.defaultBaseURL);
    },
    /** 平台抓取基础地址；独立抓取主机的平台读自己的字段，其余与搜索复用同一地址。 */
    fetchBaseURLFor(platformId) {
      const platform = PLATFORM_BY_ID.get(platformId);
      if (platform.defaultFetchBaseURL !== undefined) {
        return normaliseBaseURL(readField(config, `${platformId}FetchBaseURL`), platform.defaultFetchBaseURL);
      }
      return normaliseBaseURL(readField(config, `${platformId}BaseURL`), platform.defaultBaseURL);
    },
    /** 平台密钥解析器；config 里的字面量优先，其次凭据服务/启动环境。 */
    resolverFor(platformId) {
      const platform = PLATFORM_BY_ID.get(platformId);
      return createCredentialResolver(ctx, {
        literalApiKey: readField(config, `${platformId}ApiKey`),
        apiKeyEnv: readField(config, `${platformId}KeyEnv`) ?? platform.keyRef,
      });
    },
  };
}

/** 第三方平台的 key 是否至少配置了一个（不含由宿主管理的 DeepSeek）。 */
export async function hasAnyThirdPartyApi(runtime) {
  for (const platform of PLATFORMS) {
    if (platform.managed === true) continue;
    try {
      const key = await runtime.resolverFor(platform.id).resolve();
      if (typeof key === "string" && key.length > 0) return true;
    } catch {
      // 单个平台的凭据解析失败不影响其它平台。
    }
  }
  return false;
}

/**
 * 在本 provider 未被选中/被停用时，把请求转交给宿主默认 provider。
 * 选择顺序与 dsh-web 的无显式配置默认一致：DeepSeek 路线优先官方搜索，
 * 其他路线优先 Search API；抓取优先内置 HTTP，再退到其它已注册 provider。
 * @param ctx - 宿主上下文。
 * @param fn - search 或 fetch。
 * @param request - 原始请求。
 * @param signal - 取消信号。
 */
async function delegate(ctx, fn, request, signal) {
  const registry = fn === "search" ? ctx.web?.searchProviders : ctx.web?.fetchProviders;
  if (!(registry instanceof Map)) {
    throw new WebError("Augmented-DSH: 宿主 web 服务不可用，无法转交请求", "WEB_PROVIDER_UNAVAILABLE");
  }
  const preferred = fn === "search"
    ? (request?.llmProvider === "deepseek-official" || request?.llmProvider === "deepseek-account"
        ? ["deepseek-official", "deepseek-search-api"]
        : ["deepseek-search-api", "deepseek-official"])
    : ["http", "deepseek-fetch-api"];
  const candidates = [];
  const seen = new Set();
  const consider = (provider) => {
    if (provider === undefined || seen.has(provider.id)) return;
    seen.add(provider.id);
    try {
      if (provider.available?.() !== false) candidates.push(provider);
    } catch {
      // available() 抛错的 provider 不参与转交。
    }
  };
  for (const id of preferred) consider(registry.get(id));
  for (const [id, provider] of registry) {
    if (id === PROVIDER_ID) continue;
    consider(provider);
  }
  const single = candidates[0];
  if (single === undefined) {
    throw new WebError(
      "Augmented-DSH: 搜索功能替换已关闭，且宿主没有其它可用的网页提供方",
      "WEB_PROVIDER_UNAVAILABLE",
    );
  }
  return single[fn](request, signal);
}

/** 链式执行：首选 → 候选；链为空时回退宿主默认。 */
async function runChain(runtime, fn, request, signal) {
  const chain = fn === "search" ? runtime.searchChain : runtime.fetchChain;
  const label = fn === "search" ? "搜索" : "抓取";
  const usable = chain.filter((platformId) => {
    const platform = PLATFORM_BY_ID.get(platformId);
    return platform !== undefined && platformSupports(platform, fn);
  });
  if (usable.length === 0) return delegate(runtime.ctx, fn, request, signal);

  const deadline = Date.now() + runtime.totalTimeoutMs;
  const attempts = [];
  let lastError;

  for (const platformId of usable) {
    const platform = PLATFORM_BY_ID.get(platformId);
    if (isAborted(signal)) throw abortError(signal, `web ${fn}`);

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      attempts.push(`${platform.label}: 整链 ${runtime.totalTimeoutMs} ms 预算已用尽`);
      break;
    }

    let options;
    try {
      const slice = {
        minChars: runtime.minChars,
        maxResults: runtime.maxResults,
        onlyMainContent: runtime.onlyMainContent,
        fetchImpl: runtime.fetchImpl,
        resolverFor: (id) => runtime.resolverFor(id),
        baseURLFor: (id) => runtime.baseURLFor(id),
        fetchBaseURLFor: (id) => runtime.fetchBaseURLFor(id),
        timeoutMsFor: (id) => runtime.timeoutMsFor(id, deadline - Date.now()),
      };
      options = await platformOptions(runtime.ctx, platform, slice);
    } catch (error) {
      attempts.push(`${platform.label}: ${describeError(error)}`);
      continue;
    }

    try {
      return await platform[fn](runtime.ctx, request, options, signal);
    } catch (error) {
      if (isAborted(signal)) throw abortError(signal, `web ${fn}`);
      if (error instanceof PlatformFailure && error.kind === "not-found" && fn === "fetch") {
        // 页面确实不存在：换哪家都是 404，不值得再花一次额度。
        throw error;
      }
      // 官方接口完全透传：它是链上唯一一项时，直接抛出宿主自己的错误，
      // 不套上本插件的措辞，也不改写 code。
      if (platform.managed === true && usable.length === 1) throw error;
      attempts.push(`${platform.label}: ${describeError(error)}`);
      lastError = error;
    }
  }

  // 只有一家可选且它就是官方接口：原样抛出。
  if (usable.length === 1 && lastError instanceof Error) throw lastError;
  throw chainFailure(label, attempts.length > 0 ? attempts : [`没有配置可用的${label}平台`]);
}

/** web_search 的链式提供方。 */
export class EnhanceSearchProvider {
  constructor(runtime) {
    this.runtime = runtime;
    this.id = PROVIDER_ID;
    // 新版宿主的选择器会读 title / description；旧版忽略这两个字段。
    this.title = "Augmented DSH";
    this.description = {
      en: "Chains your preferred search platforms with fallbacks; DeepSeek official is used as a fallback provider.",
      zh: "按「首选 → 候选」链调用你配置的搜索平台，DeepSeek 官方作为链上的兜底。",
    };
  }

  available() {
    return true;
  }

  async search(request, signal) {
    const runtime = this.runtime();
    if (!runtime.searchEnabled || !(await hasAnyThirdPartyApi(runtime))) {
      return delegate(runtime.ctx, "search", request, signal);
    }
    return runChain(runtime, "search", request, signal);
  }
}

/** web_fetch 的链式提供方。 */
export class EnhanceFetchProvider {
  constructor(runtime) {
    this.runtime = runtime;
    this.id = PROVIDER_ID;
    this.title = "Augmented DSH";
    this.description = {
      en: "Chains your preferred fetch platforms with fallbacks; the built-in HTTP fetcher is used as a fallback provider.",
      zh: "按「首选 → 候选」链调用你配置的抓取平台，宿主内置 HTTP 抓取作为链上的兜底。",
    };
  }

  available() {
    return true;
  }

  async fetch(request, signal) {
    const runtime = this.runtime();
    if (!runtime.fetchEnabled || !(await hasAnyThirdPartyApi(runtime))) {
      return delegate(runtime.ctx, "fetch", request, signal);
    }
    return runChain(runtime, "fetch", request, signal);
  }
}
