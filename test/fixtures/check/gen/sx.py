import re,sys
class Q(str): pass
def parse(t):
    tok=re.compile(r'\(|\)|"(?:\\.|[^"\\])*"|[^\s()]+')
    st=[[]]
    for m in tok.finditer(t):
        s=m.group(0)
        if s=='(':
            n=[];st[-1].append(n);st.append(n)
        elif s==')': st.pop()
        elif s[0]=='"': st[-1].append(Q(s[1:-1]))
        else: st[-1].append(s)
    return st[0][0]
def dump(n,ind=0):
    if isinstance(n,Q): return '"'+n+'"'
    if isinstance(n,str): return n
    if isinstance(n,(int,float)): return ('%.4f'%n).rstrip('0').rstrip('.') if isinstance(n,float) else str(n)
    if all(not isinstance(c,list) for c in n): return '('+' '.join(dump(c) for c in n)+')'
    out='('+dump(n[0])
    for c in n[1:]:
        if isinstance(c,list): out+='\n'+'\t'*(ind+1)+dump(c,ind+1)
        else: out+=' '+dump(c)
    return out+'\n'+'\t'*ind+')'
LIB='/usr/share/kicad/symbols/'
_c={}
def lib(name):
    if name not in _c: _c[name]=parse(open(LIB+name+'.kicad_sym').read())
    return _c[name]
def find(l,k): return [c for c in l if isinstance(c,list) and c and c[0]==k]
def getsym(libname,sym):
    for s in find(lib(libname),'symbol'):
        if s[1]==sym: return s
def pins(s):
    r=[]
    for u in find(s,'symbol'):
        for p in find(u,'pin'):
            at=find(p,'at')[0]
            r.append(dict(type=p[1],x=float(at[1]),y=float(at[2]),a=int(at[3]),name=find(p,'name')[0][1],num=find(p,'number')[0][1],hide=bool(find(p,'hide') and find(p,'hide')[0][1]=='yes')))
    return r
if __name__=='__main__':
    for a in sys.argv[1:]:
        l,s=a.split(':');sy=getsym(l,s)
        print(a,'extends',find(sy,'extends'),[ (p[1],p[2]) for p in find(sy,'property') if p[1] in('Footprint','Datasheet')])
        for p in pins(sy): print('  ',p)
