import {chromium} from 'playwright-core';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import assert from 'node:assert/strict';
const issues=[];
const record=(v,caseName,reason,value)=>{
  console.log('OBSERVED',v,caseName,reason,JSON.stringify(value).slice(0,1400));
  if(v==='head')issues.push([caseName,reason]);
};
function layout(){
  const by=s=>document.querySelector(s);
  const column=by('.intake');
  const charts=[...document.querySelectorAll('.chart')].map(box=>{
    const svg=box.querySelector('svg');
    const texts=[...svg.querySelectorAll('text')];
    const collisions=[];
    for(const [i,a] of texts.entries())for(const b of texts.slice(i+1)){
      const r=a.getBoundingClientRect(),s=b.getBoundingClientRect();
      if(Math.min(r.right,s.right)-Math.max(r.x,s.x)>2 && Math.min(r.bottom,s.bottom)-Math.max(r.y,s.y)>Math.min(s.height,r.height)*.35)
        collisions.push([a.textContent,b.textContent]);
    }
    const view=svg.viewBox.baseVal;
    return [box.id,box.clientWidth,box.clientHeight,view.width,view.height,collisions];
  });
  return {font:getComputedStyle(document.body).fontSize,side:document.documentElement.scrollWidth-innerWidth,
    col:[column.clientHeight,column.scrollHeight,column.scrollWidth-column.clientWidth,getComputedStyle(column).overflowY],
    verdict:by('#verdict').innerText,charts};
}
function focus(){
  const el=document.activeElement;
  if(!el.closest('main'))return null;
  const t=el.id==='file'?document.querySelector('.drop-target'):el;
  const r=t.getBoundingClientRect();
  const c=t.closest('.intake');
  const rail=document.querySelector('.rail').getBoundingClientRect().bottom;
  const top=Math.max(0,rail,c?.getBoundingClientRect().top||0);
  const bottom=Math.min(innerHeight,c?.getBoundingClientRect().bottom??innerHeight);
  const id=el.id||el.dataset.name||el.tagName+'-'+el.textContent.trim().slice(0,13);
  return [id,Math.round(r.top),Math.round(r.bottom),Math.round(top),Math.round(bottom),Math.max(0,Math.min(r.bottom,bottom)-Math.max(r.top,top))<1];
}
for (const size of [16,32]){
  const browser=await chromium.launch({args:['--blink-settings=defaultFontSize='+size]});
  console.log('Chromium',browser.version());
  try{
    for(const v of ['old','head'])for(const [width,height] of [[320,568],[880,380],[1440,420],[1440,900]]){
      const label=[width,height,size].join('x');
      const p=await browser.newPage({viewport:{width,height}});
      const errors=[];
      p.on('pageerror',e=>errors.push(e.message));
      const folder=path.resolve(v==='old'?'old/web':'web');
      await p.route('**/*',async r=>{
        const u=new URL(r.request().url());
        const file=path.resolve(folder,'.'+u.pathname);
        if(u.host!=='proof.test'||!file.startsWith(folder+'/')) return r.abort();
        await r.fulfill({path:file});
      });
      await p.goto('https://proof.test/index.html');
      await p.evaluate(()=>document.fonts.ready);
      await p.waitForSelector('button[data-name="fail-full-4hz"]');
      let reached=false;
      for(let i=0;i<26;i++){
        await p.keyboard.press('Tab');
        const f=await p.evaluate(focus);
        if(f?.[0]==='area')await p.keyboard.press('ArrowDown');
        if(f?.[0]==='fail-full-4hz'){ reached=true;break; }
      }
      assert(reached,'Tab to sample');
      await p.keyboard.press('Enter');
      const busy=await p.evaluate(px=>{
        const running=!document.querySelector('#busy').hidden;
        document.documentElement.style.fontSize=px+'px';return running;
      },size===16?32:24);
      await p.waitForSelector('#report:not([hidden])',{timeout:35000});
      const initial=await p.textContent('#verdict');
      const measure=async(name)=>{
        await p.waitForTimeout(340);
        const s=await p.evaluate(layout);
        console.log(v,label,name,JSON.stringify(s));
        if(s.side>1 || s.col[2]>1) record(v,label,name+' overflow',s);
        if(s.verdict.toLowerCase()!==initial.toLowerCase()) record(v,label,'changed verdict',s);
        if(s.charts.some(([,w,h,vw,vh,c])=>Math.abs(w-vw)>1||Math.abs(h-vh)>1||c.length))record(v,label,name+' chart',s.charts);
        if(name==='print'&&(s.col[1]-s.col[0]>1&&s.col[3]!=='visible'))record(v,label,'print clipped',s);
      };
      await measure('busy-change-'+busy);
      await p.evaluate(()=>document.documentElement.style.removeProperty('font-size'));
      await measure('open');
      const hidden=[],visited=new Set();
      for(const key of ['Tab','Shift+Tab']){
        for(let i=0;i<35;i++){
          await p.keyboard.press(key);
          const f=await p.evaluate(focus);
          if(f){
            visited.add(f[0]);
            if(f[5])hidden.push([key,...f]);
          }
        }
      }
      console.log(v,label,'tab targets',visited.size);
      for(const id of ['file','url','display','area','fps','download-json','again'])if(!visited.has(id))record(v,label,'not reached',id);
      if(hidden.length)record(v,label,'offscreen focus',hidden);
      await p.evaluate(()=>document.querySelector('.intake').scrollTo(0,10000));
      await p.emulateMedia({media:'print'});
      await p.evaluate(()=>document.documentElement.style.fontSize='32px');
      await measure('print');
      if(width===1440&&height===420){
        const pdf=await p.pdf({format:'A4',landscape:true,printBackground:true});
        const text=execFileSync('pdftotext',['-layout','-','-'],{input:pdf}).toString().replace(/\s+/g,' ');
        console.log('PDF',v,label,text.slice(0,430),text.length);
        for(const piece of ['Drop a video','Media URL','Synthetic test clips','Slow fade','Worst windows','Reduced flash filter','Screen another file']){
          if(!text.includes(piece))record(v,label,'print missing',piece);
        }
      }
      await p.emulateMedia({media:'screen'});
      await p.evaluate(()=>document.documentElement.style.fontSize='20px');
      await measure('returned');
      if(errors.length)record(v,label,'page error',errors);
      await p.close();
    }
  }finally{await browser.close();}
}
assert.deepEqual(issues,[]);
