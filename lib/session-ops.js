/**
 * Augmented DSH — 宿主侧的会话操作：移动到其它工作区、永久删除。
 *
 * HTTP 契约（浏览器半边用 fetch 调用，见 lib/client.js）：
 *   POST /augmented-dsh/move-session     { sessionId, targetWorkspaceId }
 *   POST /augmented-dsh/move-workspace   { sourceWorkspaceId, targetWorkspaceId }
 *   POST /augmented-dsh/delete-session   { sessionId }
 *   POST /augmented-dsh/move-history     {}
 *   POST /augmented-dsh/restore-session  { backupId }
 *   POST /augmented-dsh/list-workspaces  {}
 *   POST /augmented-dsh/import-session?workspaceId=...  <- 官方会话日志 ZIP
 *
 * 移动的实现要点：工作区成员资格由会话 header.cwd 的 canonical 路径决定，
 * 而 header 不可改写，所以「移动」= 在目标工作区路径下重建一份携带完整历史的
 * 新会话（同一个 createdAt / agentPreset），再归档并摘除原会话。
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { inflateRawSync } from "node:zlib";
import { basename, dirname, join, resolve } from "node:path";
import { hasAnyThirdPartyApi, hasDeepSeekSearchApi } from "./chain.js";
import { createHealth } from "./health.js";

/** 一次删除记下的墓碑身份，用来挡住 stale list() 把已删会话重新编入索引。 */
const GUARDS = new WeakMap();
/** 当前 DSH 0.3 的会话日志格式版本；导入只接受这一代。 */
const SUPPORTED_SESSION_FORMAT_VERSION = 4;

/**
 * 迁移记录与备份的落盘位置。
 * 与老版 workspace-mover 共用同一个目录和 history.json，历史记录可以直接续读。
 */
function dshHome() {
  const configured = process.env.DSH_HOME;
  if (typeof configured === "string" && configured.trim().length > 0) return resolve(configured.trim());
  return join(homedir(), ".dsh");
}

/** 迁移记录与备份所在的目录。 */
function moverDir() {
  return join(dshHome(), "workspace-mover");
}

function backupDir() {
  return join(moverDir(), "backups");
}

function historyFile() {
  return join(moverDir(), "history.json");
}

/** 备份文件名的白名单：恢复路由的入参直接来自浏览器，不能拼路径。 */
const BACKUP_ID = /^[0-9a-f-]{36}$/u;

/** 迁移/删除记录保留时间：超过 14 天的记录连同备份一起清掉。 */
const HISTORY_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/** 导入 ZIP 上限（压缩包字节数；内部解压总量另有上限）。 */
const IMPORT_LIMIT_BYTES = 512 * 1024 * 1024;

/** history.json 的读改写串行化：批量迁移会连续写多条记录。 */
let historyTail = Promise.resolve();

function withHistoryLock(operation) {
  const result = historyTail.then(operation, operation);
  historyTail = result.then(() => {}, () => {});
  return result;
}

function messageOf(error) {
  return (error && error.message) || String(error);
}

function fail(error) {
  return { ok: false, error: error instanceof Error ? error.message : String(error) };
}

/** 取一个服务，缺失时给出可读错误。 */
function requireServices(ctx, keys) {
  const missing = [];
  const services = {};
  for (const key of keys) {
    const value = ctx.get(key);
    if (value === undefined) missing.push(key);
    services[key] = value;
  }
  if (missing.length > 0) {
    return { error: `宿主服务不可用：${missing.join("、")}` };
  }
  return { services };
}

/**
 * 读取一个会话的 header。
 * 顺序按代价从低到高：实时实例 → 按 id 直读 → 全量列表（最后兜底，
 * 因为 list() 会把整个会话目录扫一遍）。
 */
async function readHeader(ctx, sessionId) {
  const live = ctx.get("sessions")?.get?.(sessionId);
  if (live?.header !== undefined) return live.header;
  const sessionQuery = ctx.get("sessionQuery");
  if (sessionQuery !== undefined && typeof sessionQuery.readSession === "function") {
    try {
      const snapshot = await sessionQuery.readSession(sessionId);
      if (snapshot?.session !== undefined) return snapshot.session;
    } catch {
      // 直读不到时退回全量列表。
    }
  }
  const persistence = ctx.get("sessionPersistence");
  if (persistence !== undefined && typeof persistence.list === "function") {
    try {
      const listed = await persistence.list();
      const hit = listed.find((item) => item.header?.id === sessionId);
      if (hit !== undefined) return hit.header;
    } catch {
      // 列表也读不到就只能返回 undefined。
    }
  }
  return undefined;
}

/** 判断某个会话此刻是否有 agent 在跑。 */
function agentStatus(ctx, sessionId) {
  try {
    return ctx.get("agents")?.get?.(sessionId)?.status;
  } catch {
    return undefined;
  }
}

/**
 * 把会话从所有工作区的成员列表里摘掉。
 * 迁移与删除都需要这一步，此前两处各写了一遍。
 */
async function detachFromWorkspaces(registry, sessionId) {
  let workspaces;
  try {
    workspaces = registry.list();
  } catch {
    // 注册表暂时读不出来：交给调用方的后续步骤，不在这里抛。
    return;
  }
  for (const workspace of workspaces) {
    if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) continue;
    try {
      await workspace.detachSession(sessionId);
    } catch {
      // 单个工作区摘除失败不影响后续步骤。
    }
  }
}

/** 迁移后新会话的 id：与宿主 createMinted 一致，避免和磁盘上已有的 `session-<n>` 撞号。 */
function mintedSessionId() {
  return `session-${randomUUID()}`;
}

/**
 * 在目标工作区里重建迁移后的会话。
 *
 * 0.3 的通道：`sessionData.create(header, { seed })` 创建并校验完整数据，
 * `sessions.prepare(data, { mode: "create" })` 只做同步构造、**不进入**运行时 store，
 * 然后 `data.flush()` 落盘、关闭写句柄。不能 announce/enter：迁移后的会话由用户
 * 首次打开时再 resume，提前进入 live store 会让 resume 以 "already exists" 失败。
 */
async function rebuildSession(ctx, services, target, snapshot, newId) {
  const sourceHeader = snapshot.session;
  const events = Array.isArray(snapshot.events) ? snapshot.events : [];
  const seeded = sourceHeader.isSeeded === true;
  const inherited = seeded ? (snapshot.inheritedEventCount ?? 0) : 0;
  const persistence = ctx.get("sessionPersistence");
  const sessionData = ctx.get("sessionData");
  if (persistence === undefined) {
    throw new Error("当前宿主没有会话持久化后端，无法重建会话");
  }
  if (sessionData === undefined || typeof sessionData.create !== "function") {
    throw new Error("当前宿主没有 sessionData 服务，无法重建会话");
  }

  // 迁移会改掉会话的有效工作目录；只改 header.cwd 不够：日志里若有
  // workspace-root/change，投影会继续用旧目录。追加一条到目标路径。
  const seed = withMigratedWorkingDirectory(sourceHeader, events, target.path);
  const meta = {
    cwd: target.path,
    createdAt: sourceHeader.createdAt,
    isSeeded: seeded,
    ...(sourceHeader.parentSession === undefined ? {} : { parentSession: sourceHeader.parentSession }),
    ...(sourceHeader.agentPreset === undefined ? {} : { agentPreset: sourceHeader.agentPreset }),
    ...(sourceHeader.origin === undefined ? {} : { origin: sourceHeader.origin }),
    ...(sourceHeader.delegationDepth === undefined ? {} : { delegationDepth: sourceHeader.delegationDepth }),
  };
  const data = await sessionData.create(newId, meta, {
    seed,
    ...(seeded ? { inheritedEventCount: inherited } : {}),
  });
  let session;
  try {
    session = services.sessions.prepare(data, { mode: "create" });
    await data.flush();
    await data.close();
  } catch (error) {
    try {
      await data.close();
    } catch {
      // 关闭失败不掩盖真正的写入错误。
    }
    await discardRebuilt(ctx, persistence, data.header ?? { ...sourceHeader, id: newId, cwd: target.path });
    throw error;
  }
  // 新 id 的投影缓存不会由 session/created 自动产生（会话没有 announce），
  // 这里主动写一次，侧栏标题/预览才能立刻出现。放在 close 之后，保持日志领先。
  await warmProjectionCache(ctx, session);
  return {
    header: session.header,
    inheritedEventCount: data.inheritedEventCount ?? inherited,
    // prepare 可能补一条 session/end-seed，落盘日志以 Session 为准。
    events: typeof session.snapshotEvents === "function" ? session.snapshotEvents() : seed,
  };
}

/** 迁移时把有效工作目录修正到目标工作区：只在需要时追加一条 workspace-root/change。 */
function withMigratedWorkingDirectory(sourceHeader, events, targetPath) {
  let effective = sourceHeader.cwd;
  let hostSelected = false;
  let hasRootChange = false;
  for (const event of events) {
    if (event?.type !== "workspace-root/change") continue;
    hasRootChange = true;
    if (typeof event.data?.cwd === "string") effective = event.data.cwd;
    hostSelected = event.data?.host !== undefined;
  }
  if (!hasRootChange) return events;
  if (effective === targetPath && !hostSelected) return events;
  return [
    ...events,
    {
      type: "workspace-root/change",
      seq: events.length,
      time: Date.now(),
      data: { cwd: targetPath },
    },
  ];
}

/**
 * 把重建出来的会话预热进投影缓存。
 *
 * 持久化会话在列表里的标题/预览来自 `sessionProjectionCache` 的行；新 id 没有行，
 * 列表就只能显示「未命名」，等用户点开（触发冷读）才补上。0.3 的 cache.write()
 * 会从 Session 的只读视图读取已注册状态并写一行；构造中的 Session 不在 live store
 * 里也允许写。缓存服务缺失或失败都只是降级，不影响迁移结果。
 */
async function warmProjectionCache(ctx, session) {
  try {
    const cache = ctx.get("sessionProjectionCache");
    if (cache === undefined || typeof cache.write !== "function") return;
    await cache.write(session);
  } catch {
    // 预热失败不影响迁移；用户首次打开会话时会重新冷读。
  }
}

/** 清掉重建失败留下的半成品：会话目录与 spill。 */
async function discardRebuilt(ctx, persistence, header) {
  try {
    const snapshot = await persistence.stat?.(header.id);
    if (typeof snapshot?.location?.path === "string") {
      await removeTranscript(snapshot.location.path);
    }
  } catch {
    // 半成品清理失败不改变主结论。
  }
  await cleanSpill(ctx, header.id);
}

//#region 迁移备份与记录

/** 路径最后一段，用于记录里没有工作区标题时的兜底展示。 */
function basenameOf(path) {
  if (typeof path !== "string" || path.length === 0) return "";
  try {
    return basename(path);
  } catch {
    return path;
  }
}

/** 读 history.json；文件不存在或损坏都当空表，迁移本身不因记录坏掉而失败。 */
async function readHistoryFile() {
  try {
    const parsed = JSON.parse(await readFile(historyFile(), "utf8"));
    return Array.isArray(parsed) ? parsed.filter((item) => item !== null && typeof item === "object") : [];
  } catch {
    return [];
  }
}

/** 先写临时文件再改名，避免中途失败留下半截 JSON。 */
async function writeHistoryFile(records) {
  await mkdir(moverDir(), { recursive: true });
  const target = historyFile();
  const temp = `${target}.tmp-${process.pid}`;
  await writeFile(temp, `${JSON.stringify(records, null, 2)}\n`, "utf8");
  await rename(temp, target);
}

/**
 * 把一次迁移的完整会话写进备份目录，返回 backupId。
 * 备份必须在删除原会话之前完成：迁移链路任何一步出错，它都是唯一的还原来源。
 */
async function writeBackup(snapshot, meta) {
  const backupId = randomUUID();
  await mkdir(backupDir(), { recursive: true });
  const payload = {
    version: 1,
    backupId,
    createdAt: new Date().toISOString(),
    ...meta,
    header: snapshot.session,
    inheritedEventCount: snapshot.inheritedEventCount ?? 0,
    events: Array.isArray(snapshot.events) ? snapshot.events : [],
  };
  await writeFile(join(backupDir(), `${backupId}.json`), JSON.stringify(payload), "utf8");
  return backupId;
}

/** 读一份备份；id 必须过白名单，永远不拿浏览器给的字符串直接拼路径。 */
async function readBackup(backupId) {
  if (typeof backupId !== "string" || !BACKUP_ID.test(backupId)) throw new Error("备份 id 不合法");
  const parsed = JSON.parse(await readFile(join(backupDir(), `${backupId}.json`), "utf8"));
  if (parsed === null || typeof parsed !== "object" || typeof parsed.header !== "object" || !Array.isArray(parsed.events)) {
    throw new Error("备份文件内容不完整");
  }
  return parsed;
}

/** 追加一条迁移记录，最新的排在最前。 */
function appendHistory(record) {
  return withHistoryLock(async () => {
    const records = await readHistoryFile();
    await writeHistoryFile([record, ...records.filter((item) => item?.id !== record.id)]);
  });
}

/** 给一条记录打上恢复时间（备份本身保留，允许再次恢复）。 */
function markHistoryRestored(backupId, sessionId) {
  return withHistoryLock(async () => {
    const records = await readHistoryFile();
    let touched = false;
    const next = records.map((item) => {
      if (item?.id !== backupId) return item;
      touched = true;
      return { ...item, restoredAt: new Date().toISOString(), restoredSessionId: sessionId };
    });
    if (touched) await writeHistoryFile(next);
  });
}

/** 从会话日志里折叠最新标题（与宿主 session-title 的 fold 规则一致）。 */
function titleFromEvents(events) {
  if (!Array.isArray(events)) return undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== "session/title") continue;
    const title = event.data?.title;
    if (typeof title === "string" && title.trim().length > 0) return title.trim();
  }
  return undefined;
}

/**
 * 会话标题读取，优先级：日志里的 session/title 事件 → 宿主的 readTitle → id。
 * 日志 fold 不额外读盘，且与备份内容一致，避免标题落成 sessionId。
 */
async function readSessionTitle(services, sessionId, snapshot) {
  const fromEvents = titleFromEvents(snapshot?.events);
  if (fromEvents !== undefined) return fromEvents;
  try {
    const title = await services.sessionQuery.readTitle?.(sessionId);
    if (typeof title === "string" && title.trim().length > 0) return title.trim();
    if (typeof title?.title === "string" && title.title.trim().length > 0) return title.title.trim();
  } catch {
    // 标题读不到就继续往下兜。
  }
  return sessionId;
}

/** 看起来像会话 id 的标题说明当时没折叠到真实标题。 */
function looksLikeSessionId(value) {
  return typeof value === "string" && /^session-[0-9a-z-]+$/iu.test(value);
}

/**
 * 同一次对话的血缘键。
 *
 * 恢复/迁移会换 session id，但 `rebuildSession` 显式保留 header.createdAt，
 * 并把原事件整段 seed 回去，所以 createdAt + 首事件 time 在一串「删-恢复-再删」
 * 里是不变的。标题、session id 都不参与判定。
 * @param snapshot - { session, events } 形式的会话快照。
 * @returns 稳定的身份串；拿不到 createdAt 时返回 undefined（该条不参与合并）。
 */
export function identityOf(snapshot) {
  const header = snapshot?.session ?? {};
  if (header.createdAt === undefined || header.createdAt === null) return undefined;
  const stamp = String(header.createdAt);
  if (stamp.length === 0) return undefined;
  const first = Array.isArray(snapshot.events) && snapshot.events.length > 0 ? snapshot.events[0] : undefined;
  const firstTime = first !== undefined && typeof first.time === "number" ? String(first.time) : "";
  const tail = firstTime.length > 0 ? firstTime : (typeof header.cwd === "string" ? header.cwd : "");
  return `${stamp}:${tail}`;
}

/** 恢复时优先回到迁移前的源工作区，其次按路径、最后回到目标工作区。 */
function pickRestoreWorkspace(registry, backup) {
  let list;
  try {
    list = registry.list();
  } catch {
    return undefined;
  }
  const byId = (id) => (typeof id === "string" ? list.find((workspace) => workspace.id === id) : undefined);
  const byPath = (path) => (typeof path === "string" && path.length > 0 ? list.find((workspace) => workspace.path === path) : undefined);
  return byId(backup.sourceWorkspaceId) ?? byPath(backup.sourcePath) ?? byId(backup.targetWorkspaceId) ?? byPath(backup.targetPath);
}

/**
 * 清掉超过保留期的迁移记录与对应备份，顺带清掉没有记录的孤儿备份。
 * 每次插件加载（DSH 启动）跑一次；失败只记日志，不影响其它功能。
 * @param now - 当前毫秒时间戳，测试可注入。
 * @returns 被删除的记录数与备份数。
 */
export async function pruneMoveHistory(now = Date.now()) {
  return withHistoryLock(async () => {
    const records = await readHistoryFile();
    const kept = [];
    const dropped = [];
    for (const record of records) {
      // 迁移记录用 movedAt，删除记录用 deletedAt：两种都按各自的时间过期。
      const stamp = typeof record.movedAt === "string"
        ? record.movedAt
        : (typeof record.deletedAt === "string" ? record.deletedAt : undefined);
      const at = typeof stamp === "string" ? Date.parse(stamp) : Number.NaN;
      if (Number.isFinite(at) && now - at > HISTORY_RETENTION_MS) dropped.push(record);
      else kept.push(record);
    }

    let removedBackups = 0;
    const known = new Set();
    for (const record of kept) {
      const id = typeof record.backupId === "string" ? record.backupId : record.id;
      if (typeof id === "string" && BACKUP_ID.test(id)) known.add(id);
    }
    for (const record of dropped) {
      const id = typeof record.backupId === "string" ? record.backupId : record.id;
      if (typeof id === "string" && BACKUP_ID.test(id)) {
        try {
          await rm(join(backupDir(), `${id}.json`), { force: true });
          removedBackups += 1;
        } catch {
          // 单个备份删除失败不影响其余清理。
        }
      }
    }

    // 没有记录指向的孤儿备份（记录写失败过）也按文件年龄清掉。
    let entries = [];
    try {
      entries = await readdir(backupDir());
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const id = entry.slice(0, -".json".length);
      if (!BACKUP_ID.test(id) || known.has(id)) continue;
      try {
        const info = await stat(join(backupDir(), entry));
        if (now - info.mtimeMs > HISTORY_RETENTION_MS) {
          await rm(join(backupDir(), entry), { force: true });
          removedBackups += 1;
        }
      } catch {
        // 读不到年龄就保留，宁可多留一天。
      }
    }

    if (dropped.length > 0) await writeHistoryFile(kept);
    return { removedRecords: dropped.length, removedBackups };
  });
}

/** 供客户端展示的迁移记录，最新在前。 */
export async function listMoveHistory(ctx) {
  const registry = ctx.get("workspaceRegistry");
  if (registry === undefined) return fail("宿主服务不可用：workspaceRegistry");
  const records = await readHistoryFile();
  let workspaceList;
  try {
    workspaceList = registry.list();
  } catch (error) {
    return fail(`读取工作区失败：${messageOf(error)}`);
  }
  const workspaces = new Map(workspaceList.map((workspace) => [workspace.id, workspace]));
  const items = [];
  for (const record of records.slice(0, 100)) {
    if (record === null || typeof record !== "object") continue;
    // 删除记录单独展示，别混进迁移列表。
    if (record.kind === "delete") continue;
    if (typeof record.id !== "string" || record.id.length === 0) continue;
    const source = typeof record.sourceWorkspaceId === "string" ? workspaces.get(record.sourceWorkspaceId) : undefined;
    const target = typeof record.targetWorkspaceId === "string" ? workspaces.get(record.targetWorkspaceId) : undefined;
    const backupId = typeof record.backupId === "string" ? record.backupId : undefined;
    items.push({
      id: record.id,
      backupId: backupId ?? null,
      sessionId: typeof record.sessionId === "string" ? record.sessionId : null,
      title: typeof record.title === "string" && record.title.length > 0
        ? record.title
        : (typeof record.sessionId === "string" ? record.sessionId : record.id),
      fromTitle: source?.title ?? record.sourceTitle ?? basenameOf(record.from),
      toTitle: target?.title ?? record.targetTitle ?? basenameOf(record.to),
      from: typeof record.from === "string" ? record.from : (source?.path ?? ""),
      to: typeof record.to === "string" ? record.to : (target?.path ?? ""),
      movedAt: typeof record.movedAt === "string" ? record.movedAt : null,
      restoredAt: typeof record.restoredAt === "string" ? record.restoredAt : null,
      // 老版记录没有备份文件，只能展示、不能恢复。
      restorable: backupId !== undefined && BACKUP_ID.test(backupId),
      // 内部字段：历史记录当时没折叠到标题时，用迁移后的新会话补名。
      newSessionId: typeof record.newSessionId === "string" ? record.newSessionId : null,
    });
  }

  // 早期写法把标题存成了 sessionId；这里按迁移后的会话一次性补回真实标题。
  const needTitle = items.filter((item) => looksLikeSessionId(item.title) && item.newSessionId !== null);
  if (needTitle.length > 0) {
    try {
      const query = ctx.get("sessionQuery");
      const ids = [...new Set(needTitle.map((item) => item.newSessionId))];
      const snapshots = await query?.readTitleSnapshots?.(ids);
      if (Array.isArray(snapshots)) {
        const titles = new Map();
        snapshots.forEach((result, index) => {
          const title = result?.status === "fulfilled" ? result.value?.title : undefined;
          if (typeof title === "string" && title.trim().length > 0) titles.set(ids[index], title.trim());
        });
        for (const item of needTitle) {
          const title = titles.get(item.newSessionId);
          if (title !== undefined) item.title = title;
        }
      }
    } catch {
      // 补名失败就保留原样，不影响记录展示。
    }
  }
  for (const item of items) delete item.newSessionId;
  return { ok: true, items };
}

/**
 * 供客户端展示的删除记录。
 *
 * 同一次对话（identity 相同）的多次删除合并成一个条目，`entries` 里按删除时间
 * 倒序排列；界面据此把一个条目撑高、逐行显示时间与恢复按钮。
 */
/**
 * 把一个条目内的记录按某个字段合并成连续块（名称列、工作区列各自独立合并）。
 * @returns [{ value, start, count }]
 */
function blocksOf(entries, pick) {
  const blocks = [];
  for (let index = 0; index < entries.length; index += 1) {
    const value = pick(entries[index]);
    const last = blocks[blocks.length - 1];
    if (last !== undefined && last.value === value) last.count += 1;
    else blocks.push({ value, start: index, count: 1 });
  }
  return blocks;
}

export async function listDeleteHistory(ctx) {
  const registry = ctx.get("workspaceRegistry");
  if (registry === undefined) return fail("宿主服务不可用：workspaceRegistry");
  const records = await readHistoryFile();
  let workspaceList;
  try {
    workspaceList = registry.list();
  } catch (error) {
    return fail(`读取工作区失败：${messageOf(error)}`);
  }
  const workspaces = new Map(workspaceList.map((workspace) => [workspace.id, workspace]));
  const groups = new Map();
  // 旧记录没写 identity：从备份里的 header + 首事件补算，顺带回填到 history.json。
  const backfilled = new Map();
  // 回填要读备份文件，限制次数，避免记录很多时打开对话框卡住。
  let backfillBudget = 20;
  for (const record of records.slice(0, 200)) {
    if (record === null || typeof record !== "object") continue;
    if (record.kind !== "delete") continue;
    if (typeof record.id !== "string" || record.id.length === 0) continue;
    const backupId = typeof record.backupId === "string" ? record.backupId : undefined;
    if (backupId === undefined || !BACKUP_ID.test(backupId)) continue;
    const source = typeof record.sourceWorkspaceId === "string" ? workspaces.get(record.sourceWorkspaceId) : undefined;
    const entryTitle = typeof record.title === "string" && record.title.length > 0
      ? record.title
      : (record.sessionId ?? record.id);
    const entryWorkspaceTitle = source?.title ?? record.sourceTitle ?? basenameOf(record.from);
    const entry = {
      id: record.id,
      backupId,
      sessionId: typeof record.sessionId === "string" ? record.sessionId : null,
      // 每条记录保留删除当时自己的名字与工作区：改名、换工作区都不会被合并条目覆盖。
      title: entryTitle,
      workspaceTitle: entryWorkspaceTitle,
      deletedAt: typeof record.deletedAt === "string" ? record.deletedAt : null,
      restoredAt: typeof record.restoredAt === "string" ? record.restoredAt : null,
      restorable: true,
    };
    let identity = typeof record.identity === "string" && record.identity.length > 0 ? record.identity : undefined;
    if (identity === undefined && backfillBudget > 0) {
      backfillBudget -= 1;
      try {
        const backup = await readBackup(backupId);
        const derived = identityOf({ session: backup.header, events: backup.events });
        if (derived !== undefined) {
          identity = derived;
          backfilled.set(record.id, derived);
        }
      } catch {
        // 备份已经过期或读不出来：这条保持独立，不参与合并。
      }
    }
    const key = identity !== undefined ? identity : `backup:${backupId}`;
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, {
        identity: key,
        title: typeof record.title === "string" && record.title.length > 0 ? record.title : (record.sessionId ?? record.id),
        fromTitle: source?.title ?? record.sourceTitle ?? basenameOf(record.from),
        from: typeof record.from === "string" ? record.from : (source?.path ?? ""),
        entries: [entry],
      });
    } else {
      group.entries.push(entry);
    }
  }
  if (backfilled.size > 0) {
    void withHistoryLock(async () => {
      const fresh = await readHistoryFile();
      let touched = false;
      const next = fresh.map((item) => {
        if (item === null || typeof item !== "object") return item;
        const derived = backfilled.get(item.id);
        if (derived === undefined || item.identity === derived) return item;
        touched = true;
        return { ...item, identity: derived };
      });
      if (touched) await writeHistoryFile(next);
    }).catch(() => {
      // 回填失败只影响下一次显示，不影响本次列表。
    });
  }
  const items = [...groups.values()].map((group) => {
    const rawEntries = group.entries
      .slice()
      .sort((a, b) => String(b.deletedAt ?? "").localeCompare(String(a.deletedAt ?? "")));
    // 旧记录可能缺标题或工作区：空值回退到该血缘最近一次的值，
    // 否则「名称」列会把本该合并的相邻记录拆成两块。
    const fallbackTitle = rawEntries[0]?.title || group.title || "";
    const fallbackWorkspace = rawEntries[0]?.workspaceTitle || group.fromTitle || "";
    const entries = rawEntries.map((entry) => ({
      ...entry,
      title: entry.title || fallbackTitle,
      workspaceTitle: entry.workspaceTitle || fallbackWorkspace,
    }));
    // 按时间排好后再按名字做「相邻」二次分组：中间改过几次名就有几段，
    // 名字改回去又会另起一段；不相邻的同名条目不合并。
    const segments = [];
    for (const entry of entries) {
      const last = segments[segments.length - 1];
      if (last !== undefined && last.title === entry.title && last.workspaceTitle === entry.workspaceTitle) {
        last.entries.push(entry);
      } else {
        segments.push({
          title: entry.title,
          workspaceTitle: entry.workspaceTitle,
          entries: [entry],
        });
      }
    }
    return {
      ...group,
      title: entries[0]?.title ?? group.title,
      entries,
      segments,
      // 名称列、工作区列各自独立分组：相邻同名合并、相邻同工作区合并，互不影响。
      titleBlocks: blocksOf(entries, (entry) => entry.title ?? ""),
      workspaceBlocks: blocksOf(entries, (entry) => entry.workspaceTitle ?? ""),
      id: entries[0]?.id ?? group.identity,
      deletedAt: entries[0]?.deletedAt ?? null,
    };
  });
  return { ok: true, items };
}

/**
 * 用备份把一条已迁移的会话恢复到迁移前的工作区。
 * @param ctx - 宿主上下文。
 * @param backupId - 迁移时写下的备份 id。
 */
export async function restoreSession(ctx, backupId, targetWorkspaceId) {
  const { services, error } = requireServices(ctx, ["sessions", "sessionQuery", "workspaceRegistry"]);
  if (error !== undefined) return fail(error);
  if (ctx.get("sessionPersistence") === undefined) return fail("当前宿主没有会话持久化后端，无法恢复");

  let backup;
  try {
    backup = await readBackup(backupId);
  } catch (readError) {
    return fail(`读取备份失败：${messageOf(readError)}`);
  }

  let target;
  if (typeof targetWorkspaceId === "string" && targetWorkspaceId.length > 0) {
    let list;
    try {
      list = services.workspaceRegistry.list();
    } catch (listError) {
      return fail(`读取工作区失败：${messageOf(listError)}`);
    }
    target = list.find((workspace) => workspace.id === targetWorkspaceId);
    if (target === undefined) return fail("目标工作区不存在");
  } else {
    target = pickRestoreWorkspace(services.workspaceRegistry, backup);
  }
  if (target === undefined) {
    // 原工作区（连同目录）已不存在：不擅自按旧路径重建，交给客户端让用户选目标工作区。
    return {
      ok: false,
      error: "原工作区已不存在，请选择恢复到哪个工作区",
      reason: "workspace-missing",
    };
  }

  const newId = mintedSessionId();
  try {
    await rebuildSession(ctx, services, target, {
      session: backup.header,
      inheritedEventCount: backup.inheritedEventCount ?? 0,
      events: backup.events,
    }, newId);
  } catch (rebuildError) {
    return fail(`恢复会话失败：${messageOf(rebuildError)}`);
  }

  try {
    await target.attachSession(newId);
  } catch (attachError) {
    await rollbackCreated(ctx, newId);
    return fail(`目标工作区接管失败：${messageOf(attachError)}`);
  }

  try {
    await markHistoryRestored(backupId, newId);
  } catch {
    // 记录写不上不影响恢复结果。
  }
  return {
    ok: true,
    sessionId: newId,
    workspaceId: target.id,
    workspaceTitle: target.title,
    title: typeof backup.title === "string" && backup.title.length > 0 ? backup.title : newId,
  };
}

//#endregion

/**
 * 迁移所需的宿主服务与目标工作区，一次解析、多次复用。
 * 批量迁移时避免对每个会话重复 ctx.get()。
 */
function resolveMove(ctx, targetWorkspaceId, sourceWorkspaceId) {
  if (typeof targetWorkspaceId !== "string" || targetWorkspaceId.length === 0) {
    return { error: "targetWorkspaceId 必须是非空字符串" };
  }
  const { services, error } = requireServices(ctx, ["sessions", "sessionQuery", "workspaceRegistry"]);
  if (error !== undefined) return { error };
  const target = services.workspaceRegistry.get(targetWorkspaceId);
  if (target === undefined) return { error: "目标工作区不存在" };

  let source;
  if (sourceWorkspaceId !== undefined) {
    source = services.workspaceRegistry.get(sourceWorkspaceId);
    if (source === undefined) return { error: "源工作区不存在" };
    if (source.id === target.id) return { error: "源工作区与目标工作区相同" };
  }
  return { services, target, source };
}

/** 新建的会话没被目标工作区接管时把它清掉，避免留下空会话。 */
async function rollbackCreated(ctx, sessionId) {
  if (typeof sessionId !== "string") return;
  try {
    await deleteSession(ctx, sessionId, { skipBackup: true });
  } catch {
    // 回滚失败不改变主结论。
  }
}

/**
 * 迁移一个会话：在目标工作区路径下用完整历史重建一份，然后**删除**原会话。
 *
 * 两个关键决定：
 *   1. 重建必须真的落到目标目录（见 {@link rebuildSession}），且不进入运行时
 *      store；只写内存不写盘会让会话「看着在、点不开、重启就没」。
 *   2. 原会话删除而不是归档。归档会把它留在归档列表里，看起来像多出一份。
 */
async function moveOne(ctx, services, target, sessionId) {
  if (agentStatus(ctx, sessionId) === "running") {
    return fail("该会话正在运行，请等它结束或先中断后再移动");
  }

  let snapshot;
  try {
    snapshot = await services.sessionQuery.readSession(sessionId);
  } catch (readError) {
    return fail(`读取会话失败：${messageOf(readError)}`);
  }
  const header = snapshot.session;
  if (header.cwd === target.path) return fail("该会话已经属于这个工作区");
  if (header.origin === "subagent") return fail("子代理会话不支持移动");

  // 记录源工作区与标题，供「迁移记录」展示与恢复使用。
  const workspaces = services.workspaceRegistry.list();
  const source = workspaces.find((workspace) => workspace.path === header.cwd)
    ?? workspaces.find((workspace) => workspace.sessionIds.includes(sessionId));
  const title = await readSessionTitle(services, sessionId, snapshot);
  const route = {
    sessionId,
    title,
    sourceWorkspaceId: source?.id ?? null,
    sourceTitle: source?.title ?? basenameOf(header.cwd),
    sourcePath: source?.path ?? (typeof header.cwd === "string" ? header.cwd : ""),
    targetWorkspaceId: target.id,
    targetTitle: target.title,
    targetPath: target.path,
  };

  // 备份必须先于删除原会话：迁移链路任何一步出错，它就是唯一的还原来源。
  let backupId;
  try {
    backupId = await writeBackup(snapshot, route);
  } catch (backupError) {
    return fail(`备份原会话失败，已取消迁移：${messageOf(backupError)}`);
  }

  // 显式 mint：store 的 `session-<n>` 计数器重启后归零，会和磁盘上已有的同号会话撞车。
  const newId = mintedSessionId();

  try {
    await rebuildSession(ctx, services, target, snapshot, newId);
  } catch (createError) {
    return fail(`创建目标会话失败：${messageOf(createError)}`);
  }

  try {
    await target.attachSession(newId);
  } catch (attachError) {
    await rollbackCreated(ctx, newId);
    return fail(`目标工作区接管失败：${messageOf(attachError)}`);
  }

  const record = {
    id: backupId,
    backupId,
    sessionId,
    newSessionId: newId,
    title,
    sourceWorkspaceId: route.sourceWorkspaceId,
    sourceTitle: route.sourceTitle,
    targetWorkspaceId: target.id,
    targetTitle: target.title,
    from: route.sourcePath,
    to: route.targetPath,
    movedAt: new Date().toISOString(),
  };

  // 先从源工作区记账里摘掉，随后的删除再兜一次。
  await detachFromWorkspaces(services.workspaceRegistry, sessionId);

  const removal = await deleteSession(ctx, sessionId, { skipBackup: true });
  const historyWarning = await appendHistory(record).then(
    () => undefined,
    (historyError) => `迁移记录写入失败：${messageOf(historyError)}`,
  );

  if (removal.ok !== true) {
    const warnings = [`新会话已建好，但原会话未能删除：${removal.error}`];
    if (historyWarning !== undefined) warnings.push(historyWarning);
    return {
      ok: true,
      newSessionId: newId,
      backupId,
      targetWorkspaceId: target.id,
      targetTitle: target.title,
      warning: warnings.join("；"),
    };
  }

  return {
    ok: true,
    newSessionId: newId,
    backupId,
    removedSessionId: sessionId,
    targetWorkspaceId: target.id,
    targetTitle: target.title,
    ...(historyWarning === undefined ? {} : { warning: historyWarning }),
  };
}

/**
 * 把一个会话迁移到另一个工作区（拖动单条会话走这里）。
 * @param ctx - 宿主上下文。
 * @param sessionId - 源会话。
 * @param targetWorkspaceId - 目标工作区。
 */
export async function moveSession(ctx, sessionId, targetWorkspaceId) {
  if (typeof sessionId !== "string" || sessionId.length === 0) return fail("sessionId 必须是非空字符串");
  const resolved = resolveMove(ctx, targetWorkspaceId);
  if (resolved.error !== undefined) return fail(resolved.error);
  return moveOne(ctx, resolved.services, resolved.target, sessionId);
}

/**
 * 把一个工作区的全部会话迁移到另一个工作区（工作区菜单的「迁移工作区」）。
 * @param ctx - 宿主上下文。
 * @param sourceWorkspaceId - 源工作区。
 * @param targetWorkspaceId - 目标工作区。
 */
export async function moveWorkspace(ctx, sourceWorkspaceId, targetWorkspaceId) {
  if (typeof sourceWorkspaceId !== "string" || sourceWorkspaceId.length === 0) {
    return fail("sourceWorkspaceId 必须是非空字符串");
  }
  const resolved = resolveMove(ctx, targetWorkspaceId, sourceWorkspaceId);
  if (resolved.error !== undefined) return fail(resolved.error);
  const { services, target, source } = resolved;

  // 先快照成员列表：迁移过程中源工作区的 sessionIds 会因删除而缩短。
  const ids = [...source.sessionIds];
  if (ids.length === 0) return fail("该工作区没有可迁移的会话");

  const moved = [];
  const failed = [];
  for (const sessionId of ids) {
    const result = await moveOne(ctx, services, target, sessionId);
    if (result.ok === true) moved.push(sessionId);
    else failed.push({ sessionId, error: result.error });
  }
  return {
    ok: moved.length > 0,
    movedCount: moved.length,
    failedCount: failed.length,
    failed: failed.slice(0, 20),
    targetWorkspaceId: target.id,
    targetTitle: target.title,
    ...(moved.length === 0 ? { error: failed[0]?.error ?? "没有会话被迁移" } : {}),
  };
}

/** 官方 JSONL 后端的工件命名。 */
const SESSION_ARTIFACT = /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?/u;

/**
 * 删除会话的转录工件。只有当会话目录里只剩该会话自己的工件时才连同目录一起删，
 * 否则只删定位到的那个文件，绝不误伤同目录下的其它内容。
 */
async function removeTranscript(locationPath) {
  const name = basename(locationPath);
  if (!SESSION_ARTIFACT.test(name)) {
    throw new Error(`refusing to delete unexpected session artifact "${locationPath}"`);
  }
  const directory = dirname(locationPath);
  let entries = [];
  try {
    entries = await readdir(directory);
  } catch {
    entries = [];
  }
  const onlyOwnArtifacts = entries.length > 0 && entries.every((entry) => SESSION_ARTIFACT.test(entry));
  const target = onlyOwnArtifacts ? directory : locationPath;
  await rm(target, { recursive: true, force: true });
  return target;
}

/** spill 目录名与 dsh-spill-local 的 sessionDir 保持一致。 */
function spillDirectory(root, sessionId) {
  return join(root, `session-${createHash("sha256").update(sessionId).digest("hex").slice(0, 12)}`);
}

/** 尽力而为的 spill 清理。 */
async function cleanSpill(ctx, sessionId) {
  try {
    const spill = ctx.get("spillStore");
    if (typeof spill?.root !== "string") return;
    await rm(spillDirectory(spill.root, sessionId), { recursive: true, force: true });
  } catch {
    // spill 清理失败不影响删除结论。
  }
}

/**
 * 让工作区注册表忘掉这个会话，并留一个墓碑挡住 stale list() 的重新编入。
 * 首次调用时给注册表实例装一层 indexHeader 守卫，插件卸载时还原。
 */
function forgetSession(registry, sessionId, header) {
  let guard = GUARDS.get(registry);
  if (guard === undefined) {
    const tombstones = new Map();
    const hadOwn = Object.hasOwn(registry, "indexHeader");
    const original = registry.indexHeader;
    if (typeof original === "function") {
      // 0.3 的 indexHeader(header, cwd) 是两参同步方法：这里必须原样转发参数，
      // 也不能包成 async，否则 cwd 丢失会让宿主冷索引抛错并留下未处理的 Promise。
      const guarded = function (candidate, cwd) {
        const identity = tombstones.get(candidate?.id);
        if (identity !== undefined && identity.createdAt === candidate.createdAt && (identity.cwd ?? null) === (candidate.cwd ?? null)) {
          return;
        }
        if (identity !== undefined) tombstones.delete(candidate.id);
        return original.call(this, candidate, cwd);
      };
      registry.indexHeader = guarded;
      guard = {
        tombstones,
        restore() {
          if (registry.indexHeader === guarded) {
            if (hadOwn) registry.indexHeader = original;
            else delete registry.indexHeader;
          }
        },
      };
    } else {
      guard = { tombstones, restore() {} };
    }
    GUARDS.set(registry, guard);
  }
  if (header !== undefined) {
    guard.tombstones.set(sessionId, { createdAt: header.createdAt, cwd: header.cwd ?? null });
  }
  try {
    registry.headers?.delete?.(sessionId);
    registry.sessionPaths?.delete?.(sessionId);
    registry.missingSessionPaths?.delete?.(sessionId);
    registry.invalidSessionPaths?.delete?.(sessionId);
  } catch {
    // 内存索引不可写时跳过。
  }
}

/**
 * 永久删除一个会话及其全部痕迹：转录目录、工作区记账、归档标记、spill。
 * @param ctx - 宿主上下文。
 * @param sessionId - 要删除的会话。
 */
export async function deleteSession(ctx, sessionId, options) {
  if (typeof sessionId !== "string" || sessionId.length === 0) return fail("sessionId 必须是非空字符串");

  const { services, error } = requireServices(ctx, ["sessions", "sessionPersistence", "workspaceRegistry"]);
  if (error !== undefined) return fail(error);
  const { sessions, sessionPersistence: persistence, workspaceRegistry: registry } = services;

  if (agentStatus(ctx, sessionId) === "running") {
    return fail("该会话正在运行，请等它结束后再删除");
  }

  let header;
  try {
    header = await readHeader(ctx, sessionId);
  } catch (readError) {
    return fail(`读取会话失败：${messageOf(readError)}`);
  }
  if (header === undefined) return fail("找不到该会话");

  // 删除前先留一份完整快照：误删时可以从「删除记录」里恢复。
  // 迁移内部会自己备份，用 skipBackup 避免留两份。
  let backupId;
  let backupWarning;
  let backupTitle;
  let backupWorkspaceId;
  let backupWorkspaceTitle;
  let backupIdentity;
  if (options?.skipBackup !== true) {
    try {
      const query = ctx.get("sessionQuery");
      if (query !== undefined && typeof query.readSession === "function") {
        const snapshot = await query.readSession(sessionId);
        const workspaces = registry.list();
        const source = workspaces.find((workspace) => workspace.path === header.cwd)
          ?? workspaces.find((workspace) => workspace.sessionIds.includes(sessionId));
        const title = await readSessionTitle({ ...services, sessionQuery: query }, sessionId, snapshot);
        backupId = await writeBackup(snapshot, {
          sessionId,
          title,
          sourceWorkspaceId: source?.id ?? null,
          sourceTitle: source?.title ?? basenameOf(header.cwd),
          sourcePath: source?.path ?? (typeof header.cwd === "string" ? header.cwd : ""),
        });
        backupTitle = title;
        backupWorkspaceId = source?.id ?? null;
        backupWorkspaceTitle = source?.title ?? null;
        backupIdentity = identityOf(snapshot);
      }
    } catch (backupError) {
      backupWarning = `删除前备份失败，本次无法从删除记录恢复：${messageOf(backupError)}`;
    }
  }

  const live = sessions.get?.(sessionId);
  if (live !== undefined) {
    try {
      await sessions.flush?.(live);
    } catch {
      // 落盘失败也要继续删，删掉的就是磁盘上的那份。
    }
    try {
      const entry = typeof sessions.liveEntryFor === "function" ? sessions.liveEntryFor(live) : undefined;
      if (entry !== undefined && typeof sessions.detachEntered === "function") sessions.detachEntered(entry);
    } catch {
      // 摘除实时实例失败时仍继续，避免留着文件更糟。
    }
    // detachEntered 触发的 session/disposed 会让后端异步 close 写句柄；
    // 打开一次只读句柄可以等它排空，避免 rm 之后缓冲事件又落盘。
    try {
      const handle = await persistence.open?.(sessionId, "read");
      await handle?.close?.();
    } catch {
      // 会话尚未物化或已经没有文件时忽略。
    }
  }

  // 0.3 的持久化 seam 没有 locate()；JSONL/文件类后端通过 stat().location 给出工件路径。
  // 先确认可删再动工作区记账，避免“文件删不掉但会话已经从工作区消失”的半删除状态。
  let stat;
  if (typeof persistence.stat !== "function") {
    return fail("当前存储后端不支持定位会话文件，无法删除");
  }
  try {
    stat = await persistence.stat(sessionId);
  } catch (statError) {
    return fail(`读取会话存储位置失败：${messageOf(statError)}`);
  }
  const locationPath = stat?.location?.path;
  if (stat !== undefined && (typeof locationPath !== "string" || locationPath.length === 0)) {
    return fail("当前存储后端不提供可删除的会话文件位置（如 SQLite），无法删除");
  }
  if (typeof locationPath === "string" && locationPath.length > 0) {
    try {
      await removeTranscript(locationPath);
    } catch (removeError) {
      return fail(`删除会话文件失败：${messageOf(removeError)}`);
    }
  }

  try {
    await ctx.get("sessionProjectionCache")?.delete?.(sessionId);
  } catch {
    // 0.3 投影缓存没有 delete；残留行带旧 id，不会被新会话误用。
  }

  try {
    await registry.unarchiveSession(sessionId);
  } catch {
    // 未归档或归档集合不可写都无妨。
  }

  try {
    await registry.unpinSession?.(sessionId);
  } catch {
    // 未置顶或置顶集合不可写都无妨。
  }

  await detachFromWorkspaces(registry, sessionId);

  await cleanSpill(ctx, sessionId);
  forgetSession(registry, sessionId, header);
  try {
    ctx.emit("api-session/removed", sessionId);
  } catch {
    // 通知失败不影响删除。
  }

  // 删除后复核一次：宿主可能在这段时间里用旧的列表快照把会话重新挂回工作区，
  // 表现为「删掉的会话又出现在未分组里」。这里再摘一遍并等一拍再确认。
  try {
    await settleDetached(registry, sessionId);
  } catch {
    // 复核失败不影响删除结论：文件已经删了，剩下的交给宿主的列表刷新。
  }

  if (backupId !== undefined) {
    try {
      await appendHistory({
        id: backupId,
        kind: "delete",
        backupId,
        sessionId,
        title: backupTitle ?? sessionId,
        sourceWorkspaceId: backupWorkspaceId ?? null,
        sourceTitle: backupWorkspaceTitle ?? basenameOf(header.cwd),
        from: typeof header.cwd === "string" ? header.cwd : "",
        deletedAt: new Date().toISOString(),
        ...(typeof backupIdentity === "string" ? { identity: backupIdentity } : {}),
      });
    } catch (historyError) {
      backupWarning = `删除记录写入失败：${messageOf(historyError)}`;
    }
  }

  return {
    ok: true,
    sessionId,
    cwd: header.cwd,
    createdAt: header.createdAt,
    backupId: backupId ?? null,
    ...(backupWarning === undefined ? {} : { warning: backupWarning }),
  };
}

/** 再摘一次工作区成员并等一拍，避免宿主旧快照把刚删的会话重新编组。 */
async function settleDetached(registry, sessionId) {
  await detachFromWorkspaces(registry, sessionId);
  await new Promise((resolve) => {
    // 给宿主的列表刷新留一个事件循环窗口；再长就只是拖慢删除响应。
    const timer = setTimeout(resolve, 150);
    if (timer !== null && typeof timer.unref === "function") timer.unref();
  });
  await detachFromWorkspaces(registry, sessionId);
}

/** 供客户端展示的工作区列表。 */
export function listWorkspaces(ctx) {
  const registry = ctx.get("workspaceRegistry");
  if (registry === undefined) return fail("宿主服务不可用：workspaceRegistry");
  let workspaces;
  try {
    workspaces = registry.list();
  } catch (error) {
    return fail(`读取工作区失败：${messageOf(error)}`);
  }
  return {
    ok: true,
    items: workspaces.map((workspace) => ({
      workspaceId: workspace.id,
      title: workspace.title,
      path: workspace.path,
      sessionCount: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0,
    })),
  };
}

/** 读一个 JSON 请求体（上限 1 MiB）。 */
async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1024 * 1024) throw new Error("request body too large");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(payload));
}

/** 读二进制请求体（导入包），超过上限直接拒绝。 */
async function readRawBody(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error(`导入包超过 ${Math.round(limit / 1024 / 1024)} MiB`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * 读 ZIP 的中央目录并解出全部条目。
 * 官方导出用 fflate 生成标准 ZIP；这里只依赖 Node 自带的 inflateRaw，
 * 不新增运行时依赖。ZIP64 与加密条目直接拒绝（会话导出不会产生它们）。
 */
function readZipEntries(buffer) {
  const maxUncompressed = 512 * 1024 * 1024;
  let uncompressedTotal = 0;
  const minEocd = Math.max(0, buffer.length - 0xffff - 22);
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= minEocd; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== 0x06054b50) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength === buffer.length) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error("不是有效的 ZIP 文件");
  const count = buffer.readUInt16LE(eocd + 10);
  if (count === 0xffff) throw new Error("暂不支持 ZIP64 会话包");
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();
  let cursor = directoryOffset;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length) throw new Error("ZIP 中央目录越界");
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error("ZIP 中央目录损坏");
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLength + extraLength + commentLength > buffer.length) {
      throw new Error("ZIP 中央目录条目越界");
    }
    const name = buffer.toString("utf8", cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith("/")) continue;
    if ((flags & 0x1) !== 0) throw new Error(`ZIP 条目已加密，无法导入：${name}`);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error("暂不支持 ZIP64 会话包");
    }
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`ZIP 条目损坏：${name}`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    if (dataOffset + compressedSize > buffer.length) throw new Error(`ZIP 条目数据越界：${name}`);
    const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);
    let data;
    if (uncompressedSize > maxUncompressed - uncompressedTotal) throw new Error("导入包解压后过大");
    uncompressedTotal += uncompressedSize;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = inflateRawSync(compressed, { maxOutputLength: uncompressedSize + 1 });
    else throw new Error(`ZIP 条目使用了不支持的压缩方式：${name}`);
    entries.set(name, data);
  }
  return entries;
}

/** 官方导出里的根会话日志名：session[.vN].jsonl。 */
const ZIP_SESSION_LOG = /^session(?:\.v[1-9][0-9]*)?\.jsonl$/u;

/**
 * 把官方导出的 canonical JSONL 还原成 header + 事件。
 * 继承切点由日志里的 session/end-seed { inherited: true } 标记还原。
 */
function parseSessionLogText(text) {
  const lines = text.split(/\r?\n/u).filter((line) => line.length > 0);
  if (lines.length === 0) throw new Error("会话日志为空");
  let rawHeader;
  try {
    rawHeader = JSON.parse(lines[0]);
  } catch {
    throw new Error("会话日志头不是合法 JSON");
  }
  if (rawHeader === null || typeof rawHeader !== "object" || rawHeader.type !== "session") {
    throw new Error("不是 DSH 会话日志");
  }
  if (rawHeader.version !== SUPPORTED_SESSION_FORMAT_VERSION) {
    throw new Error(`会话包格式 v${String(rawHeader.version)} 与当前 DSH v${SUPPORTED_SESSION_FORMAT_VERSION} 不匹配`);
  }
  const events = [];
  for (let index = 1; index < lines.length; index += 1) {
    try {
      events.push(JSON.parse(lines[index]));
    } catch {
      throw new Error(`会话日志第 ${index + 1} 行不是合法 JSON`);
    }
  }
  let inheritedEventCount = 0;
  if (rawHeader.isSeeded === true) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index]?.type === "session/end-seed" && events[index]?.data?.inherited === true) {
        inheritedEventCount = index;
        break;
      }
    }
    if (inheritedEventCount === 0 && events[0]?.type !== "session/end-seed") {
      throw new Error("会话日志缺少继承切点标记");
    }
  }
  return {
    header: {
      version: rawHeader.version,
      id: rawHeader.id,
      createdAt: rawHeader.createdAt,
      ...(rawHeader.cwd === undefined ? {} : { cwd: rawHeader.cwd }),
      ...(rawHeader.parentSession === undefined ? {} : { parentSession: rawHeader.parentSession }),
      isSeeded: rawHeader.isSeeded === true,
      ...(rawHeader.origin === undefined ? {} : { origin: rawHeader.origin }),
      delegationDepth: rawHeader.delegationDepth ?? 0,
      ...(rawHeader.agentPreset === undefined ? {} : { agentPreset: rawHeader.agentPreset }),
    },
    inheritedEventCount,
    events,
  };
}

/** 内容寻址图片附件的磁盘位置：~/.dsh/attachments/v1/objects/<前两位>/<hash>。 */
function attachmentFile(hex) {
  return join(dshHome(), "attachments", "v1", "objects", hex.slice(0, 2), hex);
}

/** 官方 ZIP 里的附件条目还原到 DSH_HOME/attachments/v1。 */
async function restoreZipAttachments(entries) {
  let images = 0;
  let files = 0;
  for (const [path, data] of entries) {
    const image = /^media\/(sha256:[0-9a-f]{64})\.(?:png|jpe?g|webp|gif)$/u.exec(path);
    if (image !== null) {
      const hex = image[1].slice("sha256:".length);
      if (createHash("sha256").update(data).digest("hex") !== hex) {
        throw new Error(`图片附件校验失败：${path}`);
      }
      const file = attachmentFile(hex);
      try {
        await stat(file);
      } catch {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, data);
        images += 1;
      }
      continue;
    }
    const fileMatch = /^files\/([0-9a-f]{2})\/([0-9a-f]{64})\/([^/\\]+)$/u.exec(path);
    if (fileMatch === null) continue;
    const [, prefix, digest, rawName] = fileMatch;
    if (prefix !== digest.slice(0, 2)) continue;
    if (createHash("sha256").update(data).digest("hex") !== digest) {
      throw new Error(`文件附件校验失败：${path}`);
    }
    const name = rawName === "." || rawName === ".." || rawName.length === 0 ? "file" : rawName;
    const root = join(dshHome(), "attachments", "v1");
    const object = join(root, "file-objects", prefix, digest);
    const alias = join(root, "files", prefix, digest, name);
    try {
      await stat(object);
    } catch {
      await mkdir(dirname(object), { recursive: true });
      await writeFile(object, data);
      files += 1;
    }
    try {
      await stat(alias);
    } catch {
      await mkdir(dirname(alias), { recursive: true });
      await writeFile(alias, data);
    }
  }
  return { images, files };
}

/**
 * 导入官方导出的 ZIP：解析根会话日志、还原附件，再在目标工作区重建新会话。
 * 子会话条目只计数、不导入（当前产品范围是单会话迁移/备份）。
 * @param ctx - 宿主上下文。
 * @param workspaceId - 目标工作区 id；缺省或找不到时用第一个工作区。
 * @param buffer - ZIP 字节。
 */
export async function importSession(ctx, workspaceId, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return fail("导入包为空");
  const { services, error } = requireServices(ctx, ["sessions", "sessionData", "sessionPersistence", "workspaceRegistry"]);
  if (error !== undefined) return fail(error);

  let entries;
  try {
    entries = readZipEntries(buffer);
  } catch (parseError) {
    return fail(`导入包无法解析：${messageOf(parseError)}`);
  }
  const rootLogs = [...entries.keys()].filter((name) => ZIP_SESSION_LOG.test(name));
  if (rootLogs.length === 0) return fail("官方会话包缺少根会话日志");
  if (rootLogs.length > 1) return fail("官方会话包包含多个根会话日志，无法确定导入哪个");
  const logName = rootLogs[0];
  let parsed;
  try {
    parsed = parseSessionLogText(entries.get(logName).toString("utf8"));
  } catch (parseError) {
    return fail(`会话日志无法解析：${messageOf(parseError)}`);
  }

  let restored;
  try {
    restored = await restoreZipAttachments(entries);
  } catch (restoreError) {
    return fail(`还原附件失败：${messageOf(restoreError)}`);
  }

  let workspaces;
  try {
    workspaces = services.workspaceRegistry.list();
  } catch (listError) {
    return fail(`读取工作区失败：${messageOf(listError)}`);
  }
  const target = workspaces.find((workspace) => workspace.id === workspaceId) ?? workspaces[0];
  if (target === undefined) return fail("没有可用的工作区，请先创建一个再导入");

  const newId = mintedSessionId();
  try {
    await rebuildSession(ctx, services, target, {
      session: parsed.header,
      inheritedEventCount: parsed.inheritedEventCount,
      events: parsed.events,
    }, newId);
  } catch (rebuildError) {
    return fail(`导入会话失败：${messageOf(rebuildError)}`);
  }
  try {
    await target.attachSession(newId);
  } catch (attachError) {
    await rollbackCreated(ctx, newId);
    return fail(`挂到目标工作区失败：${messageOf(attachError)}`);
  }

  const subagentLogs = [...entries.keys()].filter((name) => /^subagents\/[^/]+\//u.test(name)).length;
  const title = titleFromEvents(parsed.events) ?? newId;
  return {
    ok: true,
    sessionId: newId,
    workspaceId: target.id,
    workspaceTitle: target.title,
    title,
    events: parsed.events.length,
    images: restored.images,
    files: restored.files,
    ...(subagentLogs > 0 ? { warning: `已忽略 ${subagentLogs} 个子会话日志；当前导入只恢复主会话` } : {}),
  };
}

/** 枚举磁盘上的所有会话（带文件大小，用来判断空会话）。 */
async function listDiskSessions() {
  const root = join(dshHome(), "sessions");
  const out = [];
  let cwds;
  try {
    cwds = await readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const cwdDir of cwds) {
    if (!cwdDir.isDirectory()) continue;
    let subs;
    try {
      subs = await readdir(join(root, cwdDir.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sub of subs) {
      if (!sub.isDirectory() || !sub.name.startsWith("session-")) continue;
      const inner = join(root, cwdDir.name, sub.name);
      let size = 0;
      try {
        for (const file of await readdir(inner, { withFileTypes: true })) {
          if (file.isFile()) size += (await stat(join(inner, file.name))).size;
        }
      } catch {
        size = 0;
      }
      out.push({ id: sub.name, size });
    }
  }
  return out;
}

/**
 * 工作区归属索引：session id → 工作区标题。
 * 未归属任何工作区的会话不在表里，界面显示为「未分组」。
 */
async function sessionOwnerTitles(ctx) {
  const owners = new Map();
  const registry = ctx.get("workspaceRegistry");
  if (registry === undefined) return owners;
  try {
    for (const workspace of registry.list()) {
      const title = workspace.title || workspace.id;
      for (const id of workspace.sessionIds ?? []) owners.set(id, title);
    }
  } catch {
    // 读不到工作区时保持空表，调用方会显示未分组。
  }
  return owners;
}

/** 兼容旧调用：只要 id 列表。 */
/** 读会话的 cwd：先看投影缓存，没有才读日志。 */
async function cwdOf(ctx, id) {
  try {
    const raw = await readFile(join(dshHome(), "storages", "session_projcache", "sessions", `${id}.json`), "utf8");
    const cwd = JSON.parse(raw)?.record?.identity?.cwd;
    if (typeof cwd === "string" && cwd.length > 0) return cwd;
  } catch {
    // 缓存没有就继续读日志。
  }
  const query = ctx.get("sessionQuery");
  if (query !== undefined && typeof query.readSession === "function") {
    try {
      const snapshot = await query.readSession(id);
      if (typeof snapshot?.session?.cwd === "string" && snapshot.session.cwd.length > 0) return snapshot.session.cwd;
    } catch {
      // 读不到就当未知。
    }
  }
  return null;
}

/**
 * 残留会话：磁盘上存在、但不在任何工作区显示。
 * 归档会话不算「显示」，所以从可见集合里剔除。
 */
/** 路径规范化：统一分隔符、去掉尾部斜杠、忽略大小写。 */
function pathKey(value) {
  return String(value ?? "")
    .replace(/\//gu, "\\")
    .replace(/\\+/gu, "\\")
    .replace(/\\$/u, "")
    .toLowerCase();
}

/**
 * 残留会话：不在任何工作区「真正显示」的会话。
 * 显示条件必须同时满足：属于该工作区、header.cwd 与工作区路径完全一致、且不是空会话。
 */
/**
 * 真正「在工作区显示」的会话集合。
 * 条件：属于该工作区、header.cwd 与工作区路径完全一致、且不是空会话。
 * 归档会话、插件自己的残留收容区都不算。
 */
async function visibleSessionIds(ctx) {
  const registry = ctx.get("workspaceRegistry");
  if (registry === undefined) return { error: "宿主服务不可用：workspaceRegistry" };
  let workspaces;
  try {
    workspaces = registry.list();
  } catch (listError) {
    return { error: `读取工作区失败：${messageOf(listError)}` };
  }
  let archivedIds = [];
  try {
    archivedIds = Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : [];
  } catch {
    archivedIds = [];
  }
  const archived = new Set(archivedIds);
  const residualPath = join(dshHome(), "residual-sessions");
  const disk = await listDiskSessions();
  const byId = new Map(disk.map((item) => [item.id, item]));

  const visible = new Set();
  for (const workspace of workspaces) {
    if (workspace.path === residualPath) continue;
    const workspacePath = pathKey(workspace.path);
    for (const id of workspace.sessionIds ?? []) {
      if (archived.has(id)) continue;
      const meta = byId.get(id);
      if (meta === undefined || meta.size <= 1024) continue;
      const cwd = await cwdOf(ctx, id);
      if (cwd === null || pathKey(cwd) !== workspacePath) continue;
      visible.add(id);
    }
  }
  return { visible, ids: disk.map((item) => item.id) };
}

/** 残留会话：磁盘上存在、但不在任何工作区真正显示的会话。 */
async function residualSessionIds(ctx) {
  const result = await visibleSessionIds(ctx);
  if (result.error !== undefined) return { error: result.error };
  return { ids: result.ids.filter((id) => !result.visible.has(id)) };
}

/** 正常显示的会话：导出列表只用这些。 */
async function activeSessionIds(ctx) {
  const result = await visibleSessionIds(ctx);
  if (result.error !== undefined) return { error: result.error };
  const owners = await sessionOwnerTitles(ctx);
  const visible = new Set(result.visible);
  const disk = new Map((await listDiskSessions()).map((item) => [item.id, item]));
  let archivedIds = [];
  try {
    const registry = ctx.get("workspaceRegistry");
    archivedIds = Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds : [];
  } catch {
    archivedIds = [];
  }
  const archived = new Set(archivedIds);
  for (const id of result.ids) {
    if (visible.has(id) || owners.has(id) || archived.has(id)) continue;
    const meta = disk.get(id);
    if (meta === undefined || meta.size <= 1024) continue;
    const header = await readHeader(ctx, id);
    // 子代理与 side 会话在宿主侧栏本就不作为普通会话展示，导出列表也不收。
    if (header?.origin === "subagent" || header?.origin === "side") continue;
    visible.add(id);
  }
  return { ids: result.ids.filter((id) => visible.has(id)) };
}

/** 从投影缓存里读标题（快，不碰会话日志）。 */
async function titlesFromCache(ids) {
  const dir = join(dshHome(), "storages", "session_projcache", "sessions");
  const titles = new Map();
  for (const id of ids) {
    try {
      const raw = await readFile(join(dir, `${id}.json`), "utf8");
      const parsed = JSON.parse(raw);
      const value = parsed?.record?.rows?.title?.val;
      if (typeof value === "string" && value.trim().length > 0) titles.set(id, value.trim());
    } catch {
      // 没有缓存就跳过，交给后面的慢路径。
    }
  }
  return titles;
}

/** 读取一批会话标题：先看投影缓存，剩下的再 fold 日志。 */
async function titlesOf(ctx, ids) {
  const titles = await titlesFromCache(ids);
  const missing = ids.filter((id) => !titles.has(id));
  if (missing.length === 0) return titles;
  const query = ctx.get("sessionQuery");
  if (query === undefined || typeof query.readTitleSnapshots !== "function") return titles;
  try {
    const results = await query.readTitleSnapshots(missing);
    results.forEach((result, index) => {
      const title = result?.status === "fulfilled" ? result.value?.title : undefined;
      if (typeof title === "string" && title.trim().length > 0) titles.set(missing[index], title.trim());
    });
  } catch {
    // 标题读不到就用 id 顶替。
  }
  return titles;
}

/**
 * 供导出对话框使用的会话列表，以磁盘为准（不列浏览器快照里的幽灵会话）。
 * 标题读取设 5 秒上限：长会话 fold 标题可能很慢，超时就用 id 顶替。
 */
export async function listSessions(ctx) {
  const active = await activeSessionIds(ctx);
  if (active.error !== undefined) return fail(active.error);
  const ids = active.ids;
  let titles = new Map();
  try {
    titles = await Promise.race([
      titlesOf(ctx, ids),
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(new Map()), 5000);
        if (timer !== null && typeof timer.unref === "function") timer.unref();
      }),
    ]);
  } catch {
    titles = new Map();
  }

  // 标出每个会话属于哪个工作区，便于在长列表里认出它。
  const owner = await sessionOwnerTitles(ctx);

  return {
    ok: true,
    items: ids.map((id) => ({
      id,
      title: titles.get(id) ?? null,
      workspaceTitle: owner.get(id) ?? null,
    })),
  };
}

/** 供「残留列表」窗口使用。 */
export async function listResidualSessions(ctx) {
  const { ids, error } = await residualSessionIds(ctx);
  if (error !== undefined) return fail(error);
  const owner = await sessionOwnerTitles(ctx);
  let titles = new Map();
  try {
    titles = await Promise.race([
      titlesOf(ctx, ids),
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(new Map()), 5000);
        if (timer !== null && typeof timer.unref === "function") timer.unref();
      }),
    ]);
  } catch {
    titles = new Map();
  }
  return {
    ok: true,
    items: ids.map((id) => ({
      id,
      title: titles.get(id) ?? id,
      // 有工作区归属的显示工作区名；没有归属的由客户端显示「未分组」。
      workspaceTitle: owner.get(id) ?? null,
    })),
  };
}

/**
 * 把一个残留会话重建到指定工作区，然后删掉原残留文件。
 * @param ctx - 宿主上下文。
 * @param sessionId - 残留会话 id。
 * @param workspaceId - 目标工作区 id；缺省用第一个工作区。
 */
export async function restoreResidualSession(ctx, sessionId, workspaceId) {
  if (typeof sessionId !== "string" || sessionId.length === 0) return fail("sessionId 必须是非空字符串");
  const { services, error } = requireServices(ctx, [
    "sessions",
    "sessionPersistence",
    "sessionQuery",
    "workspaceRegistry",
  ]);
  if (error !== undefined) return fail(error);

  let workspaces;
  try {
    workspaces = services.workspaceRegistry.list();
  } catch (listError) {
    return fail(`读取工作区失败：${messageOf(listError)}`);
  }
  const target = workspaces.find((workspace) => workspace.id === workspaceId) ?? workspaces[0];
  if (target === undefined) return fail("没有可用的工作区");

  let snapshot;
  try {
    snapshot = await services.sessionQuery.readSession(sessionId);
  } catch (readError) {
    return fail(`读取会话失败：${messageOf(readError)}`);
  }
  if (snapshot === null || snapshot.session === null || typeof snapshot.session !== "object") {
    return fail("找不到该会话");
  }

  const title = await readSessionTitle(services, sessionId, snapshot);
  const newId = mintedSessionId();
  try {
    await rebuildSession(ctx, services, target, snapshot, newId);
  } catch (rebuildError) {
    return fail(`恢复会话失败：${messageOf(rebuildError)}`);
  }
  try {
    await target.attachSession(newId);
  } catch (attachError) {
    await rollbackCreated(ctx, newId);
    return fail(`挂到目标工作区失败：${messageOf(attachError)}`);
  }
  const removal = await deleteSession(ctx, sessionId, { skipBackup: true });
  return {
    ok: true,
    sessionId: newId,
    workspaceId: target.id,
    workspaceTitle: target.title,
    title,
    ...(removal.ok === true ? {} : { warning: `原残留文件未能删除：${removal.error}` }),
  };
}

/** 彻底删除一条残留会话。 */
export async function deleteResidualSession(ctx, sessionId) {
  if (typeof sessionId !== "string" || sessionId.length === 0) return fail("sessionId 必须是非空字符串");
  return deleteSession(ctx, sessionId, { skipBackup: true });
}

/**
 * 注册宿主路由。
 * @param ctx - 插件上下文。
 * @param runtime - 取当前配置快照的 thunk。
 * @returns 卸载函数。
 */
export function registerRoutes(ctx, runtime) {
  const disposers = [];
  const health = createHealth(ctx);

  const routes = [
    {
      name: "move-session",
      feature: "moveEnabled",
      handler: async (body) => moveSession(ctx, body?.sessionId, body?.targetWorkspaceId),
    },
    {
      name: "move-workspace",
      feature: "moveEnabled",
      handler: async (body) => moveWorkspace(ctx, body?.sourceWorkspaceId, body?.targetWorkspaceId),
    },
    {
      name: "delete-session",
      feature: "deleteEnabled",
      handler: async (body) => deleteSession(ctx, body?.sessionId),
    },
    {
      name: "move-history",
      feature: "moveEnabled",
      handler: async () => listMoveHistory(ctx),
    },
    {
      name: "delete-history",
      feature: "deleteEnabled",
      handler: async () => listDeleteHistory(ctx),
    },
    {
      name: "restore-session",
      handler: async (body) => restoreSession(ctx, body?.backupId, body?.targetWorkspaceId),
    },
    {
      name: "list-workspaces",
      handler: async () => listWorkspaces(ctx),
    },
    {
      name: "search-state",
      handler: async () => {
        const current = runtime();
        return {
          ok: true,
          anyApi: await hasAnyThirdPartyApi(current),
          deepseekSearchApi: hasDeepSeekSearchApi(ctx),
          searchEnabled: current.searchEnabled === true,
          fetchEnabled: current.fetchEnabled === true,
        };
      },
    },
    {
      name: "health",
      handler: async (body) => health.payload(body?.version),
    },
    {
      name: "list-residual",
      handler: async () => listResidualSessions(ctx),
    },
    {
      name: "restore-residual",
      handler: async (body) => restoreResidualSession(ctx, body?.sessionId, body?.workspaceId),
    },
    {
      name: "delete-residual",
      handler: async (body) => deleteResidualSession(ctx, body?.sessionId),
    },
    {
      name: "list-sessions",
      handler: async () => listSessions(ctx),
    },
    {
      name: "import-session",
      raw: true,
      handler: async (request, response) => {
        try {
          const url = new URL(request.url ?? "/", "http://localhost");
          const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
          const buffer = await readRawBody(request, IMPORT_LIMIT_BYTES);
          const result = await importSession(ctx, workspaceId, buffer);
          sendJson(response, 200, result);
        } catch (importError) {
          if (!response.headersSent) sendJson(response, 500, { ok: false, error: messageOf(importError) });
          else response.end();
        }
      },
    },
  ];

  const refusedFeature = {
    moveEnabled: "工作区迁移功能已在 Augmented DSH 设置中关闭",
    deleteEnabled: "会话删除功能已在 Augmented DSH 设置中关闭",
  };

  ctx.inject(["webServer"], (hostCtx) => {
    const server = hostCtx.webServer;
    if (server === undefined || typeof server.register !== "function") return;
    for (const route of routes) {
      try {
        disposers.push(server.register({
          kind: "exact",
          path: `/augmented-dsh/${route.name}`,
          handler: async (request, response) => {
            try {
              if (request.method !== "POST") {
                sendJson(response, 405, { ok: false, error: "method not allowed" });
                return;
              }
              if (route.feature !== undefined && runtime()[route.feature] !== true) {
                sendJson(response, 200, { ok: false, error: refusedFeature[route.feature] });
                return;
              }
              // 导出/导入是二进制通道（gzip），handler 自己写响应。
              if (route.raw === true) {
                await route.handler(request, response);
                return;
              }
              const body = await readJsonBody(request);
              const result = await route.handler(body);
              sendJson(response, 200, result);
            } catch (routeError) {
              if (!response.headersSent) sendJson(response, 500, { ok: false, error: messageOf(routeError) });
              else response.end();
            }
          },
        }));
      } catch (registerError) {
        ctx.logger?.warn?.(`augmented-dsh: 路由 /augmented-dsh/${route.name} 注册失败：${messageOf(registerError)}`);
      }
    }
  });

  health.start();

  return () => {
    health.stop();
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // 路由卸载失败不影响插件卸载。
      }
    }
    for (const [registry, guard] of GUARDS.entries?.() ?? []) {
      guard.restore();
      GUARDS.delete(registry);
    }
  };
}
