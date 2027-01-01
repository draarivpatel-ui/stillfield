// Expose the private reader on the runner only, without changing its method bodies.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
const root=process.cwd(), dir=fs.mkdtempSync(path.join(os.tmpdir(),'reader-'));
const src=fs.readFileSync('src/action.ts','utf8');
const end=src.lastIndexOf('\nmain().then(');
assert(end>0);
const probe=path.join(root,'src/probe.ts');
fs.writeFileSync(probe,src.slice(0,end)+'\nexport { CommitReader, readCommitBlob, closeCommitReaders };\n',{flag:'wx'});
const {CommitReader,readCommitBlob,closeCommitReaders}=await import(pathToFileURL(probe));
process.chdir(dir);
const git=(...a)=>execFileSync('git',a,{timeout:30000,encoding:'utf8'}).trim();
const digest=b=>createHash('sha256').update(b).digest('hex');
let seed=512082;
const rnd=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/2**32);
git('init','-q','--object-format=sha256');
git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
const expect=new Map();
for(const len of [0,1,2,9,13,64,124,1000,4080,4096,8191,8192,16380,65500,65535,65536,65537,131070,524288,1048576,3371011,16777217,33554439]){
  const b=Buffer.alloc(len);
  for(let i=0;i<len;i+=4)b.writeUIntLE(Math.floor(rnd()*256**Math.min(4,len-i)),i,Math.min(4,len-i));
  const name='part'+len;
  fs.writeFileSync(name,b);expect.set(name,digest(b));
}
fs.symlinkSync('part65536','a\nb');
fs.symlinkSync('a\nb','chain.png');
git('add','.');git('commit','-q','-m','samples');
const sha=git('rev-parse','HEAD');
const reader=new CommitReader(sha);
const input=[...expect.keys()];
const missing='f'.repeat(64);
const pick=()=>rnd()<.18 ? null : input[Math.floor(rnd()*18)];
const answer=(name)=>reader.blob(name?reader.entry(name).oid:missing);
const check=(name,b)=>{ if(name===null) assert.equal(b,null);else assert.equal(digest(b),expect.get(name),name); };
let total=0;
try {
  for(const name of [...input,null,...input.reverse(),null]){check(name,await answer(name));total++;}
  input.reverse();
  for(let i=0;i<80;i++){
    const batch=Array.from({length:31},pick);
    if(i%10===0)batch[6]='part3371011';
    const bs=await Promise.all(batch.map(answer));
    bs.forEach((b,i)=>check(batch[i],b));total+=bs.length;
  }
  console.log('SHA-256 repository compared with original byte digests',total);
  const link=await readCommitBlob(sha,'chain.png');
  assert.equal(link.kind,'blob');check('part65536',link.bytes);
  console.log('newline link chain correct');
  for(const n of [1,2,3,10,31,88]){
    const child=reader.batch.child;
    let seen=0;
    const kill=()=>{ if(++seen===n)child.kill('SIGKILL'); };
    child.stdout.on('data',kill);
    const result=await answer('part33554439');
    assert.equal(result,null);
    assert.ok(seen>=n);
    check('part1',await answer('part1'));
    check(null,await answer(null));
    check('part3371011',await answer('part3371011'));
    console.log('truncated after chunks',n,'null, next reads exact');
  }
}finally{reader.close();closeCommitReaders();}
