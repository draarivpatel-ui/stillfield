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
out=io.BytesIO()
dur=[100,100,100,100,800,100,100,100,100]
frames[0].save(out,format='GIF',save_all=True,append_images=frames[1:9],duration=dur,loop=0)
pulse=out.getvalue()
(work/'loop.webp').write_bytes(pulse)
obs=run('node',root/'proof/seam.mjs',work/'loop.webp',cwd=root)
print(obs.stdout.decode())
# Independent model. Count complete white pulses, including when one cycle leads into another.
edges=[sum(dur[:i])+cycle*sum(dur) for cycle in range(3) for i in range(1,len(dur),2)]
peak=max(sum(start<=t and t+100<=start+1000 for t in edges) for start in edges)
print('pulse starts in milliseconds',edges,'peak whole pulses',peak)
assert peak==4
quiet=work/'quiet.mka'
run('ffmpeg','-v','error','-f','lavfi','-i','anullsrc','-t','0.5','-c:a','libopus',quiet)
video=work/'real.mp4'
run('ffmpeg','-v','error','-f','rawvideo','-pix_fmt','rgb24','-s','224x160','-r','10','-i','-','-c:v','libx264','-pix_fmt','yuv420p',video,data=b''.join(x.tobytes() for x in frames))
errors=[]
for i,(name,data,link,expect) in enumerate([
    ('pulse.webp',pulse,False,1),('pulse.gif',pulse,False,1),('pulse.png',pulse,False,1),
    ('v1:audio.png',quiet.read_bytes(),False,0),('v1:clip.png',video.read_bytes(),False,1),
    ('clips/v1:clip.png',video.read_bytes(),False,1),('clip.png',video.read_bytes(),False,1),
    ('sprite.png',image('GIF',12),True,1),('animation.png',image('PNG',12),True,1),
    ('poster.png',image('PNG',1),False,0),('poster.apng',image('GIF',1),False,0),('poster.webp',image('WEBP',1),False,0)]):
    src=work/str(i)
    base=repo(src)
    f=src/name
    f.parent.mkdir(exist_ok=True)
    if link:
        (src/'source.bin').write_bytes(data)
        f.symlink_to('source.bin')
    else: f.write_bytes(data)
    tip=commit(src)
    for state in (['link','plain','other'] if link else ['checkout','other']):
        if state=='plain':
            git(src,'checkout','-q',base)
            git(src,'config','core.symlinks','false')
            git(src,'checkout','-q',tip)
            assert not f.is_symlink() and f.read_bytes()==b'source.bin'
        if state=='other': git(src,'checkout','-q',base)
        for v in [old,root]:
            rc,s,stdout,sarif=action(v,src,base,tip,'auto')
            print(name,state,v.name,rc,repr(s.splitlines()[2]),repr(stdout[:450]),'sarif',len(sarif))
            if v==root and rc!=expect: errors.append((name,state,rc,expect))
            if state=='checkout' and (name.startswith('pulse') or name.startswith('v1:')):
                r=cli(v,src,[name],'auto')[0]
                print('CLI',name,v.name,r.get('verdict'),r.get('media'),r.get('general'),r.get('reasons'),r.get('message'))
                if name.startswith('v1:'):
                    print('ffprobe bare path',run('ffprobe','-v','error',name,cwd=src,check=False).stderr.decode().strip(),'relative exit',run('ffprobe','-v','error','./'+name,cwd=src,check=False).returncode)
print('unexpected',errors)
assert not errors, errors
