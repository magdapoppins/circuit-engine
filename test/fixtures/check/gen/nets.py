import sys
from sx import *
t=parse(open(sys.argv[1]).read())
for n in find(find(t,'nets')[0],'net'):
    name=find(n,'name')[0][1]
    print(name,':',' '.join(find(x,'ref')[0][1]+'.'+find(x,'pin')[0][1]+('('+find(x,'pinfunction')[0][1]+')' if find(x,'pinfunction') else '') for x in find(n,'node')))
