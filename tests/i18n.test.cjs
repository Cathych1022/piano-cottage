const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../i18n.js'),'utf8');
function locale(language){
  const confirmations=[];
  const context={window:{confirm:message=>{confirmations.push(message);return true}},localStorage:{getItem:()=>language}};
  vm.runInNewContext(source,context);
  return {...context.window.I18n,confirmations};
}
test('saved language is respected and invalid preferences use Chinese',()=>{
  assert.equal(locale('en').t('开始监听'),'Start listening');
  for(const preference of ['zh','invalid',null])assert.equal(locale(preference).t('开始监听'),'开始监听');
});
test('practice quantities and calendar dates retain their values',()=>{
  const {t}=locale('en');
  assert.equal(t('18 / 20 分钟'),'18 / 20 min');
  assert.equal(t('1小时42分'),'1h 42m');
  assert.equal(t('2026年11月'),'Nov 2026');
  assert.equal(t('11月9日 — 11月15日'),'Nov 9 – Nov 15');
  assert.equal(t('2026-11-15 · 22分钟 · 达成目标 ⭐'),'2026-11-15 · 22 min · Goal reached ⭐');
  assert.equal(t('11月15日 · 18 分钟 · 今日练琴'),'Nov 15 · 18 min · Today’s practice');
  assert.equal(t('11月13日 · 22 分钟 · 达成目标 ⭐'),'Nov 13 · 22 min · Goal reached ⭐');
  assert.equal(t('11月8日 · 0 分钟'),'Nov 8 · 0 min');
});
test('audio scores and pause timing remain accurate when localized',()=>{
  const {t}=locale('en');
  assert.equal(t('钢琴 86% · 人声 4%'),'Piano 86% · Voice 4%');
  assert.equal(t('AI 判断：Piano · 钢琴 86% · 人声 4% · 音乐 10% · 连续识别 是'),'AI: Piano · Piano 86% · Voice 4% · Music 10% · Continuous: yes');
  assert.match(t('尚未确认钢琴，2.4 秒后暂停（未确认片段不计时）'),/2\.4s/);
});
test('profile names are preserved inside messages and confirmations',()=>{
  const {t,confirm,confirmations}=locale('en');
  assert.equal(t('已切换至 钢琴小屋，点击开始监听'),'Switched to 钢琴小屋 · tap Start to listen');
  assert.equal(t('切换到小猫'),'Switch to 小猫');
  confirm('删除「Elly 小猫」及其练琴记录？已有每周备份中的副本会保留至到期。');
  assert.match(confirmations[0],/“Elly 小猫”/);
  assert.match(confirmations[0],/^Delete .*weekly backups/);
});
test('weekly backup history and file exports have distinct localized labels',()=>{
  const {t}=locale('en');
  assert.equal(t('上次导出 2026-11-02 14:35'),'Last export 2026-11-02 14:35');
  assert.equal(t('每周备份'),'Weekly backups');
  assert.equal(t('暂无导出记录'),'No exports yet');
  assert.equal(t('恢复 2026-11-02 14:35'),'Restore 2026-11-02 14:35');
  assert.match(t('恢复 2026-11-02 14:35 的备份将覆盖本机所有用户和练琴记录。确定继续吗？'),/2026-11-02 14:35.*replaces all players/);
});
test('all five required avatar choices have distinct accessible names',()=>{
  const {t}=locale('en');
  assert.deepEqual(['男孩头像','女孩头像','小猫头像','小狗头像','独角兽头像'].map(t),['Boy avatar','Girl avatar','Kitten avatar','Puppy avatar','Unicorn avatar']);
});
test('backup and recognition errors remain understandable',()=>{
  const {t}=locale('en');
  assert.equal(t('恢复失败：备份文件超过 2MB'),'Restore failed: Backup is larger than 2 MB');
  assert.match(t('无法启动钢琴 AI：请使用 HTTPS Safari 打开应用。请保持联网并在 Safari 重新打开。'),/^Could not start piano recognition: Open this app over HTTPS in Safari/);
});

test('screen-awake feedback and retry controls support English',()=>{
  const {t}=locale('en');
  assert.equal(t('重试屏幕常亮'),'Retry screen awake');
  assert.match(t('屏幕常亮已开启，停止监听后恢复自动锁屏。'),/^Screen awake is on/);
  assert.match(t('系统未允许屏幕常亮，请检查低电量模式后重试。'),/Low Power Mode/);
});

test('manual time labels and validation support English',()=>{
 const {t}=locale('en');
 assert.equal(t('手动补记'),'Add practice time');
 assert.match(t('密码不正确，请重新输入'),/^Incorrect password/);
 assert.match(t('请输入 1–1440 的整数分钟'),/1 to 1440/);
 assert.match(t('当天累计时间不能超过 24 小时'),/24 hours/);
 assert.match(t('补记已保存，日历和统计已更新'),/^Practice time saved/);
});
