// GitHub 私有仓库真同步：浏览器版与空间版共用同一协议。
// 存储：cookyyykc/my-budget-sync 仓库的 ledger.json，走 Contents API。
// 合并：records 按 id 并集、同 id 取 updatedAt 新者；删除留 tombstone；
//       budget / settings 整包取各自时间戳新者。合并幂等且满足交换律。
// store 由 app.js 在 initGithubSync(store) 时注入，避免循环依赖，
// 也让本文件的合并/base64 纯函数能在 Node 里直接 import 测试。
let store = null;

export const SYNC_REPO = 'cookyyykc/my-budget-sync';
export const SYNC_PATH = 'ledger.json';
export const SYNC_API_URL = `https://api.github.com/repos/${SYNC_REPO}/contents/${SYNC_PATH}`;
export const TOKEN_KEY = 'ubudget.syncToken';

// ---------------------------------------------------------------- 纯函数

const recordStamp = (r) => String(r?.updatedAt || r?.createdAt || '');

/** 稳定序列化：对象键排序，保证同内容不同键序比较结果一致 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/** 两份 ledger 内容是否等价（忽略顶层 updatedAt，records/tombstones 顺序不敏感） */
export function ledgerContentKey(ledger) {
  const l = normalizeLedger(ledger);
  return stableStringify({
    records: l.records, tombstones: l.tombstones,
    budget: l.budget, budgetUpdatedAt: l.budgetUpdatedAt,
    settings: l.settings, settingsUpdatedAt: l.settingsUpdatedAt,
  });
}

export function normalizeLedger(input) {
  const l = input && typeof input === 'object' ? input : {};
  const records = (Array.isArray(l.records) ? l.records : [])
    .filter((r) => r && typeof r === 'object' && r.id != null)
    .map((r) => ({ ...r }));
  records.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const tombMap = new Map();
  for (const t of Array.isArray(l.tombstones) ? l.tombstones : []) {
    if (!t || t.id == null) continue;
    const deletedAt = String(t.deletedAt || '');
    const prev = tombMap.get(String(t.id));
    if (!prev || deletedAt > prev.deletedAt) tombMap.set(String(t.id), { id: t.id, deletedAt });
  }
  const tombstones = [...tombMap.values()]
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return {
    app: 'university-budget-app',
    syncFormat: 1,
    updatedAt: String(l.updatedAt || ''),
    records,
    tombstones,
    budget: l.budget && typeof l.budget === 'object' ? structuredClone(l.budget) : {},
    budgetUpdatedAt: String(l.budgetUpdatedAt || ''),
    settings: l.settings && typeof l.settings === 'object'
      ? {
          defaultAccountId: l.settings.defaultAccountId || 'wechat',
          theme: l.settings.theme || 'system',
        }
      : { defaultAccountId: 'wechat', theme: 'system' },
    settingsUpdatedAt: String(l.settingsUpdatedAt || ''),
  };
}

/** 同时间戳、内容不同时用稳定序列化字典序定胜负，保证交换律 */
function pickNewer(aVal, aStamp, bVal, bStamp) {
  if (aStamp !== bStamp) return aStamp > bStamp ? aVal : bVal;
  return stableStringify(aVal) >= stableStringify(bVal) ? aVal : bVal;
}

export function mergeLedgers(aInput, bInput) {
  const a = normalizeLedger(aInput);
  const b = normalizeLedger(bInput);

  const recordMap = new Map();
  for (const r of [...a.records, ...b.records]) {
    const id = String(r.id);
    const prev = recordMap.get(id);
    recordMap.set(id, prev ? pickNewer(prev, recordStamp(prev), r, recordStamp(r)) : r);
  }
  const tombMap = new Map();
  for (const t of [...a.tombstones, ...b.tombstones]) {
    const id = String(t.id);
    const prev = tombMap.get(id);
    if (!prev || t.deletedAt > prev.deletedAt) tombMap.set(id, t);
  }
  // tombstone 与 record 对决：新者胜；同刻 tombstone 胜（删除动作通常在后）
  for (const [id, t] of [...tombMap]) {
    const r = recordMap.get(id);
    if (!r) continue;
    if (t.deletedAt >= recordStamp(r)) recordMap.delete(id);
    else tombMap.delete(id);
  }

  const records = [...recordMap.values()]
    .sort((x, y) => String(x.id).localeCompare(String(y.id)));
  const tombstones = [...tombMap.values()]
    .sort((x, y) => String(x.id).localeCompare(String(y.id)));

  return {
    app: 'university-budget-app',
    syncFormat: 1,
    updatedAt: a.updatedAt >= b.updatedAt ? a.updatedAt : b.updatedAt,
    records,
    tombstones,
    budget: structuredClone(pickNewer(a.budget, a.budgetUpdatedAt, b.budget, b.budgetUpdatedAt)),
    budgetUpdatedAt: a.budgetUpdatedAt >= b.budgetUpdatedAt ? a.budgetUpdatedAt : b.budgetUpdatedAt,
    settings: { ...pickNewer(a.settings, a.settingsUpdatedAt, b.settings, b.settingsUpdatedAt) },
    settingsUpdatedAt: a.settingsUpdatedAt >= b.settingsUpdatedAt ? a.settingsUpdatedAt : b.settingsUpdatedAt,
  };
}

// ---------------------------------------------------------------- base64（UTF-8 安全）

export function encodeBase64Utf8(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export function decodeBase64Utf8(base64) {
  const binary = atob(String(base64).replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// ---------------------------------------------------------------- GitHub API

export class SyncError extends Error {
  constructor(message, { status = 0, conflict = false } = {}) {
    super(message);
    this.status = status;
    this.conflict = conflict;
  }
}

function apiHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

async function readError(res) {
  let detail = '';
  try { detail = (await res.json())?.message || ''; } catch { /* 忽略 */ }
  if (res.status === 401) return new SyncError('token 无效或已过期', { status: 401 });
  if (res.status === 403) return new SyncError('token 没有这个仓库的权限（或触发限流）', { status: 403 });
  if (res.status === 409 || res.status === 422) {
    return new SyncError('远程账本刚被另一边更新', { status: res.status, conflict: true });
  }
  return new SyncError(`GitHub 返回 ${res.status}${detail ? `：${detail}` : ''}`, { status: res.status });
}

/** 拉远程 ledger；文件不存在返回 {ledger:null, sha:null} */
export async function fetchRemoteLedger(token, fetchImpl = fetch) {
  let res;
  try {
    res = await fetchImpl(SYNC_API_URL, { headers: apiHeaders(token), cache: 'no-store' });
  } catch (err) {
    throw new SyncError(`网络连不上 GitHub：${err?.message || err}`);
  }
  if (res.status === 404) return { ledger: null, sha: null };
  if (!res.ok) throw await readError(res);
  const data = await res.json();
  let ledger;
  try {
    ledger = JSON.parse(decodeBase64Utf8(data.content || ''));
  } catch {
    throw new SyncError('远程 ledger.json 内容损坏，无法解析');
  }
  if (ledger?.app !== 'university-budget-app' || ledger?.syncFormat !== 1) {
    throw new SyncError('远程 ledger.json 不是本应用的同步文件');
  }
  return { ledger: normalizeLedger(ledger), sha: data.sha || null };
}

/** 推 ledger；sha 为空表示新建文件。返回新 sha */
export async function pushRemoteLedger(token, ledger, sha, fetchImpl = fetch) {
  const body = {
    message: `sync ledger ${ledger.updatedAt || ''}`.trim(),
    content: encodeBase64Utf8(JSON.stringify(ledger, null, 2)),
  };
  if (sha) body.sha = sha;
  let res;
  try {
    res = await fetchImpl(SYNC_API_URL, {
      method: 'PUT',
      headers: { ...apiHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new SyncError(`网络连不上 GitHub：${err?.message || err}`);
  }
  if (!res.ok) throw await readError(res);
  const data = await res.json().catch(() => ({}));
  return data?.content?.sha || null;
}

// ---------------------------------------------------------------- 同步调度

let status = { state: 'unconfigured', lastSyncedAt: null, error: '' };
const statusListeners = new Set();
let inFlight = null;
let rerunPending = false;
let debounceTimer = null;
let initialized = false;

export function getSyncToken() {
  try { return (localStorage.getItem(TOKEN_KEY) || '').trim(); } catch { return ''; }
}

export function getSyncStatus() { return { ...status }; }

export function onSyncStatus(fn) {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}

function setStatus(patch) {
  status = { ...status, ...patch };
  statusListeners.forEach((fn) => { try { fn(getSyncStatus()); } catch { /* 忽略 */ } });
  if (typeof document !== 'undefined') {
    document.dispatchEvent(new CustomEvent('ubudget:sync-status', { detail: getSyncStatus() }));
  }
}

export function setSyncToken(token) {
  const value = String(token || '').trim();
  try {
    if (value) localStorage.setItem(TOKEN_KEY, value);
    else localStorage.removeItem(TOKEN_KEY);
  } catch (err) {
    throw new SyncError(`token 保存失败：${err?.message || err}`);
  }
  if (!value) setStatus({ state: 'unconfigured', error: '' });
  return value;
}

export function clearSyncToken() { setSyncToken(''); }

async function syncOnce(token) {
  // 最多两轮：第二轮专治 PUT 时的 409/422（另一边刚推过），重新 pull+merge 再 push
  for (let attempt = 0; attempt < 2; attempt++) {
    const { ledger: remote, sha } = await fetchRemoteLedger(token);
    // 本地预算/设置从未打过时间戳、远程也没有时，先认领为本地当前值，避免字典序乱选
    store.claimSyncStamps({
      budget: !store.state.syncMeta.budgetUpdatedAt && !remote?.budgetUpdatedAt,
      settings: !store.state.syncMeta.settingsUpdatedAt && !remote?.settingsUpdatedAt,
    });

    let merged = remote ? mergeLedgers(store.buildLedger(), remote) : normalizeLedger(store.buildLedger());
    // pull 期间用户可能又记了账：把当前本地再并一次，绝不覆盖新账
    merged = mergeLedgers(merged, store.buildLedger());

    if (ledgerContentKey(merged) !== ledgerContentKey(store.buildLedger())) {
      store.applySyncLedger(merged);
      if (typeof document !== 'undefined') {
        document.dispatchEvent(new CustomEvent('ubudget:sync-applied'));
      }
    }

    if (remote && ledgerContentKey(merged) === ledgerContentKey(remote)) return; // 与远程一致，不用推
    const outgoing = { ...merged, updatedAt: new Date().toISOString() };
    try {
      await pushRemoteLedger(token, outgoing, sha);
      return;
    } catch (err) {
      if (err instanceof SyncError && err.conflict && attempt === 0) continue;
      throw err;
    }
  }
}

/** 立即同步一次（pull+merge+必要时 push）。无 token 时静默返回，不发请求 */
export function syncNow() {
  const token = getSyncToken();
  if (!token) {
    setStatus({ state: 'unconfigured', error: '' });
    return Promise.resolve(getSyncStatus());
  }
  if (inFlight) {
    rerunPending = true;
    return inFlight;
  }
  setStatus({ state: 'syncing', error: '' });
  inFlight = (async () => {
    try {
      await syncOnce(token);
      setStatus({ state: 'synced', lastSyncedAt: new Date().toISOString(), error: '' });
    } catch (err) {
      // 网络/权限失败静默保留本地，下次触发（打开页面、切回前台、联网、再记一笔）自动重试
      setStatus({ state: 'error', error: err?.message || String(err) });
    } finally {
      inFlight = null;
      if (rerunPending) {
        rerunPending = false;
        scheduleSync(300);
      }
    }
    return getSyncStatus();
  })();
  return inFlight;
}

/** 输入完（本地改动后）立即自动同步：只留 200ms 合并连点保存，避免重复请求 */
export function scheduleSync(delay = 200) {
  if (!getSyncToken()) return;
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => { debounceTimer = null; void syncNow(); }, delay);
}

/** 切后台/关页面前把待同步的改动立刻发出去，不等防抖 */
function flushSync() {
  if (!getSyncToken() || !debounceTimer) return;
  clearTimeout(debounceTimer);
  debounceTimer = null;
  void syncNow();
}

export function initGithubSync(storeInstance) {
  if (initialized) return;
  initialized = true;
  store = storeInstance;
  store.registerSyncHook(() => scheduleSync());
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void syncNow();
      else flushSync();
    });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => { void syncNow(); });
    window.addEventListener('pagehide', flushSync);
  }
  if (getSyncToken()) void syncNow();
  else setStatus({ state: 'unconfigured', error: '' });
}
