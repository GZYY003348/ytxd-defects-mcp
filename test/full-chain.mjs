// 全流程实测：通过 magpie tool（与 agent 完全相同的 MCP 调用通道）完成
// 建测试缺陷 → show → 改状态(预览→确认) → 记日志(带图) → 待验证 → 关闭 → 删除。
// 只操作标题带【MCP写接口验证-可删除】的临时数据，跑完即删。
// 运行前提：插件已配好账号密码并成功登录过（存在 token 缓存）。
// 用法：node test/full-chain.mjs [magpie.exe 路径]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { YtxdClient } from '../plugin/client.mjs';

const MAGPIE = process.argv[2] || path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'magpie', 'magpie.exe');
const CACHE = path.join(os.homedir(), '.config', 'magpie', 'plugins', 'node_modules', 'ytxd-defects-mcp', '.token-cache.json');
if (!fs.existsSync(CACHE)) { console.error('未找到插件 token 缓存，先在 magpie 里配好凭据并调用一次 get_system_info'); process.exit(1); }
const cache = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
const c = new YtxdClient({ token: cache.token });
const MARK = '【MCP写接口验证-可删除】';
let failures = 0;
const check = (l, ok, d) => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${l}${d ? ` — ${String(d).slice(0, 120)}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 走 magpie tool CLI —— 和 agent 的 MCP 调用同一条链路。 */
function tool(name, args = {}) {
  const argv = ['tool', `ytxd-defects-mcp_${name}`, '--json'];
  for (const [k, v] of Object.entries(args)) argv.push(`--${k}`, String(v));
  const out = execFileSync(MAGPIE, argv, { encoding: 'utf8', timeout: 90000 });
  // CLI 可能混入日志行，取第一个 { 或 [ 起的 JSON
  const i = out.search(/[{\[]/);
  const j = JSON.parse(out.slice(i));
  // --json 返回 MCP 信封 {content:[{text:"..."}]}，解出工具真正的返回值
  if (Array.isArray(j?.content) && typeof j.content[0]?.text === 'string') {
    try { return JSON.parse(j.content[0].text); } catch { return j.content[0].text; }
  }
  return j;
}

let id = null;
try {
  const proj = (await c.list('Project', 'Project', { page: 1, rows: 1, listview: 'Project_MyList' })).rows[0];
  const me = await c.currentUser();
  id = (await c.request('/Task/Task/Save', { method: 'POST', multipart: true, body: {
    tablename: 'Task', type: '02', name: `${MARK} 全链路 ${Date.now()}`, description: '<p>临时测试数据，跑完即删</p>',
    projid: String(proj.projid), userid: String(me.userId), priority: '03', problemsource: '测试', functionalmodule: 'MCP',
  } })).data;
  console.log('测试缺陷 id =', id);

  console.log('\n=== 1. show_workitem（agent 通道）===');
  const shown = tool('show_workitem', { id });
  check('展示标题', String(shown.title || '').includes(MARK), shown.title);
  check('初始状态 待处理', shown.status === '待处理', shown.status);

  console.log('\n=== 2. 改状态：不带 confirmed → 只预览 ===');
  const pv = tool('update_workitem_status', { id, status: '05', description: '已修复：全链路测试', workHours: 30 });
  check('返回 preview', pv.mode === 'preview', JSON.stringify(pv.willChange));
  await sleep(500);
  check('预览后状态未变', tool('show_workitem', { id }).status === '待处理');

  console.log('\n=== 3. confirmed=true → 真改状态 ===');
  const ex = tool('update_workitem_status', { id, status: '05', description: '已修复：全链路测试', workHours: 30, confirmed: true });
  check('executed 且 saved', ex.mode === 'executed' && ex.result?.saved, JSON.stringify(ex).slice(0, 150));
  await sleep(800);
  const s3 = tool('show_workitem', { id });
  check('状态变 处理中', s3.status === '处理中', s3.status);
  check('自动记了状态日志', (s3.logs || []).some((l) => /处理中/.test(l.operate || '') && /全链路测试/.test(l.description || '')));

  console.log('\n=== 4. add_workitem_log 带图（预览 → 确认）===');
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const lp = tool('add_workitem_log', { id, description: '补充截图：全链路测试', images: png, workHours: 10 });
  check('日志预览', lp.mode === 'preview');
  const le = tool('add_workitem_log', { id, description: '补充截图：全链路测试', images: png, workHours: 10, confirmed: true });
  check('日志写入且图片上传', le.mode === 'executed' && le.result?.saved && le.result?.uploaded?.length === 1, JSON.stringify(le.result).slice(0, 150));
  await sleep(800);
  const s4 = tool('show_workitem', { id });
  check('日志含图片', (s4.logs || []).some((l) => l.images?.length > 0), `logs=${s4.logs?.length}`);

  console.log('\n=== 5. 06 待验证 + result 12 通过 ===');
  tool('update_workitem_status', { id, status: '06', result: '12', description: '测试通过', confirmed: true });
  await sleep(800);
  check('状态 待验证', tool('show_workitem', { id }).status === '待验证');

  console.log('\n=== 6. 09 关闭 ===');
  tool('update_workitem_status', { id, status: '09', description: '验证通过，关闭', confirmed: true });
  await sleep(800);
  const s6 = tool('show_workitem', { id });
  check('状态 关闭', s6.status === '关闭', s6.status);
  console.log('\n完整日志时间线:');
  for (const l of s6.logs || []) console.log(`  ${l.time || ''} ${l.by || ''} [${l.workHours || '-'}min] ${(l.operate || '').slice(0, 40)} ${l.description ? '| ' + l.description.slice(0, 30) : ''} ${l.images?.length ? '| 有图' : ''}`);
} catch (e) { failures++; console.error('异常:', e.message); }
finally {
  if (id) {
    await c.request('/Task/Task/Delete', { method: 'POST', body: { id: String(id), tablename: 'Task' }, multipart: true });
    await sleep(800);
    const remain = (await c.list('Task', 'Task', { page: 1, rows: 10, listview: 'Task_MyList', searchname: MARK, type: '02' })).rows.filter((x) => String(x.id) === String(id));
    check('测试缺陷已删除', remain.length === 0, remain.length ? `仍在！id=${id}` : `id=${id} 已删除`);
  }
}
console.log(`\n${failures === 0 ? '全部通过' : `${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);
