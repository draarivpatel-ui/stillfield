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
errors=[]
for fmt in ['PNG','GIF','WEBP']:
    data=image(fmt,1)
    for ext in ['png','apng','webp','gif','mp4','mov','webm']:
        directory=work/(fmt+ext)
        base=repo(directory)
        f=directory/('poster.'+ext)
        f.write_bytes(data)
        tip=commit(directory)
        codes=[]
        for checked in [True,False]:
            if not checked: git(directory,'checkout','-q',base)
            for v in [old,root]:
                rc,s,stdout,sarif=action(v,directory,base,tip,'auto')
                codes.append(rc)
                if rc: print('red',fmt,ext,checked,v.name,rc,stdout[:220])
        print('fixture, name, exit codes [old checkout, new checkout, old other, new other]',fmt,ext,codes)
        if codes[1] or codes[3]: errors.append((fmt,ext,codes))
print('all red builds for single pictures',errors)
assert not errors, errors
