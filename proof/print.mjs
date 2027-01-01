import {chromium} from 'playwright-core';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import assert from 'node:assert/strict';
const bad=[];
for(const size of [16,32]){
 const browser=await chromium.launch({args:['--blink-settings=defaultFontSize='+size]});
 try{
  for(const version of ['old','head']){
   const p=await browser.newPage({viewport:{width:1440,height:420}});
   const folder=path.resolve(version==='old'?'old/web':'web');
   await p.route('**/*',async r=>{
     const u=new URL(r.request().url()),file=path.resolve(folder,'.'+u.pathname);
     if(u.host!=='proof.test'||!file.startsWith(folder+'/'))return r.abort();
     await r.fulfill({path:file});
   });
   await p.goto('https://proof.test/index.html');
   await p.evaluate(()=>document.fonts.ready);
   await p.selectOption('#area','understanding');
   await p.click('button[data-name="fail-full-4hz"]');
   await p.waitForSelector('#report:not([hidden])');
   await p.evaluate(()=>document.querySelector('.intake').scrollTo(0,1e5));
   await p.emulateMedia({media:'print'});
   await p.evaluate(()=>document.documentElement.style.fontSize='32px');
   await p.waitForTimeout(500);
   for (const landscape of [true,false]){
     const pdf=await p.pdf({format:'A4',landscape,printBackground:true});
     const raw=execFileSync('pdftotext',['-raw','-','-'],{input:pdf}).toString();
     const clean=raw.replace(/\s/g,'').toLowerCase();
     const label=[version,size,landscape?'landscape':'portrait'];
     const missing=['Drop a video','Media URL','Synthetic test clips','Slow fade','Worst windows','Reduced flash filter','Screen another file'].filter(piece=>!clean.includes(piece.toLowerCase().replace(/\s/g,'')));
     console.log('PDF',label,raw.split('\f').length-1,'pages','missing',missing,'headings',raw.match(/.{0,12}(?:educed|flash filter|filter|educe|lter).{0,38}/ig));
     if(missing.length&&version==='head')bad.push([label,missing]);
     const xml=execFileSync('pdftotext',['-bbox','-','-'],{input:pdf}).toString();
     const pages=xml.split('<page ').slice(1);
     for(const [index,page] of pages.entries()){
       const words=Array.from(page.matchAll(/<word xMin="([\d.-]+)" yMin="([\d.-]+)" xMax="([\d.-]+)" yMax="([\d.-]+)">([^<]+)<\/word>/g),m=>[...m.slice(1,5).map(Number),m[5]]);
       const pairs=[];
       for(const [i,[x,y,r,b,w]] of words.entries())for(const [X,Y,R,B,W] of words.slice(i+1)){
         if(Math.min(b,B)-Math.max(y,Y)>.5*Math.min(b-y,B-Y)&&Math.min(r,R)-Math.max(x,X)>.5*Math.min(r-x,R-X))pairs.push([w,W,x.toFixed(0),y.toFixed(0),X.toFixed(0),Y.toFixed(0)]);
       }
       if(pairs.length)console.log('overlap candidates',label,index+1,pairs.slice(0,15));
       if(index===0||words.some(w=>/educed|filter/i.test(w[4]))) console.log('page text',label,index+1,words.map(w=>w[4]).join(' ').slice(0,1100));
     }
   }
   await p.close();
  }
 }finally{await browser.close();}
}
assert.deepEqual(bad,[]);
