const { app, BrowserWindow, ipcMain, dialog, Tray, Menu, Notification } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const { Store, Workbench } = require('./core.cjs');
const { CollaborationClient } = require('./collaboration.cjs');
const { cloneGithub, githubAddress, gitSettings } = require('./git.cjs');
const smoke = process.argv.includes('--smoke');
if (!smoke && !app.requestSingleInstanceLock()) app.exit(0);
if (smoke) app.setPath('userData', path.join(app.getPath('temp'), `tcw-smoke-${process.pid}`));
let window;
app.on('second-instance', () => {
  if (!window || window.isDestroyed()) return;
  window.show();
  window.focus();
});
app.whenReady().then(async () => {
  app.setAppUserModelId('TeamCode.Workbench');
  const dataPath = app.getPath('userData');
  const store = new Store(dataPath);
  let tray, exitRequested = false, lastLive, backgroundNotice;
  const collaboration = new CollaborationClient(store, live => {
    if (!window || window.isDestroyed()) return;
    window.webContents.send('collaboration:live', live);
    const unread = live.projects.reduce((total, project) => total + project.unread, 0);
    tray?.setToolTip(unread ? '协作工作台 · ' + unread + ' 条未读动态' : '协作工作台');
    const newActivity = live.scope === lastLive?.scope && lastLive.projects.length && live.projects.some(project => {
      const previous = lastLive.projects.find(item => item.projectId === project.projectId);
      return previous && project.latest > previous.latest && project.unread > previous.unread;
    });
    lastLive = live;
    if (!smoke && tray && !window.isVisible() && newActivity && Notification.isSupported()) {
      backgroundNotice?.close();
      backgroundNotice = new Notification({ title: '协作工作台', body: '项目有新动态，当前共有 ' + unread + ' 条未读。' });
      backgroundNotice.on('click', restoreWindow);
      backgroundNotice.show();
    }
  });
  function restoreWindow() {
    window.show();
    window.focus();
  }
  function requestExit() {
    exitRequested = true;
    window.close();
  }
  async function keepInBackground() {
    if (!tray || tray.isDestroyed()) {
      const icon = await app.getFileIcon(process.execPath, { size: 'small' });
      if (window.isDestroyed()) return;
      tray = new Tray(icon);
      tray.setToolTip('协作工作台');
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: '打开协作工作台', click: restoreWindow },
        { label: '彻底退出', click: requestExit }
      ]));
      tray.on('click', restoreWindow);
    }
    window.hide();
  }
  const stores = new Map([['offline', store]]);
  let clone;
  let closeAfterClone = false;
  let smokeRepository;
  let pendingConfirmation;
  function confirmAction(operation, title, detail, options) {
    if (pendingConfirmation) throw new Error('请先处理当前确认窗口。');
    return new Promise(resolve => {
      const id = randomUUID();
      const finish = result => {
        pendingConfirmation = null;
        resolve(result);
      };
      pendingConfirmation = { id, finish };
      window.webContents.send('operation:confirm', { id, operation, title, detail, options });
    });
  }
  function localStore(scope) {
    if (!stores.has(scope)) stores.set(scope, new Store(path.join(dataPath, 'accounts', scope)));
    return stores.get(scope);
  }
  function workbench(scope) {
    if (scope !== collaboration.identity().scope) {
      const error = new Error('当前账号已切换或登录失效，请重新选择工作区。');
      error.code = 'SCOPE_CHANGED';
      throw error;
    }
    return new Workbench(localStore(scope));
  }
  if (smoke) {
    process.env.GIT_CONFIG_GLOBAL = path.join(dataPath, 'smoke.gitconfig');
    process.env.GCM_CREDENTIAL_STORE = 'none';
    const fixture = path.join(app.getPath('userData'), '演示仓库');
    smokeRepository = fixture;
    await fs.mkdir(fixture, { recursive: true });
    await exec('git', ['init', '-b', 'main', fixture], { windowsHide: true });
    await exec('git', ['-C', fixture, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
      'commit', '--allow-empty', '-m', 'base'], { windowsHide: true });
    await fs.writeFile(path.join(fixture, 'README.md'), '# TCW smoke fixture');
    await fs.writeFile(path.join(fixture, 'second.txt'), 'Another change to select');
    await workbench('offline').importDirectory(fixture);
  }
  const handle = (name, fn) => ipcMain.handle(name, async (event, ...args) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return { ok: false, error: '请求来源无效' };
    try { return { ok: true, data: await fn(...args) }; }
    catch (error) { return { ok: false, error: error.message || '操作失败，请重试', code: error.code }; }
  });
  handle('bootstrap', async () => {
    const identity = collaboration.identity();
    const local = localStore(identity.scope);
    const { workspaces, notes, gitBindings = {} } = await local.read();
    const { settings } = await store.read();
    if (identity.scope !== collaboration.identity().scope) throw new Error('登录状态已变化，请重试。');
    return { workspaces, notes, gitBindings, settings, ...identity, live: collaboration.live,
      version: app.getVersion(), dataPath: path.dirname(local.file) };
  });
  handle('workspace:import', async scope => {
    workbench(scope);
    if (smokeRepository) return workbench(scope).importDirectory(smokeRepository);
    const result = await dialog.showOpenDialog(window, { title: '选择已有 Git 仓库', properties: ['openDirectory'] });
    return result.canceled ? null : workbench(scope).importDirectory(result.filePaths[0]);
  });
  handle('workspace:list', (scope, id, relative) => workbench(scope).list(id, relative));
  handle('workspace:status', (scope, id) => workbench(scope).status(id));
  handle('workspace:git', (scope, id, operation, input) => workbench(scope).git(id, operation, input, async (message, detail, options) => {
    const result = await confirmAction(operation, message, detail, options);
    workbench(scope);
    return result;
  }));
  handle('operation:decision', (id, confirmed, keepBackup) => {
    if (pendingConfirmation?.id === id) pendingConfirmation.finish(confirmed === true && { keepBackup: keepBackup === true });
  });
  handle('git:settings', async (scope, id, operation, input) => {
    const local = workbench(scope);
    const root = id ? (await local.workspace(id)).root : null;
    workbench(scope);
    return gitSettings(root, dataPath, operation, input);
  });
  handle('workspace:bind', (scope, projectId, workspaceId, taskId, branch) => {
    if (scope === 'offline') throw new Error('请先登录协作账号。');
    return workbench(scope).bind(projectId, workspaceId, taskId, branch);
  });
  handle('workspace:clone', async (scope, address) => {
    workbench(scope);
    const { name, url } = githubAddress(address);
    if (clone) throw new Error('已有克隆操作，请先等待或取消。');
    clone = new AbortController();
    const timer = setTimeout(() => clone.abort(), 600000);
    try {
      const picked = await dialog.showOpenDialog(window, { title: '选择克隆仓库的父目录', properties: ['openDirectory'] });
      if (picked.canceled) return null;
      const parent = await fs.realpath(picked.filePaths[0]);
      const result = await confirmAction('clone', '克隆 GitHub 仓库', url + '\n' + path.join(parent, name));
      if (!result || clone.signal.aborted) return null;
      workbench(scope);
      const directory = await cloneGithub(parent, address, clone.signal, progress => {
        if (window && !window.isDestroyed()) window.webContents.send('workspace:clone-progress', progress);
      });
      return workbench(scope).importDirectory(directory);
    } finally {
      clearTimeout(timer);
      clone = null;
      if (closeAfterClone && window && !window.isDestroyed()) {
        closeAfterClone = false;
        window.close();
      }
    }
  });
  handle('workspace:cancel-clone', () => { clone?.abort(); });
  handle('note:save', (scope, id, relative, text) => workbench(scope).saveNote(id, relative, text));
  handle('settings:save', serverUrl => collaboration.saveAddress(serverUrl));
  handle('collaboration', (operation, input) => collaboration.run(operation, input));
  window = new BrowserWindow({ width: 1280, height: 840, minWidth: 960, minHeight: 640, title: '协作工作台', backgroundColor: '#f5f7fb', show: !smoke, autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.on('close', event => {
    if (!exitRequested && !smoke) {
      const choice = dialog.showMessageBoxSync(window, {
        type: 'question', message: '关闭协作工作台', detail: '保留后台可继续接收项目动态，也可以从托盘恢复窗口。',
        buttons: ['取消', '保留后台', '彻底退出'], defaultId: 0, cancelId: 0, noLink: true
      });
      if (choice !== 2) {
        event.preventDefault();
        if (choice === 1) keepInBackground().catch(() => {
          dialog.showMessageBox(window, { type: 'error', message: '暂时无法创建托盘图标，窗口已保留。' });
        });
        return;
      }
      exitRequested = true;
    }
    if (!clone) return;
    event.preventDefault();
    closeAfterClone = true;
    pendingConfirmation?.finish(false);
    clone.abort();
  });
  window.webContents.on('render-process-gone', () => pendingConfirmation?.finish(false));
  window.webContents.on('destroyed', () => pendingConfirmation?.finish(false));
  window.webContents.on('will-prevent-unload', event => {
    const choice = dialog.showMessageBoxSync(window, { type: 'question', buttons: ['继续编辑', '放弃修改并退出'], defaultId: 0, cancelId: 0, message: '个人备注尚未保存', detail: '退出会丢失本次未保存的备注修改。' });
    if (choice === 1) event.preventDefault();
    else exitRequested = false;
  });
  window.on('closed', () => { tray?.destroy(); backgroundNotice?.close(); });
  window.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  await window.loadFile(path.join(__dirname, '../dist/index.html'));
  if (smoke) {
    try {
      const testService = process.env.TCW_SMOKE_SERVER_URL || 'http://localhost:9090';
      if (!/^http:\/\/(?:127\.0\.0\.1|localhost):\d{4,5}$/.test(testService)) throw new Error('Smoke server must be a dedicated loopback endpoint');
      await window.webContents.executeJavaScript(`new Promise((resolve, reject) => { let n=0; const t=setInterval(()=>{ if(document.querySelector('[data-ready="true"]')) {clearInterval(t);resolve(true)} else if(++n>100) {clearInterval(t);reject(new Error('页面初始化超时'))}},50) })`);
      const evidence = await window.webContents.executeJavaScript(`({title:document.title, text:document.body.innerText, bridge:typeof window.tcw?.bootstrap, node:typeof require})`);
      if (!evidence.text.includes('本地工作区') || evidence.bridge !== 'function' || evidence.node !== 'undefined') throw new Error('页面或隔离检查失败');
      await window.webContents.executeJavaScript(`(async()=>{
        const wait = async(test)=>{ for(let n=0;n<100;n++){if(test())return;await new Promise(r=>setTimeout(r,50))}throw new Error('交互等待超时') };
        const select=document.querySelector('select');select.value=select.options[1].value;select.dispatchEvent(new Event('change',{bubbles:true}));
        await wait(()=>document.querySelector('.file-row'));
        document.querySelector('.file-row').click();await wait(()=>document.querySelector('textarea'));
        const note=document.querySelector('textarea');note.value='启动说明与接口约定，修改前先阅读。';note.dispatchEvent(new Event('input',{bubbles:true}));
        await wait(()=>!document.querySelector('.note-footer button').disabled);document.querySelector('.note-footer button').click();
        await wait(()=>document.querySelector('.success')?.textContent.includes('备注已保存'));
        return true;
      })()`);
      const persisted = await store.read();
      if (!Object.values(persisted.notes)[0]?.['README.md']) throw new Error('UI 备注未持久化');
      await window.webContents.executeJavaScript(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
      const sizes = await window.webContents.executeJavaScript(`({ name: getComputedStyle(document.querySelector('.file-name')).fontSize, note: getComputedStyle(document.querySelector('.file-name small')).fontSize, editor: getComputedStyle(document.querySelector('.note-pane textarea')).fontSize })`);
      if (sizes.name !== '16px' || sizes.note !== '16px' || sizes.editor !== '16px') throw new Error('文件名或备注字号不符合 0.2 界面预期');
      await fs.mkdir('test-results', { recursive: true });
      await fs.writeFile('test-results/desktop.png', (await window.webContents.capturePage()).toPNG());
      const layouts = {};
      async function captureLayout(name, selector) {
        layouts[name] = {};
        for (const [size, width, height] of [['wide', 1280, 800], ['compact', 960, 640]]) {
          window.setContentSize(width, height);
          const metrics = await window.webContents.executeJavaScript(`(async()=>{
            const target=document.querySelector(${JSON.stringify(selector)});
            if(!target || !target.getClientRects().length)throw new Error('布局测试目标不可见');
            for(let n=0;n<90 && Math.abs(innerWidth-${width})>8;n++)await new Promise(resolve=>setTimeout(resolve,50));
            window.scrollTo(0,0);
            await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
            return {width:innerWidth,height:innerHeight,documentWidth:document.documentElement.scrollWidth,columns:getComputedStyle(target).gridTemplateColumns};
          })()`);
          if (Math.abs(metrics.width - width) > 8 || metrics.documentWidth > metrics.width + 1) {
            throw new Error('页面布局超出窗口 ' + name + ' ' + size + ' ' + JSON.stringify(metrics));
          }
          layouts[name][size] = metrics;
          await fs.writeFile('test-results/' + app.getVersion().replaceAll('.', '') + '-' + name + '-' + size + '.png', (await window.webContents.capturePage()).toPNG());
        }
        window.setContentSize(1280, 800);
      }
      await captureLayout('files', '.explorer');
      evidence.text = await window.webContents.executeJavaScript('document.body.innerText');
      await window.webContents.executeJavaScript(`(async()=>{
        document.querySelectorAll('.sidebar-bottom .nav')[0].click();
        await new Promise(r=>setTimeout(r,100));
        const input=document.querySelector('#server');input.value=${JSON.stringify(testService)};input.dispatchEvent(new Event('input',{bubbles:true}));
        await new Promise(r=>setTimeout(r,50));document.querySelector('.settings .primary').click();
        for(let i=0;i<100;i++){if(document.querySelector('.success')?.textContent.includes('设置已保存'))return;await new Promise(r=>setTimeout(r,50))}throw new Error('设置保存失败');
      })()`);
      if ((await store.read()).settings.serverUrl !== testService) throw new Error('设置未持久化');
      await captureLayout('settings', '.settings-layout');
      await window.webContents.executeJavaScript(`(async()=>{
        const nav=document.querySelector('.sidebar .nav');
        for(let i=0;i<120;i++){
          const tab=document.querySelector('#git-view');
          if(tab&&!tab.disabled){tab.click();break}
          if(!tab)nav.click();
          await new Promise(r=>setTimeout(r,50));
        }
        for(let i=0;i<120;i++){
          const file=document.querySelector('.git-files .diff-choice');
          if(file&&!file.matches(':disabled')){file.click();break}
          await new Promise(r=>setTimeout(r,50));
        }
        for(let i=0;i<120;i++){
          if(document.querySelector('.diff-panel pre')?.textContent.includes('TCW smoke fixture'))return;
          await new Promise(r=>setTimeout(r,50));
        }
        throw new Error('Git 文件预览未显示');
      })()`);
      await captureLayout('git', '.git-review-layout');
      const fixtureGit = (...args) => exec('git', ['-C', smokeRepository, ...args], { windowsHide: true });
      const mainBeforeBranch = (await fixtureGit('rev-parse', 'refs/heads/main')).stdout.trim();
      await window.webContents.executeJavaScript(`(async()=>{
        const wait = async (test, label) => {
          for (let n=0;n<140;n++) {
            if (test()) return;
            const error=[...document.querySelectorAll('.git-panel .error, #git-author-settings .error')].find(item=>item.offsetParent);
            if(error)throw new Error(label+': '+error.textContent);
            await new Promise(resolve=>setTimeout(resolve,50));
          }
          throw new Error(label+' 超时');
        };
        const edit=(input,value)=>{input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}))};
        const button=(label)=>[...document.querySelectorAll('.git-panel button, #git-author-settings button')].find(b=>b.textContent.trim()===label);
        const confirm=async()=>{
          await wait(()=>document.querySelector('dialog[open] #confirm-operation'),'操作确认');
          if(document.activeElement?.textContent!=='取消')throw new Error('确认弹窗应先聚焦取消');
          document.querySelector('#confirm-operation').click();
        };
        await wait(()=>button('全选')&&!button('全选').matches(':disabled'),'加载改动列表');
        if(document.querySelectorAll('.git-file-state[title="??"]').length!==2
          || document.querySelector('.git-file-state[title="??"]').textContent!=='未跟踪') throw new Error('未跟踪文件标签不正确');
        button('全选').click();
        await wait(()=>button('提交选中的 2 个文件'),'全选');
        if(!button('提交选中的 2 个文件').matches(':disabled') || !document.querySelector('#git-commit-hint')?.textContent.includes('Git 姓名和邮箱')) throw new Error('缺少 Git 作者提示');
        button('取消全选').click();
        await wait(()=>button('提交选中的 0 个文件') && !document.querySelector('.git-files input:checked'),'取消全选');
        button('配置 Git 作者').click();
        await wait(()=>document.querySelector('#author-name') && document.querySelector('#git-author-settings'),'加载 Git 作者');
        edit(document.querySelector('#author-name'),'演示作者');
        edit(document.querySelector('#author-email'),'tcw@example.test');
        button('仅为此仓库保存').click();
        await wait(()=>document.querySelector('#git-author-settings .success') && !button('仅为此仓库保存').disabled,'保存 Git 作者');
        document.querySelector('.sidebar .nav').click();
        await wait(()=>button('全选')&&!button('全选').matches(':disabled'),'加载 Git 改动');
        if(document.querySelector('.git-changes form .hint strong')?.textContent!=='main') throw new Error('提交区未标明目标分支');
        button('全选').click();
        await wait(()=>button('提交选中的 2 个文件'),'重新全选');
        if(!button('提交选中的 2 个文件').matches(':disabled') || !document.querySelector('#git-commit-hint')?.textContent.includes('填写提交说明')) throw new Error('缺少提交说明提示');
        edit(document.querySelector('#commit-message'),'桌面提交验证');
        button('先创建分支').click();
        const branch=document.querySelector('.git-controls input');
        if(document.activeElement!==branch || !document.querySelector('.branch-tools').open) throw new Error('快捷建分支未定位到输入框');
        edit(branch,'task/smoke');
        await wait(()=>!button('创建并切换').disabled,'带着未提交改动创建分支');
        button('创建并切换').click();
        await confirm();
        await wait(()=>document.querySelector('#git-current-branch')?.textContent==='task/smoke'
          && !document.querySelector('.workspace-bar select')?.disabled,'切换到新分支');
        if(document.querySelector('.git-changes form .hint strong')?.textContent!=='task/smoke'
          || document.querySelector('#commit-message').value!=='桌面提交验证') throw new Error('新分支或提交说明未保留');
        await wait(()=>!button('提交选中的 2 个文件').matches(':disabled'),'新分支保留所选文件');
        button('提交选中的 2 个文件').click();
        await wait(()=>document.querySelector('dialog[open] #confirm-operation'),'提交确认');
        document.querySelector('dialog').dispatchEvent(new Event('cancel', {cancelable:true}));
        await wait(()=>!document.querySelector('dialog[open]') && !button('提交选中的 2 个文件')?.matches(':disabled'),'取消确认后保留选择');
        button('提交选中的 2 个文件').click();
        await confirm();
        await wait(()=>document.querySelector('.git-panel .success')?.textContent.includes('已创建'),'新分支提交成功');
      })()`);
      if ((await fixtureGit('rev-parse', 'refs/heads/main')).stdout.trim() !== mainBeforeBranch ||
          (await fixtureGit('rev-parse', 'refs/heads/task/smoke^')).stdout.trim() !== mainBeforeBranch) {
        throw new Error('应只在新分支生成提交，本地主分支应保持原提交');
      }
      const remote = path.join(dataPath, 'smoke-remote.git');
      const peer = path.join(dataPath, 'smoke-peer');
      await exec('git', ['init', '--bare', '-b', 'main', remote], { windowsHide: true });
      await fixtureGit('remote', 'add', 'origin', remote);
      await fixtureGit('push', 'origin', 'HEAD:refs/heads/main');
      await fixtureGit('branch', '--set-upstream-to=origin/main', 'task/smoke');
      await window.webContents.executeJavaScript(`(async()=>{
        const wait=async(test,label)=>{
          for(let n=0;n<140;n++){
            if(test())return;
            const error=document.querySelector('#git-author-settings .error');
            if(error)throw new Error(error.textContent);
            await new Promise(resolve=>setTimeout(resolve,50));
          }
          throw new Error(label+' 超时');
        };
        document.querySelector('.sidebar-bottom .nav').click();
        const test=()=>[...document.querySelectorAll('.author-settings button')].find(item=>item.textContent==='测试读取权限');
        await wait(()=>test()&&!test().disabled,'测试远程仓库入口');
        test().click();
        await wait(()=>document.querySelector('.author-settings .success')?.textContent.includes('origin 可以读取'),'远程读取测试');
      })()`);
      await captureLayout('git-settings', '#git-author-settings');
      await window.webContents.executeJavaScript(`(async()=>{
        document.querySelector('.sidebar .nav').click();
        for(let n=0;n<140;n++){
          if(document.querySelector('#git-current-branch'))return;
          await new Promise(resolve=>setTimeout(resolve,50));
        }
        throw new Error('返回 Git 工作区超时');
      })()`);
      await fixtureGit('branch', 'test/delete-after-merge');
      await exec('git', ['clone', remote, peer], { windowsHide: true });
      await fs.writeFile(path.join(peer, 'remote.txt'), 'Changes from remote');
      await exec('git', ['-C', peer, 'add', 'remote.txt'], { windowsHide: true });
      await exec('git', ['-C', peer, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'remote change'], { windowsHide: true });
      await exec('git', ['-C', peer, 'push'], { windowsHide: true });
      await fs.writeFile(path.join(smokeRepository, 'local.txt'), 'Changes from diverged local branch');
      await fixtureGit('add', 'local.txt');
      await fixtureGit('commit', '-m', 'diverged local change');
      const original = (await fixtureGit('rev-parse', 'HEAD')).stdout.trim();
      await fixtureGit('branch', 'test/delete-unmerged');
      const openAlignMenu = () => window.webContents.executeJavaScript(`(async()=>{
        const refresh=[...document.querySelectorAll('.git-remote button')].find(button=>button.textContent.trim()==='刷新 Git 状态');
        refresh.click();
        for(let n=0;n<140;n++){
          await new Promise(resolve=>setTimeout(resolve,50));
          const target=document.querySelector('#git-align-remote');
          if(target&&!target.disabled&&document.querySelector('.git-ref .pill')?.textContent.includes('领先 1')){
            document.querySelector('.git-more summary').click();
            return;
          }
        }
        throw new Error('Git 更多菜单未读取上游');
      })()`);
      await openAlignMenu();
      await captureLayout('git-more', '.git-more-panel');
      const openAlignment = () => window.webContents.executeJavaScript(`(async()=>{
        document.querySelector('#git-align-remote').click();
        for(let n=0;n<140&&!document.querySelector('dialog[open]');n++) await new Promise(resolve=>setTimeout(resolve,50));
        if(!document.querySelector('dialog[open]'))throw new Error('未显示对齐确认');
      })()`);
      const confirmAlignment = (keepBackup) => window.webContents.executeJavaScript(`(async()=>{
        const option=document.querySelector('#git-keep-align-backup');
        if(!option||option.checked||option.disabled)throw new Error('保留备份分支应默认关闭');
        if(${keepBackup}){
          option.click();
          await Promise.resolve();
        }
        document.querySelector('#confirm-operation').click();
        for(let n=0;n<140;n++){
          const error=document.querySelector('.git-panel .error');
          if(error)throw new Error('对齐远程失败：'+error.textContent);
          const status=document.querySelector('.git-panel .success')?.textContent;
          if(status?.includes('已对齐到远程分支')&&!document.querySelector('.workspace-bar select')?.disabled){
            if(status.includes('原提交保存在')!==${keepBackup})throw new Error('备份提示与勾选状态不符');
            return;
          }
          await new Promise(resolve=>setTimeout(resolve,50));
        }
        throw new Error('对齐远程超时');
      })()`);
      await openAlignment();
      await captureLayout('git-confirm', '.operation-dialog');
      await confirmAlignment(false);
      if ((await fixtureGit('for-each-ref', 'refs/heads/tcw-backup-*')).stdout.trim() ||
          (await fixtureGit('rev-list', '--left-right', '--count', 'HEAD...origin/main')).stdout.trim() !== '0\t0') {
        throw new Error('默认对齐应让两端一致且不创建备份');
      }
      await fixtureGit('reset', '--keep', original);
      await openAlignMenu();
      await openAlignment();
      await confirmAlignment(true);
      await window.webContents.executeJavaScript(`(async()=>{
        const wait=async (test,label,allowError=false)=>{
          for(let n=0;n<140;n++){
            if(test())return;
            const error=document.querySelector('.git-panel .error');
            if(error&&!allowError)throw new Error(label+': '+error.textContent);
            await new Promise(resolve=>setTimeout(resolve,50));
          }
          throw new Error(label+' 超时');
        };
        document.querySelector('.git-more summary').click();
        document.querySelector('#git-show-delete').click();
        await wait(()=>document.querySelector('#git-branch-to-delete'),'选择要删除的分支');
        const picker=document.querySelector('#git-branch-to-delete');
        if([...picker.options].some(option=>option.value==='task/smoke'))throw new Error('当前分支出现在删除列表');
        picker.value='test/delete-after-merge';
        picker.dispatchEvent(new Event('change',{bubbles:true}));
        const button=document.querySelector('.git-delete-form button');
        await wait(()=>!button.disabled,'继续删除');
        button.click();
        await wait(()=>document.querySelector('dialog[open] #confirm-operation'),'删除确认');
        document.querySelector('#confirm-operation').click();
        await wait(()=>document.querySelector('.git-panel .success')?.textContent.includes('已删除本地分支')
          && !document.querySelector('.workspace-bar select')?.disabled,'删除本地分支');
        const selectUnmerged = async () => {
          document.querySelector('.git-more summary').click();
          document.querySelector('#git-show-delete').click();
          await wait(()=>document.querySelector('#git-branch-to-delete'),'选择尚未合并的分支',true);
          const select=document.querySelector('#git-branch-to-delete');
          select.value='test/delete-unmerged';
          select.dispatchEvent(new Event('change',{bubbles:true}));
        };
        await selectUnmerged();
        const ordinary=document.querySelector('.git-delete-form button[type="submit"]');
        await wait(()=>!ordinary.disabled,'普通删除可用');
        ordinary.click();
        await wait(()=>document.querySelector('dialog[open] #confirm-operation'),'普通删除确认');
        document.querySelector('#confirm-operation').click();
        await wait(()=>document.querySelector('.git-panel .error')?.textContent.includes('尚未合并'),'普通删除保护');
        await selectUnmerged();
        const force=document.querySelector('.git-delete-form button.danger');
        await wait(()=>!force.disabled,'强制删除可用',true);
        force.click();
        await wait(()=>document.querySelector('dialog[open] #confirm-operation'),'强制删除确认',true);
        document.querySelector('#confirm-operation').click();
        await wait(()=>!document.querySelector('.git-panel .error'),'清除上一次普通删除提示',true);
        await wait(()=>document.querySelector('.git-panel .success')?.textContent.includes('已强制删除本地分支')
          && !document.querySelector('.workspace-bar select')?.disabled,'强制删除本地分支');
      })()`);
      const after = await fixtureGit('for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/');
      if (!after.stdout.split(/\r?\n/).some(line => line.startsWith('tcw-backup-') && line.endsWith(original)) ||
          after.stdout.includes('test/delete-after-merge') || after.stdout.includes('test/delete-unmerged') ||
          (await fixtureGit('rev-list', '--left-right', '--count', 'HEAD...origin/main')).stdout.trim() !== '0\t0') {
        throw new Error('Git 对齐或删除操作结果未通过验证');
      }
      evidence.checks = ['Vue 加载', 'preload 桥接', 'Node 隔离', '仓库选择与文件展示', '页面备注保存', '页面设置保存'];
      evidence.git = { author: true, remoteRead: true, confirmation: true, selectedCommit: true, branch: true, branchWithEdits: true, selectAll: true, commitHints: true, fileStatuses: true, align: true, optionalAlignBackup: true, deleteBranch: true, forceDeleteBranch: true };
      evidence.fontSizes = sizes;
      if (process.env.TCW_SMOKE_SERVER_URL) {
        evidence.collaboration = await require('./project-smoke.cjs').runProjectSmoke(window);
        await captureLayout('tasks', '.task-layout');
        await window.webContents.executeJavaScript("document.querySelector('#project-contributions-view').click()");
        await captureLayout('contributions', '.contribution-panel');
      }
      restoreWindow();
      await keepInBackground();
      if (window.isVisible() || !tray || tray.isDestroyed()) throw new Error('保留后台未正确隐藏窗口或创建托盘');
      restoreWindow();
      if (!window.isVisible()) throw new Error('托盘恢复窗口失败');
      evidence.tray = true;
      evidence.layouts = layouts;
      await fs.writeFile('test-results/smoke.json', JSON.stringify(evidence, null, 2));
      console.log('Electron smoke PASS: Vue 页面已加载、受限桥接可用、页面无 Node 权限');
      requestExit();
    } catch (error) { console.error(error); app.exit(1); }
  }
}).catch(error => { console.error(error); app.exit(1); });
app.on('window-all-closed', () => app.quit());
