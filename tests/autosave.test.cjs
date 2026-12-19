const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const createScreenWakeLock=require('../screen-awake.js');
const key='piano-cottage-v7-data';
const day='2026-11-15';
const seed=()=>({version:7,activeId:'pfirst01',profiles:[
 {id:'pfirst01',name:'Elly',avatar:'👧',dailyGoal:20,weeklyGoal:120,history:{[day]:60000}},
 {id:'psecond1',name:'Mom',avatar:'🐱',dailyGoal:20,weeklyGoal:120,history:{}}
]});

// Exercise the real persistence, PCM processing and lifecycle handlers without
// a browser, microphone or animation frames. Storage is isolated in memory.
function app(saved=seed(),closeWait=Promise.resolve(),preference){
 const storage=new Map([[key,JSON.stringify(saved)]]),elements=new Map(),events=new Map();
 if(preference!==undefined)storage.set('piano-cottage-sensitivity',preference);
 let full=false,processor,audioContext,saveCount=0,now=10000,resumeError=null;
 const element=id=>{
  if(String(id).startsWith('v7')||['profileName','profileAvatar'].includes(id))return null;
  if(!elements.has(id))elements.set(id,{textContent:'',style:{setProperty(){}},classList:{toggle(){}},
   setAttribute(){},append(){},insertAdjacentElement(){},querySelector(){return null;}});
  return elements.get(id);
 };
 const document={hidden:false,getElementById:element,querySelector:()=>null,createElement:()=>element(Symbol()),addEventListener:(name,fn)=>events.set(name,fn)};
 const node=()=>({connect(){},disconnect(){},gain:{value:0}});
 class AudioContext {
  sampleRate=16000;state='running';destination={};
  constructor(){audioContext=this;}
  async resume(){if(resumeError)throw resumeError;this.state='running';}async close(){await closeWait;this.state='closed';}
  createMediaStreamSource(){return node();}createGain(){return node();}
  createScriptProcessor(){processor=node();return processor;}
 }
 class TestDate extends Date {constructor(...args){super(...(args.length?args:[2026,10,15,12]));}}
 const window={AudioContext,createScreenWakeLock,addEventListener:(name,fn)=>events.set(name,fn)};
 const navigator={mediaDevices:{getUserMedia:async()=>({getTracks:()=>[{stop(){}}]})}};
 const context=vm.createContext({window,document,navigator,Date:TestDate,setTimeout,clearTimeout,URL,
  localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>{if(full)throw Error('QuotaExceeded');storage.set(k,v);saveCount++;}},
  performance:{now:()=>now},requestAnimationFrame:()=>1,cancelAnimationFrame(){},categories:[]});
 for(const file of ['v7.js','app.js'])vm.runInContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),context);
 vm.runInContext('loadClassifier=async()=>{classifier={classify:()=>[{classifications:[{categories}]}]}}',context);
 return {window,document,events,context,element,saved:()=>JSON.parse(storage.get(key)),saveCount:()=>saveCount,
  full:value=>{full=value;},
  advance(ms){now+=ms;vm.runInContext('uiLoop(performance.now())',context);},
  interrupt(error){resumeError=error;audioContext.state='interrupted';audioContext.onstatechange();},
  allowResume(){resumeError=null;},
  feed(piano=.9,speech=0,blocks=[[15600,.04]],extra=[]){
   context.categories=[{categoryName:'Piano',score:piano},{categoryName:'Speech',score:speech},...extra];
   for(const [length,rms] of blocks){
    now+=length/16;
    const data=typeof rms==='number'?new Float32Array(length).fill(rms):rms;
    processor.onaudioprocess({inputBuffer:{getChannelData:()=>data}});
   }
  }
 };
}

test('each recognized window is stored immediately and survives reload without Stop or an animation frame',async()=>{
 const a=app();await a.element('start').onclick();
 a.feed();assert.equal(a.saved().profiles[0].history[day],60975);
 a.feed();assert.equal(a.saved().profiles[0].history[day],61950);
 const writes=a.saveCount();a.feed(0,.95);a.feed(0,0);
 assert.equal(a.saveCount(),writes,'speech and silence do not create practice records');
 assert.equal(app(a.saved()).window.P7.current().history[day],61950);
});

test('Stop persists before waiting for audio shutdown',async()=>{
 let finishClose;const closing=new Promise(resolve=>{finishClose=resolve;});
 const a=app(seed(),closing);await a.element('start').onclick();
 a.full(true);a.feed();a.full(false); // one pending write to flush
 const writes=a.saveCount(),stop=a.element('start').onclick();
 assert.equal(a.saveCount(),writes+1);
 assert.equal(a.saved().profiles[0].history[day],60975);
 finishClose();await stop;
});

test('hiding and leaving the page flush local records',async()=>{
 const a=app();await a.element('start').onclick();a.full(true);a.feed();a.full(false);
 let writes=a.saveCount();a.document.hidden=true;a.events.get('visibilitychange')();
 assert.equal(a.saveCount(),writes+1);
 assert.equal(a.saved().profiles[0].history[day],60975);
 a.document.hidden=false;a.events.get('visibilitychange')();
 a.full(true);a.feed();a.full(false);
 writes=a.saveCount();a.events.get('pagehide')();assert.equal(a.saveCount(),writes+1);
 assert.equal(a.saved().profiles[0].history[day],61950);
 a.events.get('pagehide')();assert.equal(a.saveCount(),writes+1,'clean page never writes stale data');
});

test('a failed write retains counted time in memory and a later retry saves it once',async()=>{
 const a=app();await a.element('start').onclick();a.full(true);a.feed();a.feed();
 assert.equal(a.saved().profiles[0].history[day],60000);
 assert.equal(a.window.P7.current().history[day],61950);
 a.full(false);vm.runInContext('uiLoop(5000)',a.context);
 assert.equal(a.saved().profiles[0].history[day],61950);
 a.feed();assert.equal(a.saved().profiles[0].history[day],62925);
});

test('switching players saves each player independently, including manual additions',async()=>{
 const a=app();await a.element('start').onclick();a.feed();
 await a.window.PianoSession.switchTo('psecond1');
 a.window.P7.addManualTime(day,5,'1022');
 await a.element('start').onclick();a.feed();
 const saved=a.saved();assert.equal(saved.profiles[0].history[day],60975);
 assert.equal(saved.profiles[1].history[day],300975);
 assert.deepEqual(app(saved).saved(),saved);
});

test('two nearby weak piano windows start and resume counting, including both windows',async()=>{
 const a=app();await a.element('start').onclick();
 a.feed(.08);assert.equal(a.saved().profiles[0].history[day],60000);
 a.feed(.08);assert.equal(a.saved().profiles[0].history[day],61950);
 assert.equal(a.element('status').textContent,'连续演奏识别中');

 a.feed(0,0,[[15600,0]]);assert.equal(a.element('status').textContent,'正在确认琴声');
 for(let i=0;i<5;i++){a.feed(0,0,[[15600,0]]);a.advance(0);}
 assert.equal(a.element('status').textContent,'已暂停');
 assert.equal(a.saved().profiles[0].history[day],61950);
 a.feed(.08);assert.equal(a.saved().profiles[0].history[day],61950);
 a.feed(.08);assert.equal(a.saved().profiles[0].history[day],63900);
});

test('speech and silence break weak piano confirmation and are not counted',async()=>{
 const a=app();await a.element('start').onclick();
 a.feed(.08);a.feed(.2,.31);a.feed(.08);a.feed(.08,0,[[15600,0]]);a.feed(.08);
 assert.equal(a.saved().profiles[0].history[day],60000);
 a.feed(.08);assert.equal(a.saved().profiles[0].history[day],61950);
});

test('the first confirmed window is visible and a quiet final callback does not veto a full piano window',async()=>{
 const a=app();await a.element('start').onclick();
 a.feed();assert.equal(a.element('timerSeconds').textContent,'00:00:00');
 assert.equal(a.element('timerFraction').textContent,'.9');
 a.feed(.06,0,[[12288,.04],[4096,0]]);
 assert.equal(a.saved().profiles[0].history[day],61950);
 assert.equal(a.element('timerSeconds').textContent,'00:00:01');
});

test('a failed return from an audio interruption shows a retry hint and recovered input clears it',async()=>{
 const a=app();await a.element('start').onclick();a.feed();
 a.document.hidden=true;a.events.get('visibilitychange')();
 a.interrupt(Error('resume blocked'));
 a.document.hidden=false;a.events.get('visibilitychange')();await Promise.resolve();
 assert.equal(a.element('detectValue').textContent,'音频已中断');
 assert.match(a.element('message').textContent,/停止监听后重新开始/);
 a.feed();assert.equal(a.saved().profiles[0].history[day],60975);

 a.allowResume();a.events.get('pageshow')();
 assert.equal(a.element('detectValue').textContent,'音频已中断');
 a.feed();assert.equal(a.element('message').textContent,'');
 assert.equal(a.saved().profiles[0].history[day],61950);
});

test('missing microphone callbacks expose the interruption even if the context is still running',async()=>{
 const a=app();await a.element('start').onclick();a.feed();
 a.advance(3000);
 assert.equal(a.element('detectValue').textContent,'音频已中断');
 await a.element('start').onclick();await a.element('start').onclick();a.feed();
 assert.equal(a.element('message').textContent,'');
 assert.equal(a.saved().profiles[0].history[day],61950);
});

test('quiet input is leveled for classification without boosting the displayed mic level or counting noise',async()=>{
 const a=app();await a.element('start').onclick();
 // Only a window reaching a usable level can be recognized by this model.
 vm.runInContext(`classifier.classify=block=>[{classifications:[{categories:[
  {categoryName:'Piano',score:audioRms(block)>.01?.35:0}
 ]}]}]`,a.context);
 a.feed(0,0,[[15600,.002]]);
 assert.equal(a.saved().profiles[0].history[day],60975);
 assert.equal(a.element('micValue').textContent,'3%');
 a.feed(0,0,[[15600,.0001]]);a.feed(0,0,[[15600,0]]);
 assert.equal(a.saved().profiles[0].history[day],60975);
});

test('a sharp attack cannot clip when leveling a quiet window',async()=>{
 const a=app();await a.element('start').onclick();
 const peak=vm.runInContext(`(()=>{
  let max=0;
  classifier.classify=block=>{max=Math.max(...block);return []};
  const pcm=new Float32Array(15600).fill(.001);pcm[10]=.85;
  onAudio({inputBuffer:{getChannelData:()=>pcm}});
  return max;
 })()`,a.context);
 assert.ok(peak>=.85&&peak<=1);
 assert.equal(a.saved().profiles[0].history[day],60000);
});

const keyboardMusic=[{categoryName:'Keyboard (musical)',score:.059},{categoryName:'Music',score:.8}];
test('two quiet notes with keyboard evidence confirm the opening once, including the first note',async()=>{
 const a=app();await a.element('start').onclick();
 const soft=()=>a.feed(.043,.008,[[15600,.0008]],keyboardMusic);
 soft();
 assert.equal(a.element('status').textContent,'正在确认琴声');
 assert.equal(a.saved().profiles[0].history[day],60000);
 soft();assert.equal(a.saved().profiles[0].history[day],61950);
 soft();assert.equal(a.saved().profiles[0].history[day],62925);
 assert.equal(a.element('status').textContent,'连续演奏识别中');
});

test('music or volume alone, speech, silence and isolated weak notes do not start practice',async()=>{
 const a=app();await a.element('start').onclick();
 for(let i=0;i<3;i++){
  a.feed(.043,0,[[15600,.03]],[{categoryName:'Music',score:.99}]);
  a.feed(0,0,[[15600,.03]],keyboardMusic);
  a.feed(.043,.4,[[15600,.002]],keyboardMusic);
 }
 a.feed(.043,0,[[15600,.002]],keyboardMusic);
 for(let i=0;i<3;i++)a.feed(.9,0,[[15600,.00001]],keyboardMusic);
 assert.equal(a.saved().profiles[0].history[day],60000);
 assert.match(a.element('hint').textContent,/靠近钢琴/);
 a.feed(.15);assert.equal(a.saved().profiles[0].history[day],60975);
 assert.doesNotMatch(a.element('hint').textContent,/靠近钢琴/);
});

test('the extra weak-start path respects strict mode and cannot carry across Stop or a player switch',async()=>{
 const a=app();await a.element('start').onclick();
 const soft=()=>a.feed(.065,0,[[15600,.001]],keyboardMusic);
 a.element('sensitivity').oninput({target:{value:'2'}});
 soft();soft();assert.equal(a.saved().profiles[0].history[day],60000);
 a.element('sensitivity').oninput({target:{value:'3'}});
 soft();await a.element('start').onclick();await a.element('start').onclick();
 soft();assert.equal(a.saved().profiles[0].history[day],60000);
 await a.window.PianoSession.switchTo('psecond1');await a.element('start').onclick();
 soft();assert.deepEqual(a.saved().profiles[1].history,{});
 a.feed(.4);assert.equal(a.saved().profiles[1].history[day],1950);
});

function tone(frequency,overtones=true,duration=.975){
 const samples=new Float32Array(15600);
 for(let i=0;i<Math.min(duration*16000,samples.length);i++){
  const phase=2*Math.PI*frequency*i/16000;
  samples[i]=.02*(Math.sin(phase)+(overtones ? .3*Math.sin(2*phase) : 0))*Math.exp(-2*i/16000);
 }
 return [[samples.length,samples]];
}
test('a tuned repeated note survives alternating weak scores and a competing plucked label',async()=>{
 const a=app();await a.element('start').onclick();
 for(let i=0;i<3;i++){
  a.feed(.08,0,tone(440),keyboardMusic);
  a.feed(.016,0,tone(440),[{categoryName:'Plucked string instrument',score:.11}]);
 }
 assert.equal(a.saved().profiles[0].history[day],65850);
 a.feed(.016,0,tone(330),[{categoryName:'Guitar',score:.18}]);
 assert.equal(a.saved().profiles[0].history[day],65850);
});
test('short notes and notes under speech can count but unpitched gaps cannot',async()=>{
 const a=app();await a.element('start').onclick();
 a.feed(.004,0,tone(440,true,.18),keyboardMusic);
 a.feed(0,0,[[15600,0]]);
 a.feed(.025,.36,tone(523.25),keyboardMusic);
 assert.equal(a.saved().profiles[0].history[day],61950);
});
test('pure tones, steady buzz without piano evidence, voice and other instruments cannot start',async()=>{
 const a=app();await a.element('start').onclick();
 for(let i=0;i<3;i++){
  a.feed(.04,0,tone(440,false),[{categoryName:'Music',score:.8}]);
  a.feed(0,0,tone(440),[{categoryName:'Music',score:.8}]);
  a.feed(0,.98,tone(440));
  a.feed(.015,0,tone(440),[{categoryName:'Cello',score:.4}]);
 }
 assert.equal(a.saved().profiles[0].history[day],60000);
});
test('sensitivity is restored at launch, invalid stored values fall back to Standard',()=>{
 const a=app(seed(),undefined,'5');
 assert.equal(a.element('sensitivityText').textContent,'很宽松');
 a.element('sensitivity').oninput({target:{value:'2'}});
 const saved=a.context.localStorage.getItem('piano-cottage-sensitivity');
 assert.equal(app(seed(),undefined,saved).element('sensitivity').value,'2');
 assert.equal(app(seed(),undefined,'9').element('sensitivity').value,'3');
});
test('permission denial tells the player how to enable the microphone',async()=>{
 const a=app();
 a.context.navigator.mediaDevices.getUserMedia=async()=>{throw Object.assign(Error('Permission denied'),{name:'NotAllowedError'})};
 await a.element('start').onclick();
 assert.match(a.element('message').textContent,/允许使用麦克风/);
 assert.equal(a.element('start').disabled,false);
});
test('an old pending permission request cannot block or alter a new player session',async()=>{
 const a=app();let resolveOld,entered,stopped=0;
 const waiting=new Promise(resolve=>{entered=resolve});
 const devices=a.context.navigator.mediaDevices,normal=devices.getUserMedia;
 devices.getUserMedia=()=>new Promise(resolve=>{resolveOld=resolve;entered()});
 const starting=a.element('start').onclick();await waiting;
 await a.window.PianoSession.switchTo('psecond1');
 assert.equal(a.element('start').disabled,false);
 devices.getUserMedia=normal;await a.element('start').onclick();
 resolveOld({getTracks:()=>[{stop(){stopped++}}]});await starting;
 assert.equal(stopped,1);assert.equal(a.element('start').textContent,'停止监听');
 a.feed();assert.equal(a.saved().profiles[1].history[day],975);
});
test('automatic practice cannot create data that will disappear on reload at either limit',async()=>{
 const a=app();a.window.P7.addManualTime(day,1439,'1022');
 await a.element('start').onclick();a.feed();
 assert.equal(a.saved().profiles[0].history[day],86400000);
 assert.match(a.element('message').textContent,/24 小时/);
 const full=seed();full.profiles[0].history={};
 for(let i=0;i<5000;i++)full.profiles[0].history[new Date(Date.UTC(2000,0,i+1)).toISOString().slice(0,10)]=60000;
 const b=app(full);await b.element('start').onclick();b.feed();
 assert.match(b.element('message').textContent,/日期已达上限/);
 assert.deepEqual(app(b.saved()).saved(),full);
});
