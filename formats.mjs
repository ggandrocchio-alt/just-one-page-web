const MAX_ENTRY = 24 * 1024 * 1024;
const MAX_ARCHIVE = 100 * 1024 * 1024;
const decoder = new TextDecoder();
const stop = msg => { throw new Error(msg); };
export function internalPath(base, relative) {
  const clean = decodeURIComponent(relative.split(/[?#]/, 1)[0]);
  if (!clean || /^[a-z][a-z0-9+.-]*:|^\/|\\/i.test(clean)) return null;
  const stack = base.split('/').slice(0, -1);
  for (const part of clean.split('/')) {
    if (part === '..') { if (!stack.length) return null; stack.pop(); }
    else if (part && part !== '.') stack.push(part);
  }
  return stack.join('/');
}
export function archive(input) {
  const a = new Uint8Array(input), v = new DataView(input);
  const u16 = at => v.getUint16(at, true), u32 = at => v.getUint32(at, true);
  let e = a.length - 22;
  for (; e >= Math.max(0, a.length - 65557); e--) {
    if (u32(e) === 0x06054b50 && e + 22 + u16(e+20) === a.length) break;
  }
  if (e < Math.max(0, a.length - 65557) || u16(e+4) || u16(e+6)) stop('Archivio EPUB non riconosciuto.');
  const count = u16(e+10), end = u32(e+16)+u32(e+12), entries = new Map();
  if (count > 16000 || end > e) stop('Archivio EPUB troppo complesso.');
  for (let at=u32(e+16), i=0; i<count; i++) {
    if (at+46 > end || u32(at) !== 0x02014b50) stop('Archivio EPUB danneggiato.');
    const n=u16(at+28), off=u32(at+42), size=u32(at+20), rawSize=u32(at+24), method=u16(at+10), flags=u16(at+8);
    if (at+46+n > end) stop('Nome EPUB non valido.');
    const name=decoder.decode(a.subarray(at+46,at+46+n));
    if (entries.has(name)) stop('Archivio EPUB con nomi duplicati.');
    entries.set(name,{off,size,rawSize,method,flags});
    at += 46+n+u16(at+30)+u16(at+32);
    if (at>end) stop('Archivio EPUB danneggiato.');
  }
  return async name => {
    const item=entries.get(name);
    if (!item) stop('Una sezione EPUB non è disponibile.');
    const {off,size,rawSize,method,flags}=item;
    if (flags&1 || (method!==0 && method!==8) || rawSize>MAX_ENTRY || off+30>a.length || u32(off)!==0x04034b50) stop('Sezione EPUB non supportata.');
    const start=off+30+u16(off+26)+u16(off+28);
    if (start+size>end) stop('Sezione EPUB incompleta.');
    const data=a.subarray(start,start+size);
    if (method===0) { if(size!==rawSize) stop('Sezione EPUB incompleta.'); return data; }
    const reader=new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const out=new Uint8Array(rawSize);
    let at=0;
    try {
      for (;;) {
        const {value,done}=await reader.read();
        if (done) break;
        if(at+value.length>out.length) stop('Sezione EPUB troppo grande.');
        out.set(value,at); at+=value.length;
      }
    } finally { await reader.cancel().catch(()=>{}); }
    if(at!==out.length) stop('Sezione EPUB incompleta.');
    return out;
  };
}
const xml = bytes => {
  const doc = new DOMParser().parseFromString(decoder.decode(bytes), 'application/xml');
  if (doc.querySelector('parsererror')) stop('Un documento EPUB è danneggiato.');
  return doc;
};
const items=(doc, name)=>Array.from(doc.getElementsByTagNameNS('*',name));
export async function inspectEpub(buffer) {
  const take=archive(buffer);
  if (decoder.decode(await take('mimetype')).trim() !== 'application/epub+zip') stop('Questo file non è un EPUB.');
  const root=items(xml(await take('META-INF/container.xml')),'rootfile')[0]?.getAttribute('full-path');
  if (!root || !internalPath('',root)) stop('Indice EPUB mancante.');
  const opf=xml(await take(internalPath('',root)));
  const entryMap=new Map(items(opf,'item').map(node=>[
    node.getAttribute('id'),
    {path:internalPath(root,node.getAttribute('href')||''),type:node.getAttribute('media-type'),properties:node.getAttribute('properties')||''}
  ]));
  const chapters=items(opf,'itemref').map(node=>entryMap.get(node.getAttribute('idref'))).filter(row=>row?.path && ['application/xhtml+xml','text/html'].includes(row.type));
  if (!chapters.length || chapters.length>4000) stop('Non ci sono sezioni EPUB leggibili.');
  const coverId=items(opf,'meta').find(node=>node.getAttribute('name')==='cover')?.getAttribute('content');
  const coverEntry=entryMap.get(coverId) || [...entryMap.values()].find(item=>item.properties.split(/\s+/).includes('cover-image'));
  const cover=coverEntry?.path ? await getImage(take,coverEntry.path).catch(()=>null) : null;
  const title=items(opf,'title')[0]?.textContent?.trim().slice(0,240);
  const author=items(opf,'creator')[0]?.textContent?.trim().slice(0,160);
  const order=chapters.map(row=>row.path);
  const labels=new Map();
  const nav = [...entryMap.values()].find(row=>row.properties.split(/\s+/).includes('nav'));
  if (nav?.path) {
    try {
      for (const link of items(xml(await take(nav.path)),'a')) {
        const path=internalPath(nav.path,link.getAttribute('href')||'');
        const label=link.textContent.trim().slice(0,120);
        if (path && label && !labels.has(path)) labels.set(path,label);
      }
    } catch { /* Optional navigation labels. */ }
  }
  const chapterNames=order.map((path,i)=>labels.get(path)||('Sezione '+(i+1)));
  return {title,author,cover,order,take,chapterNames};
}
async function getImage(take,path) {
  const type={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',gif:'image/gif',webp:'image/webp',avif:'image/avif'}[path.split('.').at(-1).toLowerCase()];
  if (!type) return null;
  return new Blob([await take(path)],{type});
}
export async function drawChapter(book, index) {
  const path=book.order[index], dom=xml(await book.take(path)), root=items(dom,'body')[0];
  if (!root) stop('Sezione EPUB senza testo.');
  const safe=new Set('article section aside div span p h1 h2 h3 h4 h5 h6 blockquote em i b strong small hr br ol ul li dl dt dd pre code sup sub table tbody thead tr th td figure figcaption'.split(' '));
  const drop=new Set('script style iframe frame object embed link meta head input button video audio svg math form'.split(' '));
  const fragment=document.createDocumentFragment(), urls=[], work=[];
  function append(src,dst,depth) {
    if(depth>96) return;
    if (src.nodeType===3 || src.nodeType===4) {dst.append(document.createTextNode(src.nodeValue));return;}
    if (src.nodeType!==1) return;
    const tag=src.localName.toLowerCase();
    if(drop.has(tag)) return;
    if(tag==='img') {
      if(work.length>=20) return;
      let local;
      try { local=internalPath(path,src.getAttribute('src')||''); } catch { return; }
      if(!local) return;
      const image=document.createElement('img'); image.alt=src.getAttribute('alt')||''; dst.append(image);
      work.push(getImage(book.take,local).then(blob=>{
        if(!blob){image.remove();return;}
        const url=URL.createObjectURL(blob); urls.push(url); image.src=url;
      }).catch(()=>image.remove()));
      return;
    }
    const target=safe.has(tag)?document.createElement(tag):dst;
    if(target!==dst) dst.append(target);
    for(const child of src.childNodes) append(child,target,depth+1);
  }
  for(const node of root.childNodes) append(node,fragment,0);
  await Promise.all(work);
  if(!fragment.textContent.trim() && !urls.length) { const p=document.createElement('p');p.textContent='Questa sezione non contiene testo visualizzabile.';fragment.append(p); }
  return {fragment,urls};
}
let pdfModule;
export async function inspectPdf(buffer, read=false) {
  if (!decoder.decode(new Uint8Array(buffer,0,Math.min(1024,buffer.byteLength))).includes('%PDF-')) stop('Questo file non è un PDF.');
  pdfModule ||= import('./pdf/pdf.mjs');
  const pdf=await pdfModule;
  pdf.GlobalWorkerOptions.workerSrc=new URL('./pdf/pdf.worker.mjs',import.meta.url).href;
  const task=pdf.getDocument({
    data:new Uint8Array(buffer),isEvalSupported:false,useWasm:false,disableFontFace:false,
    cMapUrl:new URL('./pdf/cmaps/',import.meta.url).href,cMapPacked:true,
    standardFontDataUrl:new URL('./pdf/standard_fonts/',import.meta.url).href
  });
  let doc;
  try {
    doc=await task.promise;
    if (read) return doc;
    const data=(await doc.getMetadata().catch(()=>null))?.info;
    return {title:data?.Title?.trim().slice(0,240),author:data?.Author?.trim().slice(0,160),total:doc.numPages};
  } finally { if(!read || !doc) await task.destroy(); }
}
export async function identify(file) {
  if (!file.size || file.size>MAX_ARCHIVE) stop('Ogni libro deve essere più piccolo di 100 MB.');
  if(!/\.(epub|pdf)$/i.test(file.name)) stop('Scegli un file EPUB o PDF.');
  const buffer=await file.arrayBuffer();
  const hash=await crypto.subtle.digest('SHA-256',buffer);
  const id=[...new Uint8Array(hash)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
  return {id,buffer,kind:file.name.toLowerCase().endsWith('.pdf')?'pdf':'epub'};
}
