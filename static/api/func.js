    // 表单提交处理

// 接口走同源相对地址：端口由 server.py 的 --port 决定，前端不再写死 3000。
// 仅在直接用 file:// 打开页面时才退回默认 3000。
const API_ORIGIN = (location.protocol === 'file:') ? 'http://127.0.0.1:3000' : location.origin;
let server = API_ORIGIN + '/api/links';
let groupServer = API_ORIGIN + '/api/groups';

// ---------- 分组 / 筛选状态 ----------
let allData = [];
let allGroups = [];        // 服务端分组注册表（含空分组）
let activeGroup = '首页';
let filterText = '';
let expanded = new Set();
// 书签显示样式：card = 卡片，list = 列表（只影响未搜索时的普通浏览，搜索结果始终是列表）
let viewMode = 'card';
try {
  if (localStorage.getItem('linkViewMode') === 'list') viewMode = 'list';
} catch (e) {}

const VIEW_ICON_CARD = '<svg viewBox="0 0 24 24" aria-hidden="true">' +
  '<rect x="3" y="3.5" width="7.4" height="7" rx="1.6"/><rect x="13.6" y="3.5" width="7.4" height="7" rx="1.6"/>' +
  '<rect x="3" y="13.5" width="7.4" height="7" rx="1.6"/><rect x="13.6" y="13.5" width="7.4" height="7" rx="1.6"/></svg>';
const VIEW_ICON_LIST = '<svg viewBox="0 0 24 24" aria-hidden="true">' +
  '<rect x="3" y="4" width="3.2" height="3.2" rx="1"/><rect x="3" y="10.4" width="3.2" height="3.2" rx="1"/>' +
  '<rect x="3" y="16.8" width="3.2" height="3.2" rx="1"/><path d="M9 5.6h12"/><path d="M9 12h12"/><path d="M9 18.4h12"/></svg>';

// 刷新切换按钮的外观（图标与文字都表示“当前正在用的样式”）
function applyViewMode() {
  const btn = document.getElementById('viewToggleBtn');
  if (!btn) return;
  const icon = document.getElementById('viewToggleIcon');
  const text = document.getElementById('viewToggleText');
  const isList = viewMode === 'list';
  if (icon) icon.innerHTML = isList ? VIEW_ICON_LIST : VIEW_ICON_CARD;
  if (text) text.textContent = isList ? '列表' : '卡片';
  btn.title = isList ? '当前为列表视图，点击切换为卡片视图' : '当前为卡片视图，点击切换为列表视图';
  btn.classList.toggle('is-list', isList);
}

// 切换书签显示样式（卡片 ⇄ 列表），只影响未搜索时的浏览
function toggleViewMode() {
  viewMode = viewMode === 'card' ? 'list' : 'card';
  try { localStorage.setItem('linkViewMode', viewMode); } catch (e) {}
  applyViewMode();
  renderCards();
}
// ---------- 批量检测 / 批量删除 状态 ----------
let checkResults = {};        // id(str) -> {state:'ok'|'dead'|'unknown'|'skipped', code, reason, ms, at}
let checkMeta = null;         // {checked_at, summary}
let checkFilter = 'all';      // all | dead | unknown
let checkPollTimer = null;    // 轮询句柄；非空表示检测进行中
let selectMode = false;       // 批量删除选择模式
let selectedIds = new Set();
const CHECK_API = API_ORIGIN + '/api/links/check';

// 拖拽状态：卡片拖到左侧分组上 = 改所属分组
let draggingCardId = null;
let groupDropDone = false;

// ---------- 图标自动探测 ----------
function updateIconPreview() {
  const el = document.getElementById('collectIcon');
  const img = document.getElementById('iconPreview');
  if (!el || !img) return;
  const v = (el.value || '').trim();
  if (!v) { img.style.display = 'none'; img.removeAttribute('src'); return; }
  if (/^https?:\/\//i.test(v) || v.startsWith('data:')) {
    img.src = v;
  } else if (/^[A-Za-z]:[\\/]/.test(v) || v.startsWith('\\\\')) {
    // 本地路径：浏览器读不到 D:\，走后端预览
    img.src = '/api/links/icon-preview?path=' + encodeURIComponent(v) + '&t=' + Date.now();
  } else if (v.startsWith('static/')) {
    img.src = v;
  } else {
    img.style.display = 'none';
    return;
  }
  img.style.display = 'block';
  img.onerror = () => { img.style.display = 'none'; };
}

// 轻提示，优先用同步模块自绘的 toast（避免浏览器原生弹框）
function tip(msg, type) {
  if (window.JGY && typeof window.JGY.toast === 'function') {
    window.JGY.toast(msg, type || 'info');
  } else {
    console.log(msg);
  }
}

async function autoFetchIcon(e) {
  if (e) e.preventDefault();
  const urlEl = document.getElementById('collectUrl');
  const iconEl = document.getElementById('collectIcon');
  const btn = e && e.target ? e.target : null;
  const url = (urlEl.value || '').trim();
  if (!url) { tip('请先填写网站地址', 'warn'); urlEl.focus(); return; }
  const oldText = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '探测中…'; }
  try {
    const r = await fetch('/api/links/favicon?url=' + encodeURIComponent(url));
    const data = await r.json();
    if (!r.ok || !data.icon) throw new Error(data.error || '未找到图标');
    // 只回填图标链接，保存时才下载到本地 icon 目录
    iconEl.value = data.icon;
    autoIconValue = data.icon;
    updateIconPreview();
    tip('已找到网站图标，保存时会自动下载到本地', 'success');
  } catch (err) {
    tip('没找到该网站的图标，可手动填写或留空', 'warn');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = oldText; }
  }
}

// 网址失焦时，如果图标为空（或当前图标是自动探测来的），自动探测一次
let autoIconTried = '';
let autoIconValue = '';
function maybeAutoIcon() {
  const url = (document.getElementById('collectUrl').value || '').trim();
  const icon = (document.getElementById('collectIcon').value || '').trim();
  const isAuto = icon && icon === autoIconValue;
  if (!url || url === autoIconTried || (icon && !isAuto)) return;
  autoIconTried = url;
  autoFetchIcon();
}

// ---------- 读取已打开的网页 ----------
// 零闪烁优先：扩展推送 / DevTools 端口这两种来源本身就带网址，点选即可填入；
// 只有 UI Automation 兜底时，才需要切一次标签读地址栏（会闪一下）。
async function pickOpenTab(e) {
  if (e) e.preventDefault();
  const box = document.getElementById('tabPicker');
  if (box.style.display === 'block') { box.style.display = 'none'; return; }
  box.style.display = 'block';
  box.innerHTML = '<div class="tab-picker-tip">正在读取已打开的网页…</div>';
  try {
    const r = await fetch('/api/tabs');
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || '读取失败');
    const tabs = data.tabs || [];
    if (!tabs.length) {
      box.innerHTML = '<div class="tab-picker-tip">没有读取到已打开的网页'
        + '（仅支持 Edge / Chrome；装浏览器扩展或开启调试端口可读到网址）</div>';
      return;
    }
    const source = data.source || 'uia';
    const hasUrl = tabs.some(t => t.url);
    const tipText = hasUrl
      ? (source === 'ext'
        ? '直接填入网址，不会切换标签页（数据来自浏览器扩展）'
        : '直接填入网址，不会切换标签页（数据来自 DevTools 端口）')
      : '点一条即可填入（只有标题可读，选中的那条会短暂切过去读地址再切回）';
    box.innerHTML = `<div class="tab-picker-tip">${tipText}</div>` +
      tabs.map((t, i) => `
      <div class="tab-item" data-idx="${i}">
        <div class="tab-item-title">${escapeHtml(t.title || '(无标题)')}</div>
        <div class="tab-item-url">${escapeHtml(t.url || ((t.browser || '') + ' · 标签 ' + (t.index + 1)))}</div>
      </div>`).join('');
    box.querySelectorAll('.tab-item').forEach(el => {
      el.onclick = async () => {
        const t = tabs[Number(el.dataset.idx)];
        el.classList.add('loading');
        const tf = el.querySelector('.tab-item-url');
        let url = t.url || '';
        try {
          if (!url) {
            tf.textContent = '读取网址中…（会短暂切换标签）';
            const resp = await fetch('/api/tabs/url?win=' + t.win + '&idx=' + t.index);
            const d = await resp.json();
            url = d.url || '';
            if (!url) throw new Error(d.error || '没读到网址');
          }
          await applyPickedTab(url, t.title);
          box.style.display = 'none';
        } catch (err) {
          tf.textContent = '读取失败：' + err.message;
        }
      };
    });
  } catch (err) {
    box.innerHTML = '<div class="tab-picker-tip">读取失败：' + escapeHtml(String(err.message)) + '</div>';
  }

  // 把选中的标签页填进「新增收藏」表单，并顺手探测图标
  async function applyPickedTab(url, title) {
    document.getElementById('collectUrl').value = url;
    const nameEl = document.getElementById('collectName');
    if (!(nameEl.value || '').trim()) nameEl.value = title || '';
    // 换了网址，旧的自动图标不再适用
    const iconEl = document.getElementById('collectIcon');
    if ((iconEl.value || '').trim() === autoIconValue) {
      iconEl.value = '';
      autoIconValue = '';
      updateIconPreview();
    }
    autoIconTried = '';
    autoFetchIcon();
  }
}

/**
 * 同步 API 调用
 */
async function post(path, body) {
  const r = await fetch(server + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || '请求失败');
  return data;
}

function handleSubmit(e) {
  e.preventDefault();

  const newItem = {
    name: document.getElementById('name').value.trim(),
    url: document.getElementById('url').value,
    icon: document.getElementById('icon').value.trim() || null,
    id: Date.now()
  };

  if (!validateItem(newItem)) {
    alert('请输入有效的名称和URL');
    return false;
  }

  addLink(newItem);
  // 清空表单
  document.getElementById('addForm').reset();
  return false;
}

async function loadData() {
    try {
      const [linksResp, groupsResp] = await Promise.all([
        fetch(server),
        fetch(groupServer).catch(() => null),
        loadCheckResults()
      ]);
      allData = await linksResp.json();
      if (groupsResp && groupsResp.ok) {
        const gs = await groupsResp.json();
        allGroups = Array.isArray(gs) ? gs : [];
      }
      // 默认全部收起子分组，只显示一级分组；选中分组时会自动展开其父链
      ensureExpanded(activeGroup);
      applyViewMode();
      renderGroups();
      renderCards();
      renderCheckBar();
      resumeCheckPolling();
      clearAutofill();
    } catch (error) {
      console.error('加载失败:', error);
    };
  }

// 浏览器自动填充可能污染筛选框，这里主动清掉（仅首次）
let autofillCleared = false;
let userTypedFilter = false;
function clearAutofill() {
  if (autofillCleared) return;
  autofillCleared = true;
  const f = document.getElementById('filter-input');
  const wipe = () => {
    if (f && !userTypedFilter && f.value && !filterText) {
      f.value = '';
    }
  };
  wipe();
  // 部分浏览器会在渲染后异步回填，延迟再清一次
  setTimeout(wipe, 600);
}

function validateItem(item) {
    try {
        var url = new URL(item.url); // 使用URL对象验证
       return !!item.name?.trim();
    } catch {
        return false;
    }
}

// ---------- 分组 ----------
function normalizeGroup(g) {
  return (g || '').trim() || '首页';
}

function groupSort(a, b) {
  if (a === '首页') return -1;
  if (b === '首页') return 1;
  return a.localeCompare(b, 'zh-CN');
}

function getGroupList() {
  const map = {};
  // 注册表里的分组（含空分组）先占位，保证 0 条的分组也显示
  allGroups.forEach(g => { map[normalizeGroup(g)] = map[normalizeGroup(g)] || 0; });
  allData.forEach(item => {
    const g = normalizeGroup(item.group);
    map[g] = (map[g] || 0) + 1;
  });
  return Object.keys(map).sort(groupSort).map(name => ({ name, count: map[name] }));
}

function buildGroupTree() {
  const counts = {};
  allGroups.forEach(g => { counts[normalizeGroup(g)] = counts[normalizeGroup(g)] || 0; });
  allData.forEach(item => {
    const g = normalizeGroup(item.group);
    counts[g] = (counts[g] || 0) + 1;
  });
  const root = { children: {} };
  Object.keys(counts).sort(groupSort).forEach(path => {
    const parts = path.split('/').filter(Boolean);
    let node = root, acc = '';
    parts.forEach((p, i) => {
      acc = i === 0 ? p : acc + '/' + p;
      if (!node.children[p]) node.children[p] = { name: p, path: acc, count: 0, children: {} };
      node = node.children[p];
      if (i === parts.length - 1) node.count = counts[path];
    });
  });
  // 父分组计数 = 自身 + 所有子分组（点父分组时会连子分组的书签一起显示）
  (function sum(node) {
    Object.values(node.children).forEach(c => { sum(c); node.count += c.count; });
  })(root);
  return root;
}

function ensureExpanded(path) {
  const parts = path.split('/').filter(Boolean);
  for (let i = 1; i < parts.length; i++) {
    expanded.add(parts.slice(0, i).join('/'));
  }
}

function renderTreeNode(node) {
  return Object.values(node.children)
    .sort((a, b) => groupSort(a.name, b.name))
    .map(child => {
      const hasChildren = Object.keys(child.children).length > 0;
      const open = expanded.has(child.path);
      const active = child.path === activeGroup ? ' active' : '';
      // SVG 折角箭头：收起时朝右，展开时朝下，旋转有过渡
      const arrow = hasChildren
        ? `<span class="tree-arrow${open ? ' open' : ''}" title="${open ? '收起' : '展开'}">
             <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9l7 7 7-7"/></svg>
           </span>`
        : '<span class="tree-arrow empty"></span>';
      const kids = (hasChildren && open)
        ? `<div class="group-children">${renderTreeNode(child)}</div>` : '';
      // 「首页」是保留分组：不给重命名/删除按钮
      const editable = child.path !== '首页';
      const deletable = editable && child.path !== '未分组';
      const renameBtn = editable ? `
        <span class="group-rename" title="重命名此分组">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3z"/><path d="M13.5 6.5l3 3"/></svg>
        </span>` : '';
      const delBtn = deletable ? `
        <span class="group-del" title="删除此分组">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6.5 7l1 13h9l1-13"/></svg>
        </span>` : '';
      return `<div class="group-node${active}" data-path="${escapeAttr(child.path)}">
        ${arrow}<span class="group-label" title="${escapeAttr(child.path)}">${escapeHtml(child.name)}</span>
        <span class="group-count">${child.count}</span>
        <span class="group-actions">${renameBtn}${delBtn}</span>
      </div>${kids}`;
    }).join('');
}

function renderGroups() {
  const nav = document.getElementById('group-nav');
  nav.innerHTML = renderTreeNode(buildGroupTree());
  nav.querySelectorAll('.group-node').forEach(el => {
    el.onclick = () => setActiveGroup(el.dataset.path);

    // 右侧小铅笔：重命名分组（不切换当前分组）
    const renameBtn = el.querySelector('.group-rename');
    if (renameBtn) {
      renameBtn.onclick = (e) => {
        e.stopPropagation();
        renameGroupPrompt(el.dataset.path);
      };
    }

    // 右侧小垃圾桶：删除分组（组内书签转移到「未分组」）
    const delBtn = el.querySelector('.group-del');
    if (delBtn) {
      delBtn.onclick = (e) => {
        e.stopPropagation();
        deleteGroupPrompt(el.dataset.path);
      };
    }

    // 把卡片拖到分组上 → 改变所属分组
    el.addEventListener('dragover', e => {
      if (!draggingCardId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (typeof aimFollow === 'function' && dragCtx) aimFollow(e);  // 卡片继续跟着鼠标走
      el.classList.add('drop-target');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
    el.addEventListener('drop', async e => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove('drop-target');
      const id = draggingCardId || e.dataTransfer.getData('text/plain');
      const target = el.dataset.path;
      if (!id || !target) return;
      await moveCardToGroup(id, target);
    });
  });
  nav.querySelectorAll('.tree-arrow').forEach(el => {
    if (el.classList.contains('empty')) return; // 无子分组：不需要箭头点击
    el.onclick = (e) => {
      e.stopPropagation();   // 只折叠/展开，不切换当前分组
      const node = el.closest('.group-node');
      if (!node) return;
      const p = node.dataset.path;
      const nowOpen = !expanded.has(p);
      if (nowOpen) expanded.add(p); else expanded.delete(p);
      // 先让箭头转动，再重建子列表，视觉上更连贯
      el.classList.toggle('open', nowOpen);
      el.title = nowOpen ? '收起' : '展开';
      setTimeout(renderGroups, 170);
    };
  });
  refreshGroupOptions();
}

// 拖拽卡片到左侧分组：把这条书签改到目标分组
async function moveCardToGroup(cardId, targetGroup) {
  const item = allData.find(x => String(x.id) === String(cardId));
  if (!item) return;
  const from = normalizeGroup(item.group);
  const to = normalizeGroup(targetGroup);
  if (from === to) { groupDropDone = false; return; }

  groupDropDone = true;   // 告诉 dragend 不要再保存顺序
  try {
    const r = await fetch(server + '/' + cardId, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...item, group: to })
    });
    if (!r.ok) throw new Error('移动失败');
    tip(`「${item.name}」已移到「${to}」`, 'success');
    await loadData();
  } catch (err) {
    groupDropDone = false;
    tip('移动分组失败，请重试', 'error');
  }
}

// ---------- 分组的新建 / 重命名 ----------
async function createGroupPrompt() {
  if (!window.JGY || !JGY.prompt) return;
  const name = await JGY.prompt({
    title: '新建分组',
    message: '用 / 可以建子分组，例如「学习/英语」',
    placeholder: '输入分组名称',
    confirmText: '创建',
    type: 'info'
  });
  if (!name) return;
  try {
    const r = await fetch(groupServer, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { tip(j.error || '新建分组失败', 'error'); return; }
    if (Array.isArray(j.groups)) allGroups = j.groups;
    tip(`已新建分组「${name}」`, 'success');
    setActiveGroup(name);
  } catch (err) {
    console.error(err);
    tip('新建分组失败，请重试', 'error');
  }
}

async function renameGroupPrompt(path) {
  if (!window.JGY || !JGY.prompt) return;
  if (path === '首页') { tip('「首页」是保留分组，不能重命名', 'warn'); return; }
  const newName = await JGY.prompt({
    title: '重命名分组',
    message: `「${path}」下的书签会一起改到新名称`,
    value: path,
    confirmText: '保存',
    type: 'info'
  });
  if (!newName || newName === path) return;
  try {
    const r = await fetch(groupServer + '/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: path, to: newName })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { tip(j.error || '重命名失败', 'error'); return; }

    // 当前选中分组 / 展开状态跟着改名
    if (activeGroup === path) activeGroup = newName;
    else if (activeGroup.startsWith(path + '/')) activeGroup = newName + activeGroup.slice(path.length);
    const nextExpanded = new Set();
    expanded.forEach(p => {
      if (p === path) nextExpanded.add(newName);
      else if (p.startsWith(path + '/')) nextExpanded.add(newName + p.slice(path.length));
      else nextExpanded.add(p);
    });
    expanded = nextExpanded;

    tip(`已把「${path}」改名为「${newName}」${j.renamed ? `（${j.renamed} 条书签同步更新）` : ''}`, 'success');
    await loadData();
  } catch (err) {
    console.error(err);
    tip('重命名失败，请重试', 'error');
  }
}

async function deleteGroupPrompt(path) {
  if (!window.JGY || !JGY.confirm) return;
  if (path === '首页' || path === '未分组') {
    tip(`「${path}」是保留分组，不能删除`, 'warn');
    return;
  }
  const subGroups = getGroupList().filter(g => g.name.startsWith(path + '/'));
  if (subGroups.length) {
    tip(`「${path}」下还有 ${subGroups.length} 个子分组，请先删除子分组`, 'warn');
    return;
  }
  const count = allData.filter(i => normalizeGroup(i.group) === path).length;
  const ok = await JGY.confirm({
    title: '删除分组',
    message: count
      ? `「${path}」里的 ${count} 条书签会移到「未分组」，分组本身从侧栏移除。`
      : `「${path}」暂无书签，删除后从侧栏移除。`,
    confirmText: '删除分组',
    cancelText: '保留',
    type: 'danger'
  });
  if (!ok) return;

  try {
    const r = await fetch(groupServer + '/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: path })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { tip(j.error || '删除分组失败', 'error'); return; }

    if (activeGroup === path) activeGroup = j.target || '未分组';
    const nextExpanded = new Set();
    expanded.forEach(p => { if (p !== path) nextExpanded.add(p); });
    expanded = nextExpanded;

    tip(j.moved
      ? `已删除「${path}」，${j.moved} 条书签移到「${j.target || '未分组'}」`
      : `已删除「${path}」`, 'success');
    await loadData();
  } catch (err) {
    console.error(err);
    tip('删除分组失败，请重试', 'error');
  }
}

function setActiveGroup(name) {
  activeGroup = normalizeGroup(name);
  ensureExpanded(activeGroup);
  exitSearchMode();        // 点分组 = 退出搜索模式
  renderGroups();
  renderCards();
}

// 退出搜索：清空搜索框与过滤词
function exitSearchMode() {
  filterText = '';
  userTypedFilter = false;
  const f = document.getElementById('filter-input');
  if (f) f.value = '';
}

function onFilterInput() {
  userTypedFilter = true;
  filterText = document.getElementById('filter-input').value.trim().toLowerCase();
  renderCards();
}

// 分组包含关系：自身 + 所有子分组
function inGroupScope(itemGroup, path) {
  return itemGroup === path || itemGroup.indexOf(path + '/') === 0;
}

function getVisibleItems() {
  const kw = filterText;
  return allData.filter(item => {
    if (kw) {
      const name = (item.name || '').toLowerCase();
      const url = (item.url || '').toLowerCase();
      return name.includes(kw) || url.includes(kw);
    }
    return inGroupScope(normalizeGroup(item.group), activeGroup);
  });
}

// 从飞书/微信复制来的标题常带一串零宽格式字符（Cf 类），显示时先清掉，
// 否则“截断 20 字”会全是不可见字符，看起来像没有名称。
const INVISIBLE_RE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

function cleanName(s) {
  const t = String(s == null ? '' : s).replace(INVISIBLE_RE, '').replace(/\s+/g, ' ').trim();
  return t || '未命名书签';
}

// 搜索结果的日期列：id 是毫秒时间戳
function formatAddedDate(id) {
  const n = Number(id);
  if (!n || n < 1e11 || n > 6e12) return '—';
  const d = new Date(n);
  if (isNaN(d.getTime())) return '—';
  const p = x => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 按字符（而非字节/码元）截断，中文与 emoji 都不会截一半
function clipText(s, max, tail = '...') {
  const arr = Array.from(String(s == null ? '' : s));
  return arr.length > max ? arr.slice(0, max).join('') + tail : arr.join('');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }

// 当前视图要显示的书签 = 分组/搜索 + 检测结果筛选
// 「仅看失效 / 无法确认」是特殊视图：跨全库显示，不受当前分组限制
function getDisplayItems() {
  if (checkFilter !== 'all') {
    const kw = filterText;
    return allData.filter(it => {
      const r = checkResults[String(it.id)];
      if (!r || r.state !== checkFilter) return false;
      if (!kw) return true;
      const name = (it.name || '').toLowerCase();
      const url = (it.url || '').toLowerCase();
      return name.includes(kw) || url.includes(kw);
    });
  }
  return getVisibleItems();
}

// ---------- 检测结果徽标 ----------
const CHECK_STATE_INFO = {
  ok:      { cls: 'ok',      sym: '✓', label: '正常' },
  dead:    { cls: 'dead',    sym: '✕', label: '失效' },
  limited: { cls: 'limited', sym: '⊘', label: '受限（站点在线·反爬拦截）' },
  unknown: { cls: 'unknown', sym: '!', label: '无法确认' },
  skipped: { cls: 'skipped', sym: '–', label: '已跳过' },
};

// 检测原因的中文说明（tooltip 用）
const CHECK_REASON_TEXT = {
  not_found: '页面不存在',
  dns_not_found: '域名不存在（无法解析）',
  timeout: '超时',
  blocked: '站点在线，但拒绝自动访问（反爬 / 需验证）',
  rate_limited: '被限流（429）',
  server_error: '服务器错误',
  dns_error: '域名解析失败',
  refused: '连接被拒绝',
  ssl_error: '证书 / HTTPS 错误',
  reset: '连接被重置',
  disconnected: '服务器断开连接',
  bad_status: '服务器响应异常',
  canceled: '检测已停止',
  non_http: '非 http 链接',
  http_405: '服务器拒绝请求（405）',
  http_424: '依赖失败（424）',
  http_412: '前置条件失败（412）',
  http_418: '被网站拦截（418）',
  http_302: '重定向异常',
  http_400: '请求被拒绝（400）',
  http_406: '请求被拒绝（406）',
  http_408: '请求超时（408）',
};

function checkTipText(r) {
  const info = CHECK_STATE_INFO[r.state] || CHECK_STATE_INFO.unknown;
  const parts = [info.label];
  const rt = CHECK_REASON_TEXT[r.reason];
  if (r.reason && r.reason !== 'non_http' && r.reason !== 'not_found') {
    parts.push(rt || r.reason);
    if (r.code && !(rt && rt.includes(String(r.code)))) parts.push('HTTP ' + r.code);
  } else if (r.code) {
    parts.push('HTTP ' + r.code);
  }
  if (r.ms) parts.push(r.ms + 'ms');
  return parts.join(' · ');
}

function checkBadgeHtml(item) {
  const r = checkResults[String(item.id)];
  if (!r) return '';
  const info = CHECK_STATE_INFO[r.state] || CHECK_STATE_INFO.unknown;
  return `<span class="chk-badge ${info.cls}" title="${escapeAttr('链接检测：' + checkTipText(r))}">${info.sym}</span>`;
}

function renderCards() {
    const container = document.getElementById('cards');
    const items = getDisplayItems();
    const totalEl = document.getElementById('group-total');
    if (totalEl) totalEl.textContent = `${getGroupList().length} 组 · ${allData.length} 条`;

    const searching = !!filterText;
    const listMode = searching || viewMode === 'list';
    container.classList.toggle('card-grid', !listMode);
    container.classList.toggle('result-grid', listMode);
    container.classList.toggle('selecting', selectMode);

    if (!items.length) {
      let msg;
      if (checkFilter !== 'all') msg = `全库没有「${{ dead: '失效', limited: '受限', unknown: '无法确认' }[checkFilter] || checkFilter}」的书签`;
      else if (searching) msg = '没有找到匹配的书签';
      else msg = `「${activeGroup}」还没有书签，把卡片拖进来就能收进这个分组`;
      container.innerHTML = `<div class="empty-tip">${escapeHtml(msg)}</div>`;
      renderSelBar();
      return;
    }

    // 列表视图：搜索命中时固定用列表；未搜索时由「视图切换」决定
    if (listMode) {
      container.innerHTML = `
        <div class="result-head">
          ${selectMode ? '<span class="r-cell r-sel"></span>' : ''}
          <span class="r-cell">分组</span>
          <span class="r-cell">添加日期</span>
          <span class="r-cell">名称</span>
          <span class="r-cell">链接</span>
          <span class="r-cell r-ops"></span>
        </div>` + items.map(item => {
        const group = normalizeGroup(item.group);
        const url = item.url || '';
        const shortUrl = url.replace(/^https?:\/\//i, '');
        const name = cleanName(item.name);
        const key = String(item.id);
        const r = checkResults[key];
        const stateCls = (r && r.state !== 'ok') ? ` is-${r.state}` : '';
        const sel = selectedIds.has(key);
        return `
        <div class="result-row${sel ? ' selected' : ''}${stateCls}" data-id="${item.id}">
          ${selectMode ? `<span class="r-cell r-sel"><span class="sel-box${sel ? ' on' : ''}"></span></span>` : ''}
          <span class="r-cell r-group" title="${escapeAttr(group)}">${escapeHtml(clipText(group, 16))}</span>
          <span class="r-cell r-date">${formatAddedDate(item.id)}</span>
          <span class="r-cell r-name" title="${escapeAttr(name + '\n分组：' + group)}">${checkBadgeHtml(item)}${escapeHtml(clipText(name, 20))}</span>
          <a class="r-cell r-link" href="${escapeAttr(url)}" target="_blank"
             title="${escapeAttr(name + '\n' + url + '\n分组：' + group)}">
            <img class="r-icon" src="${escapeAttr(item.icon || '')}" alt=""
                 onerror="this.style.visibility='hidden'">
            <span class="r-url">${escapeHtml(clipText(shortUrl, 60))}</span>
          </a>
          <span class="r-cell r-ops">
            <button class="r-op" onclick="editLink(${item.id})" title="编辑">✏️</button>
            <button class="r-op" onclick="deleteLink(${item.id})" title="删除">🗑️</button>
          </span>
        </div>`;
      }).join('');
      renderSelBar();
      return;
    }

    container.innerHTML = items.map(item => {
      const url = item.url || '';
      const shortUrl = url.replace(/^https?:\/\//i, '');
      const group = normalizeGroup(item.group);
      const name = cleanName(item.name);
      const key = String(item.id);
      const r = checkResults[key];
      const stateCls = (r && r.state !== 'ok') ? ` is-${r.state}` : '';
      const sel = selectedIds.has(key);
      return `
            <div class="card${sel ? ' selected' : ''}${stateCls}" data-id="${item.id}" draggable="${selectMode ? 'false' : 'true'}">
                ${selectMode ? `<span class="sel-box${sel ? ' on' : ''}"></span>` : ''}
                <a href="${url}" target="_blank" class="card-link"
                   title="${escapeAttr(name + '\n' + url + '\n分组：' + group)}">
                    <img src="${item.icon}" class="card-icon" onerror="this.style.display='none'" onload="this.style.display='block'">
                    <div class="card-content">
                        <h3 class="card-title">${checkBadgeHtml(item)}${escapeHtml(name)}</h3>
                        <div class="card-url">${escapeHtml(shortUrl)}</div>
                    </div>
                </a>
                <div class="action-buttons">
                    <button class="edit-btn" onclick="editLink(${item.id})">✏️</button>
                    <button class="delete-btn" onclick="deleteLink(${item.id})">🗑️</button>
                </div>
       </div>`;
    }).join('');
    initDragAndDrop();   // 每次重新渲染卡片都重新绑定拖拽（否则切分组/搜索后拖拽失效）
    renderSelBar();
}

// ==================== 批量检测链接是否失效 ====================
async function loadCheckResults() {
  try {
    const r = await fetch(CHECK_API + '/results');
    if (!r.ok) return;
    const d = await r.json();
    checkResults = (d && d.results) || {};
    checkMeta = (d && d.summary && Object.keys(d.summary).length)
      ? { checked_at: d.checked_at || 0, summary: d.summary } : null;
  } catch (e) { /* 还没有检测结果属于正常情况 */ }
}

function formatStamp(sec) {
  const n = Number(sec);
  if (!n) return '';
  const d = new Date(n * 1000);
  if (isNaN(d.getTime())) return '';
  const p = x => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtEta(sec) {
  if (!sec || sec < 0) return '';
  if (sec < 60) return `${sec} 秒`;
  return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
}

function setCheckBtnText(t) {
  const el = document.getElementById('checkBtnText');
  if (el) el.textContent = t;
}

// 页面刷新后，若后台检测还在跑，接着轮询进度
async function resumeCheckPolling() {
  if (checkPollTimer) return;
  try {
    const r = await fetch(CHECK_API + '/progress');
    if (!r.ok) return;
    const p = await r.json();
    if (p && p.running) {
      updateCheckRunningUI(p);
      startCheckPolling();
    }
  } catch (e) {}
}

function startCheckPolling() {
  if (checkPollTimer) return;
  const tick = async () => {
    try {
      const r = await fetch(CHECK_API + '/progress');
      if (!r.ok) return;
      const p = await r.json();
      if (p.running) { updateCheckRunningUI(p); return; }
      clearInterval(checkPollTimer); checkPollTimer = null;
      setCheckBtnText('批量检测');
      await loadCheckResults();
      renderCheckBar();
      renderCards();
      if (p.error) tip('检测出错：' + p.error, 'error');
      else if (p.canceled) tip(`检测已停止：已检 ${p.done}/${p.total}`, 'warn');
      else tip(`检测完成：正常 ${p.ok} · 失效 ${p.dead} · 受限 ${p.limited || 0} · 无法确认 ${p.unknown}`, p.dead ? 'warn' : 'success');
    } catch (e) { /* 本地服务偶发抖动，下一轮再试 */ }
  };
  checkPollTimer = setInterval(tick, 1000);
  tick();
}

function updateCheckRunningUI(p) {
  const bar = document.getElementById('checkBar');
  if (!bar) return;
  const total = p.total || 0, done = p.done || 0;
  const pct = total ? Math.round(done / total * 100) : 0;
  bar.style.display = 'flex';
  bar.className = 'action-bar check-bar running';
  bar.innerHTML = `
    <span class="chk-sum">检测中 ${done}/${total}（${pct}%）</span>
    <span class="chk-mini ok">正常 ${p.ok || 0}</span>
    <span class="chk-mini dead">失效 ${p.dead || 0}</span>
    <span class="chk-mini limited">受限 ${p.limited || 0}</span>
    <span class="chk-mini unknown">无法确认 ${p.unknown || 0}</span>
    <div class="chk-progress"><i style="width:${pct}%"></i></div>
    <span class="chk-eta">${p.eta ? '剩余约 ' + fmtEta(p.eta) : ''}</span>
    <button class="chip" onclick="stopCheck()">停止</button>`;
  setCheckBtnText(`检测中 ${done}/${total}`);
}

function renderCheckBar() {
  const bar = document.getElementById('checkBar');
  if (!bar || checkPollTimer) return;   // 检测运行中由 updateCheckRunningUI 接管
  if (!checkMeta) { bar.style.display = 'none'; bar.innerHTML = ''; return; }
  const s = checkMeta.summary || {};
  const limitedN = s.limited || 0;
  bar.style.display = 'flex';
  bar.className = 'action-bar check-bar';
  bar.innerHTML = `
    <span class="chk-sum" title="「受限」= 站点在线，但服务器拒绝自动访问（反爬/需验证），无法据此判断单条链接死活">最近检测 ${escapeHtml(formatStamp(checkMeta.checked_at))} · 正常 ${s.ok || 0} · 失效 ${s.dead || 0} · 受限 ${limitedN} · 无法确认 ${s.unknown || 0} · 跳过 ${s.skipped || 0}</span>
    <button class="chip${checkFilter === 'all' ? ' on' : ''}" onclick="setCheckFilter('all')">全部</button>
    <button class="chip dead${checkFilter === 'dead' ? ' on' : ''}" onclick="setCheckFilter('dead')">仅看失效（${s.dead || 0}）</button>
    ${limitedN ? `<button class="chip limited${checkFilter === 'limited' ? ' on' : ''}" onclick="setCheckFilter('limited')">反爬受限（${limitedN}）</button>` : ''}
    <button class="chip unknown${checkFilter === 'unknown' ? ' on' : ''}" onclick="setCheckFilter('unknown')">无法确认（${s.unknown || 0}）</button>
    ${checkFilter !== 'all' ? '<span class="chk-hint">筛选结果跨全部分组显示</span>' : ''}
    <span class="chk-spacer"></span>
    <button class="chip" onclick="clearCheckResults()">清除结果</button>`;
}

function setCheckFilter(f) {
  checkFilter = (f === 'dead' || f === 'unknown' || f === 'limited') ? f : 'all';
  renderCheckBar();
  renderCards();
}

async function clearCheckResults() {
  try {
    const r = await fetch(CHECK_API + '/clear', { method: 'POST' });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '清除失败');
    checkResults = {}; checkMeta = null; checkFilter = 'all';
    renderCheckBar();
    renderCards();
    tip('已清除检测结果', 'success');
  } catch (e) { tip(e.message || '清除失败', 'error'); }
}

async function startBatchCheck() {
  if (checkPollTimer) { tip('检测正在进行中，请等它结束或点「停止」', 'info'); return; }
  const total = allData.length;
  if (!total) { tip('还没有书签可检测', 'warn'); return; }
  try {
    const r = await fetch(CHECK_API, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '启动失败');
    tip(`已开始后台检测 ${d.total || total} 条书签（${d.hosts || 0} 个域名），结果会显示在上方进度条`, 'success');
    startCheckPolling();
  } catch (e) { tip('检测启动失败：' + (e.message || e), 'error'); }
}

async function stopCheck() {
  try {
    await fetch(CHECK_API + '/stop', { method: 'POST' });
    tip('正在停止检测…', 'info');
  } catch (e) { tip('停止失败', 'error'); }
}

// ==================== 批量删除（选择模式） ====================
function toggleSelectMode() {
  selectMode = !selectMode;
  selectedIds.clear();
  const btn = document.getElementById('batchDelBtn');
  if (btn) btn.classList.toggle('active', selectMode);
  const txt = document.getElementById('batchDelText');
  if (txt) txt.textContent = selectMode ? '退出选择' : '批量删除';
  renderCards();
}

function toggleSelect(id) {
  const key = String(id);
  if (selectedIds.has(key)) selectedIds.delete(key); else selectedIds.add(key);
  const on = selectedIds.has(key);
  document.querySelectorAll(`#cards [data-id="${key}"]`).forEach(el => {
    el.classList.toggle('selected', on);
    const b = el.querySelector('.sel-box');
    if (b) b.classList.toggle('on', on);
  });
  renderSelBar();
}

function selectAllVisible() {
  getDisplayItems().forEach(it => selectedIds.add(String(it.id)));
  renderCards();
}

function selectAllFailed() {
  allData.forEach(it => {
    if ((checkResults[String(it.id)] || {}).state === 'dead') selectedIds.add(String(it.id));
  });
  renderCards();
}

function clearSelection() {
  selectedIds.clear();
  renderCards();
}

function renderSelBar() {
  const bar = document.getElementById('selBar');
  if (!bar) return;
  if (!selectMode) { bar.style.display = 'none'; bar.innerHTML = ''; return; }
  const n = selectedIds.size;
  let deadTotal = 0;
  allData.forEach(it => { if ((checkResults[String(it.id)] || {}).state === 'dead') deadTotal++; });
  bar.style.display = 'flex';
  bar.innerHTML = `
    <span class="sel-info">批量删除：已选 <b>${n}</b> 条</span>
    <button class="chip" onclick="selectAllVisible()">全选当前视图（${getDisplayItems().length}）</button>
    <button class="chip" onclick="selectAllFailed()"${deadTotal ? '' : ' disabled'}>全选失效（${deadTotal}）</button>
    <button class="chip" onclick="clearSelection()"${n ? '' : ' disabled'}>清空</button>
    <span class="chk-spacer"></span>
    <button class="chip danger solid" onclick="batchDeleteSelected()"${n ? '' : ' disabled'}>删除选中（${n}）</button>
    <button class="chip" onclick="toggleSelectMode()">退出</button>`;
}

async function batchDeleteSelected() {
  const ids = [...selectedIds];
  if (!ids.length) return;
  const names = ids.slice(0, 5).map(id => {
    const it = allData.find(x => String(x.id) === id);
    return it ? cleanName(it.name) : id;
  });
  if (window.JGY && JGY.confirm) {
    const ok = await JGY.confirm({
      title: '批量删除书签',
      message: `将删除 ${ids.length} 条书签：\n${names.join('、')}${ids.length > 5 ? ' …等' : ''}\n删除只影响本地；若要同步云端，删除后请再点「上传到云端」。`,
      confirmText: `删除 ${ids.length} 条`, cancelText: '取消', type: 'danger'
    });
    if (!ok) return;
  }
  try {
    const r = await fetch(server + '/batch-delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids })
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || '删除失败');
    ids.forEach(id => { delete checkResults[String(id)]; });
    selectedIds.clear();
    selectMode = false;
    const btn = document.getElementById('batchDelBtn');
    if (btn) btn.classList.remove('active');
    const txt = document.getElementById('batchDelText');
    if (txt) txt.textContent = '批量删除';
    tip(`已删除 ${d.deleted} 条书签`, 'success');
    await loadData();
  } catch (e) { tip('批量删除失败：' + (e.message || e), 'error'); }
}

// ==================== 拖拽：自定义拖拽影像 + FLIP 让位动画 ====================
let dragCtx = null;      // { card, grabDX, grabDY }
let follow = null;       // { raf, curX, curY, tx, ty }

// 浏览器要求 setDragImage 的节点必须在文档里，这里放一个屏幕外的透明 1px 方块
function dragGhostElement() {
  let el = document.getElementById('drag-ghost');
  if (!el) {
    el = document.createElement('div');
    el.id = 'drag-ghost';
    el.style.cssText = 'position:fixed;top:-1000px;left:-1000px;width:1px;height:1px;opacity:0;pointer-events:none;';
    document.body.appendChild(el);
  }
  return el;
}

function initDragAndDrop() {
  const wrap = document.getElementById('cards');
  if (!wrap) return;

  wrap.querySelectorAll('.card').forEach(card => {
    card.draggable = true;
    card.addEventListener('dragstart', onCardDragStart);
    card.addEventListener('dragend', onCardDragEnd);
  });

  // 容器级监听（用属性赋值，避免重复绑定）
  wrap.ondragover = onCardsDragOver;
  wrap.ondrop = e => { e.preventDefault(); };

  // 选择模式：捕获阶段拦截点击，点卡片/列表行 = 勾选，不跳转链接、不触发编辑/删除
  if (!wrap._selBound) {
    wrap._selBound = true;
    wrap.addEventListener('click', e => {
      if (!selectMode) return;
      const el = e.target.closest('.card, .result-row');
      if (!el || !el.dataset.id) return;
      e.preventDefault();
      e.stopPropagation();
      toggleSelect(el.dataset.id);
    }, true);
  }
}

function onCardDragStart(e) {
  if (selectMode) { e.preventDefault(); return; }   // 选择模式下不拖拽
  const card = e.currentTarget;
  const rect = card.getBoundingClientRect();
  dragCtx = { card, grabDX: e.clientX - rect.left, grabDY: e.clientY - rect.top };
  follow = { raf: null, curX: 0, curY: 0, tx: 0, ty: 0 };
  draggingCardId = card.dataset.id;
  groupDropDone = false;

  card.classList.add('dragging');
  card.style.transition = 'none';
  card.style.transform = 'translate3d(0, 0, 0) scale(1.03)';
  document.body.classList.add('dragging-active');

  // 关掉浏览器默认那个糊图影子，改成卡片本体跟着鼠标走
  e.dataTransfer.setDragImage(dragGhostElement(), 0, 0);
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', card.dataset.id);
}

function onCardsDragOver(e) {
  if (!dragCtx) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';

  aimFollow(e);
  if (filterText) return;          // 搜索结果不参与重排
  applyInsertion(e);
}

// 记录“应该贴到哪儿”，由 rAF 缓动追上去（dragover 触发频率低，直接跟会发涩）
function aimFollow(e) {
  const card = dragCtx.card;
  const r = card.getBoundingClientRect();
  const baseLeft = r.left - follow.curX;    // 去掉当前位移后的原始布局位置
  const baseTop = r.top - follow.curY;
  follow.tx = e.clientX - dragCtx.grabDX - baseLeft;
  follow.ty = e.clientY - dragCtx.grabDY - baseTop;
  if (!follow.raf) follow.raf = requestAnimationFrame(stepFollow);
}

function stepFollow() {
  if (!dragCtx || !follow) return;
  follow.curX += (follow.tx - follow.curX) * 0.22;
  follow.curY += (follow.ty - follow.curY) * 0.22;
  dragCtx.card.style.transform =
    `translate3d(${follow.curX.toFixed(2)}px, ${follow.curY.toFixed(2)}px, 0) scale(1.03)`;

  // 已经很接近目标就停，省电
  if (Math.abs(follow.tx - follow.curX) < 0.4 && Math.abs(follow.ty - follow.curY) < 0.4) {
    follow.curX = follow.tx; follow.curY = follow.ty;
    dragCtx.card.style.transform =
      `translate3d(${follow.curX.toFixed(2)}px, ${follow.curY.toFixed(2)}px, 0) scale(1.03)`;
    follow.raf = null;
    return;
  }
  follow.raf = requestAnimationFrame(stepFollow);
}

// 计算应该插到第几个位置（卡片是网格排列，先比行、再比列）
function computeInsertIndex(e) {
  const wrap = dragCtx.card.parentNode;
  const others = Array.from(wrap.querySelectorAll('.card')).filter(c => c !== dragCtx.card);
  for (let i = 0; i < others.length; i++) {
    const r = others[i].getBoundingClientRect();
    if (r.bottom < e.clientY - r.height * 0.15) continue;      // 整行都在鼠标上方
    if (e.clientY < r.top) return { idx: i, node: others[i] };  // 插在这一行前面
    if (e.clientY <= r.bottom && e.clientX < r.left + r.width / 2) {
      return { idx: i, node: others[i] };                       // 同一行，插在左半边卡片前
    }
  }
  return { idx: others.length, node: null };
}

function applyInsertion(e) {
  const wrap = dragCtx.card.parentNode;
  const { idx, node } = computeInsertIndex(e);
  const currentIdx = Array.from(wrap.children).indexOf(dragCtx.card);
  if (currentIdx === idx) return;

  // FLIP：先记录其它卡片的旧位置，动完 DOM 后再从旧位置滑到新位置
  const cards = Array.from(wrap.querySelectorAll('.card')).filter(c => c !== dragCtx.card);
  const firstRects = new Map(cards.map(c => [c, c.getBoundingClientRect()]));

  if (node) wrap.insertBefore(dragCtx.card, node);
  else wrap.appendChild(dragCtx.card);

  cards.forEach(c => {
    const before = firstRects.get(c);
    const after = c.getBoundingClientRect();
    const dx = before.left - after.left;
    const dy = before.top - after.top;
    if (!dx && !dy) return;
    c.style.transition = 'none';
    c.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
    c.style.zIndex = '1';
    requestAnimationFrame(() => {
      c.style.transition = 'transform 0.26s cubic-bezier(0.22, 0.75, 0.25, 1)';
      c.style.transform = '';
      c.style.zIndex = '';
    });
  });

  aimFollow(e);   // DOM 变了，重新贴合鼠标目标
}

function onCardDragEnd() {
  if (!dragCtx) return;
  const card = dragCtx.card;
  if (follow && follow.raf) cancelAnimationFrame(follow.raf);

  // 从“跟随位置”滑回它在网格里的真实位置
  card.classList.remove('dragging');
  document.body.classList.remove('dragging-active');
  card.style.transition = 'transform 0.24s cubic-bezier(0.22, 0.75, 0.25, 1)';
  card.style.transform = 'translate3d(0, 0, 0) scale(1)';
  setTimeout(() => {
    card.style.transition = '';
    card.style.transform = '';
  }, 260);

  const dropped = groupDropDone;
  dragCtx = null;
  follow = null;
  draggingCardId = null;
  groupDropDone = false;
  // 拖到分组上已经改成“换分组”了，就不要再重排顺序
  if (!dropped) saveNewOrder();
}

// 保存新顺序到服务器（只重排，服务端不会再删掉没传到的条目）
async function saveNewOrder() {
  if (filterText) return;   // 搜索结果是跨分组的混合列表，重排没有意义
  const visibleIds = Array.from(document.querySelectorAll('.card')).map(c => c.dataset.id);
  let k = 0;
  const fullIds = allData.map(item => {
    // 当前分组含子分组时，卡片里混着子孙分组的条目，按顺序回填同一个槽位
    if (inGroupScope(normalizeGroup(item.group), activeGroup)) {
      return visibleIds[k++] || String(item.id);
    }
    return String(item.id);
  });

  try {
    const response = await fetch(server + '/order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nod: fullIds })
    });
    if (!response.ok) throw new Error('保存失败');
    loadData();
  } catch (error) {
    console.error('保存顺序失败:', error);
    tip('顺序保存失败，请重试', 'error');
  }
}

// ---------- 分组下拉选项 ----------
function refreshGroupOptions(selected) {
  const select = document.getElementById('collectGroup');
  if (!select) return;
  const groups = getGroupList().map(g => g.name);
  if (!groups.includes('首页')) groups.unshift('首页');
  const options = groups.map(g =>
    `<option value="${escapeAttr(g)}" ${g === selected ? 'selected' : ''}>${escapeHtml(g)}</option>`
  ).join('');
  select.innerHTML = options + '<option value="__new__">＋ 新建分组…</option>';
  select.value = groups.includes(selected) ? selected : '__new__';
  toggleNewGroupInput(select.value === '__new__');
}

function toggleNewGroupInput(show) {
  const input = document.getElementById('newGroup');
  input.style.display = show ? 'block' : 'none';
  if (show) input.focus();
}

function resolveGroup() {
  const select = document.getElementById('collectGroup');
  if (select.value === '__new__') {
    return document.getElementById('newGroup').value.trim() || '首页';
  }
  return select.value || '首页';
}

async function addLink(newItem) {
try {
  const response = await fetch(server, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(newItem)
  });

  if (!response.ok) throw new Error('保存失败');
  loadData(); // 刷新列表
} catch (error) {
  alert(error.message);
}
}

async function deleteLink(id) {
  const item = allData.find(x => String(x.id) === String(id));
  const group = item ? normalizeGroup(item.group) : '';
  const name = item ? item.name : '';

  // 用站内自绘确认框（与「覆盖云端」同一套），不弹浏览器原生 confirm
  if (window.JGY && JGY.confirm) {
    const ok = await JGY.confirm({
      title: '删除书签',
      message: item
        ? `「${name}」（分组：${group}）会从本地书签中移除。若要连云端一起删掉，删完再点「上传到云端」。`
        : '这条书签会从本地书签中移除。',
      confirmText: '删除',
      cancelText: '保留',
      type: 'danger'
    });
    if (!ok) return;
  } else if (!confirm('确认删除此链接？')) {
    return;
  }

  try {
    const response = await fetch(server + '/' + id.toString(), {
      method: 'DELETE'
    });

    if (!response.ok) throw new Error('删除失败');
    if (typeof tip === 'function') tip('已删除该书签', 'success');
    loadData(); // 刷新列表
  } catch (error) {
    if (typeof tip === 'function') tip(error.message || '删除失败', 'error');
    else alert(error.message);
  }
}

// 使用百度搜索关键字，并打开新标签页
function handleSearch(e) {
    const keyword = document.getElementById('search-input').value.trim();
    if (!keyword) return;
    // 根据搜索引擎不同，使用不同的搜索语法
    const engine = document.getElementById('search-engine').value;
    let url = '';
    switch (engine) {
        case 'google':
            url = `https://www.google.com/search?q=${keyword}`;
            break;
        case 'bing':
            url = `https://www.bing.com/search?q=${keyword}`;
            break;
        case 'baidu':
            url = `https://www.baidu.com/s?wd=${keyword}`;
            break;
        case '360':
            url = `https://www.so.com/s?q=${keyword}`;
            break;
        default:
            url = `https://www.baidu.com/s?wd=${keyword}`;
            break;
    }
    window.open(url, '_blank');
    document.getElementById('search-input').value = '';
}


async function editLink(id) {
  // 获取原始数据
  const server_id = server + '/' + id.toString();
  const original = await fetch(server_id).then(r => r.json());

  const modal = document.getElementById("collectModal");
  modal.style.display = "block";

  const form = document.getElementById('collectForm');
  const textName = document.getElementById('collectName');
  const textUrl = document.getElementById('collectUrl');
  const textIcon = document.getElementById('collectIcon');
  const saveBtn = document.getElementById('saveBtn');
  textName.value = original.name;
  textUrl.value = original.url;
  textIcon.value = original.icon || '';
  refreshGroupOptions(normalizeGroup(original.group));

  // 修改表单提交逻辑
  saveBtn.onclick = async (e) => {
    e.preventDefault();
    const updatedItem = {
      name: textName.value,
      url: textUrl.value,
      icon: textIcon.value,
      group: resolveGroup(),
      id: original.id
    };
    try {
      const response = await fetch(server_id, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updatedItem)
      });

      if (!response.ok) throw new Error('更新失败!');
      loadData(); // 刷新列表
      textIcon.value = '';
      textName.value = '';
      textUrl.value = '';
      modal.style.display = "none";
      saveBtn.onclick = handleSubmitForFav;
    } catch (error) {
      alert(error.message);
    }
  };

  setTimeout(() => {textName.focus(); }, 300);

}

async function handleSubmitForFav(e) {
      e.preventDefault();
      const newItem = {
        name: document.getElementById('collectName').value.trim(),
        url: document.getElementById('collectUrl').value.trim(),
        icon: document.getElementById('collectIcon').value.trim() || null,
        group: resolveGroup(),
        id: Date.now()
      };

      if(!newItem.name || !newItem.url) {
        alert('名称和网址为必填项');
        return false;
      }
    addLink(newItem);
      clearForm();
      return false;
}

function clearForm(){
      document.getElementById('collectName').value = '';
       document.getElementById('collectUrl').value = '';
       document.getElementById('collectIcon').value = '';
       document.getElementById('newGroup').value = '';
       const picker = document.getElementById('tabPicker');
       if (picker) { picker.style.display = 'none'; picker.innerHTML = ''; }
       const prev = document.getElementById('iconPreview');
       if (prev) { prev.style.display = 'none'; prev.removeAttribute('src'); }
       autoIconTried = '';
       autoIconValue = '';
       refreshGroupOptions('首页');
       document.getElementById("collectModal").style.display = "none";
}

function toggleModal(action) {
  const modal = document.getElementById("collectModal");
  modal.style.display = action;
  if (action === 'block') refreshGroupOptions(activeGroup);
}

// 按下ESC关闭弹窗
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' || e.code === 'Escape') {
    clearForm();
  }
});

// 点击弹窗外部关闭弹窗
window.onclick = (e) =>
 {
 const modal = document.getElementById("collectModal");
  if (e.target == modal) {
    clearForm();
  }
}
