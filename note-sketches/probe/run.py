import subprocess,sys,re,os,concurrent.futures as cf
H=os.path.expanduser('~/.cache/sketchkit');os.makedirs(H+'/cwd',exist_ok=True)
ASK={'reset':'Explain in my note how a password reset email works, with a diagram.','cache':'Make a note that shows how a CDN serves an image: the first visitor is slow, the next ones are fast.'}
M={'haiku':['claude','-p','--model','haiku','--tools','','--strict-mcp-config','--setting-sources',''],'opus':['claude','-p','--model','claude-opus-5-6','--tools','','--strict-mcp-config','--setting-sources',''],'codex':['codex','exec','--skip-git-repo-check','-s','read-only','--ephemeral','-']}
today=open(H+'/today.txt').read();guide=open(H+'/guide.md').read()
def call(m,p):
    r=subprocess.run(M[m],input=p,capture_output=True,text=True,cwd=H+'/cwd',timeout=400);return r.stdout or 'ERR '+r.stderr[-400:]
def html(t):
    f=re.findall(r'```(?:html)?\s*\n(.*?)```',t,re.S);return max(f,key=len) if f else t[t.find('<'):]
def one(a):
    m,k,v=a
    p=f'You write one HTML block for a person\'s note. The tool that saves it says:\n\n{today}\n\n'+(f'How to draw a picture in a note:\n\n{guide}\n\n' if v=='after' else '')+f'The person asked: "{ASK[k]}"\n\nThe words of the note are already written. Use no tools. Reply with only the HTML of the one block, in a ```html fence.'
    n=f'{H}/out/{k}-{m}-{v}'
    if len(sys.argv)>1 and os.path.exists(n+'.err'):
        e=open(n+'.err').read().strip()
        if v!='after' or not e: return n,'skip'
        p+=f'\n\nYou answered:\n```html\n{open(n+".html").read()}\n```\nThe check says:\n{e}\n\nFix every item. Reply with only the whole fixed HTML.'; n+='2'
    t=call(m,p);open(n+'.html','w').write(html(t));return n,len(t)
with cf.ThreadPoolExecutor(12) as ex:
    for r in ex.map(one,[(m,k,v) for m in M for k in ASK for v in('before','after')]):print(*r)
