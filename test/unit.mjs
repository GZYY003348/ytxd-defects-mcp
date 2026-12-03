import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { YtxdClient } from '../plugin/client.mjs';
import { YtxdTools } from '../plugin/index.mjs';

const listResponse = (rows, total = rows.length) => ({ data: { data: rows, total } });

test('logs reports a page cap as incomplete and sorts numeric ids', async () => {
  const c = new YtxdClient({ token: 'test' });
  c.request = async () => listResponse([
    { id: 9, taskid: 100 },
    { id: 10, taskid: 100 },
    { id: 11, taskid: 999 },
  ]);
  const result = await c.logs(100, { maxPages: 1, pageSize: 3 });
  assert.equal(result.complete, false);
  assert.deepEqual(result.rows.map((x) => x.id), [9, 10]);
});

test('logs does not use unrelated task ids to stop scanning', async () => {
  const c = new YtxdClient({ token: 'test' });
  c.request = async (_path, options) => listResponse(options.body.page === 1
    ? [{ id: 30, taskid: 100 }, { id: 29, taskid: 1 }]
    : [{ id: 20, taskid: 100 }]);
  const result = await c.logs(100, { maxPages: 2, pageSize: 2 });
  assert.deepEqual(result.rows.map((x) => x.id), [20, 30]);
});

test('listRow finds an item outside the old estimated page range', async () => {
  const c = new YtxdClient({ token: 'test' });
  c.request = async (_path, options) => {
    const { page, order } = options.body;
    if (order === 'asc') return listResponse([{ id: 1 }], 4000);
    const id = page === 1 ? 10000 : page === 20 ? 1 : 11000 - page * 500;
    return listResponse([{ id }], 4000);
  };
  const row = await c.listRow(9000);
  assert.equal(row?.id, 9000);
});

test('upload uses the shared request path and normalizes the returned URL', async () => {
  const c = new YtxdClient({ host: '127.0.0.1', port: 9, fallbackHost: null, token: 'test' });
  c.request = async () => ({ code: 200, data: [{ url: '/UpFile/Video/a.png' }] });
  const result = await c.upload('a.png', Buffer.from('png'), 'image/png');
  assert.equal(result.url, '/nbglxt/file/UpFile/Video/a.png');
});

test('upload sends multipart bytes through the real request transport', async () => {
  let contentType = '';
  let payload = Buffer.alloc(0);
  const server = http.createServer((req, res) => {
    contentType = req.headers['content-type'] || '';
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      payload = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: [{ url: '/UpFile/Video/a.png' }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const c = new YtxdClient({
      host: '127.0.0.1', port: server.address().port, fallbackHost: null, token: 'test',
    });
    const result = await c.upload('a.png', Buffer.from('png-bytes'), 'image/png');
    assert.equal(result.url, '/nbglxt/file/UpFile/Video/a.png');
    assert.match(contentType, /^multipart\/form-data; boundary=/);
    assert.equal(payload.includes(Buffer.from('png-bytes')), true);
    assert.equal(payload.includes(Buffer.from('filename="a.png"')), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('concurrent requests can each fail over to the healthy endpoint', async () => {
  const broken = http.createServer((req) => req.socket.destroy());
  const healthy = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 200, data: 'ok' }));
  });
  await Promise.all([
    new Promise((resolve) => broken.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => healthy.listen(0, '127.0.0.1', resolve)),
  ]);
  try {
    const c = new YtxdClient({
      host: '127.0.0.1', port: broken.address().port,
      fallbackHost: '127.0.0.1', fallbackPort: healthy.address().port,
      token: 'test', timeoutMs: 1000,
    });
    const results = await Promise.all([c.request('/ping'), c.request('/ping')]);
    assert.deepEqual(results, [{ code: 200, data: 'ok' }, { code: 200, data: 'ok' }]);
  } finally {
    await Promise.all([
      new Promise((resolve) => broken.close(resolve)),
      new Promise((resolve) => healthy.close(resolve)),
    ]);
  }
});

test('listRow does not return a stale row from the asc cache', async () => {
  const c = new YtxdClient({ token: 'test' });
  let status = '旧状态';
  let ascRequests = 0;
  c.request = async (_path, options) => {
    if (options.body.order === 'asc') {
      ascRequests += 1;
      return listResponse([{ id: 1, taskstatusname: status }], 400);
    }
    return listResponse([{ id: 200 }], 400);
  };
  assert.equal((await c.listRow(1))?.taskstatusname, '旧状态');
  status = '新状态';
  assert.equal((await c.listRow(1))?.taskstatusname, '新状态');
  assert.equal(ascRequests, 2);
});

test('listRow returns null for a missing id inside a page range', async () => {
  const c = new YtxdClient({ token: 'test' });
  c.request = async (_path, options) => {
    const { page, order } = options.body;
    if (order === 'asc') return listResponse([{ id: 1 }], 600);
    return listResponse(page === 1 ? [{ id: 600 }, { id: 401 }] : [{ id: 300 }, { id: 201 }], 600);
  };
  assert.equal(await c.listRow(250), null);
});

test('upload sanitizes filenames before building multipart headers', async () => {
  let payload = Buffer.alloc(0);
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      payload = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 200, data: [] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const c = new YtxdClient({
      host: '127.0.0.1', port: server.address().port, fallbackHost: null, token: 'test',
    });
    await c.upload('bad"\r\nname.png', Buffer.from('png'), 'image/png');
    assert.equal(payload.includes(Buffer.from('bad"\r\nname.png')), false);
    assert.equal(payload.includes(Buffer.from('bad___name.png')), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('update_workitem rejects fields outside its public contract', async () => {
  const { tool } = await YtxdTools({}, { token: 'test', fallbackHost: null });
  await assert.rejects(
    tool.update_workitem.execute({ id: 1, changes: { taskstatus: '09' }, confirmed: true }),
    /不支持的字段.*taskstatus/,
  );
});

test('update_workitem rejects an invalid field during preview', async () => {
  const { tool } = await YtxdTools({}, { token: 'test', fallbackHost: null });
  await assert.rejects(
    tool.update_workitem.execute({ id: 1, changes: { taskstatus: '09' } }),
    /不支持的字段.*taskstatus/,
  );
});

test('status success plus owner failure returns a partial result', async () => {
  const originals = [YtxdClient.prototype.currentUser, YtxdClient.prototype.changeStatus, YtxdClient.prototype.save];
  YtxdClient.prototype.currentUser = async () => ({ userId: 7 });
  YtxdClient.prototype.changeStatus = async () => ({ code: 200 });
  YtxdClient.prototype.save = async () => { throw new Error('owner failed'); };
  try {
    const { tool } = await YtxdTools({}, { token: 'test', fallbackHost: null });
    const result = await tool.update_workitem_status.execute({ id: 1, status: '06', ownerId: 8, confirmed: true });
    assert.equal(result.result.saved, true);
    assert.equal(result.result.ownerSaved, false);
    assert.equal(result.result.partial, true);
    assert.match(result.result.ownerError, /owner failed/);
  } finally {
    [YtxdClient.prototype.currentUser, YtxdClient.prototype.changeStatus, YtxdClient.prototype.save] = originals;
  }
});

test('show_workitem keeps the agent workflow without detecting agents', async () => {
  const originals = [YtxdClient.prototype.detail, YtxdClient.prototype.listRow, YtxdClient.prototype.logs];
  YtxdClient.prototype.detail = async () => ({ name: { value: 'title' }, description: { value: '<p>body</p>' } });
  YtxdClient.prototype.listRow = async () => ({ id: 1, taskstatus: '06' });
  YtxdClient.prototype.logs = async () => ({ rows: [], complete: true, pagesUsed: 1 });
  try {
    const { tool } = await YtxdTools({}, { token: 'test', fallbackHost: null });
    assert.match(tool.show_workitem.description, /改代码|需要我跑测试/);
    const result = await tool.show_workitem.execute({ id: 1 });
    assert.equal(result.title, 'title');
    assert.equal('agent' in result, false);
    assert.equal('agentRegistered' in result, false);
    assert.equal('reminder' in result, true);
  } finally {
    [YtxdClient.prototype.detail, YtxdClient.prototype.listRow, YtxdClient.prototype.logs] = originals;
  }
});
