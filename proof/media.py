"""Run on Ubuntu with Pillow, ffmpeg, git and Node. Only synthetic images."""
import os, sys, subprocess as sp, json, random, tempfile, itertools, re, collections, time, io
from pathlib import Path
from PIL import Image
mode=sys.argv[1]
root=Path.cwd()
work=Path(tempfile.mkdtemp())
old=root/'old'
seed=82031+['full','shallow','partial','loop'].index(mode)
rng=random.Random(seed)
print('seed',seed)
def run(*args,cwd=work,data=None,env=None,check=True,timeout=60):
    p=sp.run(args,input=data,cwd=cwd,env=env,capture_output=True,timeout=timeout)
    if check and p.returncode:
        raise Exception((args[:5],p.returncode,p.stderr.decode()[-1200:]))
    return p
def git(path,*args):
    return run('git',*args,cwd=path).stdout.decode().strip()
def repo(path):
    path.mkdir()
    git(path,'init','-q','-b','main')
    git(path,'config','user.name','Fixture')
    git(path,'config','user.email','fixture@example.invalid')
    git(path,'commit','-q','--allow-empty','-m','empty')
    return git(path,'rev-parse','HEAD')
def commit(path):
    git(path,'add','.')
    git(path,'commit','-qm','cases')
    return git(path,'rev-parse','HEAD')
frames=[Image.new('RGB',(224,160),color) for color in ['black','white']*6]
def image(fmt,n,loops=0):
    out=io.BytesIO()
    frames[0].save(out,format=fmt,save_all=n>1,append_images=frames[1:n],duration=100,loop=loops,lossless=True)
    b=out.getvalue()
    with Image.open(io.BytesIO(b)) as pic:
        assert pic.n_frames==n
        for i in range(n):
            pic.seek(i)
            assert pic.convert('RGB').getpixel((20,20))[0]==255*(i%2)
    return b
def action(version,path,base,tip,display='native'):
    evt=work/'event.json'
    evt.write_text(json.dumps(dict(pull_request=dict(base=dict(sha=base),head=dict(sha=tip)))))
    summary=work/'report.txt'
    summary.write_text('')
    env=dict(os.environ,GITHUB_EVENT_NAME='pull_request',GITHUB_EVENT_PATH=str(evt),GITHUB_STEP_SUMMARY=str(summary),
             GITHUB_OUTPUT=str(work/'out'),INPUT_DISPLAY=display,INPUT_SARIF=str(work/'results.sarif'))
    p=run('node',version/'src/action.ts',env=env,cwd=path,check=False,timeout=300)
    s=summary.read_text()
    assert p.returncode in [0,1,2] and s,(p.returncode,p.stdout[-600:],p.stderr[-500:])
    return p.returncode,s,p.stdout.decode(errors='replace'),json.loads((work/'results.sarif').read_text())['runs'][0]['results']
def cli(version,path,inputs,display='native'):
    p=run('node',version/'src/cli.ts','--json','--display',display,'--',*inputs,cwd=path,check=False,timeout=290)
    assert p.stdout,(p.stderr[:300],p.returncode)
    rows=json.loads(p.stdout)
    if type(rows)!=list: rows=[rows]
    assert len(inputs)==len(rows),(len(inputs),len(rows))
    return rows
def isolate():
    file=image('GIF',2)
    (work/'loop.webp').write_bytes(file)
    runres=run('node',root/'proof/observe.mjs',work/'loop.webp',cwd=root)
    print(runres.stdout.decode())
    misses=[]
    for ext in ['webp','gif','png','apng']:
        path=work/ext
        base=repo(path)
        name='pulse.'+ext
        (path/name).write_bytes(file)
        tip=commit(path)
        for checkout in [True,False]:
            if not checkout: git(path,'checkout','-q',base)
            for version in [old,root]:
                rc,s,stdout,sarif=action(version,path,base,tip,'auto')
                print(ext,'checkout',checkout,'version',version.name,'exit',rc,'summary',repr(s[:550]),'stdout',repr(stdout[:550]),'sarif',len(sarif))
                if checkout:
                    report=cli(version,path,[name],'auto')[0]
                    print('CLI',report.get('verdict'),report.get('media'),report.get('general'),[x.get('code') for x in report.get('reasons',[])])
                if version==root and ('PASS '+name in stdout or name not in s): misses.append((ext,checkout))
    assert not misses,('Missed a browser-looping 5 Hz GIF',misses)
if mode=='loop':
    isolate()
    sys.exit()
samples={'png':image('PNG',1),'apng':image('PNG',12),'gif':image('GIF',12),'shortloop':image('GIF',2),
         'gifstill':image('GIF',1),'webp':image('WEBP',12),'wpstill':image('WEBP',1),
         'text':b'No animation here.','empty':b'','cut':image('GIF',12)[:65],
         'pointer':b'version https://git-lfs.github.com/spec/v1\noid sha256:'+b'a'*64+b'\nsize 222\n'}
raw=b''.join(x.tobytes() for x in frames)
for fmt,codec in [('mov','libx264'),('mp4','libx264'),('webm','libvpx-vp9'),('avi','mpeg4')]:
    out=work/('fixture.'+fmt)
    run('ffmpeg','-v','error','-f','rawvideo','-pix_fmt','rgb24','-s','224x160','-r','10','-i','-','-c:v',codec,'-threads','2','-pix_fmt','yuv420p',out,data=raw)
    samples[fmt]=out.read_bytes()
    data=run('ffmpeg','-v','error','-i',out,'-vf','scale=1:1','-pix_fmt','gray','-f','rawvideo','-').stdout
    assert len(data)==12 and all(abs(x-i%2*255)<12 for i,x in enumerate(data)),(fmt,data)
run('ffmpeg','-v','error','-f','lavfi','-i','anullsrc','-t','0.5','-c:a','libopus','quiet.mka')
samples['mka']=(work/'quiet.mka').read_bytes()
samples['cutmp4']=samples['mp4'][:116]
print('fixture sizes',{k:len(v) for k,v in samples.items()})
exts=['png','apng','webp','gif','mp4','webm','mov']
picture=set(exts[:3])
flashing={'apng','gif','shortloop','webp','mp4','webm','mov','avi'}
stills={'png','gifstill','wpstill'}
# Each extension and content pair has a control plus a random sample of cases with randomized paths and link shapes.
cases=list(itertools.product(exts,samples))+[(rng.choice(exts),rng.choice(list(samples))) for _ in range(735)]
origin=work/'source'
base=repo(origin)
files={}
for i,(ext,kind) in enumerate(cases):
    key='K%04d'%i
    prefix='' if i<len(exts)*len(samples) else rng.choice(['','-','café/','set one/','deep/nested/','two\nlines/','a\tb/','[draft] #%/','中文/','v1:','q\\b/',' ','odd,=+! /'])
    name=prefix+key+'.'+(ext.upper() if rng.random()<.25 else ext)
    f=origin/name
    f.parent.mkdir(parents=True,exist_ok=True)
    link=rng.choice([0,0,0,1,2]) if i>=len(exts)*len(samples) else 0
    if link:
        target=origin/'assets'/(kind+'.dat')
        target.parent.mkdir(exist_ok=True)
        target.write_bytes(samples[kind])
        if link==2:
            alias=origin/'assets'/(kind+'.alias')
            if not alias.is_symlink(): alias.symlink_to(target.name)
            target=alias
        f.symlink_to(os.path.relpath(target,f.parent))
    else: f.write_bytes(samples[kind])
    files[key]=(name,ext,kind,link)
tip=commit(origin)
print('cases',len(files),'links',collections.Counter(v[3] for v in files.values()))
git(origin,'config','uploadpack.allowFilter','true')
git(origin,'config','uploadpack.allowAnySHA1InWant','true')
daemon=sp.Popen(['git','daemon','--listen=127.0.0.1','--port=14724','--export-all','--base-path='+str(work),str(origin)],cwd=work)
time.sleep(.5)
try:
    assert daemon.poll() is None
    folder=work/'checkout'
    git(work,'clone','-q',*{'full':[],'shallow':['--depth=1'],'partial':['--filter=blob:none','--no-checkout']}[mode],'git://127.0.0.1:14724/source',folder)
    if mode!='shallow': git(folder,'checkout','-q',base)
    print('initial shallow',git(folder,'rev-parse','--is-shallow-repository'),'missing',git(folder,'rev-list','--objects','--all','--missing=print').count('?'))
    def measured(rev,checked):
        rc,s,stdout,sarif=action(rev,folder,base,tip)
        rows={}
        for line in s.splitlines():
            m=re.search(r'(K\d{4})\.[a-zA-Z0-9]+` \| (NOT SCREENED|PASS|WARN|FAIL)',line)
            if m:
                assert m[1] not in rows
                rows[m[1]]=m[2]
        assert len(rows)>200,(len(rows),s[:500])
        print('ACTION',rev.name,checked,rc,'reported',len(rows),collections.Counter(rows.values()),'sarif',len(sarif))
        result={key:rows.get(key,'skip') for key in files}
        for kind in samples:
            print(kind, ' '.join(ext+':'+','.join(sorted(set(result[k] for k,(_,e,t,_) in files.items() if e==ext and t==kind))) for ext in exts))
        return result
    scans={}
    for checked in ([True,False] if mode=='shallow' else [False,True]):
        git(folder,'checkout','-q',tip if checked else base)
        scans[checked]=measured(root,checked)
    def report(label,errors):
        print(label,len(errors),'examples',errors[:6])
        print('groups',collections.Counter((files[x[0]][1],files[x[0]][2],*x[1:]) for x in errors).most_common(24))
    diff=[(k,scans[True][k],scans[False][k]) for k in files if scans[True][k]!=scans[False][k]]
    report('CHECKOUT DIFFERENCES',diff)
    for x in diff[:5]: print('example',repr(files[x[0]]))
    bad=[]
    for k,(name,e,t,link) in files.items():
        a=scans[True][k]
        if (t in flashing and a in ['skip','PASS']) or (t in stills and e in picture and a not in ['skip','PASS']) or (t=='pointer' and a!='NOT SCREENED'):
            bad.append((k,a))
    report('ACTION MODEL VIOLATIONS',bad)
    git(folder,'checkout','-q',tip)
    keys=list(files)
    reports=cli(root,folder,[files[k][0] for k in keys])
    violations=[]
    for key,r in zip(keys,reports):
        name,e,t,link=files[key]
        if t in flashing and r.get('verdict')=='pass': violations.append((key,'pass'))
        if t in ['gif','shortloop','mp4','webm','mov','avi','apng'] and e in ['png','apng'] and r.get('verdict')!='fail':
            violations.append((key,r.get('verdict','error')))
    report('CLI MODEL VIOLATIONS',violations)
    for row in violations[:5]: print('example',repr(files[row[0]]))
    if mode=='full':
        before=measured(old,True)
        report('BASE TO HEAD',[(k,before[k],scans[True][k]) for k in files if before[k]!=scans[True][k]])
        print('base CLI comparison')
        baseline=cli(old,folder,[files[k][0] for k in keys])
        report('CLI BASE TO HEAD',[(k,a.get('verdict','error'),b.get('verdict','error')) for k,a,b in zip(keys,baseline,reports) if a.get('verdict')!=b.get('verdict')])
    assert not (bad or diff or violations),'see groups above'
finally:
    daemon.terminate()
    daemon.wait(timeout=5)
