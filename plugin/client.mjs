// 北京银通先达内部管理系统（缺陷系统）后端客户端。
//
// 接口规律（实测确认）：
//   基址      http://<host>:<port>/nbglxt
//   鉴权      请求头 token（只认这个，JSESSIONID 不参与）；不带 User-Agent 时登录失败会丢 msg
//   列表      POST {模块}/{视图}/GetList      参数 page/rows/listview + search* 筛选
//   元数据    GET  {模块}/{视图}/MyList_PC
//   详情      POST {模块}/{视图}/View_PC       参数 id
//   编辑表单  GET  {模块}/{视图}/Edit_PC?id=
//   保存      POST {模块}/{视图}/Save          必须 multipart/form-data（urlencoded 会被拒）
//   改状态    POST /Task/Task_Log/Save + taskstatus   （页面「修改状态」弹窗；SubmitCheck 是审核流，对此无效）
//   日志      POST /Task/Task_Log/Save        要显式传 submittime/submitman
//   上传      POST /Common/UpFile             字段 files + isimage=true
//   附件      GET  /file/UpFile/...
//   码表      GET  /SystemManage/SM_CodeItem/GetCode.do?codeid=XX
//
// 核心表：Task（缺陷/需求/任务共用，type 区分：01 任务、02 缺陷、03 需求）、Project。

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';

export const WORKITEM_TYPES = { '01': '任务', '02': '缺陷', '03': '需求' };
export const STATUS = {
  '01': '待处理', '02': '待前端处理', '03': '待后端处理', '04': '待实施处理', '05': '处理中',
  '06': '待验证', '07': '验证不通过', '08': '验证通过', '09': '关闭', '10': '未处理', '11': '待更新后验证',
};
export const RESULT = {
  '01': '待处理', '02': '处理中', '03': '不予处理', '04': '延期处理', '05': '外部原因', '06': '需求变更',
  '07': '转需求', '08': '挂起', '09': '设计如此', '10': '无法复现', '11': '重复缺陷', '12': '通过',
};

const DEFAULT_HOST = '192.1.1.176';
const FALLBACK_HOST = '82.156.0.139';
const DEFAULT_PORT = 8031;

/** 这些错误说明"这个地址连不上"，可以换下一个地址；业务错误不该重试。 */
function isEndpointFailure(error) {
  const m = String(error?.message || '');
  return ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT'].includes(error?.code) ||
    /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ECONNRESET|请求超时|socket hang up/i.test(m);
}

// keep-alive：同一 host 复用 TCP 连接，省掉每次请求的握手（内网实测每请求可省几十 ms）。
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });

/** 有界并发 map：最多 limit 个同时在跑，结果按输入顺序返回。 */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export class YtxdClient {
  /**
   * @param {{host?:string, port?:number, fallbackHost?:string|null, fallbackPort?:number,
   *          token?:string, username?:string, password?:string, timeoutMs?:number, cacheFile?:string}} o
   */
  constructor(o = {}) {
    this.endpoints = [];
    const port = Number(o.port || DEFAULT_PORT);
    this.endpoints.push({ host: o.host || DEFAULT_HOST, port, baseUrl: `http://${o.host || DEFAULT_HOST}:${port}/nbglxt` });
    const fb = o.fallbackHost === undefined ? FALLBACK_HOST : o.fallbackHost;
    const fp = Number(o.fallbackPort || DEFAULT_PORT);
    if (fb && (fb !== this.endpoints[0].host || fp !== this.endpoints[0].port)) {
      this.endpoints.push({ host: fb, port: fp, baseUrl: `http://${fb}:${fp}/nbglxt` });
    }
    this.activeIndex = 0;
    this.token = o.token || '';
    this.username = o.username || '';
    this.password = o.password || '';
    this.timeoutMs = Number(o.timeoutMs || 30000);
    this.cacheFile = o.cacheFile || null;
    this._loginPromise = null;
    this._userPromise = null; // currentUser 进程内缓存（登录身份不会变）
    this._listMeta = null;    // asc 端 minId 分页元数据；业务行不缓存，避免状态陈旧
  }
  get baseUrl() { return this.endpoints[this.activeIndex].baseUrl; }
  get host() { return this.endpoints[this.activeIndex].host; }
  get port() { return this.endpoints[this.activeIndex].port; }
  get endpointList() { return this.endpoints.map((e) => `http://${e.host}:${e.port}`).join(' , '); }

  /** 确保有 token：已有的直接用；否则用账号密码登录并缓存。 */
  async ensureToken() {
    if (this.token) return this.token;
    if (!this.username || !this.password) {
      throw new Error(
        '未配置访问凭据。请在 magpie 插件设置里填 username/password（推荐，自动登录），或直接填 token。',
      );
    }
    if (this._loginPromise) return this._loginPromise;
    this._loginPromise = (async () => {
      const cached = this.#readCache();
      if (cached) { this.token = cached.token; return this.token; }
      return this.#freshLogin();
    })().finally(() => { this._loginPromise = null; });
    return this._loginPromise;
  }

  /** 强制重新登录（跳过缓存）。401 自愈也走这里。 */
  async #freshLogin() {
    const auth = await this.login(this.username, this.password);
    this.token = auth.token;
    this._userPromise = null;
    this._listMeta = null;
    this.#writeCache(auth);
    return this.token;
  }

  /** 丢弃当前 token（内存 + 缓存文件），下次 ensureToken 会重登。 */
  #invalidateToken() {
    this.token = '';
    this._userPromise = null;
    this._listMeta = null;
    if (!this.cacheFile) return;
    try { fs.unlinkSync(this.cacheFile); } catch { /* 不存在就算了 */ }
  }

  #readCache() {
    if (!this.cacheFile) return null;
    try {
      if (!fs.existsSync(this.cacheFile)) return null;
      const c = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (!c.token || Date.now() - Number(c.savedAt || 0) > 12 * 3600 * 1000) return null;
      return c;
    } catch { return null; }
  }
  #writeCache(auth) {
    if (!this.cacheFile) return;
    try {
      fs.writeFileSync(this.cacheFile, JSON.stringify({ ...auth, savedAt: Date.now() }, null, 2), 'utf8');
    } catch { /* 缓存失败不影响使用 */ }
  }

  /** 请求，带地址故障切换 + 401 自动重登（有账号密码时自愈，调用方无感知）。 */
  async request(path, options = {}) {
    let lastError;
    // 本次调用的 endpoint 前进状态必须是局部变量：并发请求不能互相改写同一次重试序列。
    let index = this.activeIndex;
    for (let attempt = 0; attempt < this.endpoints.length; attempt++) {
      const endpoint = this.endpoints[index];
      const sentToken = this.token; // 记录这次实际发出去的 token，供 401 判断是否已被别人刷新
      try {
        const result = await this.#requestOnce(path, options, endpoint);
        this.activeIndex = index;
        return result;
      } catch (error) {
        // session 过期：丢弃死 token，用账号密码重登后重试一次。
        // 并发下多个请求同时 401：第一个发起重登；其余等同一个 loginPromise，完成后统一用新 token 重试。
        if (error?.code === 'SESSION_EXPIRED' && this.username && this.password && !options._retriedAuth) {
          let lp = this._loginPromise;
          if (!lp && this.token === sentToken) {
            this.#invalidateToken();
            lp = this.#freshLogin().finally(() => { if (this._loginPromise === lp) this._loginPromise = null; });
            this._loginPromise = lp;
          }
          if (lp) await lp.catch(() => {});
          if (this.token && this.token !== sentToken) {
            return this.request(path, { ...options, _retriedAuth: true });
          }
        }
        lastError = error;
        if (!isEndpointFailure(error) || attempt === this.endpoints.length - 1) {
          if (isEndpointFailure(error) && this.endpoints.length > 1) {
            error.message = `${error.message}（已尝试：${this.endpointList}）`;
          }
          throw error;
        }
        index = (index + 1) % this.endpoints.length;
      }
    }
    throw lastError;
  }

  async #requestOnce(path, { method = 'GET', query = {}, body = null, raw = false, rawResponse = false, multipart = false, headers: extraHeaders = {} } = {}, endpoint = this.endpoints[this.activeIndex]) {
    const url = new URL(endpoint.baseUrl + path);
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, String(v));
    }
    const headers = {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': 'ytxd-defects-mcp/1.0',
      Referer: `http://${endpoint.host}:${endpoint.port}/`,
      ...extraHeaders,
    };
    if (this.token) headers.token = this.token;

    let payload = null;
    if (body !== null) {
      if (multipart && Buffer.isBuffer(body)) {
        // 上传已经按 multipart 组好二进制内容，不能转成表单字符串。
        payload = body;
      } else if (multipart) {
        const boundary = '----ytxd' + Date.now() + Math.random().toString(16).slice(2);
        const parts = [];
        for (const [k, v] of Object.entries(body)) {
          if (v === undefined || v === null) continue;
          parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v)}\r\n`);
        }
        payload = parts.join('') + `--${boundary}--\r\n`;
        headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
      } else {
        payload = new URLSearchParams();
        for (const [k, v] of Object.entries(body)) {
          if (v === undefined || v === null) continue;
          payload.append(k, String(v));
        }
        payload = payload.toString();
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      }
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    return new Promise((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http;
      const req = transport.request(
        { protocol: url.protocol, hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers, agent: url.protocol === 'https:' ? httpsAgent : httpAgent },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buffer = Buffer.concat(chunks);
            if (raw) return resolve({ status: res.statusCode, headers: res.headers, buffer });
            const text = buffer.toString('utf8');
            let json;
            try { json = JSON.parse(text); }
            catch { return reject(new Error(`响应不是 JSON (${res.statusCode}): ${text.slice(0, 200)}`)); }
            if (json && json.code !== undefined && json.code !== 200) {
              if (rawResponse) { json.headers = res.headers; return resolve(json); }
              if (json.code === 401) {
                const err = new Error(
                  '内部系统 session 已过期（token 失效）。若用的是 username/password 模式会自动重登；' +
                  '若只配了 token，请重新登录内部系统取新的 token。');
                err.code = 'SESSION_EXPIRED';
                return reject(err);
              }
              return reject(new Error(`后端返回 ${json.code}: ${json.msg || '(无消息)'}`));
            }
            if (rawResponse) json.headers = res.headers;
            resolve(json);
          });
        },
      );
      req.setTimeout(this.timeoutMs, () => req.destroy(new Error(`请求超时 ${this.timeoutMs}ms: ${path}`)));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async login(username, password) {
    const r = await this.request('/signin_vue', { method: 'POST', body: { username, userpwd: password }, rawResponse: true });
    const token = r?.token || r?.Token || r?.uid || r?.data?.token || null;
    if (!token) {
      throw new Error(`登录失败：${r?.msg || '响应中未包含 token'}。请确认账号密码是否正确。`);
    }
    return { token, cookie: (r.headers?.['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ') };
  }

  async list(module, view, params = {}) {
    const r = await this.request(`/${module}/${view}/GetList`, { method: 'POST', body: { page: 1, rows: 20, ...params } });
    const p = r?.data ?? {};
    const rows = Array.isArray(p.data) ? p.data : [];
    return { total: Number(p.total ?? rows.length), rows };
  }

  /**
   * 处理日志。后端 GetList 忽略所有按 taskid 的筛选参数（实测），只能按 id 倒序翻页找。
   * 页间并发预取（3 页一批），扫描到空页或 maxPages 为止。
   * 达到页数上限时 complete=false；找到一条日志不代表更早日志也已完整。
   */
  async logs(taskId, { maxPages = 6, pageSize = 500 } = {}) {
    const found = [];
    let pagesUsed = 0;
    let exhausted = false;
    const fetchPage = (page) => this.request('/Task/Task_Log/GetList', {
      method: 'POST', body: { page, rows: pageSize, sort: 'id', order: 'desc' },
    }).then((r) => ({ page, rows: r?.data?.data || [] }));

    for (let start = 1; start <= maxPages && !exhausted; start += 3) {
      const pages = [];
      for (let p = start; p < start + 3 && p <= maxPages; p++) pages.push(p);
      const results = await Promise.all(pages.map(fetchPage));
      for (const { page, rows } of results) {
        pagesUsed = Math.max(pagesUsed, page);
        if (!rows.length) { exhausted = true; continue; }
        for (const x of rows) if (String(x.taskid) === String(taskId)) found.push(x);
      }
    }
    found.sort((a, b) => Number(a.id) - Number(b.id));
    // taskid 与日志 id 不是严格同序，找到一条不能证明更早日志也已扫完。
    return { rows: found, complete: exhausted, pagesUsed };
  }

  async detail(id) {
    const r = await this.request('/Task/Task/View_PC', { method: 'POST', body: { id } });
    const fields = {};
    for (const row of r?.data?.tableJson ?? []) fields[row.field] = { label: row?.uiSchema?.label || row.field, value: row?.value ?? '' };
    return fields;
  }

  /** 编辑表单的当前值（保存时要整体回写）。 */
  async editForm(id) {
    const r = await this.request('/Task/Task/Edit_PC', { query: { id } });
    const kv = {};
    for (const f of r?.data?.tableJson ?? []) kv[f.field] = f.value ?? '';
    kv.id = String(id);
    return kv;
  }

  /** 列表接口里的那一行（含状态/处理结果/关闭标记，View_PC 没有这些）。 */
  async listRow(id) {
    // 后端不支持按 id 过滤（实测 searchid/id/searchtaskid 都被忽略），但 sort/order 生效。
    // 策略：desc 首页（新单直达）→ asc 首页（老单直达）→ 按有序页区间二分查找。
    const T = Number(id);
    if (!Number.isFinite(T)) return null;
    const fetchPage = async (page, order) => {
      const r = await this.request('/Task/Task/GetList', {
        method: 'POST', body: { page, rows: 200, listview: 'Task_MyList', sort: 'id', order },
      });
      return { rows: r?.data?.data || [], total: Number(r?.data?.total ?? 0) };
    };

    // desc 首页永远现拉：新单和最新状态都在这一页，不能吃缓存。
    const now = Date.now();
    const desc = await fetchPage(1, 'desc');
    if (!desc.rows.length) return null;
    const hitD = desc.rows.find((x) => Number(x.id) === T);
    if (hitD) return hitD;
    const maxId = Number(desc.rows[0]?.id);
    const lastPage = Math.max(1, Math.ceil(desc.total / 200));
    const descMin = Number(desc.rows[desc.rows.length - 1]?.id);
    if (T > maxId) {
      // 比列表最新 id 还大：可能是刚建/刚改还没入索引（实测有短暂延迟），等一下再试一次
      await new Promise((r) => setTimeout(r, 800));
      const again = await fetchPage(1, 'desc');
      return again.rows.find((x) => Number(x.id) === T) || null;
    }
    if (lastPage === 1 || (Number.isFinite(descMin) && T >= descMin)) return null;

    // asc 首页必须现取，状态可能刚变化；只缓存 minId 这种分页元数据，不缓存业务行。
    const asc = await fetchPage(1, 'asc');
    const minId = Number(asc.rows[0]?.id ?? descMin);
    this._listMeta = { at: now, minId };
    const hitA = asc.rows.find((x) => Number(x.id) === T);
    if (hitA) return hitA;
    if (T < minId) return null;
    const ascMax = Number(asc.rows[asc.rows.length - 1]?.id);
    if (Number.isFinite(ascMax) && T <= ascMax) return null; // 在 asc 首页区间内却没命中 → 不存在

    // 每页都是降序区间，按页码二分；不依赖 id 均匀分布，也不会漏掉偏移较大的中间段。
    let low = 2;
    let high = lastPage;
    while (low <= high) {
      const page = Math.floor((low + high) / 2);
      const { rows } = await fetchPage(page, 'desc');
      if (!rows.length) return null;
      const hit = rows.find((x) => Number(x.id) === T);
      if (hit) return hit;
      const pMax = Number(rows[0]?.id);
      const pMin = Number(rows[rows.length - 1]?.id);
      if (!Number.isFinite(pMax) || !Number.isFinite(pMin)) return null;
      if (T > pMax) high = page - 1;
      else if (T < pMin) low = page + 1;
      else return null; // 落在本页区间内却没命中 → 不存在
    }
    return null;
  }

  /** 保存缺陷（multipart，整体回写当前值 + 改动字段）。 */
  async save(id, changes) {
    const current = await this.editForm(id);
    const body = { ...current, ...changes, id: String(id), tablename: 'Task' };
    return this.request('/Task/Task/Save', { method: 'POST', body, multipart: true });
  }

  /** 兼容旧名：改状态。 */
  async submitCheck(id, taskstatus, result, options = {}) {
    return this.changeStatus(id, taskstatus, { result, ...options });
  }

  /** 当前时间，格式 yyyy-MM-dd HH:mm:ss（后端要这个格式）。 */
  #now() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  /**
   * 追加处理日志（纯记一笔，不改状态）。
   * 后端不会自动填 submittime/submitman，要显式传。
   */
  async addLog(taskId, description, workhours = '', submitman) {
    return this.request('/Task/Task_Log/Save', {
      method: 'POST', multipart: true,
      body: {
        taskid: String(taskId), description, workhours: String(workhours ?? ''),
        submittime: this.#now(), submitman: String(submitman || ''), tablename: 'Task_Log',
      },
    });
  }

  /**
   * 改状态 —— 对应页面上的「修改状态」弹窗。
   * 实测：走 Task_Log/Save，多带 taskstatus（可选 result）。后端会自动写一条
   * 「更新了状态 任务状态：xx」的日志，并把 description/workhours 一起记进去。
   * @param {string} taskstatus 目标状态码（见 STATUS）
   * @param {string} [result] 处理结果码（见 RESULT），可选
   * @param {string} [description] 这次处理的说明，进日志
   * @param {string|number} [workhours] 工时（分钟）
   */
  async changeStatus(taskId, taskstatus, { result, description = '', workhours = '', submitman } = {}) {
    const body = {
      taskid: String(taskId), taskstatus: String(taskstatus),
      description: description ? `<p>${String(description).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>')}</p>` : '',
      workhours: String(workhours ?? ''),
      submittime: this.#now(), submitman: String(submitman || ''), tablename: 'Task_Log',
    };
    if (result) body.result = String(result);
    return this.request('/Task/Task_Log/Save', { method: 'POST', body, multipart: true });
  }

  /**
   * 上传附件，返回服务端路径。
   * 后端按 isimage 区分：true 走图片路径（返回 /nbglxt/file/UpFile/...），不传只允许 pdf。
   */
  async upload(filename, buffer, mime = 'application/octet-stream', { isimage = true } = {}) {
    const boundary = '----ytxdup' + Date.now() + Math.random().toString(16).slice(2);
    const safeFilename = String(filename || 'file').replace(/["\r\n]/g, '_');
    const parts = [];
    if (isimage) {
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="isimage"\r\n\r\ntrue\r\n`));
    }
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${safeFilename}"\r\nContent-Type: ${mime}\r\n\r\n`,
    ));
    parts.push(buffer);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
    const payload = Buffer.concat(parts);
    const j = await this.request('/Common/UpFile', {
      method: 'POST', body: payload, multipart: true,
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    });
    // 实测形态：{ code:200, data:[{ url:"/UpFile/Video/xxx.png", ... }] }
    // 前端拼法："/nbglxt/file" + data[0].url
    const d = j?.data;
    let url = null;
    if (Array.isArray(d) && d.length) {
      const f = d[0];
      const rel = typeof f === 'string' ? f : (f.url || f.path || null);
      if (rel) url = rel.startsWith('/nbglxt/') ? rel : `/nbglxt/file${rel.startsWith('/') ? '' : '/'}${rel}`;
    } else if (typeof d === 'string') {
      url = d.startsWith('/nbglxt/') ? d : `/nbglxt/file${d.startsWith('/') ? '' : '/'}${d}`;
    }
    return { code: j.code, msg: j.msg, url, raw: d };
  }

  async codeItems(codeid) {
    const r = await this.request('/SystemManage/SM_CodeItem/GetCode.do', { query: { codeid } });
    return Array.isArray(r) ? r : [];
  }

  async download(path) {
    const rel = String(path || '').replace(/^\/nbglxt/, '').replace(/^\/+/, '');
    if (!rel) throw new Error('附件路径为空');
    const r = await this.request(`/${rel}`, { method: 'GET', raw: true });
    if (r.status !== 200) throw new Error(`附件下载失败 (${r.status}): ${rel}`);
    return r;
  }

  async currentUser() {
    // 登录身份进程内不变，缓存住；重登时会被清掉。
    if (!this._userPromise) {
      this._userPromise = this.request('/getSysUser', { query: { roleType: '', SystemStyleType: '01' } })
        .then((r) => r?.data ?? {})
        .catch((e) => { this._userPromise = null; throw e; });
    }
    return this._userPromise;
  }
}
