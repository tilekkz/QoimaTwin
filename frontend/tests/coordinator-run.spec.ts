import {test,expect} from '@playwright/test';
import {readFileSync,readdirSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {decodeWarehouseLayout} from '../src/adaptive-v3/warehouseAdapter';
import {coordinatorGeometry,createCoordinatorTimeline,loadCoordinatorRun,type CoordinatorEvent,type CoordinatorRunData} from '../src/adaptive-v3/twin/coordinatorRun';

const layout=decodeWarehouseLayout(JSON.parse(readFileSync(new URL('../public/data/adaptive-v3/layout-manifest.json',import.meta.url),'utf8')));
const registry=JSON.parse(readFileSync(new URL('../public/data/v3/worker-registry-v3.json',import.meta.url),'utf8'));
const geo=coordinatorGeometry(layout,registry.workers);
const S=1_000_000,PARK='v3:service:CART_PARK',INTAKE='v3:service:CONVEYOR_IN';
const blank={actor_id:null,order_id:'O1',operation:null,belt_event:null};
const op=(kind:string,start:number,end:number,from:string,to:string,carrying:string|null=null)=>({kind,start_tick:start*S,planned_end_tick:end*S,source_node:from,target_node:to,cart_id:null,carrying_id:carrying,route:from===to?null:{node_ids:[from,to]}});
const beltPose=(u:[number,number])=>({edge_id:'v3:conv:feed',progress:{numerator:u[0],denominator:u[1]}});
const events:CoordinatorEvent[]=[
 {...blank,seq:0,tick:0,kind:'order_arrived'},
 {...blank,seq:1,tick:0,kind:'operation_started',actor_id:'P01',operation:op('carry',0,10,PARK,INTAKE,'C1')},
 {...blank,seq:2,tick:10*S,kind:'operation_completed',actor_id:'P01',operation:op('carry',0,10,PARK,INTAKE,'C1')},
 {...blank,seq:3,tick:10*S,kind:'belt:admitted',belt_event:{job_id:'O1',kind:'admitted',pose:beltPose([0,1]),planned_end_tick:null}},
 {...blank,seq:4,tick:10*S,kind:'belt:motion_started',belt_event:{job_id:'O1',kind:'motion_started',pose:beltPose([0,1]),planned_end_tick:12*S}},
 {...blank,seq:5,tick:12*S,kind:'belt:motion_completed',belt_event:{job_id:'O1',kind:'motion_completed',pose:beltPose([17,20]),planned_end_tick:null}},
 {...blank,seq:6,tick:20*S,kind:'belt:completed',belt_event:{job_id:'O1',kind:'completed',pose:beltPose([17,20]),planned_end_tick:null}},
 {...blank,seq:7,tick:25*S,kind:'shipped'},
];
const run:CoordinatorRunData={run_id:'r1',horizon_tick:60*S,events,checkpoint:{tick:0,workers:[{actor_id:'P01',node:PARK},{actor_id:'P02',node:'v3:service:PK01'}],carts:[{cart_id:'CART01',node:PARK}]}};

test('coordinator run replays positions and counters from the event journal only',()=>{
 const tl=createCoordinatorTimeline(run,geo),park=geo.nodes.get(PARK)!,intake=geo.nodes.get(INTAKE)!;
 expect(tl.horizon_s).toBe(60);
 let f=tl.sample(5);
 expect(f.workers.map(w=>w.id)).toEqual(['P01']);expect(f.summary.workers_not_used).toBe(1);
 expect(f.workers[0].x).toBeCloseTo((park[0]+intake[0])/2,6);expect(f.workers[0].z).toBeCloseTo((park[2]+intake[2])/2,6);
 expect(f.workers[0]).toMatchObject({moving:true,loaded:true,phase:'carry'});
 expect(f.summary).toMatchObject({orders_arrived:1,shipped:0,on_belt:0,workers_busy:1});
 f=tl.sample(11);const edge=geo.edges.get('v3:conv:feed')!,a=geo.conveyorNodes.get(edge.from_node_id)!,b=geo.conveyorNodes.get(edge.to_node_id)!;
 expect(f.workers[0]).toMatchObject({moving:false,phase:'free',x:intake[0],z:intake[2]});
 expect(f.belt[0].visible).toBe(true);expect(f.belt[0].x).toBeCloseTo(a[0]+(b[0]-a[0])*.425,6);expect(f.summary.on_belt).toBe(1);
 f=tl.sample(15);expect(f.belt[0].x).toBeCloseTo(a[0]+(b[0]-a[0])*.85,6);expect(f.belt[0].moving).toBe(false);
 f=tl.sample(30);expect(f.belt[0].visible).toBe(false);expect(f.summary).toMatchObject({shipped:1,on_belt:0,workers_busy:0});
 // Seeking backwards gives the same frame as a fresh timeline: no integrated state.
 const back={...tl.sample(5).workers[0]},fresh=createCoordinatorTimeline(run,geo).sample(5).workers[0];expect(back).toEqual({...fresh});
 expect(()=>tl.sample(Number.NaN)).toThrow('RUN_INVALID_TIME');
});

test('run loader reads manifest, verified chunk files and the first checkpoint',async()=>{
 const body:Record<string,unknown>={
  '/api/v3/coordinator-runs/r1/manifest':{transport:{event_chunks:[{sha256:'b'},{sha256:'a'}],snapshot_chunks:[{tick:0}]}},
  '/api/v3/coordinator-runs/r1':{observation_end_tick:60*S},'/api/v3/coordinator-runs/r1/files/b':events.slice(4),'/api/v3/coordinator-runs/r1/files/a':events.slice(0,4),
  '/api/v3/coordinator-runs/r1/checkpoint?tick=0':{run_id:'r1',checkpoint:run.checkpoint}};
 const fake=async(u:string)=>u in body?new Response(JSON.stringify(body[u])):new Response('',{status:404});
 const loaded=await loadCoordinatorRun('r1',fake);
 expect(loaded.events.map(e=>e.seq)).toEqual(events.map(e=>e.seq));expect(loaded.horizon_tick).toBe(60*S);expect(loaded.checkpoint.carts[0].cart_id).toBe('CART01');
 await expect(loadCoordinatorRun('../x',fake)).rejects.toThrow('RUN_ID_INVALID');
 await expect(loadCoordinatorRun('missing',fake)).rejects.toThrow('RUN_HTTP_404');
});

// Local check against a real `app.cli v3 simulate-coordinator` output directory.
const real=process.env.QOIMA_COORDINATOR_RUN_DIR;
test('real coordinator run maps onto the twin layout',()=>{
 test.skip(!real||!existsSync(join(real,'manifest.json')),'QOIMA_COORDINATOR_RUN_DIR not set');
 const dir=real!,events=readdirSync(join(dir,'events')).sort().flatMap(f=>JSON.parse(readFileSync(join(dir,'events',f),'utf8')) as CoordinatorEvent[]);
 const first=readdirSync(join(dir,'snapshots')).sort((a,b)=>parseInt(a)-parseInt(b))[0],checkpoint=JSON.parse(readFileSync(join(dir,'snapshots',first),'utf8'));
 const tl=createCoordinatorTimeline({run_id:'local',horizon_tick:null,events,checkpoint},geo);
 for(let t=0;t<=tl.horizon_s;t+=0.5){const f=tl.sample(t);for(const w of f.workers)expect(Number.isFinite(w.x)&&Number.isFinite(w.z)).toBe(true);for(const b of f.belt)if(b.visible)expect(Number.isFinite(b.x)).toBe(true);}
 const end=tl.sample(tl.horizon_s).summary;expect(end.orders_arrived).toBeGreaterThan(0);expect(end.shipped).toBe(end.orders_arrived);
});
