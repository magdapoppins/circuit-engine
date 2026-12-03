import uuid,copy,sys
from sx import *
U=lambda: Q(str(uuid.uuid4()))
ROOT=U()
libsyms={}
def flat(libname,sym):
    s=copy.deepcopy(getsym(libname,sym))
    ex=find(s,'extends')
    if ex:
        par=flat(libname,ex[0][1]); pname=ex[0][1]
        props={p[1]:p for p in find(s,'property')}
        out=[]
        for c in par:
            if isinstance(c,list) and c[0]=='property' and c[1] in props: out.append(props.pop(c[1]))
            elif isinstance(c,list) and c[0]=='symbol':
                c[1]=Q(sym+c[1][len(pname):]); out.append(c)
            else: out.append(c)
        out[1]=Q(sym); out+=list(props.values()); s=out
    return s
def use(lid):
    if lid not in libsyms:
        l,n=lid.split(':'); s=flat(l,n); s[1]=Q(lid); libsyms[lid]=s
    return libsyms[lid]
items=[]; G=1.27
def snap(v): return round(round(v/G)*G,4)
def label(net,x,y):
    items.append(['label',Q(net),['at',x,y,0],['effects',['font',['size',1.0,1.0]],['justify','left','bottom']],['uuid',U()]])
def nc(x,y): items.append(['no_connect',['at',x,y],['uuid',U()]])
def place(lid,ref,val,x,y,nets,fp=None,mpn=None):
    s=use(lid); x=snap(x); y=snap(y)
    lp={p[1]:p[2] for p in find(s,'property')}
    fp=fp or lp.get('Footprint','')
    sym=['symbol',['lib_id',Q(lid)],['at',x,y,0],['unit',1],['exclude_from_sim','no'],['in_bom','yes'],['on_board','yes'],['dnp','no'],['uuid',U()]]
    def prop(k,v,dy,hide=False):
        e=['effects',['font',['size',1.27,1.27]]]
        if hide: e.append(['hide','yes'])
        sym.append(['property',Q(k),Q(v),['at',x,round(y+dy,2),0],e])
    prop('Reference',ref,-2.54,ref.startswith('#')); prop('Value',val,2.54); prop('Footprint',fp,0,True); prop('Datasheet',lp.get('Datasheet',''),0,True)
    if mpn: prop('MPN',mpn,0,True)
    seen=set()
    for p in pins(s):
        px,py=round(x+p['x'],4),round(y-p['y'],4)
        sym.append(['pin',Q(p['num']),['uuid',U()]])
        if (px,py) in seen: continue
        seen.add((px,py))
        key=p['num'] if p['num'] in nets else p['name']
        if key in nets:
            if nets[key]: label(nets[key],px,py)
        elif p['type']!='no_connect': nc(px,py)
    sym.append(['instances',['project',Q('tmpnode'),['path',Q('/'+ROOT),['reference',Q(ref)],['unit',1]]]])
    items.append(sym)
R='Resistor_SMD:R_0603_1608Metric'; C='Capacitor_SMD:C_0603_1608Metric'
# --- power in
place('Connector:USB_C_Receptacle_PowerOnly_6P','J1','USB-C power',40,60,{'VBUS':'VBUS','GND':'GND','SHIELD':'GND','CC1':'CC1','CC2':'CC2'},'Connector_USB:USB_C_Receptacle_GCT_USB4125-xx-x_6P_TopMnt_Horizontal','USB4125-GF-A')
place('Device:R','R1','5k1',75,60,{'1':'CC1','2':'GND'},R)
place('Device:R','R2','5k1',85,60,{'1':'CC2','2':'GND'},R)
place('Regulator_Linear:AP2112K-3.3','U1','AP2112K-3.3',120,50,{'VIN':'VBUS','EN':'VBUS','GND':'GND','VOUT':'+3V3'},mpn='AP2112K-3.3TRG1')
place('Device:C','C1','1u',100,60,{'1':'VBUS','2':'GND'},C)
place('Device:C','C2','1u',140,60,{'1':'+3V3','2':'GND'},C)
place('Device:C','C3','10u',150,60,{'1':'+3V3','2':'GND'},'Capacitor_SMD:C_0805_2012Metric')
place('power:PWR_FLAG','#FLG01','PWR_FLAG',100,40,{'1':'VBUS'})
place('power:PWR_FLAG','#FLG02','PWR_FLAG',110,40,{'1':'GND'})
# --- MCU
place('RF_Module:ESP32-C3-WROOM-02','U2','ESP32-C3-WROOM-02',120,120,{'3V3':'+3V3','GND':'GND','EN':'EN','IO2':'IO2','IO8':'IO8','IO9':'BOOT','IO6':'SDA','IO7':'SCL','IO10':'TMP_ALERT','IO20/RXD':'RXD','IO21/TXD':'TXD'},mpn='ESP32-C3-WROOM-02-N4')
place('Device:C','C4','100n',160,110,{'1':'+3V3','2':'GND'},C)
place('Device:R','R3','10k',170,110,{'1':'+3V3','2':'EN'},R)
place('Device:C','C5','1u',180,110,{'1':'EN','2':'GND'},C)
place('Device:R','R4','10k',190,110,{'1':'+3V3','2':'IO2'},R)
place('Device:R','R5','10k',200,110,{'1':'+3V3','2':'IO8'},R)
place('Device:R','R6','10k',210,110,{'1':'+3V3','2':'BOOT'},R)
place('Connector_Generic:Conn_01x04','J2','UART/BOOT',230,110,{'1':'GND','2':'TXD','3':'RXD','4':'BOOT'},'Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical')
# --- sensor: ADD0 strapped to GND -> 0x48 (TMP117 datasheet table 7-? device address)
place('Sensor_Temperature:TMP117xxDRV','U3','TMP117AIDRVR',200,160,{'SCL':'SCL','SDA':'SDA','ADD0':'+3V3','V+':'+3V3','GND':'GND','ALERT':'TMP_ALERT'},mpn='TMP117AIDRVR')
place('Device:C','C6','100n',225,160,{'1':'+3V3','2':'GND'},C)
place('Device:R','R7','4k7',235,160,{'1':'+3V3','2':'SDA'},R)
place('Device:R','R8','4k7',245,160,{'1':'+3V3','2':'SCL'},R)
place('Device:R','R9','10k',255,160,{'1':'+3V3','2':'TMP_ALERT'},R)
sch=['kicad_sch',['version',sys.argv[2] if len(sys.argv)>2 else '20250114'],['generator',Q('gen_py')],['generator_version',Q('10.0')],['uuid',ROOT],['paper',Q('A3')],
     ['lib_symbols']+list(libsyms.values())]+items+[['sheet_instances',['path',Q('/'),['page',Q('1')]]],['embedded_fonts','no']]
open(sys.argv[1],'w').write(dump(sch)+'\n')
