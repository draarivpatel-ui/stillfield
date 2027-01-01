import { chromium } from 'playwright-core';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const browser = await chromium.launch();
try {
  const page=await browser.newPage();
  const result=await page.evaluate(async data=>{
    const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0));
    const img=document.createElement('img');
    img.src=URL.createObjectURL(new Blob([bytes],{type:'image/webp'}));
    document.body.append(img);
    await img.decode();
    const decoder=new ImageDecoder({type:'image/gif',data:bytes});
    await decoder.tracks.ready;
    const tr=decoder.tracks.selectedTrack;
    const ctx=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
    const colors=[],times=[];
    for(let n=0;n<tr.frameCount;n++) {
      const {image}=await decoder.decode({frameIndex:n});
      ctx.drawImage(image,0,0);
      colors.push(ctx.getImageData(0,0,1,1).data[0]);
      times.push(image.duration);
      image.close();
    }
    return {width:img.naturalWidth,height:img.naturalHeight,loops:String(tr.repetitionCount),colors,times};
  },fs.readFileSync(process.argv[2]).toString('base64'));
  console.log('Chromium',browser.version(),result);
  assert.equal(result.loops,'Infinity');
  assert.deepEqual(result.colors,[0,255]);
  assert.deepEqual(result.times,[100000,100000]);
} finally { await browser.close(); }
