import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { chromium } from 'playwright';

const root=resolve('dist'),output=resolve(process.argv[2]??'artifacts/staff-instrument-label-20261102');
await mkdir(output,{recursive:true});
const mime={'.html':'text/html','.js':'application/javascript','.css':'text/css','.json':'application/json','.woff2':'font/woff2'};
const server=createServer(async(req,res)=>{
 try{const pathname=decodeURIComponent(new URL(req.url??'/','http://localhost').pathname);const file=resolve(root,pathname==='/'?'index.html':pathname.slice(1));
  if(!file.startsWith(root+sep)){res.writeHead(403);res.end();return;}
  const bytes=await readFile(file);res.writeHead(200,{'content-type':mime[extname(file)]??'application/octet-stream'});res.end(bytes);
 }catch{res.writeHead(404);res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({channel:'msedge',headless:true});
try{
 const page=await browser.newPage({viewport:{width:1050,height:1400}}),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.goto(`http://127.0.0.1:${server.address().port}/`);
 await page.waitForFunction(()=>typeof window.__staffPreviewTest==='function');
 const results=await page.evaluate(async()=>{
  const {Score,Part,Measure,Chord,Note,Fraction,createStaffNoteRegistry,prepareStaffPreview}=await window.__staffPreviewTest();
  const host=document.createElement('div');host.id='instrument-label-review';host.style.cssText='position:absolute;left:0;top:0;z-index:2147483647;background:white';document.body.appendChild(host);
  const rows=[];
  for(const kind of ['piano','single','dense']) for(const scale of [.25,1,2]){
   const score=new Score();score.title='乐器名称首行对齐';score.piano=kind!=='single';score.instrumentName=kind==='single'?'Concert Flute 长笛':'风物之诗琴';
   score.parts=Array.from({length:score.piano?2:1},(_,i)=>{const p=new Part();p.hand=score.piano?(i?'left':'right'):null;p.instrumentName=score.instrumentName;return p;});
   for(const [pi,part]of score.parts.entries())for(let bar=0;bar<12;bar++){
    const measure=new Measure(bar);measure.position=new Fraction(bar*3);measure.time.beats=3;measure.time.beatType=4;measure.newSystem=bar>0&&bar%4===0;part.measures.push(measure);
    const count=kind==='dense'&&bar===0?48:3;
    for(let step=0;step<count;step++){
     const chord=new Chord(measure);chord.position=new Fraction(step*3,count);chord.duration=new Fraction(3,count);
     const note=new Note();note.pitch=(pi?48:72)+(step%7);chord.add(note);measure.add(chord);
    }
   }
   const fingerprint=()=>JSON.stringify(score.parts.map(p=>p.measures.map(m=>m.entries.map(c=>[c.position.toString(),c.duration.toString(),c.notes.map(n=>n.pitch)]))));
   const before=fingerprint(),doc=await prepareStaffPreview({score,sources:[],registry:createStaffNoteRegistry(score,[],1),revision:1,current:true,engravingStyle:{notationScale:1,contentScale:scale}});
   const systems=[],labels=[],pages=[];
   for(let index=0;index<doc.pageCount;index++){
    const rendered=doc.renderPage(index),svg=rendered.svg;host.replaceChildren(svg);
    const origin=svg.getBoundingClientRect();
    const box=node=>{const b=node.getBoundingClientRect();return {left:b.left-origin.left,right:b.right-origin.left,top:b.top-origin.top,bottom:b.bottom-origin.top};};
    const pageLabels=[...svg.querySelectorAll('[data-staff-prose="instrument"]')].map(n=>({text:n.textContent,...box(n)}));labels.push(...pageLabels);
    for(const g of svg.querySelectorAll(':scope > g')){
     const lines=[...g.querySelectorAll('g.vf-stave path')].map(box);if(!lines.length)continue;
     systems.push({left:Math.min(...lines.map(b=>b.left)),right:Math.max(...lines.map(b=>b.right)),
      label:g.querySelector('[data-staff-prose="instrument"]')?box(g.querySelector('[data-staff-prose="instrument"]')):null,
      brace:g.querySelector('[data-staff-brace]')?box(g.querySelector('[data-staff-brace]')):null});
    }
    pages.push({width:Number(svg.getAttribute('width')),height:Number(svg.getAttribute('height')),notes:rendered.notes.length,labelCount:pageLabels.length});
    if(kind==='piano'&&scale===1&&index===0) window.__instrumentLabelExample=svg.cloneNode(true);
   }
   rows.push({kind,scale,name:score.instrumentName,labels,systems,pages,firstSystemScale:doc.layouts[0].scale,sourceUnchanged:before===fingerprint()});doc.dispose();
  }
  host.replaceChildren(window.__instrumentLabelExample);return rows;
 });
 await writeFile(join(output,'result.json'),JSON.stringify(results,null,2));
 for(const r of results){
  assert.equal(r.sourceUnchanged,true);assert.ok(r.systems.length>=2);assert.equal(r.labels.length,1,'one complete name, without character wrapping');assert.equal(r.labels[0].text,r.name);
  assert.ok(Math.abs(r.labels[0].left-r.systems[1].left)<1,'name ink starts at the next system left edge');
  assert.ok(r.labels[0].right+1<r.systems[0].left,`first system reserves the full label width: ${JSON.stringify({kind:r.kind,scale:r.scale,label:r.labels[0],system:r.systems[0]})}`);
  if(r.systems[0].brace)assert.ok(r.labels[0].right+1<r.systems[0].brace.left,'label clears first brace');
  assert.ok(r.systems.slice(1).every(s=>Math.abs(s.left-64)<1),'only the first system is indented');
  assert.ok(r.systems.every(s=>s.left>=63&&s.right<=731),'staves stay within content edges');
  assert.ok(r.pages.slice(1).every(p=>p.labelCount===0));
 }
 assert.equal(errors.length,0,errors.join('\n'));
 await writeFile(join(output,'result.json'),JSON.stringify(results,null,2));
 await page.locator('#instrument-label-review').screenshot({path:join(output,'first-system-aligned.png')});
 console.log('staff-instrument-label-check: 9 cases passed (piano/single/dense, 25/100/200%, single-line name, shared left edge, brace clearance, page bounds)');
}finally{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
