// 银通内部缺陷系统 —— magpie 插件。
//
// 用法（同事一键安装）：
//   magpie plugin add github:GZYY003348/ytxd-defects-mcp
// 然后在 magpie › 设置 › 插件 › ytxd-defects 里填账号密码。
//
// 工具分两类：
//   只读  list_projects / list_workitems / get_workitem / list_users / list_statuses / download_attachment / get_system_info
//   写    show_workitem / add_workitem_log / update_workitem_status / update_workitem
//
// 写工具都带 confirmed 参数（默认 false）：不带 true 时不执行，只返回变更预览。
// confirmed 是显式调用约束，不能替代宿主或用户的真实授权。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { YtxdClient, WORKITEM_TYPES, STATUS, RESULT, mapLimit } from './client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_FILE = path.join(__dirname, '..', '.token-cache.json');

const WORKITEM_EDIT_FIELDS = new Set(['name', 'priority', 'severity', 'expectedtime', 'functionalmodule']);

/** 处理缺陷时建议的工作流；只提供提示，不判断 Agent 是否存在或已注册。 */
const WORKFLOW = [
  '处理一条缺陷/需求时，严格按以下顺序，每一步问完都等使用者回答，不要自作主张往下走：',
  '1. 先调 show_workitem 把这条原原本本展示给使用者（标题、描述、附件、处理日志），确认改的是哪条。',
  '2. 改代码。',
  '3. 改完后【一次性】问两个问题：「需要我跑测试吗？」「需要我验证测试结果吗？」',
  '   - 两个都要 → 跑测试 → 验证 → 之后不再问这两步。',
  '   - 只要测试 → 跑测试 → 再问「要验证结果吗？」→ 按答执行。',
  '   - 只要验证 → 先回头确认「测试还跑吗？」→ 按答执行 → 再验证。（验证的前提是有测试，不能跳过）',
  '   - 都不要 → 直接进第 4 步。',
  '4. 测试与验证都通过后（或使用者跳过了），问：「按什么状态关闭这条？」并给出建议（一般是「待验证」或「关闭」），',
  '   由使用者决定状态。使用者确认后，先调 update_workitem_status(confirmed: false) 拿预览，',
  '   把预览给使用者看，再调 update_workitem_status(confirmed: true) 真正执行。',
  '5. 最后问一句：「要不要在处理日志里记一笔本次改动？」要的话同样先预览再执行。',
].join('\n');

function validateWorkItemChanges(changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length) {
    throw new Error('changes 至少要包含一个待修改字段');
  }
  const invalid = Object.keys(changes).filter((key) => !WORKITEM_EDIT_FIELDS.has(key));
  if (invalid.length) throw new Error(`不支持的字段: ${invalid.join(', ')}；可用字段: ${[...WORKITEM_EDIT_FIELDS].join(', ')}`);
  return changes;
}

/** 从 HTML 描述里抽纯文本和图片。 */
function parseRichText(html) {
  const text = String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n').trim();
  const images = [];
  const seen = new Set();
  const re = /<img[^>]+src=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const url = m[1];
    if (url && !seen.has(url)) { seen.add(url); images.push(url); }
  }
  return { text, images };
}

function normalizeWorkItem(row) {
  return {
    id: row.id, type: row.type ?? null, typeName: row.typename ?? WORKITEM_TYPES[row.type] ?? null,
    taskNo: row.taskno || null, title: row.name ?? '', projectId: row.projid ?? null, projectName: row.projectname ?? null,
    owner: row.useridname ?? null, ownerId: row.userid ?? null,
    status: row.taskstatusname ?? null, statusCode: row.taskstatus ?? null,
    priority: row.priorityname ?? null, severity: row.severityname ?? null, defectType: row.defecttypename ?? null,
    result: row.resultname ?? null, functionalModule: row.functionalmodule ?? null,
    expectedTime: row.expectedtime ?? null, submittedBy: row.submitmanname ?? null, submittedAt: row.submittime ?? null,
    closed: row.closedname ?? null, isOverdue: row.overtime === 'true',
  };
}

/** 把文件路径或 dataURL 读成 buffer。 */
async function readImage(src) {
  if (typeof src !== 'string' || !src) return null;
  const dataUrl = src.match(/^data:(image\/\w+);base64,(.+)$/);
  if (dataUrl) return { buffer: Buffer.from(dataUrl[2], 'base64'), mime: dataUrl[1], filename: `paste.${dataUrl[1].split('/')[1]}` };
  const p = path.resolve(src.replace(/^file:\/\//, ''));
  if (!fs.existsSync(p)) throw new Error(`图片不存在: ${p}`);
  const ext = path.extname(p).slice(1).toLowerCase() || 'png';
  const mime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[ext] || 'image/png';
  return { buffer: fs.readFileSync(p), mime, filename: path.basename(p) };
}

/** 构造工具集。magpie 调插件工厂时传 (input, options)，凭据在第二个参数里。 */
export const YtxdTools = async (_input = {}, options = {}) => {
  const client = new YtxdClient({
    host: options.host || undefined,
    port: options.port || undefined,
    fallbackHost: options.fallbackHost ?? undefined,
    token: options.token || undefined,
    username: options.username || undefined,
    password: options.password || undefined,
    cacheFile: CACHE_FILE,
  });
  const ready = async () => { await client.ensureToken(); return client; };

  /** 把预览/执行结果包装成工具返回值。 */
  const gated = (action, summary, execute) => async (args) => {
    if (!args.confirmed) {
      return {
        mode: 'preview',
        action,
        willChange: summary(args),
        next: '把上面这份预览给使用者看，等使用者确认后，带 confirmed: true 再调一次才会真正执行。',
      };
    }
    const result = await execute(args);
    return { mode: 'executed', action, result };
  };

  return {
    tool: {
      // ───────────── 只读 ─────────────
      list_projects: {
        description: '列出内部缺陷系统里的全部合同项目。返回 projectId，供 list_workitems 筛选。',
        args: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '按项目名称或编号模糊过滤' },
            rows: { type: 'number', description: '返回条数上限，默认 50' },
          },
        },
        async execute(args) {
          const c = await ready();
          const { total, rows } = await c.list('Project', 'Project', {
            page: 1, rows: Math.min(args.rows || 50, 200), listview: 'Project_MyList',
            ...(args.keyword ? { searchprojname: args.keyword } : {}),
          });
          return {
            total,
            projects: rows.map((r) => ({
              projectId: r.projid, name: r.projname, code: r.projno ?? null, type: r.projecttypename ?? null,
              status: r.projstatusname ?? null, manager: r.useridname ?? null,
              startTime: r.starttime ?? null, endTime: r.endtime ?? null,
            })),
          };
        },
      },

      list_workitems: {
        description:
          '查询工作项列表。缺陷/需求/任务共用一张表，用 type 区分：02 缺陷、03 需求、01 任务，不传返回全部。' +
          '支持按项目、状态、关键字、责任人筛选。',
        args: {
          type: 'object',
          properties: {
            type: { type: 'string', description: '01=任务 02=缺陷 03=需求' },
            projectId: { type: 'number', description: '项目 projid（来自 list_projects）' },
            keyword: { type: 'string', description: '按编号或标题模糊过滤' },
            status: { type: 'string', description: '状态码，见 list_statuses' },
            ownerId: { type: 'number', description: '责任人 userid，见 list_users' },
            result: { type: 'string', description: '处理结果码，见 list_statuses' },
            rows: { type: 'number', description: '每页条数，默认 20，最大 200' },
            page: { type: 'number', description: '页码，默认 1' },
          },
        },
        async execute(args) {
          const c = await ready();
          const p = { page: args.page || 1, rows: Math.min(args.rows || 20, 200), listview: 'Task_MyList', order: 'desc', sort: 'id' };
          if (args.type) p.type = args.type;
          if (args.projectId) p.projid = args.projectId;
          if (args.status) p.searchtaskstatus = args.status;
          if (args.ownerId) p.searchuserid = args.ownerId;
          if (args.result) p.searchresult = args.result;
          if (args.keyword) { p.searchtaskno = args.keyword; p.searchname = args.keyword; }
          const { total, rows } = await c.list('Task', 'Task', p);
          return { total, page: p.page, items: rows.map(normalizeWorkItem) };
        },
      },

      get_workitem: {
        description: '读取单个工作项的详情（正文纯文本、附件、责任人等）。只需要快速看一眼时用这个；要处理一条缺陷请用 show_workitem。',
        args: {
          type: 'object',
          properties: { id: { type: 'number', description: '工作项 id' } },
          required: ['id'],
        },
        async execute(args) {
          const c = await ready();
          const f = await c.detail(args.id);
          const v = (k) => f[k]?.value ?? '';
          const parsed = parseRichText(v('description'));
          return {
            id: args.id, taskNo: v('taskno') || null, title: v('name'), type: v('type'),
            description: parsed.text, images: parsed.images,
            owner: v('userid') || null, submitter: v('submitman') || null, submittedAt: v('submittime') || null,
            expectedTime: v('expectedtime') || null, priority: v('priority') || null,
            severity: v('severity') || null, defectType: v('defecttype') || null,
            functionalModule: v('functionalmodule') || null,
          };
        },
      },

      list_users: {
        description: '系统人员字典（userId、姓名、部门），用于按责任人筛选。',
        args: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '按姓名或部门过滤' },
            rows: { type: 'number', description: '上限，默认 50' },
          },
        },
        async execute(args) {
          const c = await ready();
          const r = await c.request('/SystemManage/SM_Users/GetListForCombobox', { method: 'POST', body: { page: 1, rows: args.rows || 50 } });
          const list = Array.isArray(r) ? r : [];
          const kw = args.keyword ? String(args.keyword).toLowerCase() : null;
          const users = list
            .filter((u) => !kw || String(u.truename || '').toLowerCase().includes(kw) || String(u.departmentidname || '').toLowerCase().includes(kw))
            .map((u) => ({ userId: u.userid, name: u.truename, department: u.departmentidname || null }));
          return { count: users.length, users };
        },
      },

      list_statuses: {
        description: '工作项的码表：status 状态(TL)、result 处理结果(TM)、severity 严重程度(TW)、problemSource 问题来源(TT)。',
        args: { type: 'object', properties: {} },
        async execute() {
          const c = await ready();
          const entries = Object.entries({ status: 'TL', result: 'TM', severity: 'TW', problemSource: 'TT' });
          const results = await Promise.all(entries.map(async ([k, id]) => {
            try { return [k, (await c.codeItems(id)).map((x) => ({ code: x.code, label: x.description }))]; }
            catch (e) { return [k, { error: e.message }]; }
          }));
          return Object.fromEntries(results);
        },
      },

      download_attachment: {
        description: '下载缺陷正文里的图片等附件，返回 base64。path 取自 show_workitem / get_workitem 返回的 images。',
        args: {
          type: 'object',
          properties: { path: { type: 'string', description: '附件路径，形如 /nbglxt/file/UpFile/...' } },
          required: ['path'],
        },
        async execute(args) {
          const c = await ready();
          const r = await c.download(args.path);
          return {
            filename: args.path.split('/').pop(),
            contentType: r.headers['content-type'] || 'application/octet-stream',
            size: r.buffer.length,
            base64: r.buffer.toString('base64'),
          };
        },
      },

      get_system_info: {
        description: '连接状态与数据概览：当前地址、登录角色、各类工作项总数、各项目缺陷分布。用来确认插件是否配好了。',
        args: {
          type: 'object',
          properties: { includeProjectBreakdown: { type: 'boolean', description: '是否按项目统计，默认 true' } },
        },
        async execute(args) {
          const c = await ready();
          const [user, countEntries, projectsRes] = await Promise.all([
            c.currentUser(),
            Promise.all(Object.entries(WORKITEM_TYPES).map(async ([code, label]) =>
              [label, (await c.list('Task', 'Task', { page: 1, rows: 1, type: code })).total])),
            args.includeProjectBreakdown !== false
              ? c.list('Project', 'Project', { page: 1, rows: 200, listview: 'Project_MyList' })
              : Promise.resolve(null),
          ]);
          const info = {
            endpoint: c.baseUrl, endpoints: c.endpointList, authenticated: true,
            user: { name: user.truename || null, roles: (user.roles || []).map((r) => r.name || r.code), loginTime: user.loginTime || null },
            counts: Object.fromEntries(countEntries),
          };
          if (projectsRes) {
            // 每个项目两条计数（缺陷/需求），有界并发 8，避免串行几十秒
            const jobs = [];
            for (const p of projectsRes.rows) {
              jobs.push({ p, kind: 'defects', type: '02' });
              jobs.push({ p, kind: 'demands', type: '03' });
            }
            const totals = await mapLimit(jobs, 8, (j) =>
              c.list('Task', 'Task', { page: 1, rows: 1, projid: j.p.projid, type: j.type }).then((r) => r.total));
            const byProj = new Map();
            jobs.forEach((j, i) => {
              if (!byProj.has(j.p.projid)) byProj.set(j.p.projid, { projectId: j.p.projid, name: j.p.projname, defects: 0, demands: 0 });
              byProj.get(j.p.projid)[j.kind] = totals[i];
            });
            info.projectBreakdown = [...byProj.values()].sort((a, b) => b.defects - a.defects);
          }
          return info;
        },
      },

      // ───────────── 写（带确认） ─────────────
      show_workitem: {
        description:
          '【处理一条缺陷/需求时的第一步】把这条工作项原原本本呈现给使用者：标题、描述全文、所有附件图片（列出路径，可用 download_attachment 查看）、' +
          '处理日志及完整性标记。不改任何数据。\n\n' + WORKFLOW,
        args: {
          type: 'object',
          properties: { id: { type: 'number', description: '工作项 id' } },
          required: ['id'],
        },
        async execute(args) {
          const c = await ready();
          // 详情 / 列表行(状态等) / 日志 三路互不依赖，并发取
          const [f, metaRow, logsRes] = await Promise.all([
            c.detail(args.id),
            c.listRow(args.id),
            c.logs(args.id),
          ]);
          const v = (k) => f[k]?.value ?? '';
          const parsed = parseRichText(v('description'));
          // 状态/处理结果/关闭标记不在 View_PC 里，从列表接口取
          const meta = metaRow || {};
          const { rows: logs, complete } = logsRes;
          return {
            id: args.id,
            taskNo: v('taskno') || meta.taskno || null,
            title: v('name'),
            type: v('type'),
            status: meta.taskstatusname || STATUS[meta.taskstatus] || null,
            statusCode: meta.taskstatus || null,
            result: meta.resultname || null,
            closed: meta.closedname || null,
            owner: v('userid') || meta.useridname || null,
            priority: v('priority') || null,
            severity: v('severity') || meta.severityname || null,
            defectType: v('defecttype') || meta.defecttypename || null,
            functionalModule: v('functionalmodule') || null,
            problemSource: v('problemsource') || null,
            expectedTime: v('expectedtime') || null,
            submittedBy: v('submitman') || meta.submitmanname || null,
            submittedAt: v('submittime') || meta.submittime || null,
            description: parsed.text,
            images: parsed.images,
            logs: logs.map((l) => ({
              time: l.submittime || null, by: l.submitmanname || null, workHours: l.workhours || null,
              operate: String(l.operate || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim() || null,
              description: parseRichText(l.description).text || null,
              images: parseRichText(l.description).images.filter((u) => u && !u.startsWith('data:')),
            })),
            logsComplete: complete,
            logsNote: complete ? undefined : `只扫描了日志列表最近 ${logsRes.pagesUsed} 页，更早日志可能未包含。`,
            reminder: '已展示完毕。接下来按工作流：改代码 → 一次性问「要不要测试」「要不要验证结果」→ 等使用者回答。',
          };
        },
      },

      add_workitem_log: {
        description:
          '给工作项追加一条处理日志（文字 + 可选图片 + 工时）。' +
          '不带 confirmed 时只返回预览，不写入；使用者看过预览确认后，带 confirmed: true 再调一次才真正写入。',
        args: {
          type: 'object',
          properties: {
            id: { type: 'number', description: '工作项 id' },
            description: { type: 'string', description: '日志正文，纯文本即可（会转成 HTML）' },
            images: { type: 'array', items: { type: 'string' }, description: '可选，图片的本地路径或 dataURL，会先上传再贴进日志' },
            workHours: { type: 'number', description: '可选，本次耗时（分钟）' },
            confirmed: { type: 'boolean', description: '必须显式传 true 才会真正写入' },
          },
          required: ['id', 'description'],
        },
        execute: gated(
          'add_workitem_log',
          (a) => ({ id: a.id, willWrite: { description: a.description, images: a.images?.length || 0, workHours: a.workHours ?? null } }),
          async (a) => {
            const c = await ready();
            let html = `<p>${String(a.description).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>')}</p>`;
            const uploaded = [];
            const failed = [];
            for (const src of a.images || []) {
              const img = await readImage(src);
              if (!img) { failed.push({ src, reason: '读不到' }); continue; }
              const up = await c.upload(img.filename, img.buffer, img.mime);
              if (up.url) { html += `<p><img src="${up.url}"/></p>`; uploaded.push(up.url); }
              else failed.push({ src, reason: `上传返回里没有路径: ${JSON.stringify(up.raw).slice(0, 100)}` });
            }
            const me = await c.currentUser();
            const r = await c.addLog(a.id, html, a.workHours ?? '', me.userId);
            return { saved: r?.code === 200, uploaded, failed, response: r };
          },
        ),
      },

      update_workitem_status: {
        description:
          '修改工作项的状态 / 处理结果（对应页面上的「修改状态」弹窗，会自动写一条带工时和说明的日志）。' +
          '这是【关闭缺陷】用的工具。状态由使用者决定，AI 只能给建议（改完代码建议「05 处理中」，测试通过建议「06 待验证」，使用者确认验证过建议「09 关闭」）。' +
          '不带 confirmed 时只返回预览；使用者看过预览确认后，带 confirmed: true 再调一次才真正执行。',
        args: {
          type: 'object',
          properties: {
            id: { type: 'number', description: '工作项 id' },
            status: { type: 'string', description: '目标状态码：05=处理中 06=待验证 08=验证通过 09=关闭 07=验证不通过。完整见 list_statuses' },
            result: { type: 'string', description: '可选，处理结果码：02=处理中 12=通过 03=不予处理 等。完整见 list_statuses' },
            description: { type: 'string', description: '这次处理的说明，会写进日志。建议写清做了什么' },
            workHours: { type: 'number', description: '可选，本次耗时（分钟）' },
            ownerId: { type: 'number', description: '可选，同时改责任人（转给谁）' },
            confirmed: { type: 'boolean', description: '必须显式传 true 才会真正执行' },
          },
          required: ['id', 'status'],
        },
        execute: gated(
          'update_workitem_status',
          (a) => ({
            id: a.id,
            willChange: {
              status: `${a.status}=${STATUS[a.status] || '?'}`,
              ...(a.result ? { result: `${a.result}=${RESULT[a.result] || '?'}` } : {}),
              ...(a.description ? { log: a.description } : {}),
              ...(a.workHours ? { workHours: a.workHours } : {}),
              ...(a.ownerId ? { ownerId: a.ownerId } : {}),
            },
          }),
          async (a) => {
            const c = await ready();
            const me = await c.currentUser();
            const r = await c.changeStatus(a.id, a.status, {
              result: a.result, description: a.description || '', workhours: a.workHours ?? '', submitman: me.userId,
            });
            const result = { saved: r?.code === 200, status: STATUS[a.status] || a.status, response: r };
            if (a.ownerId) {
              try {
                const ownerResponse = await c.save(a.id, { userid: String(a.ownerId) });
                result.ownerSaved = ownerResponse?.code === 200;
                result.ownerResponse = ownerResponse;
              } catch (error) {
                result.ownerSaved = false;
                result.ownerError = error.message;
              }
              result.partial = result.saved && !result.ownerSaved;
            }
            return result;
          },
        ),
      },

      update_workitem: {
        description:
          '修改工作项的其它字段（优先级、严重程度、期望完成时间、标题等）。' +
          '不带 confirmed 时只返回预览（当前值 → 新值）；使用者确认后带 confirmed: true 再调一次才真正执行。',
        args: {
          type: 'object',
          properties: {
            id: { type: 'number', description: '工作项 id' },
            changes: {
              type: 'object',
              description: '要改的字段，key 用系统字段名：name 标题、priority 优先级码、severity 严重程度码、expectedtime 期望完成时间(YYYY-MM-DD)、functionalmodule 功能模块',
            },
            confirmed: { type: 'boolean', description: '必须显式传 true 才会真正执行' },
          },
          required: ['id', 'changes'],
        },
        execute: gated(
          'update_workitem',
          (a) => ({ id: a.id, willChange: validateWorkItemChanges(a.changes) }),
          async (a) => {
            const changes = validateWorkItemChanges(a.changes);
            const c = await ready();
            const r = await c.save(a.id, changes);
            return { saved: r?.code === 200, changes, response: r };
          },
        ),
      },
    },
  };
};

export default YtxdTools;
