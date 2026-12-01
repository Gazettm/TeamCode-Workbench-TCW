import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const address = process.argv[2];
assert.match(address || '', /^http:\/\/127\.0\.0\.1:\d{4,5}$/, 'Supply the isolated loopback test API');
const base = new URL(address);
const liveUrl = new URL('/live', base);
liveUrl.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
const suffix = randomUUID().slice(0, 8);

async function api(method, route, expected, token, body) {
  const response = await fetch(new URL('/api' + route, base), {
    method, redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const output = response.status === 204 ? null : await response.json();
  assert.equal(response.status, expected, route + ' ' + JSON.stringify(output));
  return output;
}

async function account(role) {
  const credentials = { username: 'qa050_' + role + '_' + suffix, password: 'LocalFixture123' };
  await api('POST', '/auth/register', 201, null, { ...credentials, displayName: 'QA ' + role });
  return api('POST', '/auth/login', 200, null, credentials);
}

const sockets = new Set();
function stream(token) {
  const socket = new WebSocket(liveUrl);
  sockets.add(socket);
  let snapshot;
  let closed;
  socket.addEventListener('open', () => socket.send('Bearer ' + token));
  socket.addEventListener('message', event => { snapshot = JSON.parse(event.data); });
  socket.addEventListener('close', event => { closed = event.code; });
  async function wait(test, label) {
    const deadline = Date.now() + 14000;
    while (Date.now() < deadline) {
      if (test()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(label + ' timed out, close code ' + closed + ', snapshot ' + JSON.stringify(snapshot));
  }
  return { socket, wait, get snapshot() { return snapshot; }, get closed() { return closed; } };
}

try {
  const [owner, worker, reviewer] = await Promise.all(['owner', 'worker', 'reviewer'].map(account));
  const project = await api('POST', '/projects', 201, owner.token, { name: 'QA live ' + suffix });
  const route = '/projects/' + project.id;
  const outsider = stream(reviewer.token);
  await outsider.wait(() => Array.isArray(outsider.snapshot), 'unauthorized project is absent');
  assert.deepEqual(outsider.snapshot, []);
  await api('GET', route + '/contributions?memberId=' + owner.user.id, 404, reviewer.token);
  const rejected = stream('invalid');
  await rejected.wait(() => rejected.closed === 4401, 'invalid websocket authentication');
  const invitation = await api('POST', route + '/invitations', 201, owner.token, { validHours: 1 });
  await api('POST', '/invitations/join', 200, worker.token, { code: invitation.code });
  await api('POST', '/invitations/join', 200, reviewer.token, { code: invitation.code });
  const ownerLive = stream(owner.token);
  let workerLive = stream(worker.token);
  const active = socket => socket.snapshot?.find(item => item.projectId === project.id);
  await ownerLive.wait(() => active(ownerLive)?.latest === 0, 'owner connected');
  await workerLive.wait(() => active(workerLive)?.latest === 0, 'worker connected');

  let task = await api('POST', route + '/tasks', 201, owner.token, { title: '实时验收', assigneeId: worker.user.id });
  const action = async (name, who, data = {}) => {
    task = await api('POST', route + '/tasks/' + task.id + '/' + name, 200, who.token, { version: task.version, ...data });
  };
  await workerLive.wait(() => active(workerLive)?.unread === 1, 'worker received task update');
  await ownerLive.wait(() => active(ownerLive)?.latest === active(workerLive).latest, 'owner received same task update');
  await outsider.wait(() => active(outsider)?.unread === 1, 'reviewer joined and received task update');
  assert.equal(active(ownerLive).unread, 0);
  const first = active(workerLive).latest;
  await api('POST', route + '/activities/read', 204, worker.token, { through: first });
  await workerLive.wait(() => active(workerLive)?.unread === 0, 'worker unread cleared');
  assert.equal(active(outsider).unread, 1);
  await api('POST', route + '/activities/read', 400, worker.token, { through: first + 1000000 });

  workerLive.socket.close();
  await workerLive.wait(() => workerLive.closed !== undefined, 'worker disconnected');
  await action('deadline', owner, { text: '离线期间调整截止时间', dueAt: '2030-12-01T18:00:00Z' });
  await ownerLive.wait(() => active(ownerLive)?.latest > first, 'deadline update');
  workerLive = stream(worker.token);
  await workerLive.wait(() => active(workerLive)?.latest === active(ownerLive).latest && active(workerLive).unread === 1, 'reconnect catch-up');
  assert.equal((await api('GET', route + '/activities', 200, worker.token))[0].kind, 'DEADLINE');
  await api('POST', route + '/activities/read', 204, worker.token, { through: first });
  assert.equal((await api('GET', '/activity-feed', 200, worker.token))[0].unread, 1, 'reading an older cursor must not clear newer events');

  const contributions = member => api('GET', route + '/contributions?memberId=' + member, 200, owner.token);
  assert.equal((await contributions(worker.user.id)).working.length, 1);
  await action('start', worker);
  const commitId = 'ab'.repeat(20);
  await action('submit', worker, { text: '待验收的成果', commitId });
  const pending = await contributions(worker.user.id);
  assert.equal(pending.pending.length, 1);
  assert.equal(pending.accepted.length, 0);
  const rounds = await api('GET', route + '/tasks/' + task.id + '/rounds', 200, owner.token);
  assert.equal(rounds[0].commitId, commitId);
  await action('delegate', owner, { memberId: reviewer.user.id });
  await action('review', reviewer, { text: '通过复核，交由组长验收' });
  assert.equal((await contributions(reviewer.user.id)).reviews.length, 1);
  await action('accept', owner);
  const complete = await contributions(worker.user.id);
  assert.equal(complete.accepted.length, 1);
  assert.equal(complete.pending.length, 0);

  await api('POST', route + '/members/' + worker.user.id + '/remove', 204, owner.token, { reason: '权限回收测试' });
  await workerLive.wait(() => workerLive.snapshot?.length === 0, 'removed member no longer receives the project');
  await api('POST', route + '/activities/read', 404, worker.token, { through: first });
  await api('POST', '/auth/logout', 204, owner.token);
  await ownerLive.wait(() => ownerLive.closed === 4401, 'logout invalidates websocket');
  console.log('PASS: live snapshots, reconnect, independent unread state, private access, contribution records and Git submission IDs');
} finally {
  for (const socket of sockets) socket.close();
}
