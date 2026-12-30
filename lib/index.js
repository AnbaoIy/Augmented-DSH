/**
 * Augmented DSH — 宿主半边。
 *
 * 三块能力：
 *   1. 会话移动（单个 / 整个工作区）：重建携带完整历史的新会话并删除原会话，
 *      迁移前把完整历史备份到 ~/.dsh/workspace-mover/backups。
 *   2. 会话删除：删转录工件、工作区记账、归档标记、spill，并留墓碑挡住重编入。
 *   3. 搜索 / 抓取替换：首选平台失败时按候选顺序换下一家。
 *
 * config 的每个字段都放在顶层：dsh 设置页的表单模型只按顶层字段名读写
 * （SettingsFormModel 内部是 `snapshot.value?.[field]`、`path: [field]`），
 * 嵌套字段在设置页里根本显示不出来。
 */
import z from "@deepseek-ai/schemastery";
import {
  buildRuntime,
  DEFAULT_FETCH_CHAIN,
  DEFAULT_SEARCH_CHAIN,
  EnhanceFetchProvider,
  EnhanceSearchProvider,
  hasAnyThirdPartyApi,
  PROVIDER_ID,
} from "./chain.js";
import { pruneMoveHistory, registerRoutes } from "./session-ops.js";
import { PLATFORMS } from "./platforms.js";

/** Cordis 插件名，出现在加载器诊断里。 */
const name = "augmented-dsh";
/**
 * 不硬依赖任何服务：web seam、webServer 都通过 ctx.inject 可选挂载。
 * 这样宿主升级后即使 web 相关服务改名或拆分，会话删除与工作区迁移仍然可用，
 * 而不是整个插件加载失败。
 */
const inject = [];

/** 平台 id 列表，用于生成每个平台自己的配置字段。 */
const PLATFORM_IDS = PLATFORMS.map((platform) => platform.id);

/** 平台字段的默认基础地址。 */
const DEFAULT_BASE_URLS = Object.fromEntries(PLATFORMS.map((platform) => [platform.id, platform.defaultBaseURL]));
/** 平台字段的默认凭据引用。 */
const DEFAULT_KEY_ENVS = Object.fromEntries(PLATFORMS.map((platform) => [platform.id, platform.keyRef]));

/** 每个平台四组字段：字面量 key、凭据引用、基础地址、单次超时。 */
const platformFields = Object.fromEntries(PLATFORM_IDS.flatMap((id) => [
  [`${id}ApiKey`, z.string().role("secret").volatile()],
  [`${id}KeyEnv`, z.string().role("credential-ref").default(DEFAULT_KEY_ENVS[id]).volatile()],
  [`${id}BaseURL`, z.string().default(DEFAULT_BASE_URLS[id]).volatile()],
  [`${id}TimeoutMs`, z.number().step(1).min(1).default(15000).volatile()],
]));

/** 搜索与抓取分属不同主机的平台（TinyFish）额外有一份抓取基础地址。 */
const fetchPlatformFields = Object.fromEntries(PLATFORMS
  .filter((platform) => typeof platform.defaultFetchBaseURL === "string")
  .map((platform) => [`${platform.id}FetchBaseURL`, z.string().default(platform.defaultFetchBaseURL).volatile()]));

const Config = z.object({
  // ── 功能开关（设置页的三个按钮写这里） ────────────────────────────────
  /** 会话删除按钮是否可用。 */
  enableDelete: z.boolean().default(true).volatile(),
  /** 拖动会话 / 工作区菜单「迁移工作区」是否可用。 */
  enableMove: z.boolean().default(true).volatile(),
  /** 搜索功能替换是否生效；关闭后转交宿主内置 provider。 */
  enableSearch: z.boolean().default(true).volatile(),
  /** 抓取功能替换是否生效；关闭后转交宿主内置 provider。 */
  enableFetch: z.boolean().default(true).volatile(),

  // ── 首选 / 候选链 ────────────────────────────────────────────────────
  /** 搜索链：逗号分隔的平台 id，第一个是首选，其余是候选；默认留空。 */
  searchChain: z.string().default(DEFAULT_SEARCH_CHAIN).volatile(),
  /** 抓取链：同上；默认留空。 */
  fetchChain: z.string().default(DEFAULT_FETCH_CHAIN).volatile(),

  // ── 链的公共参数 ─────────────────────────────────────────────────────
  /** 整条链的总预算，必须小于 tool-web 的 fetchTimeoutMs（默认 30000）。 */
  totalTimeoutMs: z.number().step(1).min(1).default(28000).volatile(),
  /** 单平台默认超时；留出预算给后面的候选。 */
  platformTimeoutMs: z.number().step(1).min(1).default(15000).volatile(),
  /** 正文短于这个字符数（忽略空白）就认为没抓到，换下一家；0 关闭该判定。 */
  minChars: z.number().step(1).min(0).default(500).volatile(),
  /** 单次搜索返回的最大结果数。 */
  maxResults: z.number().step(1).min(1).max(50).default(8).volatile(),
  /** 抓取时是否只保留正文（Firecrawl 的确定性过滤）。 */
  onlyMainContent: z.boolean().default(true).volatile(),

  // ── 每个平台的凭据与端点 ─────────────────────────────────────────────
  ...platformFields,
  ...fetchPlatformFields,
});

/** 每次操作前快照一份配置（设置页改动因此无需重启）。 */
function snapshot(ctx, config) {
  return buildRuntime(ctx, config);
}

/** 把两个链式 provider 注册进 ctx.web，并挂上宿主路由。 */
function apply(ctx, config) {
  const runtime = () => snapshot(ctx, config);
  const disposers = [];
  let disposed = false;
  let applying = false;
  /** 是否由本插件实际写入了 web 选择；只有接管过才把“官方页改选”判为用户改走。 */
  let webOwned = false;
  let reconcileQueued = false;
  let reconcileRunning = null;

  // web seam 是可选依赖：宿主没有它时只是失去搜索/抓取替换。
  ctx.inject(["web"], (webCtx) => {
    try {
      disposers.push(webCtx.web.registerSearchProvider(new EnhanceSearchProvider(runtime)));
      disposers.push(webCtx.web.registerFetchProvider(new EnhanceFetchProvider(runtime)));
    } catch (error) {
      ctx.logger?.warn?.(`augmented-dsh: web provider 注册失败：${(error && error.message) || error}`);
    }
  });

  /**
   * 把 web 的 provider 选择同步到插件开关。
   *
   * 生效条件：总开关打开，且至少配置了一个插件管理的第三方 API。
   * 生效时把 searchProvider/fetchProvider 写到用户设置层（而不是 patch 固定）；
   * 不生效时只释放仍指向本插件的字段，保留用户自己刚选的其他 provider。
   */
  async function reconcileSearchTakeover() {
    if (disposed) return;
    const settings = ctx.get("settings");
    if (settings === undefined || typeof settings.describe !== "function") return;
    let descriptors;
    try {
      descriptors = settings.describe();
    } catch {
      return;
    }
    const web = descriptors.find((entry) => entry.ns === "web");
    if (web === undefined) return;
    const current = runtime();
    const switchOn = current.searchEnabled === true && current.fetchEnabled === true;
    let hasKey = false;
    try {
      hasKey = await hasAnyThirdPartyApi(current);
    } catch {
      hasKey = false;
    }
    const takeover = switchOn && hasKey;
    const value = web.value ?? {};
    applying = true;
    try {
      if (takeover) {
        if (value.searchProvider !== PROVIDER_ID || value.fetchProvider !== PROVIDER_ID) {
          await settings.update("web", {
            searchProvider: PROVIDER_ID,
            fetchProvider: PROVIDER_ID,
          }, web.revision);
        }
        webOwned = true;
      } else {
        const ops = [];
        if (value.searchProvider === PROVIDER_ID) ops.push({ op: "unset", path: ["searchProvider"] });
        if (value.fetchProvider === PROVIDER_ID) ops.push({ op: "unset", path: ["fetchProvider"] });
        if (ops.length > 0) await settings.mutate("web", ops, web.revision);
        webOwned = false;
      }
    } catch (error) {
      ctx.logger?.warn?.(`augmented-dsh: 同步 web provider 选择失败：${(error && error.message) || error}`);
    } finally {
      applying = false;
    }
  }

  /** 合并同一轮里的多次状态变化，避免 settings 事件互相触发写入风暴。 */
  function scheduleSearchReconcile() {
    if (disposed || reconcileQueued) return;
    reconcileQueued = true;
    queueMicrotask(() => {
      reconcileQueued = false;
      reconcileRunning = (reconcileRunning ?? Promise.resolve())
        .then(() => reconcileSearchTakeover())
        .catch(() => {})
        .finally(() => { reconcileRunning = null; });
    });
  }

  /**
   * 用户在官方设置页把 provider 改走时，自动关闭插件开关。
   * 只处理保存后的事件；自身写 web 时由 applying 挡住。
   */
  async function handleSettingsUpdated(ns) {
    if (disposed || applying) return;
    if (ns === "augmented-dsh") {
      scheduleSearchReconcile();
      return;
    }
    if (ns !== "web") return;
    const settings = ctx.get("settings");
    if (settings === undefined || typeof settings.describe !== "function") return;
    let descriptors;
    try {
      descriptors = settings.describe();
    } catch {
      return;
    }
    const web = descriptors.find((entry) => entry.ns === "web");
    const own = descriptors.find((entry) => entry.ns === "augmented-dsh");
    if (web === undefined || own === undefined) return;
    const current = runtime();
    const switchOn = current.searchEnabled === true && current.fetchEnabled === true;
    if (!switchOn) {
      scheduleSearchReconcile();
      return;
    }
    let hasKey = false;
    try {
      hasKey = await hasAnyThirdPartyApi(current);
    } catch {
      hasKey = false;
    }
    if (!hasKey) {
      // 没配第三方 Key 时本来就不算接管；不要把开关误关掉。
      scheduleSearchReconcile();
      return;
    }
    if (!webOwned) {
      // 插件还没接管（启动阶段或刚关闭）；这不是“用户把插件改走了”。
      scheduleSearchReconcile();
      return;
    }
    const movedAway = web.value?.searchProvider !== PROVIDER_ID || web.value?.fetchProvider !== PROVIDER_ID;
    if (!movedAway) {
      scheduleSearchReconcile();
      return;
    }
    // 只有切换到“其他源”才自动关闭；如果官方页清空为自动选择，也视为离开插件。
    applying = true;
    try {
      if (own.value?.enableSearch !== false || own.value?.enableFetch !== false) {
        await settings.update("augmented-dsh", {
          enableSearch: false,
          enableFetch: false,
        }, own.revision);
      }
      const ops = [];
      if (web.value?.searchProvider === PROVIDER_ID) ops.push({ op: "unset", path: ["searchProvider"] });
      if (web.value?.fetchProvider === PROVIDER_ID) ops.push({ op: "unset", path: ["fetchProvider"] });
      if (ops.length > 0) await settings.mutate("web", ops, web.revision);
    } catch (error) {
      ctx.logger?.warn?.(`augmented-dsh: 处理官方 provider 改选失败：${(error && error.message) || error}`);
    } finally {
      applying = false;
    }
    webOwned = false;
    scheduleSearchReconcile();
  }

  ctx.on?.("settings/document-updated", (ns) => {
    void handleSettingsUpdated(ns);
  });
  // 凭据变化会改变“是否至少有一个第三方 API”，需要重新评估接管状态。
  ctx.on?.("credentials/reference-updated", () => scheduleSearchReconcile());
  ctx.on?.("credentials/record-updated", () => scheduleSearchReconcile());
  // settings 服务在插件 apply 之后才就绪：服务出现时补一次同步。
  ctx.inject?.(["settings"], () => scheduleSearchReconcile());

  // 路由本身在 registerRoutes 里等待 webServer；这里再兜一层，避免注册异常外溢。
  try {
    disposers.push(registerRoutes(ctx, runtime));
  } catch (error) {
    ctx.logger?.warn?.(`augmented-dsh: 路由注册失败：${(error && error.message) || error}`);
  }

  // 每次插件加载（等同于 DSH 启动）清一次超过保留期的迁移记录与备份。
  void pruneMoveHistory().then((result) => {
    if (result.removedRecords > 0 || result.removedBackups > 0) {
      ctx.logger?.info?.(`augmented-dsh: 已清理 ${result.removedRecords} 条迁移记录、${result.removedBackups} 份备份`);
    }
  }).catch((error) => {
    ctx.logger?.warn?.(`augmented-dsh: 迁移记录清理失败：${(error && error.message) || error}`);
  });

  return async () => {
    // 卸载时把仍指向本插件的 web 选择释放掉，避免留下找不到 provider 的配置。
    try {
      const settings = ctx.get("settings");
      if (settings !== undefined && typeof settings.describe === "function") {
        const web = settings.describe().find((entry) => entry.ns === "web");
        if (web !== undefined) {
          const ops = [];
          if (web.value?.searchProvider === PROVIDER_ID) ops.push({ op: "unset", path: ["searchProvider"] });
          if (web.value?.fetchProvider === PROVIDER_ID) ops.push({ op: "unset", path: ["fetchProvider"] });
          if (ops.length > 0) {
            applying = true;
            await settings.mutate("web", ops, web.revision).catch(() => {});
          }
          webOwned = false;
        }
      }
    } catch {
      // 释放失败不阻断插件卸载。
    }
    disposed = true;
    for (const dispose of disposers.reverse()) {
      try {
        await dispose?.();
      } catch {
        // 单个卸载失败不阻断其余卸载。
      }
    }
  };
}

export {
  Config,
  DEFAULT_FETCH_CHAIN,
  DEFAULT_SEARCH_CHAIN,
  EnhanceFetchProvider,
  EnhanceSearchProvider,
  PLATFORM_IDS,
  PROVIDER_ID,
  apply,
  inject,
  name,
};
