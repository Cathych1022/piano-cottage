'use strict';
// Piano Cottage v8: YAMNet sound-event classification. No loudness-based fallback.
const $ = id => document.getElementById(id);
const FIVE_SECONDS = 5000;
const AUDIO_INPUT_TIMEOUT = 3000;
// Level quiet input for YAMNet only. Keep the meter and silence check on
// the original samples, and never boost near-silence or clip a sharp attack.
const MIN_PIANO_RMS = .00016;
const MODEL_TARGET_RMS = .015;
const MAX_INPUT_GAIN = 24;
let windowSamples = 15600; // adjust to actual iPhone AudioContext sample rate
const MODEL = 'https://storage.googleapis.com/mediapipe-models/audio_classifier/yamnet/float32/1/yamnet.tflite';
const LIBS = [
  { module: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-audio@0.10.35/audio_bundle.mjs', wasm: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-audio@0.10.35/wasm' },
  { module: 'https://unpkg.com/@mediapipe/tasks-audio@0.10.35/audio_bundle.mjs', wasm: 'https://unpkg.com/@mediapipe/tasks-audio@0.10.35/wasm' }
];
// v7 profiles are loaded before this file; existing v6 history migrates once.
let ctx=null, stream=null, source=null, node=null, silentGain=null, classifier=null;
let listening=false, active=false, initializing=false, generation=0, raf=0;
let lastPiano=0, lastWindowAccepted=false, accumulated=0, lastSave=0, lastUI=0;
let lastAudioInput=0, audioInterrupted=false, lastPianoEvidence=0, lastNote=null;
let samples=[], sampleCount=0, pendingPiano=null, sensitivity=3, quietWindows=0;
let history=window.P7.current().history;
let wakeLockWarningShown=false;
function renderWakeLockStatus({status,wanted}){
  const messages={
    idle:'开始监听后自动保持屏幕常亮，停止后恢复自动锁屏。',
    requesting:'正在开启屏幕常亮…',
    active:'屏幕常亮已开启，停止监听后恢复自动锁屏。',
    hidden:'回到页面后会重新开启屏幕常亮。',
    blocked:'系统未允许屏幕常亮，请检查低电量模式后重试。',
    released:'屏幕常亮已被系统关闭，请重试。',
    unsupported:'此浏览器不支持屏幕常亮，请手动延长自动锁屏时间。'
  };
  $('wakeLockStatus').textContent=messages[status];
  $('wakeLockRetryWrap').hidden=!(wanted&&['blocked','released'].includes(status));
  if(wanted&&!document.hidden&&['blocked','released','unsupported'].includes(status)&&!wakeLockWarningShown){
    wakeLockWarningShown=true;window.P7.notify(messages[status]);
  }
}
const screenAwake=window.createScreenWakeLock({
  request:navigator.wakeLock?.request?()=>navigator.wakeLock.request('screen'):null,
  isVisible:()=>!document.hidden,
  onChange:renderWakeLockStatus
});
$('wakeLockRetry').onclick=()=>{wakeLockWarningShown=false;screenAwake.resume();};
const dayKey=()=>{const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`};
function save(){window.P7.save();window.P7.refresh();}
function format(ms){const s=Math.floor(ms/1000);return [Math.floor(s/3600),Math.floor(s%3600/60),s%60].map(n=>String(n).padStart(2,'0')).join(':')}
function short(ms){const m=Math.floor(ms/60000);return m>=60?`${Math.floor(m/60)}时${m%60}分`:`${m} 分钟`}
function updateStats(){ $('timerSeconds').textContent=format(accumulated);$('timerFraction').textContent='.'+Math.floor(accumulated%1000/100);$('today').textContent=short(history[dayKey()]||0);let sum=0;for(let i=0;i<7;i++){const d=new Date();d.setDate(d.getDate()-i);const k=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;sum+=history[k]||0}$('week').textContent=short(sum)}
function setState(kind,info){
  const labels={active:'连续演奏识别中',paused:'已暂停',idle:'等待钢琴声音',checking:'正在确认琴声'};
  const status=$('status');status.className='status '+kind;status.textContent=labels[kind];
  $('hint').textContent=info;$('wave').classList.toggle('live',kind==='active');
}
function updateListenButton(running){const b=$('start');(b.querySelector('.listen-label')||b).textContent=running?'停止监听':'开始监听';b.setAttribute('aria-pressed',String(running))}
for(let i=0;i<17;i++){const b=document.createElement('i');b.style.setProperty('--h',`${9+Math.round(Math.abs(8-i)*1.6)}px`);b.style.setProperty('--delay',`${i*.05}s`);$('wave').append(b)}
const meter=document.createElement('div');meter.id='micDiagnostic';meter.style.cssText='margin-top:12px;font-size:12px;line-height:1.7;color:#795640';meter.innerHTML='<div>🎙 麦克风 <span id="micValue">0%</span> · <span id="detectValue">AI 未加载</span></div><div style="height:8px;border-radius:8px;background:#dec7a3;overflow:hidden;margin:4px auto;max-width:240px"><div id="micBar" style="height:100%;width:0%;background:#6f9b77;transition:width .12s"></div></div><div id="aiDetail" aria-live="polite">AI 检测 · 只统计确认的钢琴片段</div>';
$('countdown').insertAdjacentElement('afterend',meter);
function labelScore(categories, token){return Math.max(0,...categories.filter(c=>(c.categoryName||c.displayName||'').toLowerCase().includes(token)).map(c=>Number(c.score)||0))}
function audioRms(input){
  let power=0;
  for(const sample of input)power+=sample*sample;
  return Math.sqrt(power/input.length);
}
function levelPianoInput(block,rms){
  if(rms<MIN_PIANO_RMS||rms>=MODEL_TARGET_RMS)return;
  let peak=0;
  for(const sample of block)peak=Math.max(peak,Math.abs(sample));
  const gain=Math.min(MAX_INPUT_GAIN,MODEL_TARGET_RMS/rms,.98/peak);
  // This window is a private copy, separate from the microphone callback.
  if(gain>1)for(let i=0;i<block.length;i++)block[i]*=gain;
}
function clearAudioWindow(){samples=[];sampleCount=0;pendingPiano=null;quietWindows=0;lastPianoEvidence=0;lastNote=null;}
function addPractice(key,duration){
  const added=window.P7.creditPractice(history,key,duration);
  accumulated+=added;
  if(added<duration)fail(history[key]?'当天累计时间不能超过 24 小时':'记录日期已达上限，请先导出备份');
  return added===duration;
}

// YAMNet can give alternating high/low scores for the same repeated note.
// Check short frames for a stable tuned fundamental AND an overtone. Use
// normalized autocorrelation for pitch and a few Goertzel bins for partials.
// No raw samples are retained between analysis windows.
function pianoFrames(block,rate){
  const stride=Math.max(1,Math.floor(rate/8000)),hz=rate/stride;
  const frame=Math.round(.064*hz),hop=Math.round(.032*hz);
  const pcm=new Float32Array(Math.floor(block.length/stride));
  for(let i=0;i<pcm.length;i++){
    let sum=0;
    for(let j=0;j<stride;j++)sum+=block[i*stride+j];
    pcm[i]=sum/stride;
  }
  const low=Math.floor(hz/1550),high=Math.ceil(hz/72);
  const corr=new Float32Array(high+2);
  let run=0,longest=0,stable=0,previous=0,dominant=null;
  for(let start=0;start+frame<=pcm.length;start+=hop){
    const end=start+frame;
    let power=0,mean=0;
    for(let i=start;i<end;i++){mean+=pcm[i];power+=pcm[i]*pcm[i];}
    if(power<frame*MIN_PIANO_RMS**2||mean*mean>frame*power*.1){run=0;continue}
    let lag=0;
    for(let d=low-1;d<=high+1;d++){
      let xy=0,total=0;
      for(let i=start+d;i<end;i++){
        const x=pcm[i],y=pcm[i-d];
        xy+=x*y;total+=x*x+y*y;
      }
      corr[d]=total?2*xy/total:0;
      if(d<=low)continue;
      const a=corr[d-2],b=corr[d-1],c=corr[d];
      if(b>.45&&b>a&&b>=c){
        lag=d-1+.5*(a-c)/(a-2*b+c);
        break;
      }
    }
    if(!lag){run=0;continue}
    const pitch=12*Math.log2(hz/lag/440),note=Math.round(pitch);
    if(Math.abs(pitch-note)>.34){run=0;continue}
    function partial(n){
      const coefficient=2*Math.cos(2*Math.PI*n/lag);
      let s1=0,s2=0;
      for(let i=start;i<end;i++){
        const s=pcm[i]+coefficient*s1-s2;
        s2=s1;s1=s;
      }
      return 2*(s1*s1+s2*s2-coefficient*s1*s2)/(frame*power);
    }
    const fundamental=partial(1);
    let overtone=0;
    for(let n=2;n<=5&&n<lag/2;n++)overtone=Math.max(overtone,partial(n));
    if(fundamental<.04||overtone<.002||fundamental+overtone<.3){run=0;continue}
    run=previous===note?run+1:1;previous=note;
    if(run>=3)stable+=run===3?3:1;
    if(run>longest){longest=run;dominant=note;}
  }
  return {stable,longest,dominant};
}
function inspectAudio(block){
  if(!listening||!classifier)return;
  const energy=audioRms(block);
  levelPianoInput(block,energy);
  let results;
  try{results=classifier.classify(block,ctx.sampleRate)}catch(e){fail('AI 音频分类失败：'+(e.message||e));return}
  const cats=(Array.isArray(results)?results:[results]).flatMap(r=>(r?.classifications||[]).flatMap(c=>c.categories||[]));
  const piano=labelScore(cats,'piano');
  const keyboard=labelScore(cats,'keyboard (musical)');
  const speech=Math.max(labelScore(cats,'speech'),labelScore(cats,'conversation'),labelScore(cats,'narration'));
  const genericMusic=labelScore(cats,'music');
  const best=[...cats].sort((a,b)=>(b.score||0)-(a.score||0))[0];
  const lastLabel=(best?.categoryName||best?.displayName||'未知声音');
  const threshold=[.25,.18,.12,.085,.055][sensitivity-1];
  const now=performance.now();
  const duration=block.length/ctx.sampleRate*1000;
  const speechDominant=speech>=.28 && speech>piano*1.4;
  const audible=energy>=MIN_PIANO_RMS;
  const strongPiano=audible && piano>=threshold && piano>=speech*.85 && !speechDominant;
  const inPianoRun=active && now-lastPiano<FIVE_SECONDS;
  // Pitch alone also occurs in speech, other instruments and steady hum.
  // Require piano evidence, or bridge just one obscured window of a run.
  const instrument=/guitar|violin|flute|trumpet|cello|bowed|wind instrument|plucked|string section|brass|organ|accordion|saxophone|synthesizer/i;
  const other=Math.max(0,...cats.filter(c=>instrument.test(c.categoryName||c.displayName)).map(c=>Number(c.score)||0));
  const bridge=inPianoRun&&lastPianoEvidence>0&&now-lastPianoEvidence<duration*1.5;
  const candidate=piano>=.003||keyboard>=.003||genericMusic>=.15;
  const frames=audible&&sensitivity>=3&&candidate?pianoFrames(block,ctx.sampleRate):null;
  // A second strike of a known key can be labelled "plucked string".
  // Do not grant this tolerance to a new pitch or to an unrelated instrument.
  const repeated=bridge&&lastNote!==null&&frames?.dominant===lastNote&&piano>=.003;
  const shortNote=frames?.stable<=9&&genericMusic>=.15&&!speechDominant;
  const competing=other>Math.max(repeated ? .22 : bridge ? .06 : .018,piano*1.65);
  const mixedPiano=speechDominant&&piano>=.02&&keyboard>=.02&&genericMusic>=.5;
  const pitched=frames&&!competing&&(bridge||shortNote||mixedPiano||(piano>=.003&&keyboard<=piano*1.25))&&
      (speechDominant?frames.longest>=5&&frames.stable>=7:frames.longest>=3);
  const sustainThreshold=Math.max(.018,threshold*.35);
  const softPiano=inPianoRun && audible && piano>=sustainThreshold
      && piano>=speech*.65 && !speechDominant;
  // For a soft opening, accept sustain-level piano evidence only with musical
  // keyboard support and little speech. No single weak window starts the timer.
  const supportedPiano=sensitivity>=3 && piano>=Math.max(.035,sustainThreshold)
      && keyboard>=.035 && genericMusic>=.5 && speech<piano*.5;
  const weakStart=!inPianoRun && audible && piano>speech && !speechDominant
      && (piano>=Math.max(.035,threshold*.6)||supportedPiano);
  const confirmedPair=(weakStart||strongPiano||pitched) && pendingPiano && now-pendingPiano.at<=duration*2;
  quietWindows=audible?0:quietWindows+1;
  lastWindowAccepted=Boolean(strongPiano || softPiano || confirmedPair || pitched);
  if(lastWindowAccepted){
    if(confirmedPair&&!addPractice(pendingPiano.key,pendingPiano.duration))return;
    pendingPiano=null;
    lastPiano=now;
    lastNote=frames?.dominant??null;
    if(strongPiano||softPiano||weakStart||piano>=.003)lastPianoEvidence=now;
    active=true;
    setState('active','AI 确认是钢琴声音，正在累计有效练习时间 ♪');
    $('countdown').textContent='连续 5 秒未识别到钢琴后自动暂停';
    if(!addPractice(dayKey(),duration))return;
    window.P7.save();
  }else{
    pendingPiano=weakStart?{key:dayKey(),duration,at:now}:null;
    if(inPianoRun)setState('checking','正在核验新片段，未确认的片段暂不计时');
    else if(pendingPiano)setState('checking','请继续弹奏，确认后会计入开头');
    else if(!active&&lastPiano)setState('paused','超过 5 秒未识别到钢琴，自动暂停');
    else if(!active)setState('idle',quietWindows>=3?'收音很轻，请把手机靠近钢琴':'请弹奏钢琴，AI 正在分辨钢琴声和人声');
  }
  $('detectValue').textContent=strongPiano||confirmedPair||pitched?'✅ 钢琴已确认':
      softPiano?'🎹 连续演奏识别中':
      speechDominant?'🗣️ 识别到人声，不计时':
      inPianoRun||pendingPiano?'🎵 正在核验演奏片段':'⛔ 未确认钢琴';
  $('aiDetail').textContent=`AI 判断：${lastLabel} · 钢琴 ${Math.round(piano*100)}% · 人声 ${Math.round(speech*100)}% · 音乐 ${Math.round(genericMusic*100)}% · 连续识别 ${softPiano?'是':'否'}`;
  updateStats();
}
function onAudio(event){
  if(!listening||ctx?.state!=='running')return;
  lastAudioInput=performance.now();
  if(audioInterrupted){audioInterrupted=false;showListening();}
  const input=event.inputBuffer.getChannelData(0);
  const percent=Math.min(100,Math.round(audioRms(input)*1600));
  $('micValue').textContent=percent+'%';$('micBar').style.width=percent+'%';
  // Streaming PCM blocks are copied because the audio callback's buffer is reused.
  let at=0;
  while(listening&&at<input.length){const n=Math.min(input.length-at,windowSamples-sampleCount);samples.push(Float32Array.from(input.subarray(at,at+n)));sampleCount+=n;at+=n;
    if(sampleCount===windowSamples){const joined=new Float32Array(windowSamples);let offset=0;for(const b of samples){joined.set(b,offset);offset+=b.length}samples=[];sampleCount=0;inspectAudio(joined)}
  }
}
function uiLoop(t){
  if(!listening)return;
  if(!document.hidden&&!audioInterrupted&&t-lastAudioInput>=AUDIO_INPUT_TIMEOUT)markAudioInterrupted();
  if(active&&t-lastPiano>=FIVE_SECONDS){
    active=false;setState('paused','超过 5 秒未识别到钢琴，自动暂停');
    $('countdown').textContent='再次弹奏即可继续累计';
  }
  if(t-lastUI>300){
    if(active&&!lastWindowAccepted){
      const seconds=((FIVE_SECONDS-(t-lastPiano))/1000).toFixed(1);
      $('countdown').textContent=`尚未确认钢琴，${seconds} 秒后暂停（未确认片段不计时）`;
    }
    updateStats();lastUI=t;
  }
  if(t-lastSave>3000){save();lastSave=t}
  raf=requestAnimationFrame(uiLoop);
}
function showListening(){
  $('detectValue').textContent='AI 已启动，等待钢琴';
  $('aiDetail').textContent='钢琴 AI 检测 · Safari 兼容模式（仅 Piano 计时）';
  $('countdown').textContent='连续 5 秒未识别到钢琴后自动暂停';
  $('message').textContent='';
  setState('idle','请弹奏钢琴，AI 正在分辨钢琴声和人声');
}
function markAudioInterrupted(){
  if(!audioInterrupted){
    audioInterrupted=true;active=false;lastPiano=0;
    clearAudioWindow();
    setState('paused','麦克风输入已中断');
    $('countdown').textContent='';
    $('detectValue').textContent='音频已中断';
    $('aiDetail').textContent='';
    $('micBar').style.width='0%';$('micValue').textContent='0%';
  }
  if(!document.hidden)$('message').textContent='如果音频未自动恢复，请停止监听后重新开始。';
}
async function loadClassifier(){
  if(classifier)return classifier;
  $('detectValue').textContent='正在下载钢琴识别 AI…';
  const errors=[];
  for(const lib of LIBS){
    try {
      $('detectValue').textContent='正在加载 Safari 兼容版钢琴 AI…';
      const mp=await import(lib.module);
      // Safari may support basic SIMD but reject relaxed-SIMD instructions in the
      // default MediaPipe WASM binary. Explicitly select the portable no-SIMD
      // build instead of relying on MediaPipe's basic-SIMD feature test.
      const fileset={
        wasmLoaderPath: lib.wasm + '/audio_wasm_nosimd_internal.js',
        wasmBinaryPath: lib.wasm + '/audio_wasm_nosimd_internal.wasm'
      };
      classifier=await mp.AudioClassifier.createFromOptions(fileset,{baseOptions:{modelAssetPath:MODEL},maxResults:-1,scoreThreshold:0});
      return classifier;
    } catch(e) {
      errors.push(new URL(lib.module).hostname+': '+(e instanceof Event ? '音频运行文件加载失败（检查 CDN 资源或浏览器兼容性）' : (e?.message||String(e))));
    }
  }
  throw new Error('AI 模块加载失败（两条线路均失败）。'+errors.join('；'));
}
async function start(){
  if(listening||initializing||window.P7.canRecord?.()===false)return;
  initializing=true;const myGeneration=++generation;
  let requestingMic=false;
  wakeLockWarningShown=false;screenAwake.start();
  $('start').disabled=true;$('message').textContent='首次使用需联网下载 AI 模型（可能需要数秒）。音频只在手机上分析。';
  try{
    if(!navigator.mediaDevices?.getUserMedia)throw new Error('请使用 HTTPS Safari 打开应用');
    // Resume directly from the Start gesture, before downloading the model.
    const audioContext=new (window.AudioContext||window.webkitAudioContext)({sampleRate:16000});
    ctx=audioContext;
    await audioContext.resume();if(myGeneration!==generation)return;
    // Load ML before microphone so that unclassified audio is never mistakenly counted.
    await loadClassifier();if(myGeneration!==generation)return;
    windowSamples=Math.round(ctx.sampleRate*.975);
    requestingMic=true;
    const mic=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false,channelCount:1},video:false});
    requestingMic=false;
    if(myGeneration!==generation){mic.getTracks().forEach(track=>track.stop());return;}
    stream=mic;
    source=ctx.createMediaStreamSource(stream);
    // ScriptProcessor is supported by Safari; a muted connection keeps callbacks running.
    node=ctx.createScriptProcessor(4096,1,1);silentGain=ctx.createGain();silentGain.gain.value=0;
    source.connect(node);node.connect(silentGain);silentGain.connect(ctx.destination);
    if(ctx.state!=='running')await ctx.resume();
    if(myGeneration!==generation)return;
    clearAudioWindow();lastPiano=0;lastAudioInput=performance.now();lastWindowAccepted=false;
    listening=true;active=false;audioInterrupted=false;
    ctx.onstatechange=()=>{
      if(listening&&ctx===audioContext&&audioContext.state!=='running')markAudioInterrupted();
    };
    screenAwake.resume();
    node.onaudioprocess=event=>{if(ctx===audioContext)onAudio(event);};
    updateListenButton(true);showListening();
    raf=requestAnimationFrame(uiLoop);
  }catch(e){
    if(myGeneration!==generation)return;
    const message=requestingMic?
      (['NotAllowedError','SecurityError'].includes(e.name)?'请在网站设置中允许使用麦克风，然后重新开始监听。':'无法使用麦克风，请检查设备是否连接或被占用。'):
      '无法启动钢琴 AI：'+(e.message||String(e))+'。请保持联网并在 Safari 重新打开。';
    fail(message);
  }finally{if(myGeneration===generation){initializing=false;$('start').disabled=false}}
}
async function stop(){generation++;listening=false;active=false;cancelAnimationFrame(raf);
  initializing=false;$('start').disabled=false;
  save(); // Save before asynchronous microphone/AudioContext cleanup.
  screenAwake.stop();
  if(node){node.onaudioprocess=null;try{node.disconnect()}catch{}node=null}if(source){try{source.disconnect()}catch{}source=null}if(silentGain){try{silentGain.disconnect()}catch{}silentGain=null}
  stream?.getTracks().forEach(t=>t.stop());stream=null;
  const closingContext=ctx;ctx=null;
  clearAudioWindow();audioInterrupted=false;lastWindowAccepted=false;
  updateListenButton(false);setState('idle','监听已关闭，点击按钮重新开始');
  $('countdown').textContent='超过 5 秒未检测到钢琴后暂停；停顿不计时';$('detectValue').textContent='监听已关闭';
  $('micBar').style.width='0%';$('micValue').textContent='0%';$('message').textContent='';
  if(closingContext){closingContext.onstatechange=null;await closingContext.close().catch(()=>{});}
}
function fail(message){stop();$('message').textContent=message;}
$('start').onclick=()=>listening?stop():start();
$('reset').onclick=()=>{if(window.I18n.confirm('重置本次累计时间？今日练习记录不会清除。')){accumulated=0;clearAudioWindow();updateStats()}};
$('settings').onclick=()=>$('settingsDialog').showModal();$('closeSettings').onclick=()=>$('settingsDialog').close();
const sensitivityKey='piano-cottage-sensitivity';
function setSensitivity(value){
  const n=Number(value);
  sensitivity=Number.isInteger(n)&&n>=1&&n<=5?n:3;
  pendingPiano=null;
  $('sensitivity').value=String(sensitivity);
  $('sensitivityText').textContent=['非常严格','严格','标准','宽松','很宽松'][sensitivity-1];
}
try{setSensitivity(localStorage.getItem(sensitivityKey))}catch{setSensitivity(3)}
$('sensitivity').oninput=e=>{
  setSensitivity(e.target.value);
  try{localStorage.setItem(sensitivityKey,String(sensitivity))}catch{window.P7.notify('灵敏度仅在本次使用中生效')}
};
function returnToForeground(){
  screenAwake.resume();
  if(!listening||document.hidden)return;
  lastAudioInput=performance.now();
  const audioContext=ctx;
  if(audioInterrupted||audioContext.state!=='running')markAudioInterrupted();
  else $('message').textContent='';
  if(['suspended','interrupted'].includes(audioContext.state))audioContext.resume().catch(()=>{});
}
document.addEventListener('visibilitychange',()=>{
  if(document.hidden){
    save();
    clearAudioWindow();
    screenAwake.suspend();
    if(listening){$('message').textContent='锁屏/进入后台时 iPhone 可能停止音频分析，请保持 App 在前台';}
  }else returnToForeground();
});
window.addEventListener('pagehide',()=>{save();clearAudioWindow();screenAwake.suspend();});
window.addEventListener('pageshow',returnToForeground);
// Prevent time leaking across family members: stop audio before switching or restoring.
window.PianoSession={
  refreshStats:updateStats,
  async stopListening(){if(listening||initializing)await stop();else save()},
  async refreshProfile(){
    history=window.P7.current().history;
    accumulated=0;lastPiano=0;lastWindowAccepted=false;active=false;clearAudioWindow();
    updateStats();window.P7.refresh();
    setState('idle','已切换至 '+window.P7.current().name+'，点击开始监听');
  },
  async switchTo(id){
    if(id===window.P7.current().id)return;
    await this.stopListening();
    if(window.P7.changeActive(id)===false)return;
    await this.refreshProfile();
  }
};
if('serviceWorker'in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>{});
updateStats();
