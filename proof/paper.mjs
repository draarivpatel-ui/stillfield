import {chromium} from 'playwright-core';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import assert from 'node:assert/strict';
const bad=[];
for(const size of [32]){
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
   for (const scenario of ['direct','resized']){
     if(scenario==='resized'){
       await p.emulateMedia({media:'print'});
       await p.evaluate(()=>document.documentElement.style.fontSize='32px');
     }
     await p.waitForTimeout(450);
     const pdf=await p.pdf({format:'A4',landscape:true,printBackground:true});
     const xml=execFileSync('pdftotext',['-bbox','-','-'],{input:pdf}).toString();
     let count=0;
     for(const [idx,page] of xml.split('<page ').slice(1).entries()){
       const words=Array.from(page.matchAll(/<word xMin="([\d.-]+)" yMin="([\d.-]+)" xMax="([\d.-]+)" yMax="([\d.-]+)">([^<]+)<\/word>/g),m=>[...m.slice(1,5).map(Number),m[5]]);
       const hit=words.find(w=>w[4]==='Reduced');
       if(!hit)continue;
       count++;
       const overlap=words.filter(w=>w[4]==='General'&&Math.min(w[2],hit[2])>Math.max(w[0],hit[0])&&Math.min(w[3],hit[3])>Math.max(w[1],hit[1]));
       console.log('caption vs filter',version,scenario,idx+1,JSON.stringify(hit),JSON.stringify(overlap));
       if(overlap.length)bad.push([version,scenario,idx+1]);
       if(scenario==='direct'||overlap.length){
         const n=String(idx+1);
         const png=execFileSync('pdftoppm',['-f',n,'-l',n,'-singlefile','-png','-r','108','-x','0','-y',String(Math.max(0,Math.round(hit[1]*1.5)-64)),'-W','1260','-H','290','-'],{input:pdf});
         for(const chunk of png.toString('base64').match(/.{1,4000}/g)) console.log('RASTER',version,scenario,chunk);
       }
     }
     assert.equal(count,1);
   }
   await p.close();
  }
 }finally{await browser.close();}
}
assert.deepEqual(bad,[]);
