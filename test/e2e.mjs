// 端到端：通过插件工具层完成"建 → 展示 → 记日志 → 改状态(预览→确认) → 删除"。
// 验证的是最终产品，不是 client 内部。全程 try/finally 清理。
// 需要同目录上有 config.json（含 token）或设 YTXD_TOKEN 环境变量。
import fs from 'node:fs';
import { YtxdTools } from '../plugin/index.mjs';
import { YtxdClient } from '../plugin/client.mjs';

const cfgPath = new URL('../config.json', import.meta.url);
const cfg = fs.existsSync(cfgPath)
  ? JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''))
  : { token: process.env.YTXD_TOKEN || '' };
const MARK = '【MCP写接口验证-可删除】';
let failures = 0;
const check = (l, ok, d) => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${l}${d ? ` — ${d}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { tool } = await YtxdTools({ token: cfg.token, host: '192.1.1.176', fallbackHost: '82.156.0.139' });
const c = new YtxdClient({ token: cfg.token }); // 只用于建/删测试数据

let id = null;
try {
  // 建测试缺陷
  const proj = (await c.list('Project', 'Project', { page: 1, rows: 1, listview: 'Project_MyList' })).rows[0];
  const me = await c.currentUser();
  id = (await c.request('/Task/Task/Save', { method: 'POST', multipart: true, body: {
    tablename: 'Task', type: '02', name: `${MARK} e2e ${Date.now()}`, description: '<p>临时</p>',
    projid: String(proj.projid), userid: String(me.userId), priority: '03', problemsource: '测试', functionalmodule: 'MCP',
  } })).data;
  console.log('测试缺陷 id=', id);

  console.log('\n=== 1. show_workitem ===');
  const shown = await tool.show_workitem.execute({ id: Number(id) });
  check('展示标题', Boolean(shown.title), shown.title.slice(0, 30));
  check('初始状态 待处理', shown.status === '待处理', shown.status);

  console.log('\n=== 2. 改状态：不带 confirmed → 只预览 ===');
  const pv = await tool.update_workitem_status.execute({ id: Number(id), status: '05', description: '已修复', workHours: 30 });
  check('返回 preview', pv.mode === 'preview', JSON.stringify(pv.willChange));
  await sleep(500);
  const shown2 = await tool.show_workitem.execute({ id: Number(id) });
  check('预览后状态未变', shown2.status === '待处理', shown2.status);

  console.log('\n=== 3. 带 confirmed: true → 真改 ===');
  const ex = await tool.update_workitem_status.execute({ id: Number(id), status: '05', description: '已修复', workHours: 30, confirmed: true });
  check('返回 executed', ex.mode === 'executed' && ex.result.saved, JSON.stringify(ex).slice(0, 150));
  await sleep(800);
  const shown3 = await tool.show_workitem.execute({ id: Number(id) });
  check('状态变 处理中', shown3.status === '处理中', shown3.status);
  check('日志自动记了一条', shown3.logs.some((l) => /处理中/.test(l.operate || '') && /已修复/.test(l.description || '')),
    shown3.logs.map((l) => l.operate).join(' | '));

  console.log('\n=== 4. 记一条带图的日志（预览 → 确认）===');
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const lp = await tool.add_workitem_log.execute({ id: Number(id), description: '补充截图', images: [png], workHours: 10 });
  check('日志预览', lp.mode === 'preview');
  const le = await tool.add_workitem_log.execute({ id: Number(id), description: '补充截图', images: [png], workHours: 10, confirmed: true });
  check('日志写入', le.mode === 'executed' && le.result.saved && le.result.uploaded.length === 1, JSON.stringify(le.result).slice(0, 150));
  await sleep(800);
  const shown4 = await tool.show_workitem.execute({ id: Number(id) });
  check('日志含图片', shown4.logs.some((l) => l.images && l.images.length > 0), `logs=${shown4.logs.length}`);

  console.log('\n=== 5. 06 待验证 + result 通过 ===');
  await tool.update_workitem_status.execute({ id: Number(id), status: '06', result: '12', description: '测试通过', confirmed: true });
  await sleep(800);
  const shown5 = await tool.show_workitem.execute({ id: Number(id) });
  check('状态 待验证', shown5.status === '待验证', shown5.status);

  console.log('\n=== 6. 09 关闭 ===');
  await tool.update_workitem_status.execute({ id: Number(id), status: '09', description: '验证通过，关闭', confirmed: true });
  await sleep(800);
  const shown6 = await tool.show_workitem.execute({ id: Number(id) });
  check('状态 关闭', shown6.status === '关闭', shown6.status);
  console.log('\n完整日志时间线:');
  for (const l of shown6.logs) console.log(`  ${l.time || ''} ${l.by || ''} [${l.workHours || '-'}min] ${(l.operate || '').slice(0, 40)} ${l.description ? '| ' + l.description.slice(0, 30) : ''} ${l.images?.length ? '| 图片' : ''}`);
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
