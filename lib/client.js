/**
 * Augmented DSH — 浏览器半边。
 *
 * 四块界面：
 *   1. 会话「…」菜单里的「删除会话」（含归档会话），带二次确认。
 *   2. 工作区「…」菜单里的「迁移工作区」+ 会话行拖到工作区行，把会话迁移过去。
 *   3. 迁移记录对话框：列出迁移历史，可把会话恢复到迁移前的工作区。
 *   4. 插件页 → Augmented DSH → 设置：三个开关、搜索/抓取的首选-候选链、各平台 key。
 *
 * 这里刻意不 import 任何 Host 包：配置命名空间与平台表都是字面量，
 * Host 侧同名常量在 lib/chain.js 与 lib/platforms.js。
 */
window.__ModuleLoader__.load({
  id: "augmented-dsh",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    var React = require("react");
    /**
     * react-dom 用来把对话框 portal 到 document.body：设置页容器可能带
     * transform / overflow，直接挂在里面会让 position:fixed 退化成「排在
     * 设置页内容下面」。取不到就退回普通渲染，功能不受影响。
     */
    var ReactDOM = null;
    try {
      ReactDOM = require("react-dom");
    } catch {
      ReactDOM = null;
    }
    /**
     * primitives 属于宿主内部包。它改名或消失时，宁可让界面降级（原生按钮 /
     * 原生下拉 / 只读设置页），也不能让整个客户端模块加载失败——那样会话菜单、
     * 拖拽和设置页会一起消失。
     */
    var prim;
    try {
      prim = require("@deepseek-ai/dsh-client-ui-primitives");
    } catch (error) {
      prim = {};
      try {
        console.warn("[Augmented DSH] 宿主 primitives 不可用，界面已降级", error);
      } catch {
        // 忽略日志失败。
      }
    }
    if (prim === null || typeof prim !== "object") prim = {};
    var h = React.createElement;

    /** 配置命名空间 = profile 条目 id。 */
    var NS = "augmented-dsh";
    /** 文案命名空间。 */
    var L10N = "settings.augmentedDsh";

    //#region 平台表
    /**
     * 平台元信息。quota 是设置页里标题后面显示的免费额度，keyUrl 是「获取 key」链接。
     * 与 lib/platforms.js 保持一致；这里不 import Host 包，所以复制一份字面量。
     */
    var PLATFORMS = [
      {
        id: "deepseek",
        label: "DeepSeek 官方",
        quota: "由 DSH 内置「网页搜索与获取」设置管理",
        keyUrl: "https://platform.deepseek.com/api_keys",
        keyRef: "DEEPSEEK_API_KEY",
        managed: true,
        functions: ["search", "fetch"]
      },
      {
        id: "parallel",
        label: "Parallel",
        quota: "5,000次/月（共用）；搜索1次/次、抓取1次/次",
        keyUrl: "https://platform.parallel.ai/",
        keyRef: "PARALLEL_API_KEY",
        functions: ["search", "fetch"]
      },
      {
        id: "tavily",
        label: "Tavily",
        quota: "1,000credits/月；搜索1c/次、抓取0.2c/次",
        keyUrl: "https://app.tavily.com/home",
        keyRef: "TAVILY_API_KEY",
        functions: ["search", "fetch"]
      },
      {
        id: "firecrawl",
        label: "Firecrawl",
        quota: "1,000credits/月；搜索2c/次、抓取1c/次",
        keyUrl: "https://www.firecrawl.dev/app/api-keys",
        keyRef: "FIRECRAWL_API_KEY",
        functions: ["search", "fetch"]
      },
      {
        id: "tinyfish",
        label: "TinyFish",
        quota: "搜索500次/时、抓取1,000URL/天；搜索1次/次、抓取1URL/次",
        keyUrl: "https://agent.tinyfish.ai/api-keys",
        keyRef: "TINYFISH_API_KEY",
        functions: ["search", "fetch"]
      },
      {
        id: "exa",
        label: "Exa",
        quota: "$10/月；搜索$0.007/次、抓取$0.001/次",
        keyUrl: "https://dashboard.exa.ai/api-keys",
        keyRef: "EXA_API_KEY",
        functions: ["search", "fetch"]
      }
    ];
    var PLATFORM_BY_ID = new Map(PLATFORMS.map(function (p) { return [p.id, p]; }));

    /** 按功能预分组的平台表：渲染时不再每次 filter。 */
    var PLATFORMS_BY_FUNCTION = {};
    PLATFORMS.forEach(function (platform) {
      platform.functions.forEach(function (fn) {
        if (PLATFORMS_BY_FUNCTION[fn] === undefined) PLATFORMS_BY_FUNCTION[fn] = [];
        PLATFORMS_BY_FUNCTION[fn].push(platform);
      });
    });

    /** 某个功能可用的平台（常量，直接返回共享数组）。 */
    function platformsFor(fn) {
      return PLATFORMS_BY_FUNCTION[fn] || [];
    }

    /** 需要在本插件填写 Key 的平台（托管平台除外），顺序与设置页一致。 */
    var KEY_PLATFORMS = PLATFORMS.filter(function (platform) { return platform.managed !== true; });

    /**
     * 只读快照取值：会话与工作区两个 store 的形状一致，
     * 统一在这里判空，避免各处重复写同一串 has/getSnapshot 判断。
     */
    function snapshotOf(store) {
      if (!store || !store.list || typeof store.list.getSnapshot !== "function") return null;
      try {
        return store.list.getSnapshot();
      } catch {
        return null;
      }
    }

    /** 工作区条目。 */
    function workspaceItems(ctx) {
      var snapshot = snapshotOf(ctx.get("workspaces"));
      return (snapshot && snapshot.items) || [];
    }

    /** 工作区里的会话数：迁移入口在 0 时不可用。 */
    function countWorkspaceSessions(ctx, workspaceId) {
      var items = workspaceItems(ctx);
      for (var i = 0; i < items.length; i += 1) {
        if (items[i].workspaceId === workspaceId) return (items[i].sessionIds || []).length;
      }
      return 0;
    }

    /** 会话快照（byId 查标题用）。 */
    function sessionSnapshot(ctx) {
      return snapshotOf(ctx.get("sessions"));
    }

    //#endregion

    //#region 文案
    var zh = {
      title: "Augmented DSH",
      enableDelete: "会话删除",
      enableDeleteHint: "在会话与归档会话的「…」菜单里显示「删除会话」。",
      enableMove: "工作区迁移",
      enableMoveHint: "支持把会话拖到别的工作区，以及工作区菜单里的「迁移工作区」。",
      moveHistory: "迁移记录",
      moveHistoryHint: "每次迁移都会先备份完整会话；这里可以把会话恢复到迁移前的工作区。",
      deleteHistory: "删除记录",
      deleteHistoryHint: "每次删除都会先备份完整会话；这里可以把误删的会话找回来。",
      deleteHistoryTitle: "删除记录",
      deleteHistoryEmpty: "还没有删除记录。",
      deleteHistoryFailed: "读取删除记录失败：{error}",
      exchangeTitle: "会话导入&导出",
      exchangeHint: "导出会话数据包，或导入会话数据包，导入会在目标工作区重建一份新会话。",
      exportSession: "导出",
      importSession: "导入",
      exportTitle: "选择要导出的会话",
      exportEmpty: "没有可导出的会话。",
      importTitle: "导入到工作区",
      importHint: "已选择导出包，选一个工作区重建会话。",
      importing: "导入中…",
      imported: "已导入「{name}」到 {title}",
      exported: "已导出「{name}」",
      exchangeFailed: "操作失败：{error}",
      residualTitle: "残留会话清理",
      residualList: "残留列表",
      residualHint: "列出未在任何工作区显示的所有会话（含归档），可恢复到工作区或彻底删除。",
      residualEmpty: "没有残留会话。",
      residualRestore: "恢复会话",
      residualDelete: "删除会话",
      residualPickTitle: "恢复到工作区",
      residualConfirm: "彻底删除这个残留会话？",
      residualRestored: "已恢复「{name}」到 {title}",
      residualDeleted: "已删除「{name}」",
      unassigned: "未分组",
      untitled: "未命名 · {id}",
      enableSearch: "网页搜索&抓取 平台替换",
      enableSearchHint: "首选平台不可用时自动换候选平台。",
      searchNote: "每个平台对搜索，抓取的内容具有不同的偏好，启用多平台时需自行判断选择，推荐项仅为在全部启用以下5个平台后，评估搜索&抓取能力和免费额度后的中性推荐方案，仅供参考，",
      searchSection: "搜索",
      fetchSection: "抓取",
      primary: "首选",
      fallbackN: "候选{n}",
      empty: "空",
      recommended: "推荐",
      keySection: "平台密钥",
      keyConfigured: "已配置",
      keyMissing: "未配置",
      getKey: "获取 Key",
      freeQuota: "免费额度",
      save: "保存",
      update: "更新",
      saveFailed: "本部署没有接受这些值，已保留供你修改。",
      keySaveFailed: "密钥保存失败，请检查密钥或稍后重试。",
      // 会话菜单
      deleteSession: "删除会话",
      deleteTitle: "删除会话",
      deleteConfirm: "确定永久删除「{name}」吗？会话记录与文件都会被移除，无法恢复。",
      deleteConfirmArchived: "确定永久删除归档会话「{name}」吗？此操作无法恢复。",
      delete: "删除",
      deleting: "删除中…",
      deleteFailed: "删除失败：{error}",
      deleted: "已删除「{name}」",
      // 工作区迁移
      moveWorkspace: "迁移工作区",
      moveTitle: "迁移工作区",
      moveDescription: "选择目标工作区后，「{name}」里的全部会话都会迁移过去。",
      moveNote: "迁移会在目标工作区重建会话，并删除原会话——原会话不会保留，也不进入归档。迁移前会留一份 14 天有效的备份。",
      moveEmpty: "这个工作区还没有会话。",
      movePickDirectory: "选择其他目录…",
      moveTarget: "目标工作区",
      moveNoTarget: "请先选择目标工作区",
      moving: "迁移中…",
      moveFailed: "迁移失败：{error}",
      moveDone: "已迁移 {count} 个会话到「{title}」",
      movePartial: "已迁移 {count} 个，{failed} 个失败",
      moveOne: "已把「{name}」移动到「{title}」",
      moveSession: "迁移会话",
      moveSessionTitle: "迁移会话",
      moveSessionDescription: "把「{name}」迁移到其他工作区。",
      moveSessionNote: "会话会在目标工作区重建，原会话随之删除；迁移前会留一份 14 天有效的备份。",
      moveNoWorkspace: "没有其他工作区可选，先用「选择其他目录…」建一个。",
      // 迁移记录
      historyTitle: "迁移记录",
      historyHint: "记录保留 14 天。「恢复」会把备份的完整会话重建回迁移前的工作区。",
      historyEmpty: "还没有迁移记录。",
      historyLoading: "读取中…",
      historyFailed: "读取迁移记录失败：{error}",
      historyNoBackup: "这条记录没有备份文件（旧版迁移留下的），无法恢复。",
      restore: "恢复",
      restorePickTitle: "恢复到工作区",
      restorePickHint: "原工作区已不存在，请选择要恢复到哪个工作区。",
      restoreFailed: "恢复失败：{error}",
      restored: "已把「{name}」恢复到「{title}」",
      sessions: "{count} 个会话",
      close: "关闭"
    };
    var en = {
      title: "Augmented DSH",
      enableDelete: "Session deletion",
      enableDeleteHint: "Adds Delete session to the session and archived-session menus.",
      enableMove: "Workspace migration",
      enableMoveHint: "Drag a session onto another workspace, or use Migrate workspace in the workspace menu.",
      moveHistory: "Migration history",
      moveHistoryHint: "Every migration keeps a full backup first; restore a session to its previous workspace here.",
      deleteHistory: "Deletion history",
      deleteHistoryHint: "Every deletion keeps a full backup first; restore an accidentally deleted session here.",
      deleteHistoryTitle: "Deletion history",
      deleteHistoryEmpty: "No deletions yet.",
      deleteHistoryFailed: "Could not load deletion history: {error}",
      exchangeTitle: "Import & export sessions",
      exchangeHint: "Export or import a session data package; an import rebuilds a new session in the chosen workspace.",
      exportSession: "Export",
      importSession: "Import",
      exportTitle: "Pick a session to export",
      exportEmpty: "No sessions to export.",
      importTitle: "Import into workspace",
      importHint: "Package selected; choose the workspace to rebuild it in.",
      importing: "Importing…",
      imported: "Imported \"{name}\" into {title}",
      exported: "Exported \"{name}\"",
      exchangeFailed: "Failed: {error}",
      residualTitle: "Residual cleanup",
      residualList: "Residual list",
      residualHint: "Lists sessions shown in no workspace (archived included); restore one to a workspace or delete it for good.",
      residualEmpty: "No residual sessions.",
      residualRestore: "Restore session",
      residualDelete: "Delete session",
      residualPickTitle: "Restore into workspace",
      residualConfirm: "Permanently delete this residual session?",
      residualRestored: "Restored \"{name}\" into {title}",
      residualDeleted: "Deleted \"{name}\"",
      unassigned: "Ungrouped",
      untitled: "Untitled · {id}",
      enableSearch: "Web search & fetch platform fallback",
      enableSearchHint: "Falls back to the next candidate when the preferred provider is unusable.",
      searchNote: "Each platform favours different kinds of search and fetch content; when using several platforms, judge and choose for yourself. The recommendations are only neutral suggestions based on search & fetch capability and free quota with all five platforms below enabled, for reference only.",
      searchSection: "Search",
      fetchSection: "Fetch",
      primary: "Preferred",
      fallbackN: "Candidate {n}",
      empty: "None",
      recommended: "Recommended",
      keySection: "Provider keys",
      keyConfigured: "Configured",
      keyMissing: "Not configured",
      getKey: "Get key",
      freeQuota: "Free quota",
      save: "Save",
      update: "Update",
      saveFailed: "The deployment did not accept these values; they were left for you to correct.",
      keySaveFailed: "Failed to save the key. Check it or try again later.",
      deleteSession: "Delete session",
      deleteTitle: "Delete session",
      deleteConfirm: "Permanently delete \"{name}\"? Its transcript and files are removed; this cannot be undone.",
      deleteConfirmArchived: "Permanently delete the archived session \"{name}\"? This cannot be undone.",
      delete: "Delete",
      deleting: "Deleting…",
      deleteFailed: "Delete failed: {error}",
      deleted: "Deleted \"{name}\"",
      moveWorkspace: "Migrate workspace",
      moveTitle: "Migrate workspace",
      moveDescription: "Every session in \"{name}\" moves to the workspace you pick.",
      moveNote: "Sessions are rebuilt in the target workspace and the originals are deleted — nothing is kept or archived. A backup valid for 14 days is written first.",
      moveEmpty: "This workspace has no sessions yet.",
      movePickDirectory: "Pick another directory…",
      moveTarget: "Target workspace",
      moveNoTarget: "Pick a target workspace first",
      moving: "Moving…",
      moveFailed: "Move failed: {error}",
      moveDone: "Moved {count} sessions to \"{title}\"",
      movePartial: "Moved {count}, {failed} failed",
      moveOne: "Moved \"{name}\" to \"{title}\"",
      moveSession: "Migrate session",
      moveSessionTitle: "Migrate session",
      moveSessionDescription: "Move \"{name}\" to another workspace.",
      moveSessionNote: "The session is rebuilt in the target workspace and the original is deleted; a backup valid for 14 days is written first.",
      moveNoWorkspace: "No other workspace to pick. Create one with \"Pick another directory…\" first.",
      historyTitle: "Migration history",
      historyHint: "Records are kept for 14 days. Restore rebuilds the backed-up session in its previous workspace.",
      historyEmpty: "No migrations yet.",
      historyLoading: "Loading…",
      historyFailed: "Could not load migration history: {error}",
      historyNoBackup: "This record has no backup file (left by an older version), so it cannot be restored.",
      restore: "Restore",
      restorePickTitle: "Restore into workspace",
      restorePickHint: "The original workspace is gone; choose where to restore this session.",
      restoreFailed: "Restore failed: {error}",
      restored: "Restored \"{name}\" to \"{title}\"",
      sessions: "{count} sessions",
      close: "Close"
    };
    //#endregion

    //#region 工具
    /** 简易格式化：把 {name} 换成参数。 */
    function format(template, params) {
      if (params === undefined) return template;
      return template.replace(/\{(\w+)\}/g, function (match, key) {
        return Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match;
      });
    }

    /** 浏览器端能直接读到 DSH 运行时版本（boot manifest 的 release 字段）。 */
    function dshVersion() {
      try {
        var boot = window.__DSH_BOOT__;
        var release = boot && boot.release;
        return release && typeof release.version === "string" ? release.version : "";
      } catch {
        return "";
      }
    }

    /** 调宿主路由。 */
    function hostCall(path, body) {      return fetch("/augmented-dsh/" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: JSON.stringify(body === undefined ? {} : body)
      }).then(function (response) {
        return response.json().catch(function () {
          return { ok: false, error: "HTTP " + response.status };
        });
      }).catch(function (error) {
        // 路由没注册（宿主升级后路径变化）时不能让对话框一直转圈。
        return { ok: false, error: "无法连接宿主路由：" + ((error && error.message) || String(error)) };
      });
    }

    /** 读出会话的展示标题。 */
    function titleOf(sessions, sessionId) {
      var row = sessions && sessions.byId ? sessions.byId[sessionId] : undefined;
      var title = row && (row.title || row.displayTitle);
      return typeof title === "string" && title.length > 0 ? title : sessionId;
    }
    //#endregion

    //#region 轻量状态
    /** 统一的告警出口：宿主没接 console 时也不能把功能带崩。 */
    function warn(message, error) {
      try {
        if (typeof console !== "undefined" && typeof console.warn === "function") {
          console.warn("[Augmented DSH] " + message, error);
        }
      } catch {
        // 日志失败忽略。
      }
    }

    /** 一个最小可用的外部 store。 */
    function createStore(initial) {
      var value = initial;
      var listeners = new Set();
      return {
        get: function () { return value; },
        set: function (next) {
          value = next;
          listeners.forEach(function (fn) { fn(); });
        },
        subscribe: function (fn) {
          listeners.add(fn);
          return function () { listeners.delete(fn); };
        }
      };
    }

    /** 从 store 直接取快照（非 hook 场景，例如事件回调）。 */
    function readStore(store) {
      if (typeof store.getSnapshot === "function") return store.getSnapshot();
      return store.get();
    }

    /** 用外部 store 生成 hook。 */
    function useStore(store) {
      var read = function () { return readStore(store); };
      return React.useSyncExternalStore(store.subscribe, read, read);
    }
    //#endregion

    //#region 配置
    /**
     * 配置视图：把 configForms 的 scope 快照投影成「开关 + 链 + 模式」。
     * 表单本身仍走 SettingsFormModel，保证与其它插件设置页同一套暂存/保存语义。
     *
     * Host 侧的 configForms / SettingsFormModel 属于内部实现，接口一旦变化就
     * 直接抛错；这里兜住异常，让设置页退化成只读提示，而不是连累整个客户端插件
     * 加载失败（那样会话菜单和拖拽也会一起消失）。
     */
    function createConfigView(ctx) {
      try {
        return buildConfigView(ctx);
      } catch (error) {
        warn("配置视图不可用，设置页已降级为只读", error);
        return degradedConfigView();
      }
    }

    /** 配置视图构造失败时的只读替身。 */
    function degradedConfigView() {
      var store = createStore({
        shell: { writable: false, dirty: false, saving: false, error: null },
        enableDelete: true,
        enableMove: true,
        enableSearch: true,
        enableFetch: true,
        searchChain: "",
        fetchChain: "",
        secrets: {}
      });
      return {
        store: store,
        actions: {},
        shell: function () { return { writable: false, dirty: false, saving: false, error: null }; },
        commit: function () {},
        setKeyDraft: function () {},
        saveKey: function () { return Promise.resolve(false); },
        refreshCredential: function () {},
        dispose: function () {}
      };
    }

    function buildConfigView(ctx) {
      var configForms = ctx.configForms || (ctx.get ? ctx.get("configForms") : undefined);
      if (!configForms || typeof configForms.get !== "function") {
        throw new Error("宿主没有提供 configForms 服务");
      }
      if (!prim || typeof prim.SettingsFormModel !== "function") {
        throw new Error("宿主没有提供 SettingsFormModel");
      }
      var scope = configForms.get(NS);

      /** 链字段的 spec：原样保留逗号与空槽，交给 Host 解析。 */
      function chainSpec(field) {
        return {
          field: field,
          format: function (value) { return typeof value === "string" ? value : ""; },
          parse: function (text) {
            var trimmed = text.trim();
            if (trimmed.length === 0) return { kind: "clear" };
            return { kind: "set", value: text };
          }
        };
      }

      /** 布尔字段的 spec：Switch 只写 "true" / "false"。 */
      function boolSpec(field) {
        return {
          field: field,
          format: function (value) { return value === true ? "true" : value === false ? "false" : ""; },
          parse: function (text) {
            if (text === "true") return { kind: "set", value: true };
            if (text === "false") return { kind: "set", value: false };
            return undefined;
          }
        };
      }

      var SPECS = [
        boolSpec("enableDelete"),
        boolSpec("enableMove"),
        boolSpec("enableSearch"),
        boolSpec("enableFetch"),
        chainSpec("searchChain"),
        chainSpec("fetchChain"),
        { field: "minChars", format: function (v) { return typeof v === "number" ? String(v) : ""; }, parse: numberParser() },
        { field: "maxResults", format: function (v) { return typeof v === "number" ? String(v) : ""; }, parse: numberParser() }
      ];

      var credentials = new Map();
      /** 各平台密钥输入框的本地草稿：点击对应平台的保存/更新按钮才提交。 */
      var keyDrafts = new Map();
      var savingKeys = new Set();
      /** 所有配置保存都排进同一个队列，避免 SettingsFormModel 在 saving 时直接忽略后续保存。 */
      var saveQueue = Promise.resolve();
      /** 保存进行中又发生的配置改动；SettingsFormModel 成功后会清空全部暂存，需要在下一轮补回。 */
      var pendingEdits = new Map();
      var form = new prim.SettingsFormModel(
        scope,
        SPECS,
        PLATFORMS.map(function (platform) {
          return {
            field: platform.id + "ApiKey",
            write: function (text) { return writeKey(platform, text); }
          };
        })
      );
      var bound = form.bind(project);
      var unsubscribeScope = scope.subscribe(function () {
        readAllCredentials();
        bound.set(project());
      });
      readAllCredentials();

      function numberParser() {
        return function (text) {
          var value = text.trim();
          if (value.length === 0) return { kind: "clear" };
          var parsed = Number(value);
          return Number.isFinite(parsed) ? { kind: "set", value: parsed } : undefined;
        };
      }

      /** 读某个平台配置字段（优先当前快照）。 */
      function fieldValue(field) {
        var snapshot = scope.getSnapshot();
        var value = snapshot.value ? snapshot.value[field] : undefined;
        return value;
      }

      /** 平台密钥的凭据引用。 */
      function refOf(platform) {
        var declared = fieldValue(platform.id + "KeyEnv");
        return typeof declared === "string" && declared.length > 0 ? declared : platform.keyRef;
      }

      function project() {
        var shell = form.shell();
        var value = {
          shell: shell,
          enableDelete: form.field("enableDelete").text !== "false",
          enableMove: form.field("enableMove").text !== "false",
          enableSearch: form.field("enableSearch").text !== "false",
          enableFetch: form.field("enableFetch").text !== "false",
          searchChain: form.field("searchChain").text,
          fetchChain: form.field("fetchChain").text,
          secrets: {}
        };
        PLATFORMS.forEach(function (platform) {
          var credential = credentials.get(platform.id) || { configured: false, writable: true };
          value.secrets[platform.id] = {
            text: keyDrafts.get(platform.id) || "",
            configured: credential.configured,
            writable: credential.writable,
            saving: savingKeys.has(platform.id)
          };
        });
        return value;
      }

      function readAllCredentials() {
        PLATFORMS.forEach(readCredential);
      }

      function readCredential(platform) {
        var ref = refOf(platform);
        var current = credentials.get(platform.id);
        if (current === undefined || current.ref !== ref) {
          credentials.set(platform.id, { ref: ref, configured: false, writable: true });
          bound.set(project());
        }
        var remote = ctx.get("remote");
        if (!remote || !remote.credentials) return Promise.resolve(undefined);
        return remote.credentials.describe([ref]).then(function (response) {
          if (!response || response.ok !== true || ref !== refOf(platform)) return undefined;
          var views = response.value;
          var view = views ? views[ref] : undefined;
          var next = {
            ref: ref,
            configured: Boolean(view && view.configured),
            writable: view === undefined || view.writable !== false
          };
          var previous = credentials.get(platform.id);
          if (!previous || previous.configured !== next.configured || previous.writable !== next.writable) {
            credentials.set(platform.id, next);
            bound.set(project());
          }
          return views;
        }).catch(function () { return undefined; });
      }

      function writeKey(platform, text) {
        var remote = ctx.get("remote");
        if (!remote || !remote.credentials) return Promise.resolve(false);
        var ref = refOf(platform);
        return remote.credentials.set(ref, text).then(function () {
          // 必须等 describe 返回真实状态再给保存结果：set 刚返回时本地缓存还是旧的
          // 「未配置」，直接用旧缓存会让表单误报保存失败（虽然密钥已经写入）。
          return readCredential(platform).then(function (views) {
            var view = views ? views[ref] : undefined;
            return view !== undefined && view.configured === true;
          });
        }).catch(function () { return false; });
      }

      /** 串行保存暂存的配置改动；保存期间的新改动会在下一轮补存。 */
      function flush() {
        var run = saveQueue.then(async function () {
          for (var attempt = 0; attempt < 8; attempt += 1) {
            if (pendingEdits.size > 0) {
              var queued = new Map(pendingEdits);
              pendingEdits.clear();
              queued.forEach(function (value, field) { form.actions().edit(field, value); });
            }
            if (!form.shell().dirty) break;
            await form.actions().save();
            if (form.shell().failed) break;
          }
        });
        saveQueue = run.then(function () {}, function () {});
        return run;
      }

      /** 非密钥字段：改动即保存，不依赖底部按钮。 */
      function commit(field, value) {
        var actions = form.actions();
        if (typeof actions.edit !== "function" || typeof actions.save !== "function") return Promise.resolve();
        var text = typeof value === "string" ? value : String(value);
        pendingEdits.set(field, text);
        actions.edit(field, text);
        return flush();
      }

      /** 输入框草稿只保存在本地，点击该平台自己的按钮时才写入凭据。 */
      function setKeyDraft(platformId, text) {
        keyDrafts.set(platformId, typeof text === "string" ? text : "");
        bound.set(project());
      }

      /** 只保存这一个平台的 Key：走表单的 secret 写入，成功后会清空暂存。 */
      function saveKey(platformId) {
        var platform = PLATFORM_BY_ID.get(platformId);
        if (platform === undefined || platform.managed === true) return Promise.resolve(false);
        var draft = (keyDrafts.get(platformId) || "").trim();
        if (draft.length === 0 || savingKeys.has(platformId)) return Promise.resolve(false);
        var actions = form.actions();
        if (typeof actions.edit !== "function" || typeof actions.save !== "function") return Promise.resolve(false);
        var field = platformId + "ApiKey";
        savingKeys.add(platformId);
        bound.set(project());
        actions.edit(field, draft);
        var run = saveQueue.then(async function () {
          await actions.save();
          var ok = form.field(field).text === "";
          // 保存失败时把暂存清掉，避免其它字段的自动保存再次尝试这个旧 Key。
          if (!ok) actions.edit(field, "");
          return ok;
        }).catch(function () {
          actions.edit(field, "");
          return false;
        });
        saveQueue = run.then(function () {}, function () {});
        return run.then(function (ok) {
          if (ok && (keyDrafts.get(platformId) || "").trim() === draft) keyDrafts.set(platformId, "");
          savingKeys.delete(platformId);
          bound.set(project());
          return ok;
        });
      }

      return {
        store: bound,
        actions: form.actions(),
        shell: function () { return form.shell(); },
        commit: commit,
        setKeyDraft: setKeyDraft,
        saveKey: saveKey,
        refreshCredential: function (ref) {
          PLATFORMS.forEach(function (platform) {
            var current = credentials.get(platform.id);
            if (current && current.ref === ref) readCredential(platform);
          });
        },
        dispose: function () {
          unsubscribeScope();
          form.dispose();
        }
      };
    }
    //#endregion

    //#region 会话菜单：删除
    /**
     * 删除请求的共享状态：菜单项只发布目标，overlay 负责确认与执行。
     */
    function createDeleteRequest() {
      var store = createStore(null);
      return {
        store: store,
        open: function (sessionId, displayTitle, archived) {
          store.set({ sessionId: sessionId, title: displayTitle, archived: archived === true });
        },
        close: function () { store.set(null); }
      };
    }

    /** 会话「…」菜单里的删除行。 */
    function makeDeleteMenuItem(ctx, config, request) {
      return function DeleteSessionMenuItem(props) {
        var t = props.t;
        var state = useStore(config.store);
        var menuState = props.useMenuOpenState ? props.useMenuOpenState() : [false, function () {}];
        if (!state.enableDelete) return null;
        var Item = prim.MenuItemButton;
        var icon = typeof prim.IconTrashOutlineRegular === "function" ? h(prim.IconTrashOutlineRegular, { size: 14 }) : undefined;
        var onSelect = function () {
          if (typeof menuState[1] === "function") menuState[1](false);
          request.open(props.sessionId, props.displayTitle || props.sessionId, false);
        };
        if (typeof Item === "function") {
          return h(Item, { danger: true, icon: icon, onSelect: onSelect }, t("deleteSession"));
        }
        return h("button", { type: "button", role: "menuitem", onClick: onSelect }, t("deleteSession"));
      };
    }

    /** 删除确认卡片。 */
    function makeDeleteOverlay(ctx, config, request, toast) {
      return function DeleteSessionOverlay(props) {
        var t = props.t;
        var target = useStore(request.store);
        var featureState = useStore(config.store);
        var sessionsState = props.useSessions ? props.useSessions(function (s) { return s; }) : null;
        var pending = React.useState(false);
        var deleting = pending[0];
        var setDeleting = pending[1];
        var errorState = React.useState(null);
        var error = errorState[0];
        var setError = errorState[1];
        var cardRef = React.useRef(null);
        var cancelRef = React.useRef(null);

        React.useEffect(function () {
          if (target === null) {
            setError(null);
            setDeleting(false);
            return;
          }
          if (cancelRef.current) cancelRef.current.focus();
        }, [target]);

        if (target === null || !featureState.enableDelete) return null;

        var close = function () {
          if (deleting) return;
          request.close();
        };

        var confirm = function () {
          if (deleting) return;
          setDeleting(true);
          setError(null);
          hostCall("delete-session", { sessionId: target.sessionId }).then(function (result) {
            if (result && result.ok === true) {
              request.close();
              toast.show("ok", format(t("deleted"), { name: target.title }));
              refreshSessions(ctx);
              return;
            }
            setError((result && result.error) || "unknown error");
          }).catch(function (reason) {
            setError(reason && reason.message ? reason.message : String(reason));
          }).finally(function () {
            setDeleting(false);
          });
        };

        var title = target.title || (sessionsState ? titleOf(sessionsState, target.sessionId) : target.sessionId);
        return h("div", {
          className: "dse-scrim",
          role: "presentation",
          onMouseDown: function (event) {
            if (event.target === event.currentTarget) close();
          }
        }, h("div", {
          ref: cardRef,
          className: "dse-dialog",
          role: "dialog",
          "aria-modal": "true",
          "aria-label": t("deleteTitle"),
          tabIndex: -1
        }, [
          h("div", { key: "head", className: "dse-dialog-head" }, [
            h("div", { key: "title", className: "dse-dialog-title" }, t("deleteTitle")),
            h("button", {
              key: "close",
              type: "button",
              className: "dse-dialog-close",
              "aria-label": t("deleteTitle"),
              title: t("deleteTitle"),
              onClick: close
            }, "\u00d7")
          ]),
          h("p", { key: "body", className: "dse-dialog-body" }, format(target.archived ? t("deleteConfirmArchived") : t("deleteConfirm"), { name: title })),
          error === null ? null : h("p", { key: "error", className: "dse-dialog-error" }, format(t("deleteFailed"), { error: error })),
          h("div", { key: "footer", className: "dse-dialog-footer" }, [,
            h("button", {
              key: "confirm",
              type: "button",
              className: "dse-btn dse-btn-danger",
              disabled: deleting,
              onClick: confirm
            }, deleting ? t("deleting") : t("delete"))
          ])
        ]));
      };
    }

    /** 删除成功后刷新客户端会话列表。 */
    function refreshSessions(ctx) {
      var sessions = ctx.get("sessions");
      if (sessions && typeof sessions.refresh === "function") {
        try {
          Promise.resolve(sessions.refresh()).catch(function () {});
        } catch (error) {
          // 刷新失败不影响删除结果。
        }
      }
    }

    /** 主视图当前打开的会话 id；没有（或悬空）时返回 undefined。 */
    function currentMainSessionId(ctx) {
      var snapshot = sessionSnapshot(ctx);
      if (snapshot === null || snapshot.byId === null || typeof snapshot.byId !== "object") return undefined;
      var ids = Object.keys(snapshot.byId);
      for (var i = 0; i < ids.length; i += 1) {
        var row = snapshot.byId[ids[i]];
        if (row && row.retainedBy && row.retainedBy.mainView > 0) return ids[i];
      }
      return undefined;
    }

    /**
     * 打开一个会话。
     * 迁移/恢复会删掉原会话：如果主视图正停在它上面，后续任何刷新都会让聊天面板
     * 去拉一个已不存在的历史，显示「历史加载失败」。这里把主视图换到可用的会话上。
     */
    function focusSession(ctx, sessionId) {
      if (typeof sessionId !== "string" || sessionId.length === 0) return;
      var ui = ctx.get("uiWorkspace");
      if (ui === undefined || typeof ui.openSession !== "function") return;
      try {
        ui.openSession(sessionId);
      } catch {
        // 导航失败不影响迁移/恢复本身。
      }
    }
    //#endregion

    //#region 工作区迁移
    /** 包裹移动图标：路径取自 包裹_移动_o.svg，viewBox 收窄到内容，避免图标显得过小。 */
    var MOVE_ICON_D = "M554.67 298.67H341.33v384h469.34V298.67H597.33v85.33h-42.66v-85.33zM256 768h640v42.67H213.33V285.87l-85.33-85.34 29.87-29.86L256 268.8V768zM298.67 256h554.66v469.33H298.67V256z m0 640c-25.6 0-42.67-17.07-42.67-42.67s17.07-42.66 42.67-42.66 42.66 17.06 42.66 42.66-17.06 42.67-42.66 42.67z m512 0c-25.6 0-42.67-17.07-42.67-42.67s17.07-42.66 42.67-42.66 42.66 17.06 42.66 42.66-17.06 42.67-42.66 42.67z";

    function MoveIcon(props) {
      var size = props && props.size ? props.size : 16;
      return h("svg", {
        width: size,
        height: size,
        viewBox: "200 240 760 720",
        fill: "currentColor",
        "aria-hidden": "true",
        focusable: "false"
      }, h("path", { d: MOVE_ICON_D }));
    }

    /** 恢复图标：路径取自 恢复.svg。 */
    var RESTORE_ICON_PATHS = [
      "M888.51 148H136.44a31.25 31.25 0 0 0-31.21 31.21v742.58A31.25 31.25 0 0 0 136.44 953h752.07a31.25 31.25 0 0 0 31.21-31.21V179.18A31.25 31.25 0 0 0 888.51 148z m-29.32 744.5H165.76v-684h693.43z",
      "M446.65 472.93H635v197.86H377.23v60.53h270.3a48.1 48.1 0 0 0 48-48V460.45a48.1 48.1 0 0 0-48-48H446.65v-80.86L334.43 443.8 446.65 556z"
    ];

    function RestoreIcon(props) {
      var size = props && props.size ? props.size : 16;
      return h("svg", {
        width: size,
        height: size,
        viewBox: "0 0 1024 1024",
        fill: "currentColor",
        "aria-hidden": "true",
        focusable: "false"
      }, RESTORE_ICON_PATHS.map(function (d, index) {
        return h("path", { key: index, d: d });
      }));
    }


    /** 会话当前所在的工作区 id，找不到返回 null。 */
    function workspaceIdOfSession(ctx, sessionId) {
      var items = workspaceItems(ctx);
      for (var i = 0; i < items.length; i += 1) {
        if ((items[i].sessionIds || []).indexOf(sessionId) !== -1) return items[i].workspaceId;
      }
      return null;
    }

    function createMoveRequest() {
      var store = createStore(null);
      return {
        store: store,
        open: function (workspaceId, title, count) {
          store.set({ workspaceId: workspaceId, title: title, count: count });
        },
        close: function () { store.set(null); }
      };
    }

    /** 迁移对话框：列出现有工作区 + 选择其他目录。 */
    function makeMoveOverlay(ctx, config, request, toast) {
      return function MoveWorkspaceOverlay(props) {
        var t = props.t;
        var target = useStore(request.store);
        var featureState = useStore(config.store);
        var workspaceState = props.useWorkspaces ? props.useWorkspaces(function (s) { return s; }) : null;
        var picked = React.useState(null);
        var selected = picked[0];
        var setSelected = picked[1];
        var busy = React.useState(false);
        var moving = busy[0];
        var setMoving = busy[1];
        var errorState = React.useState(null);
        var error = errorState[0];
        var setError = errorState[1];

        React.useEffect(function () {
          if (target === null) {
            setSelected(null);
            setError(null);
            setMoving(false);
          }
        }, [target]);

        if (target === null || !featureState.enableMove) return null;

        var items = (workspaceState && workspaceState.items) || [];
        var candidates = items.filter(function (item) { return item.workspaceId !== target.workspaceId; });

        var close = function () {
          if (moving) return;
          request.close();
        };

        var run = function (targetWorkspaceId) {
          if (moving) return;
          setMoving(true);
          setError(null);
          hostCall("move-workspace", { sourceWorkspaceId: target.workspaceId, targetWorkspaceId: targetWorkspaceId }).then(function (result) {
            if (result && result.ok === true) {
              request.close();
              var title = result.targetTitle || "";
              if (result.failedCount > 0) {
                toast.show("info", format(t("movePartial"), { count: result.movedCount, failed: result.failedCount }));
              } else {
                toast.show("ok", format(t("moveDone"), { count: result.movedCount, title: title }));
              }
              refreshSessions(ctx);
              return;
            }
            setError((result && result.error) || "unknown error");
          }).catch(function (reason) {
            setError(reason && reason.message ? reason.message : String(reason));
          }).finally(function () {
            setMoving(false);
          });
        };

        var pickDirectory = function () {
          var uiWorkspace = ctx.get("uiWorkspace");
          var workspaces = ctx.get("workspaces");
          if (!uiWorkspace || typeof uiWorkspace.pickDirectory !== "function" || !workspaces) return;
          Promise.resolve(uiWorkspace.pickDirectory()).then(function (path) {
            if (typeof path !== "string" || path.length === 0) return undefined;
            return workspaces.create({ path: path });
          }).then(function (view) {
            if (view === undefined) return;
            run(view.workspaceId);
          }).catch(function (reason) {
            setError(reason && reason.message ? reason.message : String(reason));
          });
        };

        return h("div", {
          className: "dse-scrim",
          role: "presentation",
          onMouseDown: function (event) {
            if (event.target === event.currentTarget) close();
          }
        }, h("div", { className: "dse-dialog", role: "dialog", "aria-modal": "true", "aria-label": t("moveTitle") }, [
          h("div", { key: "head", className: "dse-dialog-head" }, [
            h("div", { key: "title", className: "dse-dialog-title" }, t("moveTitle")),
            h("button", {
              key: "close",
              type: "button",
              className: "dse-dialog-close",
              "aria-label": t("moveTitle"),
              title: t("moveTitle"),
              onClick: close
            }, "\u00d7")
          ]),
          h("p", { key: "body", className: "dse-dialog-body" }, format(t("moveDescription"), { name: target.title || target.workspaceId })),
          h("p", { key: "note", className: "dse-dialog-note" }, t("moveNote")),
          target.count === 0
            ? h("p", { key: "empty", className: "dse-dialog-body" }, t("moveEmpty"))
            : h("div", { key: "list", className: "dse-list", role: "listbox", "aria-label": t("moveTarget") },
                candidates.map(function (item) {
                  var active = selected === item.workspaceId;
                  return h("button", {
                    key: item.workspaceId,
                    type: "button",
                    role: "option",
                    "aria-selected": active,
                    className: "dse-list-item" + (active ? " is-active" : ""),
                    disabled: moving,
                    onClick: function () { setSelected(item.workspaceId); }
                  }, [
                    h("span", { key: "title", className: "dse-list-title" }, item.title || item.workspaceId),
                    h("span", { key: "count", className: "dse-list-meta" }, format(t("sessions"), { count: item.sessionIds ? item.sessionIds.length : 0 }))
                  ]);
                })
              ),
          error === null ? null : h("p", { key: "error", className: "dse-dialog-error" }, format(t("moveFailed"), { error: error })),
          h("div", { key: "footer", className: "dse-dialog-footer" }, [
            h("button", { key: "pick", type: "button", className: "dse-btn", disabled: moving, onClick: pickDirectory }, t("movePickDirectory")),
            h("button", {
              key: "go",
              type: "button",
              className: "dse-btn dse-btn-primary",
              disabled: moving || selected === null,
              onClick: function () {
                if (selected === null) {
                  setError(t("moveNoTarget"));
                  return;
                }
                run(selected);
              }
            }, moving ? t("moving") : t("moveTarget"))
          ])
        ]));
      };
    }

    //#region 迁移会话
    /** 迁移会话对话框状态：{sessionId, title, sourceWorkspaceId}。 */
    function createMoveSessionRequest() {
      var store = createStore(null);
      return {
        store: store,
        open: function (sessionId, title, sourceWorkspaceId) {
          store.set({ sessionId: sessionId, title: title, sourceWorkspaceId: sourceWorkspaceId });
        },
        close: function () { store.set(null); }
      };
    }

    /** 会话「…」菜单里的迁移行。 */
    function makeMoveSessionMenuItem(ctx, config, request) {
      return function MoveSessionMenuItem(props) {
        var t = props.t;
        var state = useStore(config.store);
        var menuState = props.useMenuOpenState ? props.useMenuOpenState() : [false, function () {}];
        if (!state.enableMove) return null;
        var sessionId = props.sessionId;
        var onSelect = function () {
          if (typeof menuState[1] === "function") menuState[1](false);
          request.open(sessionId, props.displayTitle || sessionId, workspaceIdOfSession(ctx, sessionId));
        };
        var Item = prim.MenuItemButton;
        if (typeof Item === "function") {
          return h(Item, { icon: h(MoveIcon, { size: 16 }), onSelect: onSelect }, t("moveSession"));
        }
        return h("button", { type: "button", role: "menuitem", onClick: onSelect }, t("moveSession"));
      };
    }

    /**
     * 用宿主的 contextMenus 注册会话菜单项。
     *
     * 旧的 `sidebar.workspaces.session.menu.item` 插槽只能渲染在数据项之前、
     * `afterContent` 之前，order 再大也排不到「归档会话」下面；这里改用
     * contextMenus 并标 afterContent，order 紧跟归档（600）之后。
     * 宿主没有这个服务时返回 false，调用方回退到旧插槽。
     */
    function installSessionMenuActions(ctx, config, moveSessionRequest, deleteRequest, t) {
      var menus = ctx.contextMenus;
      if (menus === undefined || typeof menus.register !== "function") return false;

      var disposers = [];
      var iconOf = function (key, render) {
        disposers.push(ctx.slots.inject("contextMenu.icon", function () {
          return ctx.slots.register({ name: "contextMenu.icon", key: key }, render);
        }));
      };

      iconOf("augmented-dsh.move-session", function () { return h(MoveIcon, { size: 16 }); });
      iconOf("augmented-dsh.delete-session", function () {
        var Icon = prim.IconTrashOutlineRegular;
        return typeof Icon === "function" ? h(Icon, { size: 16 }) : h(MoveIcon, { size: 16 });
      });

      disposers.push(ctx.effect(function () {
        return menus.register({
          id: "augmented-dsh.move-session",
          target: "session",
          order: 620,
          resolve: function (target) {
            if (readStore(config.store).enableMove !== true) return [];
            var sessionId = target.sessionId;
            return [{
              id: "augmented-dsh.move-session",
              label: t("moveSession"),
              icon: { key: "augmented-dsh.move-session" },
              afterContent: true,
              run: function () {
                moveSessionRequest.open(sessionId, target.displayTitle || sessionId, workspaceIdOfSession(ctx, sessionId));
              }
            }];
          }
        });
      }, "augmented-dsh: session move menu"));

      disposers.push(ctx.effect(function () {
        return menus.register({
          id: "augmented-dsh.delete-session",
          target: "session",
          order: 630,
          resolve: function (target) {
            if (readStore(config.store).enableDelete !== true) return [];
            var sessionId = target.sessionId;
            return [{
              id: "augmented-dsh.delete-session",
              label: t("deleteSession"),
              icon: { key: "augmented-dsh.delete-session" },
              afterContent: true,
              danger: true,
              run: function () {
                deleteRequest.open(sessionId, target.displayTitle || sessionId, false);
              }
            }];
          }
        });
      }, "augmented-dsh: session delete menu"));

      ctx.effect(function () {
        return function () {
          for (var i = disposers.length - 1; i >= 0; i -= 1) {
            try {
              disposers[i]();
            } catch {
              // 单个注销失败不影响其余。
            }
          }
        };
      }, "augmented-dsh: session menu disposers");

      return true;
    }

    /**
     * 工作区「…」菜单里的「迁移工作区」。
     * 走宿主的 contextMenus（target: workspace），和策略同会话菜单：
     * 宿主没有这个服务时返回 false，调用方回退到旧的 DOM 注入。
     */
    function installWorkspaceMenuAction(ctx, config, request, t) {
      var menus = ctx.contextMenus;
      if (menus === undefined || typeof menus.register !== "function") return false;

      ctx.slots.inject("contextMenu.icon", function () {
        return ctx.slots.register(
          { name: "contextMenu.icon", key: "augmented-dsh.move-workspace" },
          function () { return h(MoveIcon, { size: 16 }); }
        );
      });

      ctx.effect(function () {
        return menus.register({
          id: "augmented-dsh.move-workspace",
          target: "workspace",
          // 290 = 排在「在文件夹显示」(200) 之后、「删除工作区」(300) 之前。
          order: 290,
          resolve: function (target) {
            if (readStore(config.store).enableMove !== true) return [];
            var count = countWorkspaceSessions(ctx, target.workspaceId);
            if (count === 0) return [];
            return [{
              id: "augmented-dsh.move-workspace",
              label: t("moveWorkspace"),
              icon: { key: "augmented-dsh.move-workspace" },
              // 与下面的「删除工作区」各自成组：它那侧的线由宿主的 separatorBefore 画。
              separatorBefore: true,
              run: function () {
                request.open(target.workspaceId, target.displayTitle || target.workspaceId, count);
              }
            }];
          }
        });
      }, "augmented-dsh: workspace move menu");

      return true;
    }

    /** 迁移会话对话框：选一个目标工作区。 */
    function makeMoveSessionOverlay(ctx, config, request, toast) {
      return function MoveSessionOverlay(props) {
        var t = props.t;
        var target = useStore(request.store);
        var featureState = useStore(config.store);
        var workspaceState = props.useWorkspaces ? props.useWorkspaces(function (s) { return s; }) : null;
        var picked = React.useState(null);
        var selected = picked[0];
        var setSelected = picked[1];
        var busy = React.useState(false);
        var moving = busy[0];
        var setMoving = busy[1];
        var errorState = React.useState(null);
        var error = errorState[0];
        var setError = errorState[1];

        React.useEffect(function () {
          if (target === null) {
            setSelected(null);
            setError(null);
            setMoving(false);
          }
        }, [target]);

        if (target === null || !featureState.enableMove) return null;

        var items = (workspaceState && workspaceState.items) || [];
        var candidates = items.filter(function (item) { return item.workspaceId !== target.sourceWorkspaceId; });

        var close = function () {
          if (moving) return;
          request.close();
        };

        var run = function (targetWorkspaceId) {
          if (moving) return;
          setMoving(true);
          setError(null);
          var wasOpen = currentMainSessionId(ctx) === target.sessionId;
          hostCall("move-session", { sessionId: target.sessionId, targetWorkspaceId: targetWorkspaceId }).then(function (result) {
            if (result && result.ok === true) {
              request.close();
              if (typeof result.warning === "string" && result.warning.length > 0) {
                toast.show("info", result.warning);
              } else {
                toast.show("ok", format(t("moveOne"), { name: target.title, title: result.targetTitle || targetWorkspaceId }));
              }
              if (wasOpen) focusSession(ctx, result.newSessionId);
              refreshSessions(ctx);
              return;
            }
            setError((result && result.error) || "unknown error");
          }).catch(function (reason) {
            setError(reason && reason.message ? reason.message : String(reason));
          }).finally(function () {
            setMoving(false);
          });
        };

        var pickDirectory = function () {
          var uiWorkspace = ctx.get("uiWorkspace");
          var workspaces = ctx.get("workspaces");
          if (!uiWorkspace || typeof uiWorkspace.pickDirectory !== "function" || !workspaces) return;
          Promise.resolve(uiWorkspace.pickDirectory()).then(function (path) {
            if (typeof path !== "string" || path.length === 0) return undefined;
            return workspaces.create({ path: path });
          }).then(function (view) {
            if (view === undefined) return;
            run(view.workspaceId);
          }).catch(function (reason) {
            setError(reason && reason.message ? reason.message : String(reason));
          });
        };

        return h("div", {
          className: "dse-scrim",
          role: "presentation",
          onMouseDown: function (event) {
            if (event.target === event.currentTarget) close();
          }
        }, h("div", { className: "dse-dialog", role: "dialog", "aria-modal": "true", "aria-label": t("moveSessionTitle") }, [
          h("div", { key: "head", className: "dse-dialog-head" }, [
            h("div", { key: "title", className: "dse-dialog-title" }, t("moveSessionTitle")),
            h("button", {
              key: "close",
              type: "button",
              className: "dse-dialog-close",
              "aria-label": t("moveSessionTitle"),
              title: t("moveSessionTitle"),
              onClick: close
            }, "\u00d7")
          ]),
          h("p", { key: "body", className: "dse-dialog-body" }, format(t("moveSessionDescription"), { name: target.title })),
          h("p", { key: "note", className: "dse-dialog-note" }, t("moveSessionNote")),
          candidates.length === 0
            ? h("p", { key: "empty", className: "dse-dialog-body" }, t("moveNoWorkspace"))
            : h("div", { key: "list", className: "dse-list", role: "listbox", "aria-label": t("moveTarget") },
                candidates.map(function (item) {
                  var active = selected === item.workspaceId;
                  return h("button", {
                    key: item.workspaceId,
                    type: "button",
                    role: "option",
                    "aria-selected": active,
                    className: "dse-list-item" + (active ? " is-active" : ""),
                    disabled: moving,
                    onClick: function () { setSelected(item.workspaceId); }
                  }, [
                    h("span", { key: "title", className: "dse-list-title" }, item.title || item.workspaceId),
                    h("span", { key: "count", className: "dse-list-meta" }, format(t("sessions"), { count: item.sessionIds ? item.sessionIds.length : 0 }))
                  ]);
                })
              ),
          error === null ? null : h("p", { key: "error", className: "dse-dialog-error" }, format(t("moveFailed"), { error: error })),
          h("div", { key: "footer", className: "dse-dialog-footer" }, [
            h("button", { key: "pick", type: "button", className: "dse-btn", disabled: moving, onClick: pickDirectory }, t("movePickDirectory")),
            h("button", {
              key: "go",
              type: "button",
              className: "dse-btn dse-btn-primary",
              disabled: moving || selected === null,
              onClick: function () {
                if (selected === null) {
                  setError(t("moveNoTarget"));
                  return;
                }
                run(selected);
              }
            }, moving ? t("moving") : t("moveTarget"))
          ])
        ]));
      };
    }
    //#endregion

    //#region 迁移记录
    /** 迁移记录对话框状态。 */
    function createHistoryRequest() {
      var store = createStore(null);
      return {
        store: store,
        open: function () { store.set({}); },
        close: function () { store.set(null); }
      };
    }

    /** ISO 时间 → 本地「YYYY-MM-DD HH:mm」，精确到分钟。 */
    function minuteText(value) {
      var parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
      if (!Number.isFinite(parsed)) return "";
      var date = new Date(parsed);
      var pad = function (number) { return String(number).padStart(2, "0"); };
      return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate())
        + " " + pad(date.getHours()) + ":" + pad(date.getMinutes());
    }

    /**
     * 迁移记录对话框：portal 到 document.body 的独立浮层。
     * 不用全屏遮罩（需求明确要去掉），只让卡片本身接收指针事件；
     * Esc 或「关闭」收起。定义成独立组件，保证重渲染时复用同一份 hook 状态。
     */
    function makeHistoryDialog(ctx, config, request, toast, options) {
      options = options !== null && typeof options === "object" ? options : {};
      var route = typeof options.route === "string" ? options.route : "move-history";
      var feature = typeof options.feature === "string" ? options.feature : "enableMove";
      var titleKey = typeof options.titleKey === "string" ? options.titleKey : "historyTitle";
      var hintKey = typeof options.hintKey === "string" ? options.hintKey : "historyHint";
      var emptyKey = typeof options.emptyKey === "string" ? options.emptyKey : "historyEmpty";
      var timeKey = typeof options.timeKey === "string" ? options.timeKey : "movedAt";
      var routeOf = typeof options.routeOf === "function" ? options.routeOf : function () { return ""; };
      var failedKey = typeof options.failedKey === "string" ? options.failedKey : "historyFailed";
      return function HistoryDialog(props) {
        var t = props.t;
        var open = useStore(request.store);
        var featureState = useStore(config.store);
        var itemsState = React.useState([]);
        var items = itemsState[0];
        var setItems = itemsState[1];
        var phaseState = React.useState("idle");
        var phase = phaseState[0];
        var setPhase = phaseState[1];
        var errorState = React.useState(null);
        var error = errorState[0];
        var setError = errorState[1];
        var busyState = React.useState(null);
        var busy = busyState[0];
        var setBusy = busyState[1];

        var load = function () {
          setPhase("loading");
          setError(null);
          hostCall(route, {}).then(function (result) {
            if (result && result.ok === true && Array.isArray(result.items)) {
              setItems(result.items);
              setPhase("ready");
              return;
            }
            setError((result && result.error) || "unknown error");
            setPhase("failed");
          }).catch(function (reason) {
            setError(reason && reason.message ? reason.message : String(reason));
            setPhase("failed");
          });
        };

        React.useEffect(function () {
          if (open === null) {
            setItems([]);
            setPhase("idle");
            setError(null);
            setBusy(null);
            return;
          }
          load();
        }, [open]);

        React.useEffect(function () {
          if (open === null) return undefined;
          var onKey = function (event) {
            if (event.key === "Escape" && busy === null) request.close();
          };
          document.addEventListener("keydown", onKey);
          return function () { document.removeEventListener("keydown", onKey); };
        }, [open, busy]);

        var pickerState = React.useState(null);
        var pendingRestore = pickerState[0];
        var setPendingRestore = pickerState[1];

        if (open === null || featureState[feature] !== true) return null;

        var close = function () {
          if (busy !== null) return;
          request.close();
        };

        var restore = function (item, workspaceId) {
          if (busy !== null || item.restorable !== true) return;
          setBusy(item.id);
          setError(null);
          // 主视图悬空（比如刚迁移掉、还没落回任何会话）时，恢复后直接把主视图挂到恢复出来的会话上。
          var detached = currentMainSessionId(ctx) === undefined;
          var payload = { backupId: item.backupId };
          if (typeof workspaceId === "string" && workspaceId.length > 0) payload.targetWorkspaceId = workspaceId;
          hostCall("restore-session", payload).then(function (result) {
            if (result && result.ok === true) {
              toast.show("ok", format(t("restored"), {
                name: item.title,
                title: result.workspaceTitle || item.fromTitle || ""
              }));
              setPendingRestore(null);
              if (detached) focusSession(ctx, result.sessionId);
              refreshSessions(ctx);
              load();
              return;
            }
            if (result && result.reason === "workspace-missing") {
              // 原工作区（含目录）已不存在：让用户自己挑一个目标工作区。
              setPendingRestore(item);
              return;
            }
            setError((result && result.error) || "unknown error");
          }).catch(function (reason) {
            setError(reason && reason.message ? reason.message : String(reason));
          }).finally(function () {
            setBusy(null);
          });
        };

        var defaultRowOf = function (item) {
          var routeText = routeOf(item);
          return h("div", { key: item.id, className: "dse-history-row" }, [
            h("span", { key: "name", className: "dse-history-name", title: item.title }, item.title),
            h("span", { key: "route", className: "dse-history-route", title: routeText }, routeText),
            h("span", { key: "time", className: "dse-history-time", title: item[timeKey] || "" }, minuteText(item[timeKey])),
            h("button", {
              key: "restore",
              type: "button",
              className: "dse-icon-btn",
              title: item.restorable === true ? t("restore") : t("historyNoBackup"),
              "aria-label": t("restore"),
              disabled: busy !== null || item.restorable !== true,
              onClick: function () { restore(item); }
            }, h(RestoreIcon, { size: 18 }))
          ]);
        };

        var rowOf = function (item) {
          if (typeof options.renderRow === "function") {
            return options.renderRow(item, { restore: restore, busy: busy, t: t, minuteText: minuteText });
          }
          return defaultRowOf(item);
        };

        var card = h("div", { className: "dse-dialog dse-float-card", role: "dialog", "aria-modal": "true", "aria-label": t(titleKey) }, [
          h("div", { key: "head", className: "dse-dialog-head" }, [
            h("div", { key: "title", className: "dse-dialog-title" }, t(titleKey)),
            h("button", {
              key: "close",
              type: "button",
              className: "dse-dialog-close",
              "aria-label": t("close"),
              title: t("close"),
              disabled: busy !== null,
              onClick: close
            }, "\u00d7")
          ]),
          h("p", { key: "hint", className: "dse-history-hint" }, t(hintKey)),
          h("div", { key: "body", className: "dse-dialog-body-area" }, [
            phase === "loading" ? h("p", { key: "loading", className: "dse-history-hint" }, t("historyLoading")) : null,
            phase === "ready" && items.length === 0 ? h("p", { key: "empty", className: "dse-history-hint" }, t(emptyKey)) : null,
            items.length === 0 ? null : h("div", { key: "list", className: "dse-list dse-history-list" }, items.map(rowOf))
          ]),
          error === null
            ? null
            : h("p", { key: "error", className: "dse-error dse-history-error" },
                format(t(phase === "failed" ? failedKey : "restoreFailed"), { error: error }))
        ]);
        // 原工作区已删除时，在列表窗口之上再叠一个工作区选择窗口（不替换列表）。
        var pickOverlay = null;
        if (pendingRestore !== null) {
          var workspaceChoices = workspaceItems(ctx).map(function (workspace) {
            return h("button", {
              key: workspace.workspaceId,
              type: "button",
              className: "dse-list-item",
              disabled: busy !== null,
              onClick: function () {
                restore(pendingRestore, workspace.workspaceId);
              }
            }, [
              h("span", { key: "title", className: "dse-list-title" }, workspace.title || workspace.workspaceId),
              h("span", { key: "meta", className: "dse-list-meta" }, format(t("sessions"), { count: (workspace.sessionIds || []).length }))
            ]);
          });
          pickOverlay = h("div", {
            className: "dse-scrim",
            "aria-hidden": "false",
            onMouseDown: function (event) {
              if (event.target === event.currentTarget && busy === null) setPendingRestore(null);
            }
          }, h("div", { className: "dse-dialog is-picker", role: "dialog", "aria-modal": "true", "aria-label": t("restorePickTitle") }, [
            h("div", { key: "head", className: "dse-dialog-head" }, [
            h("div", { key: "title", className: "dse-dialog-title" }, t("restorePickTitle")),
            h("button", {
              key: "close",
              type: "button",
              className: "dse-dialog-close",
              "aria-label": t("restorePickTitle"),
              title: t("restorePickTitle"),
              onClick: function () { setPendingRestore(null); }
            }, "\u00d7")
          ]),
            h("p", { key: "hint", className: "dse-dialog-body" }, t("restorePickHint")),
            workspaceChoices.length === 0
              ? h("p", { key: "empty", className: "dse-dialog-body" }, t("moveNoWorkspace"))
              : h("div", { key: "list", className: "dse-list" }, workspaceChoices),
            error === null
              ? null
              : h("p", { key: "error", className: "dse-dialog-error" }, format(t("exchangeFailed"), { error: error })),
            null
          ]));
        }

        // 列表窗口常驻；picker 作为次级窗口叠在它上面。
        var layerChildren = [card];
        if (pickOverlay !== null) layerChildren.push(pickOverlay);
        var layer = h("div", {
          className: "dse-float-layer",
          onMouseDown: function (event) {
            if (event.target === event.currentTarget) close();
          }
        }, layerChildren);
        if (ReactDOM !== null && typeof ReactDOM.createPortal === "function") {
          return ReactDOM.createPortal(layer, document.body);
        }
        return layer;
      };
    }

    //#region 会话导入 / 导出
    /** 导出文件名：用会话名，清理文件系统非法字符；没有标题时才退回会话 id。 */
    function exportFilename(title, sessionId) {
      var raw = typeof title === "string" ? title.trim() : "";
      var safe = raw
        .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/gu, "_")
        .replace(/[. ]+$/u, "")
        .trim();
      if (safe.length > 80) safe = safe.slice(0, 80).trim();
      if (safe.length === 0 || safe === "." || safe === "..") {
        safe = String(sessionId).replace(/[^A-Za-z0-9._-]+/gu, "_");
      }
      if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(safe)) safe = "_" + safe;
      return (safe.length > 0 ? safe : "session") + ".zip";
    }

    /** 导入/导出的状态：{ mode: "export" | "import", file: File | null }。 */
    function createExchangeRequest() {
      var store = createStore(null);
      return {
        store: store,
        openExport: function () { store.set({ mode: "export", file: null }); },
        openImport: function (file) { store.set({ mode: "import", file: file }); },
        close: function () { store.set(null); }
      };
    }

    /** 会话导出选择 / 导入工作区选择，共用一个对话框。 */
    function makeExchangeDialog(ctx, config, request, toast) {
      return function ExchangeDialog(props) {
        var t = props.t;
        var state = useStore(request.store);
        var busyState = React.useState(false);
        var busy = busyState[0];
        var setBusy = busyState[1];
        var errorState = React.useState(null);
        var error = errorState[0];
        var setError = errorState[1];
        var sessionsState = React.useState(null);
        var sessions = sessionsState[0];
        var setSessions = sessionsState[1];

        React.useEffect(function () {
          if (state === null || state.mode !== "export") {
            setSessions(null);
            return undefined;
          }
          var cancelled = false;
          setBusy(true);
          hostCall("list-sessions", {}).then(function (result) {
            if (cancelled) return;
            if (result && result.ok === true && Array.isArray(result.items)) {
              setSessions(result.items);
            } else {
              setError((result && result.error) || "unknown error");
            }
          }).catch(function (reason) {
            if (!cancelled) setError(reason && reason.message ? reason.message : String(reason));
          }).finally(function () {
            if (!cancelled) setBusy(false);
          });
          return function () { cancelled = true; };
        }, [state]);

        React.useEffect(function () {
          if (state === null) {
            setBusy(false);
            setError(null);
          }
        }, [state]);

        React.useEffect(function () {
          if (state === null) return undefined;
          var onKey = function (event) {
            if (event.key === "Escape" && !busy) request.close();
          };
          document.addEventListener("keydown", onKey);
          return function () { document.removeEventListener("keydown", onKey); };
        }, [state, busy]);

        if (state === null) return null;

        var close = function () {
          if (busy) return;
          request.close();
        };

        var exportOne = function (sessionId, title) {
          if (busy) return;
          setBusy(true);
          setError(null);
          var url = "/api/session.export?sessionId=" + encodeURIComponent(sessionId) + "&includeDescendants=false";
          fetch(url, { method: "GET", cache: "no-store" }).then(function (response) {
            if (!response.ok) throw new Error("HTTP " + response.status);
            return response.blob();
          }).then(function (blob) {
            // 用 Blob URL 下载：官方响应头里的 Content-Disposition 文件名会被浏览器优先采用，
            // 直接给同源 URL 加 download 属性仍会变成 dsh-session-<id>.zip；Blob URL 不带响应头，
            // 文件名完全由这里的 download 属性决定（用会话名，不暴露会话 id）。
            var objectUrl = URL.createObjectURL(blob);
            var anchor = document.createElement("a");
            anchor.href = objectUrl;
            anchor.download = exportFilename(title, sessionId);
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            setTimeout(function () { URL.revokeObjectURL(objectUrl); }, 1000);
            toast.show("ok", format(t("exported"), { name: title }));
            request.close();
          }).catch(function (reason) {
            setError(reason && reason.message ? reason.message : String(reason));
          }).finally(function () {
            setBusy(false);
          });
        };

        var importInto = function (workspaceId, workspaceTitle) {
          if (busy || state.file === null) return;
          setBusy(true);
          setError(null);
          fetch("/augmented-dsh/import-session?workspaceId=" + encodeURIComponent(workspaceId), {
            method: "POST",
            headers: { "content-type": "application/zip" },
            cache: "no-store",
            body: state.file
          }).then(function (response) {
            return response.json().catch(function () {
              return { ok: false, error: "HTTP " + response.status };
            });
          }).then(function (result) {
            if (result && result.ok === true) {
              toast.show("ok", format(t("imported"), {
                name: result.title || workspaceId,
                title: workspaceTitle || result.workspaceTitle || workspaceId
              }));
              if (typeof result.warning === "string" && result.warning.length > 0) {
                toast.show("info", result.warning);
              }
              refreshSessions(ctx);
              request.close();
              return;
            }
            setError((result && result.error) || "unknown error");
          }).catch(function (reason) {
            setError(reason && reason.message ? reason.message : String(reason));
          }).finally(function () {
            setBusy(false);
          });
        };

        var items;
        if (state.mode === "export") {
          items = (sessions || []).map(function (item) {
            var tail = String(item.id).slice(-8);
            return {
              id: item.id,
              title: item.title || format(t("untitled"), { id: tail }),
              meta: item.workspaceTitle || t("unassigned")
            };
          });
        } else {
          items = workspaceItems(ctx).map(function (workspace) {
            return {
              id: workspace.workspaceId,
              title: workspace.title || workspace.workspaceId,
              meta: format(t("sessions"), { count: (workspace.sessionIds || []).length })
            };
          });
        }

        var titleKey = state.mode === "export" ? "exportTitle" : "importTitle";
        var hintKey = state.mode === "export" ? "exchangeHint" : "importHint";
        var emptyKey = state.mode === "export" ? "exportEmpty" : "moveNoWorkspace";

        return h("div", {
          className: "dse-scrim",
          role: "presentation",
          onMouseDown: function (event) {
            if (event.target === event.currentTarget) close();
          }
        }, h("div", { className: "dse-dialog is-picker", role: "dialog", "aria-modal": "true", "aria-label": t(titleKey) }, [
          h("div", { key: "head", className: "dse-dialog-head" }, [
            h("div", { key: "title", className: "dse-dialog-title" }, t(titleKey)),
            h("button", {
              key: "close",
              type: "button",
              className: "dse-dialog-close",
              "aria-label": t(titleKey),
              title: t(titleKey),
              onClick: close
            }, "\u00d7")
          ]),
          h("p", { key: "hint", className: "dse-dialog-body" }, t(hintKey)),
          items.length === 0
            ? h("p", { key: "empty", className: "dse-dialog-body" }, t(emptyKey))
            : h("div", { key: "list", className: "dse-list", role: "listbox", "aria-label": t(titleKey) },
                items.map(function (item) {
                  return h("button", {
                    key: item.id,
                    type: "button",
                    role: "option",
                    className: "dse-list-item",
                    disabled: busy,
                    onClick: function () {
                      if (state.mode === "export") exportOne(item.id, item.title);
                      else importInto(item.id, item.title);
                    }
                  }, [
                    h("span", { key: "title", className: "dse-list-title" }, item.title),
                    h("span", { key: "meta", className: "dse-list-meta", title: item.meta }, item.meta)
                  ]);
                })
              ),
          error === null ? null : h("p", { key: "error", className: "dse-dialog-error" }, format(t("exchangeFailed"), { error: error })),
          busy ? h("p", { key: "busy", className: "dse-dialog-note" }, t("importing")) : null
        ]));
      };
    }
    //#endregion

    //#region 残留会话
    /** 残留列表窗口与它的操作菜单状态：{ view, sessionId, title }。 */
    function createResidualRequest() {
      var store = createStore(null);
      return {
        store: store,
        open: function () { store.set({ view: "list", sessionId: null, title: null }); },
        close: function () { store.set(null); },
        to: function (view, sessionId, title) {
          store.set({ view: view, sessionId: sessionId === undefined ? null : sessionId, title: title === undefined ? null : title });
        }
      };
    }

    function makeResidualDialog(ctx, config, request, toast) {
      return function ResidualDialog(props) {
        var t = props.t;
        var state = useStore(request.store);
        var itemsState = React.useState(null);
        var items = itemsState[0];
        var setItems = itemsState[1];
        var busyState = React.useState(false);
        var busy = busyState[0];
        var setBusy = busyState[1];
        var errorState = React.useState(null);
        var error = errorState[0];
        var setError = errorState[1];

        var load = function () {
          setError(null);
          hostCall("list-residual", {}).then(function (result) {
            if (result && result.ok === true && Array.isArray(result.items)) {
              setItems(result.items);
              return;
            }
            setError((result && result.error) || "unknown error");
          }).catch(function (reason) {
            setError(reason && reason.message ? reason.message : String(reason));
          });
        };

        React.useEffect(function () {
          if (state === null) {
            setItems(null);
            setBusy(false);
            setError(null);
            return;
          }
          if (state.view === "list") load();
        }, [state]);

        React.useEffect(function () {
          if (state === null) return undefined;
          var onKey = function (event) {
            if (event.key === "Escape" && !busy) request.close();
          };
          document.addEventListener("keydown", onKey);
          return function () { document.removeEventListener("keydown", onKey); };
        }, [state, busy]);

        if (state === null) return null;

        var close = function () { if (!busy) request.close(); };

        var remove = function (sessionId, title) {
          if (busy) return;
          setBusy(true);
          setError(null);
          hostCall("delete-residual", { sessionId: sessionId }).then(function (result) {
            if (result && result.ok === true) {
              toast.show("ok", format(t("residualDeleted"), { name: title }));
              setItems(function (prev) {
                return Array.isArray(prev) ? prev.filter(function (row) { return row.id !== sessionId; }) : prev;
              });
              request.to("list");
              return;
            }
            setError((result && result.error) || "unknown error");
          }).catch(function (reason) {
            setError(reason && reason.message ? reason.message : String(reason));
          }).finally(function () {
            setBusy(false);
          });
        };

        var restore = function (workspaceId, workspaceTitle) {
          if (busy || state.sessionId === null) return;
          setBusy(true);
          setError(null);
          hostCall("restore-residual", { sessionId: state.sessionId, workspaceId: workspaceId }).then(function (result) {
            if (result && result.ok === true) {
              toast.show("ok", format(t("residualRestored"), {
                name: state.title || result.title || state.sessionId,
                title: workspaceTitle || result.workspaceTitle || workspaceId
              }));
              setItems(function (prev) {
                return Array.isArray(prev) ? prev.filter(function (row) { return row.id !== state.sessionId; }) : prev;
              });
              refreshSessions(ctx);
              request.to("list");
              return;
            }
            setError((result && result.error) || "unknown error");
          }).catch(function (reason) {
            setError(reason && reason.message ? reason.message : String(reason));
          }).finally(function () {
            setBusy(false);
          });
        };

        var errorLine = error === null
          ? null
          : h("p", { key: "error", className: "dse-dialog-error" }, format(t("exchangeFailed"), { error: error }));

        // 列表：与迁移记录同样的浮层卡片
        if (state.view === "list") {
          var rows = (items || []).map(function (item) {
            var workspaceLabel = item.workspaceTitle || t("unassigned");
            return h("div", { key: item.id, className: "dse-residual-row" }, [
              h("span", { key: "name", className: "dse-history-name", title: item.title }, item.title),
              h("span", { key: "workspace", className: "dse-residual-workspace", title: workspaceLabel }, workspaceLabel),
              h("span", { key: "id", className: "dse-residual-id", title: item.id }, item.id),
              h("span", { key: "actions", className: "dse-row-actions" }, [
                h("button", {
                  key: "restore",
                  type: "button",
                  className: "dse-icon-btn",
                  title: t("residualRestore"),
                  "aria-label": t("residualRestore"),
                  onClick: function () { request.to("pick", item.id, item.title); }
                }, h(RestoreIcon, { size: 18 })),
                h("button", {
                  key: "delete",
                  type: "button",
                  className: "dse-icon-btn is-danger",
                  title: t("residualDelete"),
                  "aria-label": t("residualDelete"),
                  onClick: function () { request.to("confirm", item.id, item.title); }
                }, typeof prim.IconTrashOutlineRegular === "function"
                  ? h(prim.IconTrashOutlineRegular, { size: 18 })
                  : h(MoveIcon, { size: 16 }))
              ])
            ]);
          });
          var card = h("div", { className: "dse-dialog dse-float-card", role: "dialog", "aria-modal": "true", "aria-label": t("residualList") }, [
            h("div", { key: "head", className: "dse-dialog-head" }, [
              h("div", { key: "title", className: "dse-dialog-title" }, t("residualList")),
              h("button", {
                key: "close",
                type: "button",
                className: "dse-dialog-close",
                "aria-label": t("close"),
                title: t("close"),
                disabled: busy,
                onClick: close
              }, "\u00d7")
            ]),
            h("p", { key: "hint", className: "dse-history-hint" }, t("residualHint")),
            h("div", { key: "body", className: "dse-dialog-body-area" }, [
              items === null ? h("p", { key: "loading", className: "dse-history-hint" }, t("historyLoading")) : null,
              items !== null && items.length === 0 ? h("p", { key: "empty", className: "dse-history-hint" }, t("residualEmpty")) : null,
              rows.length === 0 ? null : h("div", { key: "list", className: "dse-list dse-history-list" }, rows)
            ]),
            errorLine
          ]);
          var layer = h("div", {
          className: "dse-float-layer",
          onMouseDown: function (event) {
            if (event.target === event.currentTarget) close();
          }
        }, card);
          if (ReactDOM !== null && typeof ReactDOM.createPortal === "function") {
            return ReactDOM.createPortal(layer, document.body);
          }
          return layer;
        }

        // 操作菜单
        if (state.view === "action") {
          return h("div", {
            className: "dse-scrim",
            role: "presentation",
            onMouseDown: function (event) { if (event.target === event.currentTarget) close(); }
          }, h("div", { className: "dse-dialog", role: "dialog", "aria-modal": "true", "aria-label": state.title || "" }, [
            h("div", { key: "head", className: "dse-dialog-head" }, [
            h("div", { key: "head", className: "dse-dialog-head" }, [
            h("div", { key: "title", className: "dse-dialog-title" }, state.title || ""),
            h("button", {
              key: "close",
              type: "button",
              className: "dse-dialog-close",
              "aria-label": t("residualDelete"),
              title: t("residualDelete"),
              onClick: function () { request.to("list"); }
            }, "\u00d7")
          ]),
            h("button", {
              key: "close",
              type: "button",
              className: "dse-dialog-close",
              "aria-label": t("residualTitle"),
              title: t("residualTitle"),
              onClick: function () { request.to("list"); }
            }, "\u00d7")
          ]),
            errorLine,
            h("div", { key: "footer", className: "dse-dialog-footer" }, [
              h("button", {
                key: "restore",
                type: "button",
                className: "dse-btn",
                disabled: busy,
                onClick: function () { request.to("pick", state.sessionId, state.title); }
              }, t("residualRestore")),
              h("button", {
                key: "delete",
                type: "button",
                className: "dse-btn",
                disabled: busy,
                onClick: function () { request.to("confirm", state.sessionId, state.title); }
              }, t("residualDelete"))
            ])
          ]));
        }

        // 选择目标工作区
        if (state.view === "pick") {
          var picks = workspaceItems(ctx).map(function (workspace) {
            return h("button", {
              key: workspace.workspaceId,
              type: "button",
              className: "dse-list-item",
              disabled: busy,
              onClick: function () { restore(workspace.workspaceId, workspace.title || workspace.workspaceId); }
            }, [
              h("span", { key: "title", className: "dse-list-title" }, workspace.title || workspace.workspaceId),
              h("span", { key: "meta", className: "dse-list-meta" }, format(t("sessions"), { count: (workspace.sessionIds || []).length }))
            ]);
          });
          return h("div", {
            className: "dse-scrim",
            role: "presentation",
            onMouseDown: function (event) { if (event.target === event.currentTarget) close(); }
          }, h("div", { className: "dse-dialog is-picker", role: "dialog", "aria-modal": "true", "aria-label": t("residualPickTitle") }, [
            h("div", { key: "head", className: "dse-dialog-head" }, [
            h("div", { key: "title", className: "dse-dialog-title" }, t("residualPickTitle")),
            h("button", {
              key: "close",
              type: "button",
              className: "dse-dialog-close",
              "aria-label": t("residualPickTitle"),
              title: t("residualPickTitle"),
              onClick: function () { request.to("list"); }
            }, "\u00d7")
          ]),
            picks.length === 0
              ? h("p", { key: "empty", className: "dse-dialog-body" }, t("moveNoWorkspace"))
              : h("div", { key: "list", className: "dse-list" }, picks),
            errorLine,
            null
          ]));
        }

        // 删除确认
        return h("div", {
          className: "dse-scrim",
          role: "presentation",
          onMouseDown: function (event) { if (event.target === event.currentTarget) close(); }
        }, h("div", { className: "dse-dialog", role: "dialog", "aria-modal": "true", "aria-label": t("residualDelete") }, [
          h("div", { key: "title", className: "dse-dialog-title" }, state.title || ""),
          h("p", { key: "body", className: "dse-dialog-body" }, t("residualConfirm")),
          errorLine,
          h("div", { key: "footer", className: "dse-dialog-footer" }, [,
            h("button", {
              key: "go",
              type: "button",
              className: "dse-btn dse-btn-primary",
              disabled: busy,
              onClick: function () { remove(state.sessionId, state.title); }
            }, t("residualDelete"))
          ])
        ]));
      };
    }
    //#endregion

    /** 从 DOM 里找出指针下方最近的带 data-row-key 的行（工作区行或会话行）。 */
    function rowFromPoint(event) {
      var node = event.target;
      while (node && node !== document.body) {
        if (node.getAttribute) {
          var key = node.getAttribute("data-row-key");
          if (typeof key === "string" && key.length > 0) return node;
        }
        node = node.parentElement;
      }
      return null;
    }

    /** 从 DOM 里找出工作区菜单当前对应的行。 */
    function workspaceRowFromPoint(event) {
      var row = rowFromPoint(event);
      if (row === null) return null;
      var key = row.getAttribute("data-row-key") || "";
      return key.indexOf("workspace:") === 0 ? row : null;
    }

    /** 工作区里的会话数。 */
    function countWorkspaceSessions(ctx, workspaceId) {
      var items = workspaceItems(ctx);
      for (var i = 0; i < items.length; i += 1) {
        if (items[i].workspaceId === workspaceId) return (items[i].sessionIds || []).length;
      }
      return 0;
    }

    /**
     * 拖动会话到别的工作区：宿主的行拖拽已经把 session id 写进 text/plain，
     * 这里只在落点是一个「不属于该会话」的工作区行时接管。
     */
    function installSessionDrag(ctx, config, toast, t) {
      if (typeof document === "undefined") return function () {};
      var enabled = function () { return readStore(config.store).enableMove === true; };

      var sessionOfDrag = function (event) {
        var raw = "";
        try {
          raw = event.dataTransfer ? event.dataTransfer.getData("text/plain") : "";
        } catch (error) {
          raw = "";
        }
        if (typeof raw !== "string" || raw.length === 0) return null;
        var snapshot = sessionSnapshot(ctx);
        if (snapshot && snapshot.byId && snapshot.byId[raw]) return raw;
        return null;
      };

      var targetWorkspace = function (event) {
        var row = workspaceRowFromPoint(event);
        if (row === null) return null;
        var key = row.getAttribute("data-row-key") || "";
        var workspaceId = key.slice("workspace:".length);
        return workspaceId.length > 0 ? workspaceId : null;
      };

      /** 拖动时高亮落点行，给一个明确的可放置反馈。 */
      var highlighted = null;
      var highlight = function (row) {
        if (highlighted === row) return;
        if (highlighted !== null) highlighted.classList.remove("dse-drop-target");
        highlighted = row;
        if (row !== null) row.classList.add("dse-drop-target");
      };

      var workspaceOfSession = function (sessionId) {
        var items = workspaceItems(ctx);
        for (var i = 0; i < items.length; i += 1) {
          if ((items[i].sessionIds || []).indexOf(sessionId) !== -1) return items[i];
        }
        return null;
      };

      /**
       * 拖拽会话时的边缘自动滚动。
       * 会话多到超出侧边栏高度时，把指针停在列表上下边缘即可继续滚动。
       * 容器靠「最近的可滚动祖先」定位，不依赖宿主每次构建都会变的 CSS Modules 类名。
       */
      var SCROLL_EDGE = 56;
      var SCROLL_MAX_STEP = 18;
      var scrolling = { host: null, speed: 0, raf: null, dragging: false, rect: null };

      var scrollHostOf = function (event) {
        var node = event.target;
        while (node && node !== document.body) {
          if (node.nodeType === 1 && typeof window.getComputedStyle === "function") {
            var overflowY = window.getComputedStyle(node).overflowY;
            if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight + 1) return node;
          }
          node = node.parentElement;
        }
        return null;
      };

      var stopScroll = function () {
        if (scrolling.raf !== null) {
          cancelAnimationFrame(scrolling.raf);
          scrolling.raf = null;
        }
        scrolling.host = null;
        scrolling.speed = 0;
      };

      var scrollStep = function () {
        scrolling.raf = null;
        if (scrolling.host === null || scrolling.speed === 0) return;
        scrolling.host.scrollTop += scrolling.speed;
        scrolling.raf = requestAnimationFrame(scrollStep);
      };

      var updateScroll = function (event) {
        if (!scrolling.dragging) return;
        var host = scrollHostOf(event);
        if (host === null) {
          stopScroll();
          return;
        }
        // 容器位置在一次拖拽里不会变，rect 只在换容器时重算。
        if (scrolling.host !== host || scrolling.rect === null) {
          scrolling.rect = host.getBoundingClientRect();
        }
        var rect = scrolling.rect;
        var fromTop = event.clientY - rect.top;
        var fromBottom = rect.bottom - event.clientY;
        var speed = 0;
        if (fromTop < SCROLL_EDGE) {
          speed = -Math.max(1, Math.ceil(((SCROLL_EDGE - fromTop) / SCROLL_EDGE) * SCROLL_MAX_STEP));
        } else if (fromBottom < SCROLL_EDGE) {
          speed = Math.max(1, Math.ceil(((SCROLL_EDGE - fromBottom) / SCROLL_EDGE) * SCROLL_MAX_STEP));
        }
        if (speed === 0) {
          stopScroll();
          return;
        }
        scrolling.host = host;
        scrolling.speed = speed;
        if (scrolling.raf === null) scrolling.raf = requestAnimationFrame(scrollStep);
      };

      /** dragover 拿不到 dataTransfer 内容，只能在 dragstart 时记住拖的是不是会话。 */
      var onDragStart = function (event) {
        var row = rowFromPoint(event);
        var key = row === null ? "" : (row.getAttribute("data-row-key") || "");
        scrolling.dragging = key.indexOf("session:") === 0;
      };

      /** dragover 一帧最多处理一次：DOM 查找与 rect 计算都压到 rAF 里。 */
      var pendingOverEvent = null;
      var overRaf = null;

      var flushOver = function () {
        overRaf = null;
        var event = pendingOverEvent;
        pendingOverEvent = null;
        if (event === null || !enabled()) return;
        updateScroll(event);
        var row = workspaceRowFromPoint(event);
        var workspaceId = targetWorkspace(event);
        if (workspaceId === null) {
          highlight(null);
          return;
        }
        highlight(row);
      };

      var cancelOver = function () {
        if (overRaf !== null) {
          cancelAnimationFrame(overRaf);
          overRaf = null;
        }
        pendingOverEvent = null;
      };

      var onDragOver = function (event) {
        // preventDefault 必须同步调用，否则浏览器不允许 drop。
        if (event.cancelable) {
          try {
            event.preventDefault();
          } catch (error) {
            // 忽略不可取消的事件。
          }
        }
        if (!enabled()) {
          cancelOver();
          stopScroll();
          highlight(null);
          return;
        }
        try {
          if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        } catch (error) {
          // 忽略只读 dataTransfer。
        }
        pendingOverEvent = event;
        if (overRaf === null) overRaf = requestAnimationFrame(flushOver);
      };

      var onDropInner = function (event) {
        cancelOver();
        stopScroll();
        scrolling.dragging = false;
        highlight(null);
        if (!enabled()) return;
        var workspaceId = targetWorkspace(event);
        if (workspaceId === null) return;
        var sessionId = sessionOfDrag(event);
        if (sessionId === null) return;
        var source = workspaceOfSession(sessionId);
        if (source !== null && source.workspaceId === workspaceId) return;
        event.preventDefault();
        event.stopPropagation();
        var name = titleOf(sessionSnapshot(ctx), sessionId);
        var wasOpen = currentMainSessionId(ctx) === sessionId;
        hostCall("move-session", { sessionId: sessionId, targetWorkspaceId: workspaceId }).then(function (result) {
          if (result && result.ok === true) {
            if (typeof result.warning === "string" && result.warning.length > 0) {
              toast.show("info", result.warning);
            } else {
              toast.show("ok", format(t("moveOne"), { name: name, title: result.targetTitle || workspaceId }));
            }
            if (wasOpen) focusSession(ctx, result.newSessionId);
            refreshSessions(ctx);
            return;
          }
          toast.show("err", format(t("moveFailed"), { error: (result && result.error) || "unknown error" }));
        }).catch(function (reason) {
          toast.show("err", format(t("moveFailed"), { error: reason && reason.message ? reason.message : String(reason) }));
        });
      };

      /** 拖放依赖宿主行结构，抛错时只提示失败。 */
      var onDrop = function (event) {
        try {
          onDropInner(event);
        } catch (error) {
          warn("拖拽迁移失败，宿主侧边栏结构可能已变化", error);
        }
      };

      var clearHighlight = function () {
        stopScroll();
        scrolling.dragging = false;
        highlight(null);
      };

      document.addEventListener("dragstart", onDragStart, true);
      document.addEventListener("dragover", onDragOver, true);
      document.addEventListener("drop", onDrop, true);
      document.addEventListener("dragend", clearHighlight, true);
      return function () {
        stopScroll();
        highlight(null);
        document.removeEventListener("dragstart", onDragStart, true);
        document.removeEventListener("dragover", onDragOver, true);
        document.removeEventListener("drop", onDrop, true);
        document.removeEventListener("dragend", clearHighlight, true);
      };
    }
    //#endregion

    //#region 设置页
    /** 每条链固定五个槽位：首选 + 候选 1–4。 */
    var SLOTS = ["primary", "fallback1", "fallback2", "fallback3", "fallback4"];

    /**
     * 每个槽位的推荐平台：只在选项弹层里标注「推荐」，不作为默认选中值。
     * 搜索：首选 TinyFish、候选1 Tavily、候选2 Exa；
     * 抓取：首选 Parallel、候选1 Exa、候选2 Firecrawl。
     */
    var RECOMMEND = {
      search: ["tinyfish", "tavily", "exa"],
      fetch: ["parallel", "exa", "firecrawl"]
    };

    /** 把链字符串拆成固定五行（多余的丢弃，缺的补空）。 */
    function chainRows(value) {
      var raw = typeof value === "string" ? value : "";
      var rows = raw.split(",").slice(0, SLOTS.length);
      while (rows.length < SLOTS.length) rows.push("");
      return rows;
    }

    /** 弹出式选择按钮：横向的按钮 + 浮层菜单。 */
    function PopupSelect(props) {
      var t = props.t;
      var openState = React.useState(false);
      var open = openState[0];
      var setOpen = openState[1];
      var current = props.value;
      var label = t("empty");
      for (var i = 0; i < props.options.length; i += 1) {
        if (props.options[i].value === current) label = props.options[i].label;
      }
      var items = props.options.map(function (option) {
        return { id: option.value, label: option.label };
      });
      var Menu = prim.Menu;
      if (typeof Menu !== "function") {
        // 宿主换了菜单实现时的降级：用原生下拉，宽度与行为都不变。
        return h("select", {
          className: "dse-select dse-select-native" + (current === "" ? " is-empty" : ""),
          value: current,
          disabled: props.disabled,
          title: label,
          onChange: function (event) { props.onChange(event.target.value); }
        }, props.options.map(function (option) {
          return h("option", { key: option.value, value: option.value }, option.label);
        }));
      }
      return h(Menu, {
        open: open,
        onClose: function () { setOpen(false); },
        items: items,
        selectedId: current === "" ? undefined : current,
        onSelect: function (id) {
          setOpen(false);
          props.onChange(id);
        },
        portal: true,
        align: "start",
        side: "bottom",
        anchor: h("button", {
          type: "button",
          className: "dse-select" + (current === "" ? " is-empty" : ""),
          "aria-haspopup": "menu",
          "aria-expanded": open,
          disabled: props.disabled,
          onClick: function () { setOpen(!open); },
          title: label
        }, [
          h("span", { key: "label", className: "dse-select-label" }, label),
          h("span", { key: "caret", className: "dse-select-caret", "aria-hidden": "true" }, "▾")
        ])
      });
    }

    /** 一个链槽位：首选 / 候选 1–4 + 平台选择。 */
    function ChainRow(props) {
      var t = props.t;
      var index = props.index;
      var fn = props.fn;
      // 推荐只按「这个槽位」判定，与平台自身无关：同一平台在别的槽位不标推荐。
      var recommendedId = (RECOMMEND[fn] || [])[index];
      var options = [{ value: "", label: t("empty") }].concat(props.options.map(function (platform) {
        return { value: platform.id, label: platform.label + (platform.id === recommendedId ? " · " + t("recommended") : "") };
      }));
      return h("div", { className: "dse-chain-row" }, [
        h("span", {
          key: "badge",
          className: "dse-chain-badge" + (index === 0 ? " is-primary" : "")
        }, index === 0 ? t("primary") : format(t("fallbackN"), { n: index })),
        h(PopupSelect, {
          key: "select",
          t: t,
          value: props.value,
          options: options,
          disabled: props.disabled,
          onChange: props.onChange
        })
      ]);
    }

    /** 功能开关行。 */
    function ToggleRow(props) {
      var t = props.t;
      var Switch = prim.Switch;
      // broken：宿主升级后该功能已探测为不可用，整行禁用，只有标题标红。
      var disabled = props.disabled === true || props.broken === true;
      return h("div", { className: "dse-toggle" + (props.broken === true ? " is-broken" : "") }, [
        h("div", { key: "text", className: "dse-toggle-text" }, [
          h("span", { key: "label", className: "dse-toggle-label" }, props.label),
          h("span", { key: "hint", className: "dse-toggle-hint" }, props.hint)
        ]),
        h("div", { key: "switch", className: "dse-toggle-switch" }, [
          typeof Switch === "function"
            ? h(Switch, {
                key: "switch",
                checked: props.checked,
                label: props.label,
                disabled: disabled,
                onChange: function (next) { props.onChange(next); }
              })
            : h("input", {
                key: "switch",
                type: "checkbox",
                checked: props.checked,
                disabled: disabled,
                onChange: function (event) { props.onChange(event.target.checked); }
              })
        ])
      ]);
    }

    /** 平台密钥栏：标题 + 免费额度 + 获取 key 链接 + 输入框 + 独立保存/更新按钮。 */
    function KeyRow(props) {
      var t = props.t;
      var platform = props.platform;
      var secret = props.secret;
      var saveLabel = secret.configured ? t("update") : t("save");
      return h("div", { className: "dse-key" }, [
        h("div", { key: "head", className: "dse-key-head" }, [
          h("span", { key: "label", className: "dse-key-label" }, platform.label),
          h("a", {
            key: "link",
            className: "dse-key-link",
            href: platform.keyUrl,
            target: "_blank",
            rel: "noreferrer noopener"
          }, t("getKey") + " ↗")
        ]),
        h("div", { key: "quota", className: "dse-key-quota-row" },
          h("span", { className: "dse-key-quota" }, t("freeQuota") + "：" + platform.quota)),
        h("div", { key: "body", className: "dse-key-body" }, [
          h("input", {
            key: "input",
            className: "dse-input",
            type: "password",
            autoComplete: "new-password",
            placeholder: secret.configured ? t("keyConfigured") : t("keyMissing"),
            value: secret.text,
            disabled: props.disabled || secret.writable === false,
            onChange: function (event) { props.onEdit(event.target.value); }
          }),
          h("button", {
            key: "save",
            type: "button",
            className: "dse-btn dse-key-save",
            disabled: props.disabled || secret.writable === false || secret.saving === true || secret.text.trim().length === 0,
            onClick: function () { props.onSave(); }
          }, saveLabel)
        ])
      ]);
    }

    /** 设置页主体。 */
    function makeSettingsSection(ctx, config, historyRequest, deleteHistoryRequest, exchangeRequest, residualRequest, healthStore, toast) {
      // 只创建一次组件类型：每次渲染都新建会让对话框状态在重渲染时被重置。
      var ExchangeDialog = makeExchangeDialog(ctx, config, exchangeRequest, toast);
      var ResidualDialog = makeResidualDialog(ctx, config, residualRequest, toast);
      var HistoryDialog = makeHistoryDialog(ctx, config, historyRequest, toast, {
        route: "move-history",
        feature: "enableMove",
        titleKey: "historyTitle",
        hintKey: "historyHint",
        emptyKey: "historyEmpty",
        timeKey: "movedAt",
        routeOf: function (item) {
          return (item.fromTitle || item.from || "?") + " \u2192 " + (item.toTitle || item.to || "?");
        }
      });
      var DeleteHistoryDialog = makeHistoryDialog(ctx, config, deleteHistoryRequest, toast, {
        route: "delete-history",
        feature: "enableDelete",
        titleKey: "deleteHistoryTitle",
        hintKey: "deleteHistoryHint",
        emptyKey: "deleteHistoryEmpty",
        failedKey: "deleteHistoryFailed",
        timeKey: "deletedAt",
        routeOf: function (item) {
          return item.fromTitle || item.from || "?";
        },
        // 同一次对话的多次删除合成一条：按时间排序后，名字相邻的再归成一段；
        // 每段内名称/工作区跨行垂直居中，段与段之间用一条细线区分。
        renderRow: function (item, helpers) {
          var entries = Array.isArray(item.entries) ? item.entries : [];
          var rowCount = Math.max(entries.length, 1);
          var titleBlocks = Array.isArray(item.titleBlocks) && item.titleBlocks.length > 0
            ? item.titleBlocks
            : [{ value: item.title, start: 0, count: rowCount }];
          var workspaceBlocks = Array.isArray(item.workspaceBlocks) && item.workspaceBlocks.length > 0
            ? item.workspaceBlocks
            : [{ value: item.fromTitle || item.from || "", start: 0, count: rowCount }];
          var layout = [];
          // 合并单元格自己画上下边线：块的第一行不画上边、最后一行不画下边，
          // 相当于隐藏表格最外侧的边。相邻块之间暂时各画各的，不做去重。
          var blockClass = function (block) {
            var first = block.start === 0;
            var last = block.start + block.count >= rowCount;
            return "dse-history-cell is-block" + (first ? " is-first" : "") + (last ? " is-last" : "");
          };
          titleBlocks.forEach(function (block, index) {
            layout.push(h("span", {
              key: "title-" + index,
              className: blockClass(block) + " is-name",
              style: { gridColumn: 1, gridRow: (block.start + 1) + " / span " + block.count },
              title: block.value
            }, h("span", { key: "text", className: "dse-history-name-text" }, block.value)));
          });
          workspaceBlocks.forEach(function (block, index) {
            layout.push(h("span", {
              key: "ws-" + index,
              className: blockClass(block) + " is-route",
              style: { gridColumn: 2, gridRow: (block.start + 1) + " / span " + block.count },
              title: block.value
            }, h("span", { key: "text", className: "dse-history-route-text" }, block.value)));
          });
          entries.forEach(function (entry, index) {
            layout.push(h("span", {
              key: "time-" + index,
              className: "dse-history-cell is-time",
              style: { gridColumn: 3, gridRow: String(index + 1) }
            }, helpers.minuteText(entry.deletedAt)));
            layout.push(h("span", {
              key: "action-" + index,
              className: "dse-history-cell is-action",
              style: { gridColumn: 4, gridRow: String(index + 1) }
            }, h("button", {
              type: "button",
              className: "dse-icon-btn",
              title: helpers.t("restore"),
              "aria-label": helpers.t("restore"),
              disabled: helpers.busy !== null || entry.restorable !== true,
              onClick: function () { helpers.restore(entry); }
            }, h(RestoreIcon, { size: 16 }))));
          });
          return h("div", { key: item.identity, className: "dse-history-row is-group" }, layout);
        }
      });
      return function EnhanceSettingsSection(props) {
        var t = props.t;
        var fileInputRef = React.useRef(null);
        var state = useStore(config.store);
        var health = useStore(healthStore);
        var searchState = React.useState(null);
        var searchUsable = searchState[0];
        var setSearchUsable = searchState[1];
        var deepseekState = React.useState(false);
        var deepseekAvailable = deepseekState[0];
        var setDeepseekAvailable = deepseekState[1];
        var shell = state.shell;
        var disabled = !shell.writable;
        /** 替换功能整体关闭：区块保留占位，只置灰禁用。 */
        var searchOff = state.enableSearch !== true;
        /** 开关打开但一个第三方 API 都没配：不算生效，开关视觉上保持关闭。 */
        var searchEffective = state.enableSearch === true && searchUsable !== false;
        /** 宿主升级后探测为不可用的功能：对应开关禁用，标题标红。 */
        var broken = health !== null && health.results ? health.results : null;
        var deleteBroken = broken !== null && broken.delete === false;
        var moveBroken = broken !== null && broken.move === false;
        var searchBroken = broken !== null && broken.search === false;

        // 离开设置页时收起迁移记录面板，下次进来回到初始状态。
        React.useEffect(function () {
          return function () { historyRequest.close(); };
        }, []);

        // 打开设置页时重取一次自检结果：启动阶段的探测可能早于宿主服务就绪。
        React.useEffect(function () {
          hostCall("health", { version: dshVersion() }).then(function (result) {
            if (result && result.results) {
              healthStore.set({ version: result.version, results: result.results });
            }
          }).catch(function () {});
        }, []);

        var refreshSearchState = function () {
          hostCall("search-state", {}).then(function (result) {
            if (result && result.ok === true) {
              setSearchUsable(result.anyApi === true);
              setDeepseekAvailable(result.deepseekSearchApi === true);
            }
          }).catch(function () {});
        };

        React.useEffect(function () {
          refreshSearchState();
        }, []);

        // 配置字段（开关、搜索/抓取链）改动即保存；密钥由各平台自己的按钮保存。
        var edit = function (field, value) {
          var text = typeof value === "string" ? value : String(value);
          if (typeof config.commit === "function") {
            config.commit(field, text);
            return;
          }
          // 表单动作由宿主经槽位 props 注入；拿不到时保持页面可读而不是抛错。
          if (typeof props.edit !== "function") return;
          props.edit(field, text);
          if (typeof props.save === "function") props.save();
        };

        /** DeepSeek 官方选项只在宿主配置了 DeepSeek Search API 时出现在选项层。 */
        var optionsFor = function (fn) {
          var list = platformsFor(fn);
          if (deepseekAvailable) return list;
          return list.filter(function (platform) { return platform.id !== "deepseek"; });
        };

        /** 隐藏 DeepSeek 时，已保存的 deepseek 槽位按空位显示；用户再次编辑时自然移除。 */
        var cleanRows = function (rows) {
          if (deepseekAvailable) return rows;
          return rows.map(function (id) { return id === "deepseek" ? "" : id; });
        };

        var setRow = function (field, index, value) {
          var rows = cleanRows(chainRows(state[field]));
          rows[index] = value;
          edit(field, rows.join(","));
        };

        /**
         * 链相关的派生数据只在链本身变化时重算。
         * 设置页每次按键都会重渲染，这里省掉每帧重建数组与 Set 的开销。
         */
        var chainSignature = state.searchChain + "|" + state.fetchChain;
        var derived = React.useMemo(function () {
          return {
            search: cleanRows(chainRows(state.searchChain)),
            fetch: cleanRows(chainRows(state.fetchChain))
          };
        }, [chainSignature, deepseekAvailable]);

        var searchRows = derived.search;
        var fetchRows = derived.fetch;
        var keyPlatforms = KEY_PLATFORMS;
        var searchOptions = optionsFor("search");
        var fetchOptions = optionsFor("fetch");

        return h("div", { className: "dse-page" }, [
          h("div", { key: "exchange", className: "dse-panel is-flush" }, [
            h("div", { key: "head", className: "dse-panel-head" }, [
              h("span", { key: "title", className: "dse-panel-title" }, t("exchangeTitle")),
              h("span", { key: "actions", className: "dse-panel-actions" }, [
                h("button", {
                  key: "export",
                  type: "button",
                  className: "dse-btn",
                  onClick: function () { exchangeRequest.openExport(); }
                }, t("exportSession")),
                h("button", {
                  key: "import",
                  type: "button",
                  className: "dse-btn",
                  onClick: function () { fileInputRef.current.click(); }
                }, t("importSession")),
                h("input", {
                  key: "file",
                  ref: fileInputRef,
                  type: "file",
                  accept: ".zip,application/zip",
                  style: { display: "none" },
                  onChange: function (event) {
                    var file = event.target.files && event.target.files[0];
                    event.target.value = "";
                    if (file !== undefined) exchangeRequest.openImport(file);
                  }
                })
              ])
            ]),
            h("p", { key: "hint", className: "dse-toggle-hint" }, t("exchangeHint"))
          ]),
          h(ExchangeDialog, { key: "exchange-dialog", t: t }),
          h(ToggleRow, {
            key: "delete",
            t: t,
            label: t("enableDelete"),
            hint: t("enableDeleteHint"),
            checked: state.enableDelete,
            disabled: disabled,
            broken: deleteBroken,
            onChange: function (next) { edit("enableDelete", next ? "true" : "false"); }
          }),
          h("div", { key: "delete-history", className: "dse-inline-action" + (deleteBroken ? " is-muted" : "") }, [
            h("button", {
              key: "open",
              type: "button",
              className: "dse-btn",
              disabled: state.enableDelete !== true || deleteBroken,
              onClick: function () { deleteHistoryRequest.open(); }
            }, t("deleteHistory")),
            h("span", { key: "hint", className: "dse-inline-hint" }, t("deleteHistoryHint"))
          ]),
          h(DeleteHistoryDialog, { key: "delete-history-dialog", t: t }),
          h(ToggleRow, {
            key: "move",
            t: t,
            label: t("enableMove"),
            hint: t("enableMoveHint"),
            checked: state.enableMove,
            disabled: disabled,
            broken: moveBroken,
            onChange: function (next) { edit("enableMove", next ? "true" : "false"); }
          }),
          h("div", { key: "history", className: "dse-inline-action" + (moveBroken ? " is-muted" : "") }, [
            h("button", {
              key: "open",
              type: "button",
              className: "dse-btn",
              disabled: state.enableMove !== true || moveBroken,
              onClick: function () { historyRequest.open(); }
            }, t("moveHistory")),
            h("span", { key: "hint", className: "dse-inline-hint" }, t("moveHistoryHint"))
          ]),
          h(HistoryDialog, { key: "history-dialog", t: t }),
          h("div", { key: "residual", className: "dse-panel is-tight" }, [
            h("div", { key: "head", className: "dse-panel-head" }, [
              h("span", { key: "title", className: "dse-panel-title" }, t("residualTitle"))
            ]),
            h("p", { key: "hint", className: "dse-toggle-hint" }, t("residualHint")),
            h("div", { key: "actions", className: "dse-inline-action" }, [
              h("button", {
                key: "open",
                type: "button",
                className: "dse-btn",
                onClick: function () { residualRequest.open(); }
              }, t("residualList"))
            ])
          ]),
          h(ResidualDialog, { key: "residual-dialog", t: t }),
          h(ToggleRow, {
            key: "search",
            t: t,
            label: t("enableSearch"),
            hint: t("enableSearchHint"),
            checked: searchEffective,
            disabled: disabled,
            broken: searchBroken,
            onChange: function (next) {
              if (!next) {
                edit("enableSearch", "false");
                edit("enableFetch", "false");
                return;
              }
              hostCall("search-state", {}).then(function (result) {
                if (!result || result.anyApi !== true) return;
                edit("enableSearch", "true");
                edit("enableFetch", "true");
                setTimeout(refreshSearchState, 0);
              }).catch(function () {});
            }
          }),
          h("p", { key: "search-note", className: "dse-search-note" }, t("searchNote")),

          // 关闭替换功能时区块不消失：保持原有高度（避免页面跳动 / 滚动条闪烁），
          // 只把整块置灰并禁用内部控件。
          h("div", { key: "chain-config", className: "dse-panel is-sub" + (searchOff || searchBroken ? " is-muted" : "") }, [
            h("div", { key: "columns", className: "dse-chain-columns" }, [
              h("div", { key: "search-col", className: "dse-chain-col" }, [
                h("span", { key: "title", className: "dse-chain-title" }, t("searchSection")),
                h("div", { key: "rows", className: "dse-chain" },
                  searchRows.map(function (value, index) {
                    return h(ChainRow, {
                      key: "search-" + index,
                      t: t,
                      fn: "search",
                      index: index,
                      value: value,
                      options: searchOptions,
                      disabled: disabled || searchOff || searchBroken,
                      onChange: function (next) { setRow("searchChain", index, next); }
                    });
                  })
                )
              ]),
              h("div", { key: "fetch-col", className: "dse-chain-col" }, [
                h("span", { key: "title", className: "dse-chain-title" }, t("fetchSection")),
                h("div", { key: "rows", className: "dse-chain" },
                  fetchRows.map(function (value, index) {
                    return h(ChainRow, {
                      key: "fetch-" + index,
                      t: t,
                      fn: "fetch",
                      index: index,
                      value: value,
                      options: fetchOptions,
                      disabled: disabled || searchOff || searchBroken,
                      onChange: function (next) { setRow("fetchChain", index, next); }
                    });
                  })
                )
              ])
            ])
          ]),

          keyPlatforms.length > 0
            ? h("div", { key: "keys", className: "dse-panel is-sub" + (searchOff || searchBroken ? " is-muted" : "") }, [
                h("div", { key: "head", className: "dse-panel-head" }, [
                  h("span", { key: "title", className: "dse-panel-title" }, t("keySection"))
                ]),
                keyPlatforms.map(function (platform) {
                  return h(KeyRow, {
                    key: platform.id,
                    t: t,
                    platform: platform,
                    secret: state.secrets[platform.id] || { text: "", configured: false, writable: true, saving: false },
                    disabled: disabled || searchOff || searchBroken,
                    onEdit: function (text) { config.setKeyDraft(platform.id, text); },
                    onSave: function () {
                      config.saveKey(platform.id).then(function (ok) {
                        if (ok) {
                          refreshSearchState();
                          return;
                        }
                        toast.show("err", t("keySaveFailed"));
                      }).catch(function () { toast.show("err", t("keySaveFailed")); });
                    }
                  });
                })
              ])
            : null,

          shell.failed || shell.invalid
            ? h("div", { key: "footer", className: "dse-footer" }, [
                shell.failed ? h("span", { key: "failed", className: "dse-error" }, t("saveFailed")) : null,
                shell.invalid ? h("span", { key: "invalid", className: "dse-error" }, t("saveFailed")) : null
              ])
            : null
        ]);
      };
    }
    //#endregion

    //#region 样式
    var CSS = [
      ".dse-scrim{position:fixed;inset:0;z-index:140;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.62);}",
      ".dse-dialog{width:min(460px,92vw);max-height:82vh;overflow:auto;padding:18px 18px 14px;border-radius:12px;background:var(--dsw-alias-bg-overlay,#1b1f27);border:0.5px solid var(--dsw-alias-border-l2,#3a4150);color:var(--dsw-alias-label-primary,#eceff4);box-shadow:0 18px 50px rgba(0,0,0,.5);display:flex;flex-direction:column;gap:10px;}",
      ".dse-dialog.is-picker{height:min(460px,80vh);display:flex;flex-direction:column;overflow:hidden;}",
      ".dse-dialog.is-picker .dse-dialog-footer{margin-top:auto;}",
      ".dse-dialog.is-picker .dse-list{flex:1;min-height:0;max-height:none;overflow:auto;}",
      ".dse-dialog-title{font-size:15px;font-weight:600;}",
      ".dse-dialog-body{margin:0;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-secondary,#9aa3b2);}",
      ".dse-dialog-error{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary,#e5534b);}",
      ".dse-dialog-note{margin:0;padding-left:8px;border-left:2px solid var(--dsw-alias-state-warning-primary,#d9a14a);font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary,#9aa3b2);}",
      ".dse-drop-target{outline:1px dashed var(--dsw-alias-state-success-primary,#3fb68b);outline-offset:-2px;border-radius:6px;}",
      ".dse-dialog-footer{display:flex;justify-content:flex-end;gap:8px;margin-top:4px;}",
      ".dse-btn{height:32px;padding:0 12px;border-radius:8px;border:0.5px solid var(--dsw-alias-border-l2,#3a4150);background:transparent;color:var(--dsw-alias-label-primary,#eceff4);font-size:13px;font-weight:500;line-height:1;cursor:pointer;transition:background .12s ease,color .12s ease,border-color .12s ease;}",
      ".dse-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));}",
      ".dse-btn:active:not(:disabled){opacity:.85;}",
      ".dse-btn:disabled{opacity:.5;cursor:default;}",
      ".dse-btn-primary{border-color:var(--dsw-alias-state-success-primary,#3fb68b);color:var(--dsw-alias-state-success-primary,#3fb68b);}",
      ".dse-btn-danger{border-color:var(--dsw-alias-state-error-primary,#e5534b);color:var(--dsw-alias-state-error-primary,#e5534b);}",
      ".dse-list{display:flex;flex-direction:column;gap:6px;max-height:280px;overflow:auto;}",
      ".dse-inline-action{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:0 0 8px;}",
      ".dse-panel.is-tight{padding-bottom:0;}",
      ".dse-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:none;background:transparent;border-radius:6px;color:var(--dsw-alias-label-tertiary,#6f7787);font-size:16px;line-height:1;cursor:pointer;transition:color .12s ease;}",
      ".dse-icon-btn:hover{color:var(--dsw-alias-label-primary,#eceff4);}",
      ".dse-icon-btn.is-danger:hover{color:var(--dsw-alias-state-error-primary,#e5534b);}",
      ".dse-icon-btn:disabled{opacity:.4;cursor:default;}",
      ".dse-row-actions{display:inline-flex;align-items:center;gap:10px;padding-right:6px;}",
      ".dse-residual-row{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr) minmax(0,1.2fr) auto;align-items:center;gap:18px;padding:8px 12px;border:0.5px solid #d9dee7;border-radius:8px;background:#f7f9fc;font-size:13px;}",
      ".dse-residual-workspace{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#5b6474;font-size:12px;}",
      ".dse-residual-id{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#5b6474;font-size:12px;font-variant-numeric:tabular-nums;}",
      ".dse-inline-hint{flex:1;min-width:180px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#6f7787);}",
      ".dse-history-row{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1.35fr) 110px 32px;align-items:center;gap:10px;padding:7px 10px;border:0.5px solid #d9dee7;background:#f7f9fc;border-radius:8px;font-size:13px;}",
      ".dse-history-name{display:flex;align-items:center;height:100%;min-width:0;overflow:visible;color:#1b1f27;font-weight:700;}",
      ".dse-history-name-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      ".dse-history-route{display:flex;align-items:center;height:100%;min-width:0;overflow:visible;color:#5b6474;font-size:12px;}",
      ".dse-history-route-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      ".dse-history-time{color:#7b8494;font-size:11px;white-space:nowrap;text-align:right;font-variant-numeric:tabular-nums;}",
      // 删除记录：整条一个卡片，内部按名字分段，段间一条细线；段内名称/工作区跨行居中。
      ".dse-history-row.is-group{display:grid;grid-template-columns:minmax(0,40%) 120px minmax(110px,1fr) 44px;grid-auto-rows:32px;align-items:stretch;row-gap:0;column-gap:12px;padding:6px 12px;border:0.5px solid #d9dee7;border-radius:8px;background:#f7f9fc;}",
      ".dse-history-cell{display:flex;align-items:center;min-width:0;padding:0 8px;border:none;}",
      ".dse-history-cell.is-block{border-bottom:1px solid #1b1f27;}",
      ".dse-history-cell.is-block.is-first{border-top:none;border-bottom:1px solid #1b1f27;}",
      ".dse-history-cell.is-block.is-last{border-bottom:none;}",
      ".dse-history-cell.is-name{font-weight:700;color:#1b1f27;}",
      ".dse-history-cell.is-route{color:#5b6474;font-size:12px;}",
      ".dse-history-cell.is-time{justify-content:flex-end;color:#7b8494;font-size:11px;white-space:nowrap;font-variant-numeric:tabular-nums;}",
      ".dse-history-cell.is-action{justify-content:center;padding:0;}",
      // 分段线不顶到卡片边框：用伪元素左右各缩进，而不是整宽的 border。
      ".dse-history-hint{margin:0;font-size:12px;line-height:1.55;color:#5b6474;}",
      ".dse-history-error{margin:0;}",
      // 迁移记录浮层：portal 到 body，无遮罩、不吃指针事件；只有卡片可交互。
      ".dse-float-layer{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.62);}",
      // 固定大小的浅色卡片：记录多时只让列表区域滚动，窗口本身不缩也不跳。
      // 用固定的浅灰底 + 深色字，不跟随宿主暗色主题，避免整块发黑。
      ".dse-float-card{pointer-events:auto;width:min(560px,92vw);height:min(520px,84vh);max-height:none;background:#eef1f5;border-color:#c3cad6;color:#1b1f27;display:flex;flex-direction:column;overflow:hidden;}",
      ".dse-dialog-body-area{flex:1;min-height:0;overflow:auto;}",
      ".dse-float-card .dse-dialog-title{color:#1b1f27;}",
      ".dse-float-card .dse-history-hint{color:#5b6474;}",
      ".dse-float-card .dse-history-name{color:#1b1f27;}",
      ".dse-float-card .dse-history-route{color:#5b6474;}",
      ".dse-float-card .dse-history-time{color:#7b8494;}",
      ".dse-float-card .dse-btn{border-color:#c3cad6;color:#1b1f27;}",
      ".dse-float-card .dse-btn:hover:not(:disabled){background:rgba(0,0,0,.06);}",
      ".dse-float-card .dse-dialog-close{color:#5b6474;}",
      ".dse-float-card .dse-dialog-close:hover:not(:disabled){background:rgba(0,0,0,.07);color:#1b1f27;}",
      ".dse-dialog-head{display:flex;align-items:center;justify-content:space-between;gap:12px;}",
      ".dse-dialog-close{flex:none;width:26px;height:26px;display:grid;place-items:center;padding:0;border-radius:6px;border:none;background:transparent;color:var(--dsw-alias-label-secondary,#9aa3b2);font-size:18px;line-height:1;cursor:pointer;}",
      ".dse-dialog-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));color:var(--dsw-alias-label-primary,#eceff4);}",
      ".dse-dialog-close:disabled{opacity:.4;cursor:default;}",
      ".dse-dialog-body-area{flex:1;min-height:0;display:flex;flex-direction:column;gap:6px;overflow:hidden;}",
      ".dse-history-list{flex:1;min-height:0;max-height:none;overflow:auto;padding-right:2px;gap:6px;}",
      ".dse-list-item{display:flex;justify-content:space-between;gap:10px;align-items:center;padding:8px 10px;border-radius:8px;border:0.5px solid var(--dsw-alias-border-l2,#3a4150);background:transparent;color:inherit;font-size:13px;cursor:pointer;text-align:left;}",
      ".dse-list-item.is-active{border-color:var(--dsw-alias-state-success-primary,#3fb68b);}",
      ".dse-list-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      ".dse-list-meta{font-size:12px;color:var(--dsw-alias-label-tertiary,#6f7787);flex:none;}",
      ".dse-toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:150;padding:8px 14px;border-radius:9px;background:var(--dsw-alias-bg-overlay,#1b1f27);border:0.5px solid var(--dsw-alias-border-l2,#3a4150);color:var(--dsw-alias-label-primary,#eceff4);font-size:13px;box-shadow:0 10px 30px rgba(0,0,0,.5);max-width:80vw;}",
      ".dse-toast-ok{border-color:var(--dsw-alias-state-success-primary,#3fb68b);color:var(--dsw-alias-state-success-primary,#3fb68b);}",
      ".dse-toast-err{border-color:var(--dsw-alias-state-error-primary,#e5534b);color:var(--dsw-alias-state-error-primary,#e5534b);}",
      ".dse-page,.dse-dialog,.dse-float-card,.dse-toast,.dse-scrim,.dse-float-layer{user-select:none;-webkit-user-select:none;}",
      ".dse-page input,.dse-page textarea,.dse-dialog input,.dse-dialog textarea,.dse-float-card input,.dse-float-card textarea{user-select:text;-webkit-user-select:text;}",
      // 第一行不画分隔线：它是页面的开头，再上方没有需要隔开的内容。
      ".dse-page>.dse-toggle:first-child{border-top:none;}",
      ".dse-toggle{display:flex;align-items:center;gap:12px;padding:14px 0;border-top:0.5px solid var(--dsw-alias-border-l2,#3a4150);}",
      ".dse-toggle-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px;}",
      ".dse-toggle-label{font-size:15px;font-weight:700;color:var(--dsw-alias-label-primary,#eceff4);}",
      ".dse-toggle-hint{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#6f7787);}",
      // 自检失败：整行禁用，只有标题标红，其余区域一起变灰。
      ".dse-toggle.is-broken .dse-toggle-label{color:#d9534f;}",
      ".dse-toggle.is-broken .dse-toggle-hint{color:var(--dsw-alias-label-quaternary,#5b6270);}",
      ".dse-toggle.is-broken .dse-toggle-switch{opacity:.4;pointer-events:none;}",
      ".dse-panel{display:flex;flex-direction:column;gap:8px;padding:14px 0;border:none;border-top:0.5px solid var(--dsw-alias-border-l2,#3a4150);border-radius:0;}",
      ".dse-panel.is-muted{opacity:.45;}",
      ".dse-panel.is-flush{border-top:none;}",
      ".dse-panel.is-sub{border-top:none !important;gap:8px;padding:8px 0 12px;}",
      ".dse-panel.is-sub .dse-panel-head+.dse-history-row,.dse-panel.is-sub .dse-panel-head+.dse-key{border-top:none;}",
      ".dse-panel.is-sub .dse-panel-title{font-size:13px;font-weight:700;color:var(--dsw-alias-label-primary,#eceff4);padding-left:0;}",
      ".dse-panel.is-muted .dse-panel-title{color:var(--dsw-alias-label-tertiary,#6f7787);}",
      ".dse-panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;}",
      ".dse-panel>p{margin:0;}",
      ".dse-panel-actions{display:flex;align-items:center;gap:8px;}",
      ".dse-panel-title{font-size:15px;font-weight:700;}",
      ".dse-search-note{margin:0;padding:0 0 4px;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-tertiary,#6f7787);}",
      ".dse-chain-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:start;gap:18px;}",
      ".dse-chain-col{display:flex;flex-direction:column;gap:7px;min-width:0;}",
      ".dse-chain-title{font-size:13px;font-weight:700;line-height:1.5;color:var(--dsw-alias-label-primary,#eceff4);}",
      ".dse-chain{display:flex;flex-direction:column;align-items:stretch;gap:8px;}",
      ".dse-chain-row{display:flex;align-items:center;gap:5px;min-width:0;}",
      ".dse-chain-row>:not(.dse-chain-badge){flex:1 1 0;min-width:0;}",
      ".dse-chain-badge{flex:none;min-width:36px;font-size:12px;white-space:nowrap;color:var(--dsw-alias-label-secondary,#9aa3b2);}",
      ".dse-chain-badge.is-primary{color:var(--dsw-alias-state-success-primary,#3fb68b);}",
      ".dse-select{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 8px;border-radius:8px;border:0.5px solid var(--dsw-alias-border-l2,#3a4150);background:transparent;color:var(--dsw-alias-label-primary,#eceff4);font-size:12px;cursor:pointer;width:100%;box-sizing:border-box;}",
      ".dse-select.is-empty{color:var(--dsw-alias-label-tertiary,#6f7787);}",
      ".dse-select-label{flex:1;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      ".dse-select-caret{font-size:10px;opacity:.7;}",
      ".dse-key{display:flex;flex-direction:column;gap:6px;padding:10px 0;}",
      ".dse-key:first-of-type{border-top:none;}",
      ".dse-key-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}",
      ".dse-key-label{font-size:13px;font-weight:700;}",
      ".dse-key-quota-row{display:flex;min-width:0;}",
      ".dse-key-quota{font-size:12px;color:var(--dsw-alias-label-tertiary,#6f7787);}",
      ".dse-key-link{margin-left:auto;font-size:12px;color:var(--dsw-alias-state-info-primary,#4b9cf5);text-decoration:none;}",
      ".dse-key-body{display:flex;align-items:center;gap:8px;}",
      ".dse-key-save{flex:none;height:30px;padding:0 14px;}",
      ".dse-input{flex:1;height:30px;padding:0 10px;border-radius:8px;border:0.5px solid var(--dsw-alias-border-l2,#3a4150);background:transparent;color:var(--dsw-alias-label-primary,#eceff4);font-size:13px;}",
      ".dse-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding-top:6px;}",
      // 原生 select 降级时去掉系统箭头外框，保持与自绘按钮同一套外观。
      ".dse-select-native{appearance:none;-webkit-appearance:none;}",
      // 面板被挤窄时左右两列改为上下排列，避免选择框被压到不可读。
      "@media (max-width:560px){.dse-chain-columns{grid-template-columns:minmax(0,1fr);}}",
      ".dse-error{margin-right:auto;font-size:12px;color:var(--dsw-alias-state-error-primary,#e5534b);}"
    ].join("");
    //#endregion

    //#region 装配
    /**
     * 这些是宿主注入的服务名，声明后 cordis 才会补齐 ctx 上的属性；
     * 配置表单的可写状态也依赖它们（缺 remote 时表单会退化成只读）。
     * 具体使用处仍逐个判空，接口变化时降级而不是崩溃。
     */
    var inject = ["slots", "locale", "configForms", "remote", "remote.credentials", "contextMenus"];

    /** 挂载全部界面。 */
    function apply(ctx) {
      var t = ctx.locale.bind(L10N);
      ctx.effect(function () {
        return ctx.locale.register(L10N, { zh: zh, en: en });
      }, "augmented-dsh: dictionaries");

      ctx.effect(function () {
        var style = document.createElement("style");
        style.setAttribute("data-augmented-dsh", "styles");
        style.textContent = CSS;
        document.head.append(style);
        return function () { style.remove(); };
      }, "augmented-dsh: styles");

      /**
       * 槽位与注入点由宿主提供；某一个不存在或签名变了，只丢那一块界面，
       * 其余功能照常挂载。
       */
      var safeMount = function (label, fn) {
        try {
          fn();
        } catch (error) {
          warn("挂载失败：" + label, error);
        }
      };

      var config = createConfigView(ctx);
      /**
       * 配置命名空间在插件 apply 早期可能还没被 Host 服务，这时拿到的 scope 是只读的，
       * 设置页所有开关都会变成 disabled。第一次渲染设置页时再建一次，拿到可写 scope。
       */
      var configReady = config.shell().writable === true;
      var ensureConfig = function () {
        if (configReady) return;
        var next = createConfigView(ctx);
        if (next.shell().writable !== true) {
          next.dispose();
          return;
        }
        var previousDispose = config.dispose;
        Object.assign(config, next);
        config.dispose = function () {
          try {
            next.dispose();
          } finally {
            try {
              previousDispose();
            } catch {
              // 旧视图释放失败不影响新视图。
            }
          }
        };
        configReady = true;
      };
      ctx.effect(function () { return function () { config.dispose(); }; }, "augmented-dsh: config view");

      var toastStore = createStore(null);
      var toastTimer = null;
      var toast = {
        show: function (kind, text) {
          if (toastTimer !== null) {
            clearTimeout(toastTimer);
            toastTimer = null;
          }
          toastStore.set({ kind: kind, text: text });
          toastTimer = setTimeout(function () {
            toastTimer = null;
            toastStore.set(null);
          }, 2600);
        }
      };

      var deleteRequest = createDeleteRequest();
      var moveRequest = createMoveRequest();
      var moveSessionRequest = createMoveSessionRequest();
      var historyRequest = createHistoryRequest();
      var deleteHistoryRequest = createHistoryRequest();
      var exchangeRequest = createExchangeRequest();
      var residualRequest = createResidualRequest();
      /** 宿主侧功能自检结果：{version, results:{delete,move,search}}。 */
      var healthStore = createStore(null);
      safeMount("health probe", function () {
        hostCall("health", { version: dshVersion() }).then(function (result) {
          if (result && result.results) {
            healthStore.set({ version: result.version, results: result.results });
          }
        }).catch(function () {
          // 探测失败保持 null：设置页按「未知」渲染，不置灰。
        });
      });

      // 会话菜单项：优先用 contextMenus（能排在「归档会话」下方）；
      // 宿主没有该服务时回退到旧的 session.menu.item 插槽。
      var usesContextMenus = false;
      safeMount("session menu actions", function () {
        usesContextMenus = installSessionMenuActions(ctx, config, moveSessionRequest, deleteRequest, t);
      });
      if (!usesContextMenus) {
        // 会话菜单里的迁移行。
        safeMount("session move menu", function () {
          ctx.slots.inject("sidebar.workspaces.session.menu.item", function () {
            return ctx.slots.register({
              name: "sidebar.workspaces.session.menu.item",
              id: "augmented-dsh.move-session",
              order: 610,
              locale: L10N,
              inject: function () { return { t: t }; }
            }, makeMoveSessionMenuItem(ctx, config, moveSessionRequest));
          });
        });

        // 会话菜单里的删除行。
        safeMount("session menu", function () {
          ctx.slots.inject("sidebar.workspaces.session.menu.item", function () {
            return ctx.slots.register({
              name: "sidebar.workspaces.session.menu.item",
              id: "augmented-dsh.delete-session",
              order: 620,
              locale: L10N,
              inject: function () { return { t: t }; }
            }, makeDeleteMenuItem(ctx, config, deleteRequest));
          });
        });
      }

      // 删除确认与迁移对话框。
      safeMount("delete overlay", function () {
        ctx.slots.inject("shell.overlay", function () {
          return ctx.slots.register({
            name: "shell.overlay",
            id: "augmented-dsh.delete-session",
            locale: L10N,
            inject: function () { return { t: t }; }
          }, makeDeleteOverlay(ctx, config, deleteRequest, toast));
        });
      });
      safeMount("move overlay", function () {
        ctx.slots.inject("shell.overlay", function () {
          return ctx.slots.register({
            name: "shell.overlay",
            id: "augmented-dsh.move-workspace",
            locale: L10N,
            inject: function () { return { t: t }; }
          }, makeMoveOverlay(ctx, config, moveRequest, toast));
        });
      });
      safeMount("move session overlay", function () {
        ctx.slots.inject("shell.overlay", function () {
          return ctx.slots.register({
            name: "shell.overlay",
            id: "augmented-dsh.move-session",
            locale: L10N,
            inject: function () { return { t: t }; }
          }, makeMoveSessionOverlay(ctx, config, moveSessionRequest, toast));
        });
      });
      safeMount("toast overlay", function () {
        ctx.slots.inject("shell.overlay", function () {
          return ctx.slots.register({
            name: "shell.overlay",
            id: "augmented-dsh.toast",
            order: 200
          }, function EnhanceToast() {
            var current = useStore(toastStore);
            if (current === null) return null;
            return h("div", { className: "dse-toast dse-toast-" + current.kind, role: "status" }, current.text);
          });
        });
      });

      // 工作区菜单里的「迁移工作区」+ 会话拖拽迁移。
      safeMount("workspace menu action", function () {
        installWorkspaceMenuAction(ctx, config, moveRequest, t);
      });
      ctx.effect(function () {
        return installSessionDrag(ctx, config, toast, t);
      }, "augmented-dsh: session drag");

      // 设置页：注册到插件页的 bundle 设置区，仅在 Host 服务本插件命名空间期间出现。
      safeMount("settings page", function () {
        var configForms = ctx.configForms || (ctx.get ? ctx.get("configForms") : undefined);
        if (!configForms || typeof configForms.whileServed !== "function") {
          warn("宿主没有提供 configForms.whileServed，设置页不可用");
          return;
        }
        ctx.effect(function () {
          return configForms.whileServed([NS], function () {
            // 命名空间已经被 Host 服务：这时拿到的 scope 才可写。
            ensureConfig();
            return ctx.slots.inject("plugins.bundle.config", function () {
              return ctx.slots.register({
                name: "plugins.bundle.config",
                key: NS,
                locale: L10N,
                inject: function () {
                  return Object.assign({ t: t }, config.actions);
                }
              }, makeSettingsSection(ctx, config, historyRequest, deleteHistoryRequest, exchangeRequest, residualRequest, healthStore, toast));
            });
          });
        }, "augmented-dsh: settings page");
      });

      ctx.effect(function () {
        var remote = ctx.get("remote");
        if (!remote || typeof remote.$on !== "function") return function () {};
        return remote.$on("credentials/reference-updated", function (ref) {
          config.refreshCredential(ref);
        });
      }, "augmented-dsh: credential invalidations");
    }
    //#endregion

    exports.NS = NS;
    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }
});
