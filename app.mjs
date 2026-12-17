import { identify, inspectEpub, inspectPdf, drawChapter } from './formats.mjs';

const $=id=>document.getElementById(id);
const db=new Promise((resolve,reject)=>{
  const req=indexedDB.open('just-one-page-web',1);
  req.onupgradeneeded=()=>{req.result.createObjectStore('books',{keyPath:'id'});req.result.createObjectStore('files');};
  req.onsuccess=()=>resolve(req.result);
  req.onerror=()=>reject(req.error);
});
async function trans(names,mode,write) {
  const d=await db;
  return new Promise((resolve,reject)=>{
    const tx=d.transaction(names,mode), result=write(tx);
    tx.oncomplete=()=>resolve(result?.result);
    tx.onabort=()=>reject(tx.error || Error('Scrittura interrotta.'));
    tx.onerror=()=>reject(tx.error || Error('Archivio locale non disponibile.'));
  });
}
const loadBooks=()=>trans(['books'],'readonly',tx=>tx.objectStore('books').getAll());
const loadFile=id=>trans(['files'],'readonly',tx=>tx.objectStore('files').get(id));
const save=book=>trans(['books'],'readwrite',tx=>tx.objectStore('books').put(book));
const add=(book,blob)=>trans(['books','files'],'readwrite',tx=>{tx.objectStore('books').add(book);tx.objectStore('files').add(blob,book.id);});
const day=()=>{const d=new Date();return [d.getFullYear(),d.getMonth()+1,d.getDate()].join('-');};
const err=e=>e?.name==='QuotaExceededError'?'Spazio del browser esaurito.':(e?.message||'Operazione non riuscita.');
const make=(tag,label,cls)=>{const e=document.createElement(tag);if(label)e.textContent=label;if(cls)e.className=cls;return e;};
const count=book=>Object.keys(book.read).length;
const pct=book=>Math.round(count(book)*100/book.total);
const settingsKey='jop-appearance-v1';
let books=[],active=null,engine=null,urls=[],coverUrls=[],opening=false,busy=false,scrollTimer=0,installPrompt=null;
function image(book) {
  const holder=make('div',null,'cover');
  if (book.cover) {
    const img=make('img');img.alt='';img.loading='lazy';
    img.src=URL.createObjectURL(book.cover);coverUrls.push(img.src);holder.append(img);
  } else holder.textContent=book.title.trim().slice(0,1).toUpperCase();
  holder.setAttribute('aria-hidden','true');
  return holder;
}
function bar(book) {
  const p=make('progress');p.value=count(book);p.max=book.total;p.setAttribute('aria-label','Progresso: '+pct(book)+'%');return p;
}
function drawLibrary() {
  coverUrls.forEach(u=>URL.revokeObjectURL(u));coverUrls=[];
  books.sort((a,b)=>b.last-a.last || b.created-a.created);
  const hero=$('hero'),grid=$('books');hero.replaceChildren();grid.replaceChildren();
  const recent=books.find(book=>book.last) || books[0];
  if(recent){
    const wrap=make('div',null,'hero'),copy=make('div');
    copy.append(make('small','Riprendi'),make('h2',recent.title));
    if(recent.author)copy.append(make('p',recent.author,'byline'));
    copy.append(bar(recent));
    const btn=make('button','Continua a leggere','primary');btn.addEventListener('click',()=>openBook(recent));
    copy.append(btn);wrap.append(image(recent),copy);hero.append(wrap);
  } else {
    const wrap=make('div',null,'empty');wrap.append(make('h2','Una pagina alla volta'),make('p','Importa il tuo primo libro per iniziare il Quaderno.'));hero.append(wrap);
  }
  let pdf=0,epub=0;
  for(const book of books){
    const today=Object.values(book.read).filter(value=>value===day()).length;
    if(book.kind==='pdf')pdf+=today;else epub+=today;
    const article=make('article',null,'tile'),btn=make('button');
    btn.append(image(book),make('h3',book.title));
    if(book.author)btn.append(make('p',book.author,'byline'));
    btn.addEventListener('click',()=>openBook(book));
    article.append(btn,make('small',book.kind.toUpperCase()+' · '+pct(book)+'% letto'),bar(book));grid.append(article);
  }
  $('today-count').textContent=pdf+' pagine PDF · '+epub+' sezioni EPUB';
  if(!books.length)grid.append(make('p','Nessun libro. Puoi importare EPUB e PDF dal dispositivo.','empty'));
}
function showLibrary(home=true){
  $('masthead').hidden=false;$('nav').hidden=false;$('reader').hidden=true;$('home').hidden=!home;$('library').hidden=false;
  $('nav-home').setAttribute('aria-current',home?'true':'false');$('nav-library').setAttribute('aria-current',home?'false':'true');
  drawLibrary();window.scrollTo(0,0);
}
$('import').addEventListener('click',()=>$('files').click());
$('files').addEventListener('change',async e=>{
  const list=[...e.target.files];e.target.value='';if(!list.length)return;
  $('import').disabled=true;$('status').textContent='Importazione in corso…';
  let ok=0,already=0;const failures=[];
  for(const file of list){
    try{
      const {id,kind,buffer}=await identify(file);
      if(books.some(b=>b.id===id)){already++;continue;}
      const meta=kind==='epub'?await inspectEpub(buffer):await inspectPdf(buffer);
      const total=meta.total||meta.order?.length;
      if(!Number.isInteger(total)||total<1||total>20000)throw Error('Numero di pagine non supportato.');
      const book={id,kind,total,title:meta.title||file.name.replace(/\.[^.]+$/,''),author:meta.author||'',cover:meta.cover||null,created:Date.now(),last:0,index:0,offset:0,read:{}};
      await add(book,file);books.push(book);ok++;
    }catch(error){failures.push(file.name+': '+err(error));}
  }
  if(ok){drawLibrary();navigator.storage?.persist?.().catch(()=>{});}
  $('status').textContent=[ok?ok+' importati':'',already?already+' già presenti':'',...failures].filter(Boolean).join(' · ');
  $('import').disabled=false;
});
const clearUrls=()=>{urls.forEach(u=>URL.revokeObjectURL(u));urls=[];};
function setReaderControls(){
  const {kind,index,total,read}=active;
  const unit=kind==='pdf'?'Pagina':'Sezione';
  $('location').textContent=unit+' '+(index+1)+' di '+total+' — vai a';
  $('jump').value=String(index);
  $('prev').disabled=index===0||busy;
  $('next').disabled=index===total-1||busy;
  $('mark').disabled=busy;
  $('mark').textContent=read[index]?'Segnata · Annulla':(kind==='pdf'?'Segna pagina come letta':'Segna sezione come letta');
}
async function render(){
  const current=active, paper=$('paper');if(!current || busy)return;
  busy=true;setReaderControls();paper.replaceChildren(make('p','Apertura…'));
  clearUrls();$('reader-status').textContent='';
  try{
    if(current.kind==='epub'){
      const output=await drawChapter(engine,current.index);
      urls=output.urls;paper.replaceChildren(output.fragment);
    }else{
      const page=await engine.getPage(current.index+1), natural=page.getViewport({scale:1});
      const width=Math.max(150,paper.clientWidth-48), factor=Math.max(0.01,Math.min(3,4096/Math.max(natural.width,natural.height),width/natural.width*(devicePixelRatio||1)));
      const view=page.getViewport({scale:factor}), canvas=make('canvas');
      canvas.width=view.width;canvas.height=view.height;
      canvas.setAttribute('role','img');canvas.setAttribute('aria-label','Pagina PDF '+(current.index+1));
      await page.render({canvas,canvasContext:canvas.getContext('2d',{alpha:false}),viewport:view}).promise;
      paper.replaceChildren(canvas);
    }
    await new Promise(resolve=>requestAnimationFrame(resolve));
    paper.scrollTop=(current.offset||0)*Math.max(0,paper.scrollHeight-paper.clientHeight);
  }catch(e){paper.replaceChildren(make('p','Questa posizione non è leggibile.'));$('reader-status').textContent=err(e);}
  finally{busy=false;setReaderControls();}
}
async function openBook(book){
  if(opening||active)return;opening=true;$('status').textContent='Apertura di '+book.title+'…';
  try{
    const original=await loadFile(book.id);if(!original)throw Error('File locale non disponibile. Importalo di nuovo dopo aver salvato i dati.');
    const buffer=await original.arrayBuffer();
    engine=book.kind==='epub'?await inspectEpub(buffer):await inspectPdf(buffer,true);
    book.last=Date.now();await save(book);active=book;
    $('home').hidden=true;$('library').hidden=true;$('masthead').hidden=true;$('nav').hidden=true;$('reader').hidden=false;
    $('reader-title').textContent=book.title;
    $('jump').replaceChildren(...Array.from({length:book.total},(_,i)=>{
      const option=make('option',engine.chapterNames?.[i]||('Pagina '+(i+1)));option.value=i;return option;
    }));
    window.scrollTo(0,0);await render();$('close').focus();
    $('status').textContent='';
  } catch(e){if(engine?.destroy)await engine.destroy().catch(()=>{});active=null;engine=null;showLibrary();$('status').textContent=err(e);}
  finally{opening=false;}
}
async function go(index){
  if(!active||busy||index===active.index||index<0||index>=active.total)return;
  clearTimeout(scrollTimer);active.index=index;active.offset=0;
  await render();if(active)await save(active).catch(e=>$('reader-status').textContent=err(e));
}
function checkpoint(){
  if(!active || busy)return;
  const paper=$('paper'),dist=paper.scrollHeight-paper.clientHeight;
  active.offset=dist>0?Math.max(0,Math.min(1,paper.scrollTop/dist)):0;
  save(active).catch(e=>$('reader-status').textContent=err(e));
}
$('paper').addEventListener('scroll',()=>{if(!active||busy)return;clearTimeout(scrollTimer);scrollTimer=setTimeout(checkpoint,120);});
$('prev').addEventListener('click',()=>go(active.index-1));$('next').addEventListener('click',()=>go(active.index+1));
$('jump').addEventListener('change',e=>go(Number(e.target.value)));
$('mark').addEventListener('click',async()=>{
  if(!active||busy)return;
  const book=active,i=book.index,old=book.read[i];
  if(old)delete book.read[i];else book.read[i]=day();
  setReaderControls();
  try{await save(book);}catch (e){if(old)book.read[i]=old;else delete book.read[i];if(active)setReaderControls();$('reader-status').textContent=err(e);}
});
$('close').addEventListener('click',async()=>{
  if(!active||busy)return;
  clearTimeout(scrollTimer);checkpoint();
  const previous=engine;active=null;engine=null;clearUrls();$('paper').replaceChildren();
  showLibrary(false);if(previous?.destroy)await previous.destroy().catch(()=>{});
});
$('nav-home').addEventListener('click',()=>showLibrary());
$('nav-library').addEventListener('click',()=>showLibrary(false));
for(const id of ['options','nav-settings','appearance'])$(id).addEventListener('click',()=>$('settings').showModal());
$('settings-close').addEventListener('click',()=>$('settings').close());
const apply=(theme,size)=>{document.documentElement.dataset.theme=theme;document.documentElement.dataset.size=size;$('theme').value=theme;$('size').value=size;};
try{const prefs=JSON.parse(localStorage.getItem(settingsKey)||'{}');apply(['paper','night','sepia'].includes(prefs.theme)?prefs.theme:'paper',['small','medium','large'].includes(prefs.size)?prefs.size:'medium');}catch{apply('paper','medium');}
for(const id of ['theme','size'])$(id).addEventListener('change',()=>{
  const setting={theme:$('theme').value,size:$('size').value};apply(setting.theme,setting.size);try{localStorage.setItem(settingsKey,JSON.stringify(setting));}catch{}
});
window.addEventListener('beforeinstallprompt',event=>{event.preventDefault();installPrompt=event;$('install').hidden=false;});
$('install').addEventListener('click',async()=>{if(installPrompt){await installPrompt.prompt();installPrompt=null;$('install').hidden=true;}});
window.addEventListener('pagehide',checkpoint);
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')checkpoint();});
if ('serviceWorker' in navigator)navigator.serviceWorker.register('./sw.js').catch(()=>$('install-info').textContent='L’installazione offline non è disponibile in questo browser.');
loadBooks().then(result=>{books=result;showLibrary();}).catch(e=>$('status').textContent=err(e));
