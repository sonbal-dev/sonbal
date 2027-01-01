# Holds the guides against the code: links, headings, tools, settings, commands. Run from the repository root:
#   python -I -X utf8 scripts/guides-check.py
# Lines in capitals are faults; the rest is to be read.
import re,glob,os
rd=lambda p:open(p,encoding='utf8',errors='replace').read()
g=lambda p:[x.replace('\\','/') for x in glob.glob(p,recursive=True)]
docs={p:rd(p) for p in g('README*.md')+g('llms-install.md')+[x for x in g('docs/*.md') if 'product-plan' not in x]+g('docs/ko/*.md')+g('skills/**/*.md')}
docs['help.ts']=rd('src/mcp/help.ts'); docs['instructions.ts']=rd('src/mcp/instructions.ts')
defs=g('connectors/*.yaml')+g('connectors/*/connector.yaml')
idof=lambda f: f.split('/')[-2] if f.endswith('/connector.yaml') else f.split('/')[-1][:-5]
ids=sorted({idof(f) for f in defs},key=len,reverse=True)
con=''.join(rd(f) for f in g('connectors/**/*') if f.endswith(('.yaml','.ts')))
src=''.join(rd(f) for f in g('src/**/*.ts'))
names=set()
for f in defs:
    s=rd(f); m=re.search(r'^tools:\n((?:[ #-].*\n|\n)*)',s,re.M)
    if m: names|={idof(f)+'_'+n for n in re.findall(r'^ {0,4}- ?\{? ?name: ["\']?([\w-]+)',m.group(1),re.M)}|{idof(f)+'_'+n for n in re.findall(r'^ {2}([\w-]+):',m.group(1),re.M)}
print('tools found',len(names))
for p,t in docs.items():
    for n in sorted(set(re.findall(r'`([a-z]+_[a-z0-9_]+)`',t))):
        i=next((x for x in ids if n.startswith(x+'_')),None)
        if i and n not in names and not re.search(r'\b'+n[len(i)+1:]+r'\b',con) and n not in src: print('UNKNOWN TOOL',p,n)
c=docs['docs/connectors.md']
miss=[n for n in sorted(names) if n not in c and not re.search(r'\b'+re.escape(n.split('_',1)[1])+r'\b',c)]
print('not in connectors.md',len(miss),miss)
for p,t in docs.items():
    for k in sorted(set(re.findall(r'`((?:browser|admin|rooms|files|filters?|web|limits|audit|approval|server|updates?|phone|mcp|node|hub|cache|trade|log|extension)\.[a-z_.]+)`',t))):
        leaf=k.split('.')[-1]
        if leaf not in('yaml','json','ts','md','log') and not re.search(r'\b'+leaf+r'\b',src): print('UNKNOWN SETTING',p,k)
for w in ['pptx|PowerPoint|PPTX','\\.xls\\b|XLS\\b','odt|ODT','correlation_by','formula|계산식','refused|거절','through a PC|PC를 거쳐','jsonl','in_excel','quarter\\(','weekday\\(']:
    print(w,'->',[p for p,t in docs.items() if re.search(w,t)])
cs=''.join(rd(f) for f in g('src/cli*.ts')+g('src/cli/**/*.ts'))
cli=set(re.findall(r'`(?:npx )?sonbal ([a-z][a-z-]+)',' '.join(docs.values())))
print('UNKNOWN COMMAND',[x for x in sorted(cli) if not re.search(r'\b'+x+r'\b',cs)])

def slug(h):
    h=re.sub(r'\[([^\]]*)\]\([^)]*\)',r'\1',re.sub(r'[`*]','',h.strip().lower())); return re.sub(r'[^\w\- ]','',h).replace(' ','-')
for p,t in docs.items():
    for m in re.findall(r'\]\((?!https?:|mailto:)([^)\s]+)\)',t):
        f,_,a=m.partition('#'); q=os.path.normpath(os.path.join(os.path.dirname(p),f)) if f else p
        if not os.path.exists(q): print('BROKEN LINK',p,m)
        elif a and q.endswith('.md') and a.lower() not in {slug(h) for h in re.findall(r'^#+ (.*)$',rd(q),re.M)}: print('NO SUCH HEADING',p,m)
n=[i for i in ids if i not in('crypto','equity','macro')]; free=[i for i in n if not re.search(r'^credentials:',next(rd(f) for f in defs if idof(f)==i),re.M)]
print('services',len(n),'; without credentials',len(free),'(the README also counts those whose key is optional); README says',re.findall(r'<b>(\d+)',docs['README.md'])[:2],re.findall(r'<b>(\d+)',docs['README.en.md'])[:2])
