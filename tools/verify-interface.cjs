// Essais Chromium avec bibliothèque et API simulées : aucune action sur Windows.
// Outils : « npm install » une fois dans tools/dev (playwright-core, sans navigateur téléchargé) ; le test
// prend Microsoft Edge, installé avec Windows. KANEMODE_PLAYWRIGHT / KANEMODE_BROWSER peuvent préciser les chemins.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http=require('node:http');
const {chromium}=(()=>{
  if(process.env.KANEMODE_PLAYWRIGHT) return require(process.env.KANEMODE_PLAYWRIGHT);
  for(const name of ['playwright-core','playwright']){try{return require(require.resolve(name,{paths:[path.join(__dirname,'dev','node_modules')]}));}catch{/* suivant */}}
  console.error('Playwright manquant : lancez « npm install » dans tools/dev');process.exit(2);
})();
const root=path.resolve(__dirname,'..'), dir=process.env.KANEMODE_UI_OUTPUT;
let dolbyState={available:true,installed:false,appVersion:null,license:null,controllable:true,devices:[{id:'headset',name:'Casque de test',default:true,supported:['off','headphones','sonic'],selected:'off',active:'off'},{id:'tv',name:'TV de test',default:false,supported:['off','homeTheater'],selected:'off',active:'off'}]};
let dolbyRefuse=false;const dolbyActions=[];
let artRequests=0; const apiCalls=[]; let artStyle='';
let launchers=[], libraryVersion=1;
let removalState={overrides:{}}, launchFailure=false, streamFailure=false;
const launchRequests=[], removalRequests=[];
let accountState={enabled:true,installed:true,prepared:true,online:true,exe:'D:\\Playnite\\Playnite.DesktopApp.exe',count:5000,uninstalled:4200,installable:4199,providers:[{id:'10000000-0000-0000-0000-000000000001',name:'Steam',count:3000,settings:true},{id:'10000000-0000-0000-0000-000000000002',name:'Une nouvelle boutique au nom long',count:2000,settings:true}]};
const accountActions=[];
let powerConfig={}, sysState={available:true,volume:45,muted:false,brightness:70,radios:[],ac:false,mode:null};
const powerModel=require('../host/lib/power-profiles').create({read:()=>structuredClone(powerConfig),write:c=>{powerConfig=c;},policy:async()=>({ac:sysState.ac}),expand:async p=>p,apply:async()=>({done:['powermode'],errors:[]}),applied:mode=>{sysState.mode=mode;}});
const removal=require('./../host/lib/library-removal');
const games=Array.from({length:803},(_,i)=>({id:'fixture:'+i,source:'steam',name:['Horizon — Les terres oubliées','Forza Horizon 5','Sea of Stars','Ori and the Will of the Wisps','Expédition 33','Hades II','Jusant','No Man’s Sky'][i%8]+(i<8?'':' '+i),installed:true,type:'game',lastPlayed:803-i,playtime:0,art:{portrait:'/art/'+i+'/portrait?r=1',hero:'/art/'+i+'/hero?r=1'},meta:{genres:['Action']}}));
const latest={version:'3.2.0',notes:'Version de test',msix:{size:117845231}};
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost'); const p=url.pathname;
  apiCalls.push({method:req.method,url:req.url}); const json=x=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(x));};
  if(p.startsWith('/api/')) {
    if(p==='/api/power/profiles') {if(req.method==='POST'){let data='';for await(const c of req)data+=c;const b=JSON.parse(data),v=require('../host/lib/power-profiles').profiles(powerConfig);for(const src of ['battery','ac'])if(b[src])v[src]={...v[src],...b[src]};if('auto' in b)v.auto=b.auto;powerConfig.powerProfiles=v;}return json(require('../host/lib/power-profiles').profiles(powerConfig));}
    if(p==='/api/power/mode'){let data='';for await(const c of req)data+=c;const b=JSON.parse(data),r=await powerModel.select(b.mode);return json({...r,state:sysState});}
    if(p==='/api/stream/open') return json(streamFailure?{ok:false,error:'Erreur streaming simulée'}:{ok:true});
    if(p==='/api/accounts')return json(accountState);
    if(p==='/api/accounts/config'){let data='';for await(const c of req)data+=c;accountActions.push(JSON.parse(data));accountState.enabled=JSON.parse(data).enabled;return json(accountState);}
    if(p==='/api/accounts/sync'){accountActions.push({sync:true});return json(accountState);}
    if(p==='/api/accounts/open'){let data='';for await(const c of req)data+=c;accountActions.push(JSON.parse(data));return json({ok:true});}
    if(p==='/api/dolby' && req.method==='GET') return json(dolbyState);
    if(p==='/api/dolby' && req.method==='POST') {let data='';for await(const chunk of req)data+=chunk;const body=JSON.parse(data);if(dolbyRefuse){res.statusCode=400;return json({error:'Windows n’a pas appliqué ce format. Vérifiez la licence et la configuration dans Dolby Access.'});}const d=dolbyState.devices.find(d=>d.id===body.device);d.selected=d.active=body.mode;return json({...dolbyState,verified:true});}
    if(p==='/api/dolby/open'){let data='';for await(const chunk of req)data+=chunk;dolbyActions.push(JSON.parse(data));return json({ok:true});}
    if(p==='/api/library') return json({games:games.map(g=>({...g,removed:!!removalState.overrides[g.id]?.removed})),launchers,collections:[{id:'c1',name:'Coop canapé',ids:['fixture:1','fixture:2']}],version:libraryVersion,stream:{engine:true,hosts:[]}});
    if(p==='/api/library/remove'){let data='';for await(const chunk of req)data+=chunk;const body=JSON.parse(data);removalRequests.push(body);removalState=removal.update(removalState,games.find(g=>g.id===body.id),body.removed);libraryVersion++;return json({ok:true});}
    if(p==='/api/scan'){removalState=JSON.parse(JSON.stringify(removalState));libraryVersion++;return json({ok:true,added:[]});}
    if(p==='/api/launch'){let data='';for await(const chunk of req)data+=chunk;const body=JSON.parse(data);launchRequests.push(body);return json(launchFailure?{ok:false,error:'Erreur de lancement simulée'}:{ok:true});}
    if(p==='/api/system') return json({cpuName:'Processeur simulé',cores:8,cpu:10,memUsed:4e9,memTotal:16e9,os:'Windows test',node:'22',uptime:100,dataDir:'Données simulées'});
    if(p==='/api/update') return json({current:'3.1.0',packaged:true,auto:false,last:{available:true,latest,checked:new Date().toISOString()},job:{phase:'idle'}});
    if(p==='/api/config') { if(req.method==='POST') { let data=''; for await (const chunk of req) data+=chunk; const body=JSON.parse(data||'{}'); if('sgdbStyle' in body) artStyle=body.sgdbStyle; } return json({sgdb:{configured:true,auto:true,preferSteam:true,style:artStyle},emulators:[],romRoots:[]}); }
    if(p==='/api/sgdb/game') return json({game:{id:12,name:'Jeu test'}});
    if(p==='/api/sgdb/assets') {
      await new Promise(r=>setTimeout(r,url.searchParams.has('first') ? 25 : 650));
      return json(Array.from({length:url.searchParams.has('first')?48:96},(_,i)=>({id:i,url:'/art/'+i+'/portrait',thumb:'/art/'+i+'/portrait',width:600,height:900,author:'Test'})));
    }
    if(p==='/api/media') return json([]);
    if(p==='/api/emulation') return json({romRoots:[],emulators:[],systems:[]});
    if(p==='/api/status') return json({version:libraryVersion,entries:games.length});
    if(p==='/api/deals') return json({items:[]});
    if(p==='/api/storage') return json([]);
    if(p==='/api/storage/move') return json({phase:'idle'});
    if(p==='/api/game-music') return json({available:false});
    if(p==='/api/cloud-console') return json({items:[]});
    if(p==='/api/console-perf') return json({windows:{gameMode:true,windowedOpt:true,hags:true,mpoDisabled:false,hvci:false,vbs:false},vram:{ramGb:24,vramGb:8,status:'ok',recommendedGb:8},shaderCache:{present:true,files:42,mb:128.4},prefs:{ramCleanOnLaunch:true,gameBooster:true,gpuHighPerf:true},hasBackup:false,ryzenadj:{supported:true,installed:false}});
    if(p==='/api/sys') return json(sysState);
    if(p==='/api/net') return json({type:'ethernet',online:true});
    return json({});
  }
  if(p.startsWith('/art/')) {
    artRequests++;
    res.setHeader('Content-Type','image/svg+xml'); res.setHeader('Cache-Control','max-age=300');
    const id=Number(p.split('/')[2])||0, hero=p.includes('hero');
    const hue=[186,266,28,210,12,275,36,168][id%8], title=games[id]?.name||'KaneMode';
    return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="'+(hero?1280:600)+'" height="'+(hero?540:900)+'"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="hsl('+hue+',44%,32%)"/><stop offset="1" stop-color="hsl('+hue+',45%,9%)"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="75%" cy="34%" r="220" fill="hsl('+hue+',50%,62%)" opacity=".2"/><path d="M0 680 180 270 340 560 500 360 900 850Z" fill="#070c16" opacity=".5"/><text x="8%" y="80%" fill="white" font-family="sans-serif" font-size="'+(hero?40:27)+'" font-weight="700">'+title.replaceAll('&','&amp;')+'</text></svg>');

  }
  const match=p.match(/^\/v\/(current|baseline)\/(.*)$/);
  if(!match){res.writeHead(404);return res.end();}
  const [,kind,relative]=match;
  if(relative.includes('..')) {res.writeHead(403);return res.end();}
  let file=path.join(root,'ui',relative||'index.html');
  try {
    const type={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json'}[path.extname(file)]||'application/octet-stream';
    res.setHeader('Content-Type',type);res.end(fs.readFileSync(file));
  }catch{res.writeHead(404);res.end();}
});

(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const browser=await chromium.launch({headless:true,...(process.env.KANEMODE_BROWSER ? {executablePath:process.env.KANEMODE_BROWSER} : {channel:'msedge'})});
  const page=await browser.newPage({viewport:{width:1280,height:720}}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
    localStorage.setItem('km.settings',JSON.stringify({lang:'fr',bootMode:'none',splash:false,sounds:true,homePins:[{type:'game',id:'fixture:2'},{type:'collection',id:'c1'}]}));
    window.testNativeMessages=[];
    window.nativeListeners=[];
    window.chrome.webview={postMessage(message){window.testNativeMessages.push(message);},addEventListener(type,fn){if(type==='message')window.nativeListeners.push(fn);}};
    window.sendNative=message=>window.nativeListeners.forEach(fn=>fn({data:message}));
  });
  const check=(label)=>console.log('PASS '+label);
  const settled=()=>page.waitForTimeout(300);
  // 4.35 : 19 rubriques regroupées en 10 ; un ancien nom mène à la rubrique qui contient ses réglages
  const SECTION_OF={personal:'look',accounts:'library',power:'energy',dolby:'media',hdr:'media',sgdb:'library',boot:'look',qam:'pad',device:'system',storage:'system',xbox:'system'};
  const settingsSection=async(asked)=>{
    const section=SECTION_OF[asked]||asked;
    await page.evaluate(section=>navigation.go('settings',{section}),section);
    await page.waitForFunction(section=>{
      const p=navigation.page('settings'),s=p.wrap?.lastElementChild;
      return p.section===section && s?.querySelector('.settings-section-title h2')?.textContent===p.side.querySelector('[data-key="sec:'+section+'"]').textContent && s.getAttribute('aria-busy')!=='true';
    },section);
    await settled();
  };
  const verifyHandoff=async()=>{
    assert.equal(await page.evaluate(()=>core.settings.sounds),false);
    assert.equal(await page.evaluate(()=>core.settings.bootSound),'chime');
    // DualShock visible par WebView2 derrière KanePlay : la validation ne doit atteindre aucune carte.
    await page.evaluate(async()=>{
      window.mockPad={id:'054c DualShock 4 Wireless Controller',index:0,buttons:Array.from({length:17},()=>({pressed:false})),axes:[0,0,0,0]};
      Object.defineProperty(navigator,'getGamepads',{configurable:true,value:()=>[window.mockPad]});
      window.openStream=(await import('./js/pages/game.js')).openStreaming;
      navigation.setFocus(document.querySelector('[data-key="home-resume"]'));
      await window.openStream();
      navigation.press('a'); window.mockPad.buttons[0].pressed=true;
    });
    await settled(); assert.equal(launchRequests.length,0,'Aucun jeu pendant le passage au streaming');
    await page.evaluate(()=>{sendNative({type:'background'});navigation.press('a');});await settled();
    assert.equal(launchRequests.length,0,'Aucun jeu derrière KanePlay');
    await page.evaluate(()=>{sendNative({type:'mouse-mode',on:true});mockPad.axes[0]=0.8;navigation.press('a');});await settled();
    const relay=await page.evaluate(()=>testNativeMessages.filter(m=>m.type==='mouse-pad'&&m.lx===0.8).at(-1));
    assert.equal(relay.lx,0.8,'Le mode souris relaie les axes en arrière-plan');
    assert.match(relay.source,/DualShock/);assert.equal(launchRequests.length,0,'Le relais souris ne valide pas une carte');
    await page.waitForTimeout(450);
    assert.equal(await page.evaluate(()=>testNativeMessages.filter(m=>m.type==='mouse-pad').at(-1).connected),false,'Une manette WebView2 figée ne fait pas dériver le curseur');
    await page.evaluate(()=>{mockPad.axes[0]=0;sendNative({type:'mouse-mode',on:false});});
    await page.evaluate(()=>sendNative({type:'resume'}));await settled();
    assert.equal(launchRequests.length,0,'Validation tenue au retour ignorée');
    await page.evaluate(()=>{mockPad.buttons[0].pressed=false;});await settled();
    streamFailure=true;
    await page.waitForTimeout(750);await page.evaluate(()=>window.openStream());await settled();
    assert.equal(await page.evaluate(()=>testNativeMessages.at(-1).type),'external-cancel');
    await page.evaluate(()=>{window.testAfterStream=0;const item=document.querySelector('[data-key="home-resume"]');window.previousAct=item._act;item._act=()=>window.testAfterStream++;navigation.setFocus(item);mockPad.buttons[0].pressed=true;});
    await settled();assert.equal(await page.evaluate(()=>window.testAfterStream),1,'Nouvel appui après un refus fonctionnel');
    await page.evaluate(()=>{mockPad.buttons[0].pressed=false;document.querySelector('[data-key="home-resume"]')._act=window.previousAct;Object.defineProperty(navigator,'getGamepads',{value:()=>[]});});
    streamFailure=false;
    check('3.9 : sons désactivés, démarrage conservé, DualShock isolée pendant le streaming et reprise après refus');
  };
  const fit=async(label)=>{
    const failures=await page.evaluate(()=>{
      const root=navigation.currentPage().el,problems=[];
      for(const e of [root,...root.querySelectorAll('.settings-wrap > .settings,.set-row,.library-toolbar')]){
        if(e.scrollWidth>e.clientWidth+2) problems.push(e.className+' '+e.scrollWidth+' > '+e.clientWidth);
      }
      const hints=document.querySelector('#hints');
      if(hints.scrollWidth>hints.clientWidth+2) problems.push('Indications '+hints.scrollWidth+' > '+hints.clientWidth);
      return problems;
    });
    assert.deepEqual(failures,[],label);
  };
  const verifyMouseCoexist=async()=>{
    await page.evaluate(()=>{
      window.mockPad={id:'054c DualShock 4 Wireless Controller',index:0,buttons:Array.from({length:17},()=>({pressed:false})),axes:[0,0,0,0]};
      Object.defineProperty(navigator,'getGamepads',{configurable:true,value:()=>[mockPad]});
      window.nativeTestPad={i:0,kind:'ps',b:0,lt:0,rt:0,lx:0,ly:0,rx:0,ry:0};
      window.pushPad=b=>{nativeTestPad.b=b;mockPad.buttons[0].pressed=!!(b&0x1000);sendNative({type:'xpad',pads:[nativeTestPad]});};
      sendNative({type:'mouse-mode',on:true});pushPad(0);
      const item=document.querySelector('[data-key="home-resume"]');window.oldMouseAct=item._act;window.mouseActions=0;item._act=()=>mouseActions++;navigation.setFocus(item);
    });await settled();
    await page.evaluate(()=>pushPad(0x1000));await page.waitForTimeout(500);
    assert.equal(await page.evaluate(()=>mouseActions),1,'Manette active en mode souris, un seul appui malgré les deux sources et le maintien');
    await page.evaluate(()=>pushPad(0));await settled();await page.evaluate(()=>pushPad(0x1000));await settled();
    assert.equal(await page.evaluate(()=>mouseActions),2,'Nouvelle validation en mode souris');
    await page.evaluate(()=>sendNative({type:'mouse-mode',on:false}));await settled();
    assert.equal(await page.evaluate(()=>mouseActions),2,'Basculer avec un bouton tenu ne valide pas à nouveau');
    await page.evaluate(()=>{pushPad(0);sendNative({type:'mouse-mode',on:true});});await settled();
    await page.evaluate(()=>pushPad(0x1000));await settled();assert.equal(await page.evaluate(()=>mouseActions),3);
    await page.evaluate(()=>{pushPad(0);sendNative({type:'xpad',pads:[]});});await settled();
    await page.evaluate(()=>mockPad.buttons[9].pressed=true);await page.waitForTimeout(250);
    await page.evaluate(()=>mockPad.buttons[9].pressed=false);await settled();
    assert.equal(await page.locator('#qam').getAttribute('aria-hidden'),'false','Start court ouvre toujours l’accès rapide en mode souris');
    await page.evaluate(()=>navigation.closeLayer());await settled();
    const before=await page.evaluate(()=>testNativeMessages.filter(m=>m.type==='mouse-mode').length);
    await page.evaluate(()=>mockPad.buttons[9].pressed=true);await page.waitForTimeout(1600);
    const request=await page.evaluate(()=>testNativeMessages.filter(m=>m.type==='mouse-mode').at(-1));
    assert.equal(request.on,false,'Start long peut désactiver le mode pour une source WebView2');
    assert.equal(await page.evaluate(()=>testNativeMessages.filter(m=>m.type==='mouse-mode').length),before+1,'Un seul basculement par maintien');
    await page.evaluate(()=>{sendNative({type:'mouse-mode',on:false});mockPad.buttons[9].pressed=false;});await settled();
    assert.equal(await page.locator('#qam').getAttribute('aria-hidden'),'true','Start long ne devient pas un appui court');
    await settingsSection('look');
    await page.evaluate(()=>{sendNative({type:'mouse-mode',on:true});navigation.setFocus(document.querySelector('[data-key="sec:look"]'));});await settled();
    await page.evaluate(()=>mockPad.buttons[13].pressed=true);await page.waitForTimeout(200);
    assert.notEqual(await page.evaluate(()=>navigation.focused.dataset.key),'sec:look','La croix continue de naviguer en mode souris');
    await page.evaluate(()=>{mockPad.buttons[13].pressed=false;sendNative({type:'mouse-mode',on:false});document.querySelector('[data-key="home-resume"]')._act=oldMouseAct;Object.defineProperty(navigator,'getGamepads',{value:()=>[]});navigation.go('home');});await settled();
    // Repli DirectInput / xinputhid brut (mapping === '', 11 boutons, chapeau POV sur axes[9], View=6, Menu=7)
    await settingsSection('look');
    await page.evaluate(()=>{
      window.rawAllyPad={id:'ASUS Xbox Adaptive Controller (Vendor: 0b05 Product: 1b4c)',index:1,mapping:'',buttons:Array.from({length:11},()=>({pressed:false})),axes:[0,0,0,0,0,0,0,0,0,-1.2857]};
      Object.defineProperty(navigator,'getGamepads',{configurable:true,value:()=>[window.rawAllyPad]});
      navigation.setFocus(document.querySelector('[data-key="sec:look"]'));
    });await settled();
    await page.evaluate(()=>{rawAllyPad.axes[9]=-1+(4*2/7);});await page.waitForTimeout(160); // Bas sur le chapeau POV
    assert.notEqual(await page.evaluate(()=>navigation.focused.dataset.key),'sec:look','Croix POV DirectInput (axes[9]) fonctionnelle sur ROG Ally X non-standard');
    await page.evaluate(()=>{rawAllyPad.axes[9]=-1.2857;rawAllyPad.buttons[6].pressed=true;});await page.waitForTimeout(140);
    await page.evaluate(()=>{rawAllyPad.buttons[6].pressed=false;});await settled();
    assert.equal(await page.locator('#menu').getAttribute('aria-hidden'),'false','Select (bouton 6 DirectInput) ouvre bien le menu principal');
    await page.evaluate(()=>{navigation.closeLayer();Object.defineProperty(navigator,'getGamepads',{configurable:true,value:()=>[]});navigation.go('home');});await settled();
    check('Souris et manette simultanées : croix, validations uniques, Start court/long, basculement et sources native/WebView2');
  };
  const visibleFocus=async(label)=>{
    const result=await page.evaluate(()=>{
      const f=navigation.focused,r=f.getBoundingClientRect(),b=document.querySelector('#hints').getBoundingClientRect(),top=document.querySelector('#topbar').getBoundingClientRect();
      return {key:f.dataset.key,visible:r.left>=-2&&r.right<=innerWidth+2&&r.top>=top.bottom-2&&r.bottom<=b.top+2,active:document.activeElement===f,inert:!!f.closest('[inert]')};
    });
    assert.equal(result.visible,true,label+' '+JSON.stringify(result));
    assert.equal(result.active,true,label+' focus DOM');assert.equal(result.inert,false,label+' accessible');
  };
  try {
    await page.goto('http://127.0.0.1:'+server.address().port+'/v/current/index.html');
    await page.waitForSelector('#page-home.active [data-key="home-resume"]');
    await page.evaluate(async()=>{window.navigation=await import('./js/nav.js');window.core=await import('./js/core.js');window.widgets=await import('./js/widgets.js');});
    await settled();
    await verifyHandoff();
    await verifyMouseCoexist();
    await settingsSection('pad');
    await page.evaluate(()=>sendNative({type:'mouse-diagnostic',status:'rejected',source:'WebView2',accepted:0,rejected:7,x:20000,y:0}));await settled();
    assert.match(await page.evaluate(()=>navigation.page('settings').mouseStatus.textContent),/Windows refuse.*refusés : 7/);
    await page.evaluate(()=>sendNative({type:'mouse-diagnostic',status:'moving',source:'WebView2',accepted:12,rejected:7,x:20000,y:0}));await settled();
    assert.match(await page.evaluate(()=>navigation.page('settings').mouseStatus.textContent),/Windows accepte.*acceptés : 12/);
    await page.evaluate(()=>{sendNative({type:'mouse-mode',on:false});navigation.go('home');});await settled();
    check('Diagnostic du curseur : distinction entre réception des commandes et acceptation/refus Windows');
    assert.equal(await page.locator('.home-info h1').isVisible(),false,'Pas de titre de reprise dupliqué');
    await page.evaluate(()=>navigation.setFocus(document.querySelector('[data-key="pin-collection:c1"]')));
    assert.equal(await page.locator('.home-info h1').textContent(),'Coop canapé');
    check('Accueil : reprise sans doublon, informations des collections actualisées');
    for(const section of ['home','media','look','access','system']){
      await settingsSection(section);
      assert.equal(await page.evaluate(()=>navigation.focused.dataset.key),'sec:'+section);
    }
    check('Paramètres : cinq changements directs gardent la catégorie demandée');
    await settingsSection('library');
    for(let i=0;i<15;i++){await page.keyboard.press('ArrowDown');assert.equal(await page.evaluate(()=>navigation.focused?.closest('[data-zone]')?.dataset?.zone),'side');}
    assert.equal(await page.evaluate(()=>navigation.focused.dataset.key),'sec:system');
    for(let i=0;i<15;i++){await page.keyboard.press('ArrowUp');assert.equal(await page.evaluate(()=>navigation.focused?.closest('[data-zone]')?.dataset?.zone),'side');}
    await settingsSection('media');
    await page.keyboard.press('ArrowRight');await settled();
    assert.equal(await page.evaluate(()=>navigation.focused?.closest('[data-zone]')?.dataset?.zone),'content');
    for(let i=0;i<22;i++){await page.keyboard.press('ArrowDown');assert.equal(await page.evaluate(()=>navigation.focused?.closest('[data-zone]')?.dataset?.zone),'content');}
    for(let i=0;i<22;i++){await page.keyboard.press('ArrowUp');assert.equal(await page.evaluate(()=>navigation.focused?.closest('[data-zone]')?.dataset?.zone),'content');}
    await page.keyboard.press('ArrowDown');
    for(let i=0;i<6;i++){await page.keyboard.press('ArrowLeft');assert.equal(await page.evaluate(()=>navigation.focused?.closest('[data-zone]')?.dataset?.zone),'content');}
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(()=>navigation.focused.dataset.key),'sec:media');
    check('Paramètres : confinement strict colonne de gauche, sous-menus et sélecteurs');
    await settingsSection('personal');
    await page.keyboard.press('Enter');await settled();
    await visibleFocus('Entrer dans les réglages');
    const original=await page.evaluate(()=>navigation.focused.dataset.key);
    await page.keyboard.press('Tab');await visibleFocus('Tabulation');
    await page.keyboard.press('Shift+Tab');
    assert.equal(await page.evaluate(()=>navigation.focused.dataset.key),original);
    await page.evaluate(()=>{window.answer=widgets.dialog({title:'Dialogue de vérification',buttons:[{label:'Annuler',value:false},{label:'Valider',value:true,primary:true}]});});
    assert.equal(await page.evaluate(()=>document.querySelector('#pages').inert),true);
    for(let i=0;i<5;i++){await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>document.querySelector('#dialog').contains(document.activeElement)),true);}
    await page.keyboard.press('Escape');await settled();
    assert.equal(await page.evaluate(()=>document.querySelector('#pages').inert),false);
    assert.equal(await page.evaluate(()=>navigation.focused.dataset.key),original);
    await visibleFocus('Retour du dialogue');
    check('Clavier : Tab/Maj+Tab, dialogue limité à ses contrôles et retour au focus initial');
    await page.evaluate(()=>navigation.press('view'));await settled();
    assert.equal(await page.locator('#qam').getAttribute('aria-hidden'),'false');
    assert.equal(await page.locator('#qam [data-key="volume"]').getAttribute('aria-valuenow'),'45');
    assert.equal(await page.locator('#qam [data-key="volume"]').getAttribute('aria-label'),'Volume');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.querySelector('#qam').contains(document.activeElement)),true);
    await page.keyboard.press('Escape');await settled();
    assert.equal(await page.evaluate(()=>document.querySelector('#qam').inert),true);
    check('Accès rapide : contrôle de volume accessible et clavier limité au panneau');
    await page.evaluate(()=>navigation.press('view'));await settled();
    await page.locator('#qam [data-key="mode:eco"]').click();await settled();
    assert.equal(powerConfig.powerProfiles.battery.mode,'eco');
    await page.keyboard.press('Escape');sysState.ac=true;
    await page.evaluate(()=>navigation.press('view'));await settled();
    await page.locator('#qam [data-key="mode:performance"]').click();await settled();
    assert.equal(powerConfig.powerProfiles.ac.mode,'performance');assert.equal(powerConfig.powerProfiles.battery.mode,'eco');
    await page.keyboard.press('Escape');await settingsSection('energy');
    assert.equal(await page.locator('[data-key="battery-mode-eco"]').getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('[data-key="ac-mode-performance"]').getAttribute('aria-pressed'),'true');
    // Tuile de reprise : rubrique Accueil depuis la 4.35 ; animations : Apparence
    await settingsSection('home');await page.evaluate(()=>navigation.page('settings').enter('home'));await settled();
    check('3.9 : choix batterie/secteur mémorisés depuis l’accès rapide et relus dans les paramètres');
    const sw=page.locator('[data-key="homeResume"]');
    await sw.click();assert.equal(await sw.getAttribute('aria-checked'),'false');await sw.click();
    assert.equal(await sw.getAttribute('aria-checked'),'true');
    await settingsSection('look');
    assert.equal(await page.locator('[data-key="motionStyle-normal"]').getAttribute('aria-pressed'),'true');
    check('Contrôles : noms de jeux, interrupteurs et options exposent leur état accessible');
    await page.evaluate(()=>{
      for(let i=0;i<35;i++) core.lib.collections.push({id:'long'+i,name:'Collection au nom très long '+i,ids:['fixture:0']});
      navigation.go('library',{tab:'col:long34'});
    });await settled();
    const tabs=await page.evaluate(()=>{const strip=document.querySelector('.library-tabs'),tab=strip.querySelector('.active'),r=tab.getBoundingClientRect(),s=strip.getBoundingClientRect();return {scroll:strip.scrollWidth>strip.clientWidth,inside:r.left>=s.left-2&&r.right<=s.right+2,lines:new Set([...strip.querySelectorAll('.tab')].map(t=>t.offsetTop)).size};});
    assert.equal(tabs.scroll,true);assert.equal(tabs.inside,true,JSON.stringify(tabs));assert.equal(tabs.lines,1);
    await fit('Bibliothèque avec 36 collections');
    await page.evaluate(()=>navigation.press('rb'));await settled();
    assert.equal(await page.evaluate(()=>navigation.page('library').tab),'src:steam');
    check('Bibliothèque : 36 collections sur une ligne, onglet actif visible et RB fonctionnel');
    launchers=[{id:'epic',name:'Epic Games',installed:true}];
    games.push({...games[0],id:'epic:fixture',source:'epic',name:'Jeu Epic ajouté après le démarrage'});libraryVersion++;
    await page.evaluate(async()=>{await core.lib.load({background:true});navigation.go('library',{tab:'all'});});await settled();
    assert.equal(await page.locator('[data-key="epic:fixture"]').count(),1);
    await page.evaluate(()=>navigation.go('library',{tab:'src:epic'}));await settled();
    assert.equal(await page.locator('#page-library .card').count(),1);
    assert.equal(await page.evaluate(()=>core.lib.launchers.find(l=>l.id==='epic')?.installed),true);
    await page.evaluate(()=>navigation.go('library',{tab:'all'}));await settled();
    assert.equal(await page.locator('#page-library .alpha-bar .alpha-pill').count()>1,true,'Barre de lettres rapide présente dans la bibliothèque');
    assert.equal(await page.locator('#page-library .grid .letter-mark').count()>1,true,'Grosses lettres repères présentes sur la première jaquette de chaque initiale');
    await page.evaluate(()=>{const c=document.querySelector('#page-library .grid .card');navigation.setFocus(c);});await settled();
    assert.equal(await page.locator('.letter-hint.show').count(),1,'Grande lettre flottante affichée lors du parcours de la bibliothèque');
    await page.evaluate(()=>navigation.go('home'));await settled();
    assert.equal(await page.locator('#page-home .deals-block').count(),0);
    assert.equal(await page.locator('#page-home .home-stores-row [data-key="launcher:epic"]').count(),1);
    await page.evaluate(()=>navigation.hooks.menu());await settled();
    assert.equal(await page.locator('#menu #menu-launchers').count(),0,'Aucun logo de boutique dans le menu KaneMode');
    await page.evaluate(()=>navigation.closeLayer());await settled();
    await page.evaluate(()=>navigation.go('store',{tab:'foryou'}));await settled();
    assert.equal(await page.locator('#page-store [data-key="qlaunch:epic"]').count(),1);
    await page.evaluate(()=>navigation.go('store',{tab:'platforms'}));await settled();
    assert.equal(await page.locator('#page-store [data-key="launcher:epic"]').count(),1);
    check('Nouvelle boutique Epic, accès rapide boutiques (bas de l’Accueil et Boutique, menu épuré) et grosses lettres de la bibliothèque');
    await page.evaluate(async()=>{window.gameActions=await import('./js/pages/game.js');await gameActions.openLauncher(core.lib.launcher('epic'));});
    assert.equal(await page.evaluate(()=>testNativeMessages.at(-1).type),'foreground');
    launchFailure=true;
    await page.evaluate(async()=>gameActions.openLauncher(core.lib.launcher('epic')));
    assert.equal(await page.evaluate(()=>testNativeMessages.at(-1).type),'external-cancel');
    await page.evaluate(async()=>gameActions.launch(core.lib.byId('fixture:0')));
    assert.equal(await page.evaluate(()=>testNativeMessages.some(m=>m.type==='foreground'&&m.id==='fixture:0')),true);
    assert.match(await page.locator('#launch-status').textContent(),/Impossible de lancer/);
    await page.evaluate(()=>navigation.closeLayer());launchFailure=false;
    check('Lancements : passage de la main à la boutique et navigation rendue après un refus');
    games.push({...games[0],id:'epic:owned',source:'epic',installed:false,canInstall:true,name:'Jeu Epic possédé, jamais installé'});libraryVersion++;
    await page.evaluate(async()=>{await core.lib.load();navigation.go('library',{tab:'uninstalled'});});await settled();
    assert.equal(await page.locator('#page-library [data-key="epic:owned"]').count(),1);
    await page.evaluate(()=>navigation.go('game',{id:'epic:owned'}));await settled();
    assert.match(await page.locator('#page-game [data-key="play"]').textContent(),/INSTALLER/);
    await page.locator('#page-game [data-key="play"]').click();await settled();
    assert.match(await page.locator('#launch-status').textContent(),/Epic/,'Installation adressée à sa propre boutique');
    await page.evaluate(()=>navigation.closeLayer());
    games.at(-1).canInstall=false;libraryVersion++;
    await page.evaluate(async()=>{await core.lib.load();navigation.go('game',{id:'epic:owned'});});await settled();
    assert.match(await page.locator('#page-game [data-key="play"]').textContent(),/INDISPONIBLE/);
    const launchCount=launchRequests.length;await page.locator('#page-game [data-key="play"]').click();await settled();assert.equal(launchRequests.length,launchCount);
    games.at(-1).installed=true;libraryVersion++;
    await page.evaluate(async()=>{await core.lib.load();navigation.go('game',{id:'epic:owned'});});await settled();
    assert.match(await page.locator('#page-game [data-key="play"]').textContent(),/JOUER/);
    games.pop();libraryVersion++;await page.evaluate(()=>core.lib.load());
    await settingsSection('accounts');await page.locator('[data-key="accounts-sync"]').click();await settled();assert.equal(accountActions.at(-1).sync,true);
    await page.locator('[data-key="account:10000000-0000-0000-0000-000000000002"]').click();await settled();assert.equal(accountActions.at(-1).provider,'10000000-0000-0000-0000-000000000002');
    assert.equal(await page.evaluate(()=>testNativeMessages.at(-1).type),'foreground');
    check('Comptes : import des non-installés, installation via sa boutique, refus explicite, passage à Jouer et connexion du bon compte');
    await page.evaluate(()=>navigation.go('game',{id:'epic:fixture'}));await settled();
    await page.locator('[data-key="remove-library"]').click();await page.locator('#dialog.open [data-key="b0"]').click();
    assert.equal(removalRequests.length,0,'Annuler ne retire rien');
    await page.locator('[data-key="remove-library"]').click();await page.locator('#dialog.open [data-key="b1"]').click();
    await page.waitForFunction(()=>navigation.currentPage().id==='library'&&core.lib.byId('epic:fixture')?.removed);
    assert.equal(await page.locator('#page-library [data-key="epic:fixture"]').count(),0);
    assert.equal(await page.evaluate(()=>core.lib.byId('epic:fixture').installed),true);
    await page.evaluate(async()=>{await core.api.post('/api/scan');await core.lib.load();navigation.go('search');navigation.page('search').set('Jeu Epic ajouté après le démarrage');});
    assert.equal(await page.locator('#page-search .card').count(),0);
    await page.evaluate(()=>{
      navigation.page('search').set('');
      navigation.focusIn(navigation.page('search').dock,'k0-0',{scroll:false});
      navigation.press('up');
    });
    assert.equal(await page.evaluate(()=>!!navigation.focused?.closest('#page-search .kb') && navigation.focused.dataset.key==='shift'),true);
    await page.evaluate(()=>{
      navigation.press('down');
      navigation.press('left');
    });
    assert.equal(await page.evaluate(()=>!!navigation.focused?.closest('#page-search .kb') && navigation.focused.dataset.key==='k0-9'),true);
    await page.locator('#page-search .dock [data-key="ok"]').click();
    assert.equal(await page.evaluate(()=>!!navigation.focused?.closest('#page-search .results') && document.querySelector('#page-search').classList.contains('kb-hidden') && document.querySelector('#page-search .dock').inert && getComputedStyle(document.querySelector('#page-search .dock')).display==='none'),true);
    await page.evaluate(()=>{navigation.press('b');});
    assert.equal(await page.evaluate(()=>!!navigation.focused?.closest('#page-search .kb') && !document.querySelector('#page-search').classList.contains('kb-hidden') && !document.querySelector('#page-search .dock').inert),true);
    await page.evaluate(()=>{navigation.press('rb');});
    assert.equal(await page.evaluate(()=>!!navigation.focused?.closest('#page-search .results') && document.querySelector('#page-search').classList.contains('kb-hidden')),true);
    await page.locator('#page-search .search-field').click();
    assert.equal(await page.evaluate(()=>!!navigation.focused?.closest('#page-search .kb') && !document.querySelector('#page-search').classList.contains('kb-hidden')),true);
    await page.evaluate(()=>{navigation.press('rb');});
    assert.equal(await page.evaluate(()=>!!navigation.focused?.closest('#page-search .results')),true);
    await page.evaluate(()=>{
      window.sendNative({type:'system-osk',open:true});
      const before=navigation.focused;
      navigation.press('down');
      window._oskBlocked=navigation.focused===before;
      window.sendNative({type:'system-osk',open:false});
    });
    assert.equal(await page.evaluate(()=>window._oskBlocked),true);
    check('Clavier virtuel : confinement, masquage sur Résultats, réouverture (B / champ) et pause clavier système');
    await page.evaluate(()=>navigation.go('home'));await settled();assert.equal(await page.locator('#page-home [data-id="epic:fixture"]').count(),0);
    await page.evaluate(()=>navigation.go('library',{tab:'removed'}));await settled();
    assert.equal(await page.locator('#page-library [data-key="epic:fixture"]').count(),1);
    await page.evaluate(()=>navigation.go('game',{id:'epic:fixture'}));await settled();
    await page.locator('[data-key="remove-library"]').click();
    await page.waitForFunction(()=>navigation.currentPage().id==='library'&&!core.lib.byId('epic:fixture')?.removed);
    assert.deepEqual(removalRequests.map(r=>r.removed),[true,false]);
    check('Retrait : confirmation, annulation, fichiers conservés, recherche/accueil filtrés, actualisation et restauration');
    games.pop();launchers=[];libraryVersion++;
    await page.evaluate(async()=>{await core.lib.load();});
    await settingsSection('power');
    assert.equal(await page.locator('[data-key="preventIdleLock"]').getAttribute('aria-checked'),'true');
    await page.evaluate(()=>{navigation.setFocus(document.querySelector('[data-key="preventIdleLock"]'));navigation.press('a');});
    assert.equal(await page.evaluate(()=>testNativeMessages.filter(m=>m.type==='idle-protection').at(-1).enabled),false);
    await page.evaluate(()=>navigation.press('a'));
    assert.equal(await page.evaluate(()=>testNativeMessages.filter(m=>m.type==='idle-protection').at(-1).enabled),true);
    await page.evaluate(()=>{core.settings.dimAfter=1;core.settings.sleepAfterAC=0;core.settings.sleepAfterBattery=0;core.saveSettings();window.realNow=Date.now;Date.now=()=>realNow()+65000;});
    await page.waitForSelector('body.dimmed');
    await page.evaluate(()=>dispatchEvent(new PointerEvent('pointermove',{pointerType:'mouse',movementX:0,movementY:0})));
    assert.equal(await page.evaluate(()=>document.body.classList.contains('dimmed')),true);
    await page.evaluate(()=>dispatchEvent(new PointerEvent('pointermove',{pointerType:'mouse',movementX:1,movementY:0})));
    assert.equal(await page.evaluate(()=>document.body.classList.contains('dimmed')),false);
    await page.evaluate(()=>{Date.now=realNow;core.settings.dimAfter=5;core.saveSettings();});
    check('Protection Windows : activée par défaut, désactivable, sans annuler l’inactivité propre à KaneMode');
    let layouts=0;
    for(const [width,height,scale] of [[1280,720,100],[1280,720,125],[1280,720,150],[1920,1080,100],[1920,1080,150],[960,540,100],[960,540,150],[800,600,125]]){
      await page.setViewportSize({width,height});
      await page.evaluate(scale=>{core.settings.uiScale=scale;core.saveSettings();},scale);
      for(const section of ['personal','look','dolby','power','accounts','energy','pad']){
        await settingsSection(section);await fit(width+'×'+height+' '+scale+' % '+section);
        await page.evaluate(()=>navigation.page('settings').enter(navigation.page('settings').section));await settled();
        await visibleFocus(width+' '+scale+' '+section);
        const last=await page.evaluate(()=>navigation.navItems(navigation.page('settings').wrap.lastElementChild).at(-1)?.dataset.key);
        if(last){await page.evaluate(key=>navigation.focusIn(navigation.page('settings').wrap.lastElementChild,key,{scroll:'instant'}),last);await settled();await visibleFocus('Dernier réglage '+width+' '+scale+' '+section);}
        layouts++;
      }
      for(const id of ['home','library','store','game','search','add','media','emulation','artpicker']){
        await page.evaluate(id=>navigation.go(id,['game','artpicker'].includes(id)?{id:'fixture:0'}:{}),id);await settled();await fit(width+' '+scale+' '+id);layouts++;
      }
    }
    check(layouts+' mises en page : portable/TV, 960×540 à 1920×1080, zoom 100–150 %');
    await page.setViewportSize({width:1280,height:720});
    for(const lang of ['fr','en']){
      await page.evaluate(lang=>{core.settings.lang=lang;core.settings.uiScale=125;core.saveSettings();},lang);await page.reload();await page.waitForSelector('#page-home.active [data-nav]');
      await page.evaluate(async()=>{window.navigation=await import('./js/nav.js');window.core=await import('./js/core.js');window.widgets=await import('./js/widgets.js');});
      await settingsSection('personal');await fit('Traduction '+lang);
      await settingsSection('look');await fit('Traduction '+lang+' apparence');
      await settingsSection('power');await fit('Traduction '+lang+' veille');
      await settingsSection('accounts');await fit('Traduction '+lang+' comptes');
      await settingsSection('pad');await fit('Traduction '+lang+' souris globale');
      await page.evaluate(()=>navigation.go('game',{id:'fixture:0'}));await fit('Traduction '+lang+' fiche et retrait');
    }
    check('Français et anglais : choix des réglages sans débordement');
    await page.evaluate(()=>{core.settings.lang='fr';core.settings.uiScale=100;core.settings.lowFx=true;core.settings.reduceMotion=true;core.saveSettings();navigation.go('home');});await settled();
    assert.equal(await page.evaluate(()=>getComputedStyle(navigation.focused).transitionDuration),'0s');
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.evaluate(()=>{core.settings.reduceMotion=false;core.saveSettings();});
    assert.equal(await page.evaluate(()=>getComputedStyle(navigation.focused).transitionDuration),'0s');
    check('Effets allégés et réduction des mouvements préservés');
    const widget=await browser.newPage({viewport:{width:420,height:720}});
    widget.on('pageerror',e=>errors.push(e.message));
    await widget.addInitScript(()=>localStorage.setItem('km.settings',JSON.stringify({lang:'en',hudFilter:'sound',sounds:false})));
    await widget.goto('http://127.0.0.1:'+server.address().port+'/v/current/widget.html');
    await widget.waitForSelector('[data-key="tile:volume"]');
    await widget.evaluate(async()=>{window.navigation=await import('./js/nav.js');});
    await widget.locator('[data-key="tile:volume"]').click();
    await widget.waitForSelector('[data-key="sheet-slider"]');
    assert.equal(await widget.locator('.hud-sheet').getAttribute('aria-label'),'Volume');
    assert.equal(await widget.locator('[data-key="sheet-slider"]').getAttribute('aria-valuenow'),'45');
    assert.equal(await widget.evaluate(()=>document.querySelector('#hud').inert),true);
    await widget.keyboard.press('Tab');
    assert.equal(await widget.evaluate(()=>document.querySelector('.hud-sheet').contains(document.activeElement)),true);
    await widget.keyboard.press('Escape');await widget.waitForTimeout(300);
    assert.equal(await widget.evaluate(()=>document.querySelector('#hud').inert),false);
    assert.equal(await widget.evaluate(()=>document.activeElement.dataset.key),'tile:volume');
    assert.equal(await widget.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    await widget.close();check('Widget : anglais, curseur accessible, dialogue et retour au focus, largeur 420 px');
    if(process.env.KANEMODE_UI_OUTPUT){
      fs.mkdirSync(dir,{recursive:true});await page.emulateMedia({reducedMotion:'no-preference'});
      await page.evaluate(()=>{core.settings.lowFx=false;core.settings.lang='fr';core.saveSettings();});await page.reload();await page.waitForSelector('#page-home.active [data-nav]');
      await page.evaluate(async()=>{window.navigation=await import('./js/nav.js');});
      for(const [id,params] of [['home',{}],['library',{}],['settings',{section:'personal'}],['settings',{section:'dolby'}]]){
        await page.evaluate(({id,params})=>navigation.go(id,params),{id,params});await page.waitForTimeout(500);await page.screenshot({path:path.join(dir,id+(params.section?'-'+params.section:'')+'.png')});
      }
    }
    assert.deepEqual(errors,[],'Aucune exception JavaScript');
    assert.deepEqual(launchRequests.map(r=>r.id),['launcher:epic','launcher:epic','fixture:0','epic:owned'],'Seuls les lancements prévus et simulés');
    const dangerous=apiCalls.filter(c=>c.method==='POST'&&/^\/api\/(power\/mode|sys(?:\/|$)|update\/apply)/.test(c.url));
    assert.deepEqual(dangerous.map(c=>c.url),['/api/power/mode','/api/power/mode'],'Deux choix de mode simulés, aucune action système réelle');
    check('Aucune exception JavaScript ni action sur le système');
  } finally {await browser.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1;server.close();});
