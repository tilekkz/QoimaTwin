# P1-5 scale cases: tiles the stored builder template n×n into warehouse perf-x<n>.
# Usage (API on 127.0.0.1:8000):
#   POST /api/v3/warehouses {"warehouse_id":"perf-template","template":"qoima-144x72"}
#   POST the id perf-x<n> once with any valid spec, then: python tile-warehouse.py <n>
# Zones and modules are copied with an id suffix and an offset; east/north ports move to the new outer walls.
import json,sys,copy,urllib.request
API='http://127.0.0.1:8000/api/v3/warehouses'
n=int(sys.argv[1]);s=json.load(urllib.request.urlopen(API+'/perf-template'))['spec'];W,L=s['building']['width_x_m'],s['building']['length_z_m']
t=copy.deepcopy(s);t['spec_id']=f"{s['spec_id']}-x{n}";t['name']=f"{s['name']} x{n}"
t['building']['width_x_m']=W*n;t['building']['length_z_m']=L*n;t['zones']=[];t['modules']=[]
for p in t['ports']:
 p['pos_xz']=[W*n if abs(p['pos_xz'][0]-W)<1e-6 else p['pos_xz'][0],L*n if abs(p['pos_xz'][1]-L)<1e-6 else p['pos_xz'][1]]
for i in range(n):
 for j in range(n):
  dx,dz,sfx=W*i,L*j,'' if i==j==0 else f'-t{i}{j}'
  for z in s['zones']:
   z=copy.deepcopy(z);z['zone_id']+=sfx;z['rect']={'min':[z['rect']['min'][0]+dx,z['rect']['min'][1]+dz],'max':[z['rect']['max'][0]+dx,z['rect']['max'][1]+dz]};t['zones'].append(z)
  for m in s['modules']:
   m=copy.deepcopy(m);m['module_id']+=sfx;m['zone_id']+=sfx;m['pos_xz']=[m['pos_xz'][0]+dx,m['pos_xz'][1]+dz];t['modules'].append(m)
body=json.dumps({'spec':t,'message':'ports on outer walls'}).encode()
r=urllib.request.urlopen(urllib.request.Request(f'{API}/perf-x{n}',body,{'content-type':'application/json'},method='PUT'))
print(r.read().decode(),len(t['modules']),'modules',len(t['zones']),'zones')
