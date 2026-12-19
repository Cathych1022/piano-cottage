const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=file=>fs.readFileSync(path.join(__dirname,'..',file),'utf8');
const KEY='piano-cottage-v7-data';
const tick=()=>new Promise(resolve=>setImmediate(resolve));

// In-memory adapter for the metadata cursor and structured clones used here.
// Stage writes until completion so an aborted transaction cannot lose old copies.
function memoryDB(){
 const db={rows:new Map(),full:false,close(){},transaction(name,mode){
  const rows=new Map(db.rows);
  const tx={objectStore:()=>store,abort(){tx.aborted=true;tx.onabort()}};
  function finish(){
   if(tx.aborted)return;
   if(mode==='readwrite')db.rows=rows;
   tx.oncomplete();
  }
  const store={
   transaction:tx,
   add(row){
    if(db.full||rows.has(row.week))throw Error('Cannot write backup');
    rows.set(row.week,structuredClone(row));
   },
   delete(key){rows.delete(key)},
   get(key){
    const req={result:structuredClone(rows.get(key))};
    queueMicrotask(()=>{req.onsuccess();finish()});
    return req;
   },
   index:()=>({openKeyCursor(){
    const req={},pending=[...rows.values()].sort((a,b)=>b.created-a.created);
    function step(){
     const next=pending.shift();
     req.result=next?{key:next.created,primaryKey:next.week,continue:()=>queueMicrotask(step)}:null;
     req.onsuccess();
     if(!next)finish();
    }
    queueMicrotask(step);
    return req;
   }})
  };
  return tx;
 }};
 db.open=()=>{const req={result:db};queueMicrotask(()=>req.onsuccess());return req};
 return db;
}
async function app(raw){
 const db=memoryDB(),storage=new Map(),events={};
 if(raw!==undefined)storage.set(KEY,raw);
 const node=()=>({append(){},replaceChildren(){},setAttribute(){},remove(){},click(){},close(){}});
 const ui=Object.fromEntries(['backupDialog','backupList','weeklyLabel','backupStatus','lastExport',
   'v7export','v7importButton','weeklyBackups','closeBackups','restoreFile','v7importFile'].map(id=>[id,node()]));
 let now=new Date(2026,10,8,12),midnight;
 class Clock extends Date{constructor(...args){super(...(args.length?args:[now.getTime()]))}}
 const on=(name,fn)=>{events[name]=fn};
 const context=vm.createContext({
  indexedDB:db,Date:Clock,addEventListener:on,
  document:{body:node(),querySelector:()=>null,createElement:node,getElementById:id=>ui[id],addEventListener:on},
  Blob,URL:{createObjectURL:blob=>{ui.download=blob;return 'blob:fixture'}},
  I18n:{confirm:()=>ui.confirmed},
  PianoSession:{stopListening:async()=>{ui.stopped=true},refreshProfile:async()=>{}},
  localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)},
  setTimeout:(fn,ms)=>{if(ms!==30000)midnight=fn},clearTimeout(){}
 });
 context.window=context;
 for(const file of ['weekly-backups.js','v7.js'])vm.runInContext(source(file),context);
 await tick();
 return {db,ui,storage,p:context.P7,backups:context.WeeklyBackups,
  async day(n,stayOpen=false){
   now=new Date(2026,10,n,0,0,1);
   if(stayOpen)midnight();else events.visibilitychange();
   await tick();
  }
 };
}
test('first practice triggers a local copy, then the snapshot stays fixed until Monday',async()=>{
 const a=await app();
 assert.equal(a.db.rows.size,0);
 a.p.addProfile('Elly','👧');await tick();
 assert.equal(a.db.rows.size,0);
 a.p.addManualTime('2026-11-08',20,'1022');await tick();
 a.p.addManualTime('2026-11-08',5,'1022');await tick();
 const [first]=await a.backups.list(new Date(2026,10,8));
 assert.equal(first.week,'2026-11-02');
 const snapshot=await a.backups.read(first,new Date(2026,10,8));
 assert.equal(snapshot.profiles.length,2);
 assert.equal(snapshot.profiles[1].history['2026-11-08'],1200000);
 assert.equal(a.p.current().history['2026-11-08'],1500000);
 await a.day(9,true);await a.day(15);
 assert.deepEqual([...a.db.rows.keys()],['2026-11-02','2026-11-09']);
 assert.equal(a.db.rows.get('2026-11-09').data.profiles[1].history['2026-11-08'],1500000);
 assert.equal(a.storage.has('piano-cottage-last-export'),false);
});
test('retain 30 local dates across months and reject stale restore requests',async()=>{
 const a=await app();
 a.p.addManualTime('2026-11-08',1,'1022');await tick();
 const [first]=await a.backups.list(new Date(2026,10,8));
 for(const day of [9,16,23,30,37])await a.day(day);
 assert.equal(a.db.rows.size,6); // first visit on Sunday, then five Mondays
 assert.ok(await a.backups.read(first,new Date(2026,11,7,23,59)));
 assert.equal(await a.backups.read({...first,created:first.created+1},new Date(2026,11,7)),undefined);
 assert.equal(await a.backups.read(first,new Date(2026,11,8)),undefined);
 await a.day(38);
 assert.equal(a.db.rows.has(first.week),false);
 assert.equal(a.db.rows.size,5);
});
test('a missed week is not backfilled and failed writes leave readable backups',async()=>{
 const a=await app();
 a.p.addManualTime('2026-11-08',1,'1022');await tick();
 a.db.full=true;
 await a.day(23);
 assert.equal(a.ui.weeklyLabel.textContent,'备份异常');
 assert.equal((await a.backups.list(new Date(2026,10,23))).length,1);
 a.p.addManualTime('2026-11-23',3,'1022');
 assert.equal(JSON.parse(a.storage.get(KEY)).profiles[0].history['2026-11-23'],180000);
 a.db.full=false;await a.day(24);
 assert.equal(a.ui.weeklyLabel.textContent,'每周备份');
 assert.deepEqual([...a.db.rows.keys()],['2026-11-02','2026-11-23']);
});
test('unreadable practice data is never backed up as a fresh empty profile',async()=>{
 const a=await app('{');
 assert.equal(a.db.rows.size,0);
 assert.equal(a.storage.get(KEY),'{');
});
test('only a manual export sets the local timestamp and it matches the JSON file',async()=>{
 const a=await app();
 assert.equal(a.ui.lastExport.textContent,'暂无导出记录');
 a.p.addManualTime('2026-11-08',1,'1022');await tick();
 a.ui.v7export.onclick();
 const exported=JSON.parse(await a.ui.download.text());
 assert.equal(exported.profiles[0].history['2026-11-08'],60000);
 assert.equal(a.storage.get('piano-cottage-last-export'),exported.exportedAt);
 await a.day(9,true);
 assert.equal(a.db.rows.size,2);
 assert.equal(a.ui.lastExport.textContent,'上次导出 2026-11-08 12:00');
 assert.equal(a.storage.get('piano-cottage-last-export'),exported.exportedAt);
});
test('file restore validates legacy exports before confirmation and never changes last export',async()=>{
 const a=await app();
 const before=a.storage.get(KEY);
 const old={version:7,activeId:'pfirst01',exportedAt:'2026-11-05T00:00:00.000Z',
  profiles:[{id:'pfirst01',name:'Elly',avatar:'👧',history:{'2026-11-05':1200000}}]};
 const load=raw=>a.ui.v7importFile.onchange({target:{files:[new Blob([raw])]}});
 a.ui.confirmed=true;await load('{');
 assert.match(a.ui.backupStatus.textContent,/恢复失败/);
 a.ui.confirmed=false;await load(JSON.stringify(old));
 assert.equal(a.ui.stopped,undefined);
 assert.equal(a.storage.get(KEY),before);
 a.ui.confirmed=true;await load(JSON.stringify(old));await tick();
 assert.equal(a.ui.stopped,true);
 assert.equal(a.p.current().history['2026-11-05'],1200000);
 assert.equal(a.ui.lastExport.textContent,'暂无导出记录');
 assert.equal(a.db.rows.size,1);
});
