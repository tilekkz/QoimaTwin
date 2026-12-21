import type {WarehouseLayoutPlan} from '../warehouseLayoutPlan';
import type {WarehouseBundle, XYZ} from '../warehouseTypes';
import {normalizeShiftTime, type TwinShiftGenerator} from './twinShift';
import {SHIFT_DURATION_S, SHIFT_PROBLEMS} from './twinShiftProblems';
import {createShiftAisles, sampleShiftPath, shiftPath, type ShiftPath, type ShiftPose} from './twinShiftRoutes';

export const ROBOT_ASSUMPTIONS = {
  basis: "demo_assumption",
  time_compression: 1,
  amr: {
    role: "collaborative_picking_cart",
    basis: "demo_assumption",
    speed_m_s: 1.2,
    docking_max_speed_m_s: 0.3,
    payload_kg: 60,
    runtime_h: 12.0,
    charge_min: 52,
    safety_radius_m: 1.35,
    lateral_safety_m: 0.21,
    slow_radius_m: 2.5,
    resume_delay_s: 2.0,
    human_behavior: "slow_in_warning_field_then_protective_stop",
    size_m: {
      l: 0.8,
      w: 0.58,
      h: 1.45
    },
    sources: [
      "https://mobile-industrial-robots.com/products/robots/mir250/specifications",
      "https://download.astor.com.pl/dokumentacja/Mobile%20Industrial%20Robots/Roboty%20MIR/MiR250/Podr%C4%99czniki/mir250-technical-guide-10-en.pdf",
      "https://www.abelwomack.com/automation/autonomous-mobile-robots-amr/",
      "https://www.sick.com/media/docs/7/37/137/operating_instructions_nanoscan3_i_o_en_im0087137.pdf",
      "https://www.pilz.com/en-INT/company/news/articles/238928"
    ],
    radius_m: 0.52,
    height_m: 0.85,
    warning_speed_factor: 0.55
  },
  agv: {
    role: "autonomous_pallet_stacker",
    basis: "demo_assumption",
    speed_m_s: 1.4,
    docking_max_speed_m_s: 0.3,
    payload_kg: 1200,
    runtime_h: 6.5,
    runtime_note: "proxy_from_heavy_li_ion_amr_and_agv_profiles_exact_forklift_hours_unconfirmed",
    charge_min: 60,
    safety_radius_m: 2.0,
    slow_radius_m: 4.0,
    safety_distance_note: "configured_within_scanner_range_dynamic_per_iso_3691_4",
    human_behavior: "slow_in_warning_field_then_protective_stop",
    size_m: {
      l: 2.5,
      w: 1.0,
      h: 2.25
    },
    sources: [
      "https://www.rockwellautomation.com/content/dam/rockwell-automation/documents/pdf/events/automate/otto-lifter-data-sheet.pdf",
      "https://www.jungheinrich.co.uk/automation/mobile-robots/high-stack-applications/erc-213a-217a-108386",
      "https://www.jungheinrich.co.uk/automation/mobile-robots/eks-215a-990468",
      "https://mobile-industrial-robots.com/products/robots/mir1350/specifications",
      "https://www.sick.com/media/productoverview/7/57/657/productoverview_microScan3_g295657_en.pdf"
    ],
    radius_m: 1.38,
    height_m: 1.55,
    warning_speed_factor: 0.55,
    resume_delay_s: 2
  },
  arm: {
    role: "packing_line_box_sorting_and_palletizing",
    basis: "demo_assumption",
    speed_m_s: 1.0,
    reduced_speed_m_s: 0.25,
    payload_kg: 12.5,
    power_source: "ac_mains",
    runtime_h: null,
    charge_min: null,
    reach_m: 1.3,
    safety_radius_m: null,
    slow_radius_m: null,
    safety_distance_note: "calculated_dynamically_as_Sp_per_iso_ts_15066_not_a_fixed_standard_constant",
    human_behavior: "ssm_slow_to_0_25_m_s_then_stop_or_pfl_contact_limit",
    size_m: {
      base_diameter: 0.2,
      reach: 1.3
    },
    sources: [
      "https://www.universal-robots.com/media/1807466/ur10e_e-series_datasheets_web.pdf",
      "https://www.universal-robots.com/manuals/EN/HTML/SW10_7/Content/prod-usr-man/complianceUR20/H_g5_sections/appendix_g5/tech_spec_UR20.htm",
      "https://crx.fanuc.eu/wp-content/uploads/2022/07/MDS-04893-EN-1.pdf",
      "https://www.automate.org/robotics/news/updated-iso-10218-major-advancements-in-industrial-robot-safety-standards-now-available"
    ],
    radius_m: 0.53,
    height_m: 1.8
  },
  drone: {
    role: "indoor_rack_inventory_scanning",
    basis: "demo_assumption",
    speed_m_s: 1.0,
    payload_kg: 0,
    runtime_h: 20 / 60,
    charge_min: 60,
    charge_note: "commercial_battery_hub_range_automated_dock_time_unconfirmed",
    safety_radius_m: null,
    slow_radius_m: null,
    safety_distance_note: "no_unified_meter_standard_confirmed",
    min_aisle_width_m: 1.27,
    human_behavior: "segregated_empty_aisle_or_ascend_and_reroute",
    size_m: {
      wingspan: 0.76,
      height: null
    },
    sources: [
      "https://www.corvus-robotics.com/corvus-one",
      "https://bavovna.ai/uav/corvus-one/",
      "https://www.verity.net/solution",
      "https://www.modalai.com/pages/gather-ai",
      "https://www.eyesee-drone.com/"
    ],
    radius_m: 0.7,
    height_m: 0.45,
    flight_min: 20
  },
  charging: {
    role: "automated_opportunity_charging_strategy",
    basis: "demo_assumption",
    chemistry: "li_ion",
    mandatory_trigger_soc_pct: 20,
    opportunity_trigger_soc_pct: 60,
    target_soc_pct: 85,
    opportunity_charge_min: 15,
    full_charge_10_90_min: 52,
    station_power_kw: 1.9,
    size_m: {
      l: 0.62,
      w: 0.49,
      h: 0.29
    },
    sources: [
      "https://mobile-industrial-robots.com/products/applications/mir-charge-48v",
      "https://www.phoenix-mecano.ch/files/181D7B75BCE/mir-charge-48v-datasheet-en.pdf",
      "https://www.fluxpower.com/blog/opportunity-charging-for-warehouse-robotics-how-to-keep-agvs-and-amrs-running-24/7",
      "https://www.wiferion.com/en/opportunity-charging-industry-standard-power-supply-agvs-amr/"
    ]
  }
} as const;

export type RobotKind = 'amr' | 'agv' | 'arm' | 'drone';
type GroundKind = 'amr' | 'agv';
type RobotPhase = 'waiting' | 'working' | 'with-picker' | 'yield' | 'to-charge' | 'charging';
type RobotTask = {id: string; release_s: number; action: string; picker?: string; orders?: readonly string[]};
export type RobotPose = {
  id: string; kind: RobotKind; position: XYZ; yaw: number; phase: RobotPhase; battery: number|null;
  task: RobotTask | null; moving: boolean; loaded: boolean; activity: number;
  reserved: XYZ[];
};
type Tick = {x:number; z:number; distance:number; phase:RobotPhase};
type Run = {
  start: number; finish: number; path: ShiftPath; ticks: Tick[]; task: RobotTask;
  battery: number; handoffs: {picker:string;at:number}[]; loadedFrom: number; loadedTo: number; charging: boolean;
};
type Actor = TwinShiftGenerator['actors'][number];
type Dock = {position:XYZ; exit:XYZ};
type GroundRobot = {
  id: string; kind: GroundKind; dock: Dock; soc: number; ready: number; slot:number;
  runs: Run[]; x: Float32Array; z: Float32Array;
};
export type AssignmentOutcome='chosen'|'later-finish'|'path-conflict'|'needs-charge'|'not-tried';
/** One greedy assignment as it was decided: candidates in ETA order with why each lost. */
export type AssignmentDecision={task_id:string;release_s:number;at_s:number;finish_s:number;robot_id:string;kind:GroundKind;action:string;charging:boolean;
  candidates:{robot_id:string;eta_s:number;outcome:AssignmentOutcome}[]};
type Itinerary = {path:ShiftPath;stops:{at:number;picker?:string}[];drop:number};

const STEP=.5, PRE=260/STEP, LAST=PRE+(SHIFT_DURATION_S+600)/STEP;
const timeAt=(tick:number)=>(tick-PRE)*STEP;
const toTick=(t:number)=>Math.ceil(t/STEP)+PRE;
const charge=ROBOT_ASSUMPTIONS.charging;
const mandatory=charge.mandatory_trigger_soc_pct/100, opportunity=charge.opportunity_trigger_soc_pct/100;
const target=charge.target_soc_pct/100, chargeTicks=charge.opportunity_charge_min*60/STEP;
const scratch = (): ShiftPose => ({x:0,y:0,z:0,yaw:0,moving:false,working:false,waiting:false,loaded:false,phase:'',step:0});
const distance = (a: XYZ, b: XYZ) => Math.hypot(a[0]-b[0],a[2]-b[2]);
const finish = (path: ShiftPath) => path.points.at(-1)!;
const cap = (n: number) => Math.max(0,Math.min(1,n));
const runtime=(kind:GroundKind)=>ROBOT_ASSUMPTIONS[kind].runtime_h*3600;
const initialCharge=(kind:GroundKind,index:number)=> {
  const low=kind==='amr'?[.22,.27,.33]:[.29];
  return low[index]??(.68+index%5*.055);
};

const responses = {
  'belt-jam': [12, 'Новые коробки направлены на пост PK02'],
  'pick-overload': [9, 'Задания отбора удержаны до освобождения проезда'],
  'forklift-block': [14, 'Автопогрузчик выдержал паузу перед проездом'],
} as const;
type Incident = keyof typeof responses;
export const ROBOT_EVENTS = SHIFT_PROBLEMS.filter(p=>Object.hasOwn(responses,p.id)).map(p=>{
  const kind=p.id as Incident,[duration,action]=responses[kind];
  return {at_s:p.start,zone_id:p.zone,kind,resolved_at_s:p.start+duration,action};
});
export const ROBOT_KIND_LABEL: Record<RobotKind,string> = {
  amr:'Тележка AMR',agv:'Автопогрузчик',arm:'Манипулятор',drone:'Дрон инвентаризации',
};
export const ROBOT_PHASE_LABEL: Record<RobotPhase,string> = {
  waiting:'Ожидает задания или маршрута',working:'В работе','with-picker':'Работает с комплектовщиком',yield:'Уступает дорогу',
  'to-charge':'Едет на зарядку',charging:'Заряжается',
};

/** Generate absolute-time reservations once. Sampling only reads the result, so pause,
 * reverse seek and repeated visits to a frame never accumulate motion or battery drain. */
/** Generator form of the schedule: same deterministic result, but it yields between
 * work units so a page can compute it in idle slices. */
export function* buildTwinRobots(bundle: WarehouseBundle, plan: WarehouseLayoutPlan|null, shift: TwinShiftGenerator) {
  const modules = plan?.modules ?? bundle.layout.modules;
  const conveyor = bundle.layout.data.conveyor as {packing_stations:{pack_id:string;table_origin:XYZ}[]};
  const packing = conveyor.packing_stations;
  const pickers=shift.actors.filter(a=>a.cart);
  const drivers=shift.actors.filter(a=>a.vehicle!==null);
  const amrLane=createShiftAisles(bundle,plan,ROBOT_ASSUMPTIONS.amr.radius_m);
  yield;
  const agvLane=createShiftAisles(bundle,plan,1.7);
  yield;
  const crewLane=createShiftAisles(bundle,plan,.24);
  // Yields split the build into idle-sized units; they never change the result.
  yield;
  const armStations=packing.slice(0,2);
  const arms=armStations.map((station,index)=>({
    id:'ARM-0'+(index+1), position:[station.table_origin[0]+1.45,0,station.table_origin[2]-.85] as XYZ,
  }));
  const overflow=ROBOT_EVENTS.find(event=>event.kind==='pick-overload')!;
  const blockage=ROBOT_EVENTS.find(event=>event.kind==='forklift-block')!;
  const lanes=[...pickers,...drivers].flatMap(actor=>actor.paths.B.points.slice(1).map((b,i)=>{
    const a=actor.paths.B.points[i];return {a,b,r:actor.cart?1.04:1.1};
  }));
  function workerClear(x:number,z:number){
    return crewLane.clear(x,z)&&lanes.every(({a,b,r})=>{
      const dx=b[0]-a[0],dz=b[2]-a[2];
      const t=cap(((x-a[0])*dx+(z-a[2])*dz)/(dx*dx+dz*dz||1));
      return (x-a[0]-dx*t)**2+(z-a[2]-dz*t)**2>r*r;
    });
  }

  const workingStations=new Map(pickers.map(actor=>{
    const route=actor.paths.B,end=finish(route),before=route.points.at(-2)!;
    const dx=before[0]-end[0],dz=before[2]-end[2],length=Math.hypot(dx,dz)||1;
    const nx=dz/length,nz=-dx/length,ux=dx/length,uz=dz/length;
    const spots=Array.from({length:13},(_,ring)=>1.08+ring*.28).flatMap(radius=>
      Array.from({length:24},(_,i)=>{
        const a=Math.PI*i/12;
        const side=Math.cos(a)*radius,along=Math.sin(a)*radius;
        return [end[0]+nx*side+ux*along,end[2]+nz*side+uz*along];
      }));
    const [x,z]=spots.find(([x,z])=>workerClear(x,z)&&workerClear(x+ux*.24,z+uz*.24))
      ??spots.slice().reverse().find(([x,z])=>crewLane.clear(x,z))??spots[0];
    return [actor.id,{end,x,z,dx:ux,dz:uz,handoffs:[] as number[]}];
  }));
  yield;
  const stagingCrew=new Map<string,XYZ>();
  for(const actor of shift.actors.filter(a=>a.role==='receiver'||a.role==='shipper')){
    const p=actor.paths.B.points[0];
    let location:XYZ|undefined;
    for(let ring=0;ring<=8&&!location;ring++)for(let a=0;a<16;a++){
      const x=p[0]+Math.sin(a*Math.PI/8)*ring*.55,z=p[2]+Math.cos(a*Math.PI/8)*ring*.55;
      if(workerClear(x,z)){location=[x,0,z];break;}
    }
    if(location)stagingCrew.set(actor.id,location);
  }
  function workerAt<T extends ShiftPose & {id:string}>(worker:T,t:number):T {
    const station=workingStations.get(worker.id);
    if(!station){
      const stage=stagingCrew.get(worker.id);
      if(stage)return {...worker,x:stage[0],z:stage[2],moving:false,working:true,phase:'staging-handoff'};
      // A packer crosses the transfer approach briefly between box batches.
      const passage=(t+126)%147;
      if(worker.id==='K01'&&passage>=0&&passage<8){
        const step=Math.sin(passage/8*Math.PI);
        return {...worker,z:worker.z+1.72*step,moving:true,working:false,phase:'packing-crossing'};
      }
      return worker;
    }
    const {end,x,z,dx,dz,handoffs}=station;
    const handoff=handoffs.some(at=>t>=at-8&&t<at);
    const step = .12*(1+Math.sin(t*.85+end[0]));
    return {...worker,x:x+dx*step,z:z+dz*step,
      yaw:Math.atan2(end[0]-x,end[2]-z),cart:false,loaded:handoff,working:handoff,moving:!handoff,
      waiting:false,phase:handoff?'robot-handoff':'local-pick'};
  }

  // Parking is kept outside the travel lanes. The six AGVs use the existing heavy
  // openings; AMRs use smaller bays near both packing and picking areas.
  const heavyDocks:Dock[]=[
    {position:[2.72,0,21.72],exit:[5.72,0,21.72]},
    {position:[2.72,0,50.72],exit:[5.72,0,50.72]},
    {position:[75.72,0,69.72],exit:[75.72,0,65.72]},
    {position:[43.72,0,1.72],exit:[43.72,0,5.72]},
    {position:[141.72,0,55.72],exit:[137.72,0,55.72]},
    {position:[141.72,0,21.72],exit:[137.72,0,21.72]},
    {position:[6.72,0,1.72],exit:[6.72,0,6.72]},
    {position:[141.72,0,48.72],exit:[137.72,0,48.72]},
  ];
  const lightDocks:Dock[]=[];
  function bay(x:number,z:number,ex:number,ez:number) {
    const position:XYZ=[x,0,z],exit:XYZ=[ex,0,ez];
    const clear=Array.from({length:9},(_,i)=>amrLane.clear(x+(ex-x)*i/8,z+(ez-z)*i/8)).every(Boolean);
    if(clear&&heavyDocks.every(d=>distance(d.position,position)>2.9)
      &&lightDocks.every(d=>distance(d.position,position)>1.8))lightDocks.push({position,exit});
  }
  for(let x=30;x<=57;x+=2.15)bay(x,1.3,x,7.7);
  for(let z=4.5;z<=66;z+=2.65)if(Math.abs(z-18)>3.3&&Math.abs(z-54)>3.3){
    bay(142.65,z,137.5,z);
    bay(1.35,z,5.5,z);
  }
  for(let x=10;x<=133;x+=3.05)if(Math.abs(x-72)>5)bay(x,70.65,x,66.6);
  const amount=22;
  // Spread the fleet evenly over the admitted bays, giving dispatch a choice of
  // short repositioning routes without parking an AMR on a loading endpoint.
  const amrDocks=Array.from({length:Math.min(amount,lightDocks.length)},(_,i)=>lightDocks[Math.floor(i*lightDocks.length/amount)]);
  const ground:GroundRobot[]=[];
  for(const [kind,docks] of [['agv',heavyDocks],['amr',amrDocks]] as const)for(const [i,dock] of docks.entries()){
    const soc=initialCharge(kind,i),x=new Float32Array(LAST+1),z=new Float32Array(LAST+1);
    x.fill(dock.position[0]);z.fill(dock.position[2]);
    ground.push({id:kind.toUpperCase()+'-'+String(i+1).padStart(2,'0'),kind,dock,soc,ready:0,slot:ground.length,runs:[],x,z});
  }
  const obstacles=[...workingStations.values()].map(({x,z})=>({x,z,r:.30}))
    .concat([...stagingCrew.values()].map(([x,,z])=>({x,z,r:.28})));
  const rectangles=obstacles.map(({x,z,r})=>({min:[x-r,z-r] as [number,number],max:[x+r,z+r] as [number,number]}));
  yield;
  const connectorAMR=createShiftAisles(bundle,plan,ROBOT_ASSUMPTIONS.amr.radius_m,rectangles);
  yield;
  const connectorAGV=createShiftAisles(bundle,plan,1.5,rectangles);

  const bin=5,columns=32;
  const cell = (x:number,z:number) => Math.floor(x/bin)+columns*Math.floor(z/bin);
  const cells=columns*17;
  const traffic=new Uint32Array((LAST+1)*cells);
  const homeMask=new Uint32Array(cells);
  for(const robot of ground)homeMask[cell(robot.dock.position[0],robot.dock.position[2])]|=1<<robot.slot;
  for(let tick=0;tick<=LAST;tick++)traffic.set(homeMask,tick*cells);
  type Person={id:string;x:number;z:number};
  const people:Map<number,Person[]>[]=[];
  for(let i=0;i<=LAST;i++){
    const t=timeAt(i),grid=new Map<number,Person[]>();
    for(const raw of shift.sample('B',t).workers) {
      if(raw.vehicle!==null)continue;
      const p=workerAt(raw,t),key=cell(p.x,p.z),row=grid.get(key);
      const point={id:p.id,x:p.x,z:p.z};
      if(row)row.push(point);else grid.set(key,[point]);
    }
    people.push(grid);
    yield;
  }

  // A circular scanner determines when the person enters the field. The lateral
  // projection distinguishes a person in the swept lane from someone beside it.
  function humanAhead(i:number,x:number,z:number,path:ShiftPath,d:number,limit:number,radius:number,lateral:number,own?:string) {
    const key=cell(x,z),grid=people[i];
    const end=Math.min(d+radius,limit);
    let nearest=Infinity;
    for(let a=-1;a<=1;a++)for(let b=-1;b<=1;b++){
      const row=grid.get(key+a+b*columns);
      if(!row)continue;
      for(const p of row){
        if(p.id===own)continue;
        const px=p.x-x,pz=p.z-z,range=px*px+pz*pz;
        if(range>=radius*radius||range>=nearest)continue;
        let sx=x,sz=z,at=d;
        for(let j=1;j<path.points.length&&at<end;j++){
          const length=path.cumulative[j];
          if(length<=at)continue;
          const scale=Math.min(1,(end-at)/(length-at));
          const dx=(path.points[j][0]-sx)*scale,dz=(path.points[j][2]-sz)*scale;
          const progress=cap(((p.x-sx)*dx+(p.z-sz)*dz)/(dx*dx+dz*dz||1));
          if((p.x-sx-dx*progress)**2+(p.z-sz-dz*progress)**2<lateral*lateral){
            nearest=range;break;
          }
          sx+=dx;sz+=dz;at=length;
        }
      }
    }
    return Math.sqrt(nearest);
  }

  const routes=new Map<string,Itinerary>();
  function amrLaneOffset(points:XYZ[],fixed:ReadonlySet<number>):XYZ[]{
    const out=points.slice();
    const clear=(a:XYZ,b:XYZ)=>{
      const n=Math.ceil(distance(a,b)/.31);
      for(let i=0;i<=n;i++)if(!connectorAMR.clear(a[0]+(b[0]-a[0])*i/(n||1),a[2]+(b[2]-a[2])*i/(n||1)))return false;
      return true;
    };
    for(let i=1;i<points.length-1;i++){
      if(fixed.has(i))continue;
      const a=points[i-1],p=points[i],b=points[i+1];
      const first=distance(a,p),second=distance(p,b);
      if(first<.04||second<.04)continue;
      const dx=(p[2]-a[2])/first+(b[2]-p[2])/second;
      const dz=(a[0]-p[0])/first+(p[0]-b[0])/second;
      const q:XYZ=[p[0]+dx*.38,0,p[2]+dz*.38];
      if(clear(out[i-1],q)&&clear(q,b))out[i]=q;
    }
    return out;
  }
  function itinerary(robot:GroundRobot,actors:Actor[]) {
    const key=robot.id+':'+actors.map(a=>a.id).join(','),known=routes.get(key);
    if(known)return known;
    const route=actors[0].paths.B, lane=robot.kind==='amr'?connectorAMR:connectorAGV;
    const choose=(a:XYZ,b:XYZ)=>{
      try{return lane.route(a,b);}
      catch(error){
        if(!(error instanceof Error)||error.message!=='SHIFT_AISLE_ROUTE_DISCONNECTED')throw error;
        return (robot.kind==='amr'?amrLane:agvLane).route(a,b);
      }
    };
    const begin=robot.kind==='amr'?finish(route):route.points[0];
    const inbound=choose(robot.dock.exit,begin);
    const points=[robot.dock.position,...inbound.points,begin];
    const stops:{index:number;picker?:string}[]=[];
    if(robot.kind==='amr'){
      stops.push({index:points.length-1,picker:actors[0].id});
      for(let i=1;i<actors.length;i++){
        const target=finish(actors[i].paths.B),join=choose(points.at(-1)!,target);
        points.push(...join.points,target);
        stops.push({index:points.length-1,picker:actors[i].id});
      }
      points.push(...actors.at(-1)!.paths.B.points.slice(0,-1).reverse());
    }else{
      points.push(...route.points.slice(1));
      stops.push({index:points.length-1});
      points.push(...route.points.slice(0,-1).reverse());
    }
    const drop=points.length-1,outbound=choose(points.at(-1)!,robot.dock.exit);
    points.push(...outbound.points,robot.dock.position);
    const shifted=robot.kind==='amr'?amrLaneOffset(points,new Set([drop,...stops.map(stop=>stop.index)])):points;
    const path=shiftPath(shifted,robot.kind==='amr'?'B_reserved_pick':'B_reserved_forklift');
    const result={path,stops:stops.map(stop=>({at:path.cumulative[stop.index],picker:stop.picker})),drop:path.cumulative[drop]};
    routes.set(key,result);return result;
  }

  function collision(robot:GroundRobot,i:number,x:number,z:number,nx:number,nz:number) {
    const r=ROBOT_ASSUMPTIONS[robot.kind].radius_m;
    const key=cell(x,z)+i*cells;
    let neighbours=0;
    for(let row=-columns;row<=columns;row+=columns)neighbours|=traffic[key+row-1]|traffic[key+row]|traffic[key+row+1];
    neighbours&=~(1<<robot.slot);
    while(neighbours){
      const bit=neighbours&-neighbours,other=ground[31-Math.clz32(bit)];
      neighbours^=bit;
      const ox=other.x[i],oz=other.z[i],px=x-ox,pz=z-oz,margin=r+ROBOT_ASSUMPTIONS[other.kind].radius_m+.20;
      if(Math.abs(px)>margin+1.4||Math.abs(pz)>margin+1.4)continue;
      const dx=nx-other.x[i+1]-px,dz=nz-other.z[i+1]-pz;
      const fraction=cap(-(px*dx+pz*dz)/(dx*dx+dz*dz||1));
      if((px+fraction*dx)**2+(pz+fraction*dz)**2<margin*margin)return true;
    }
    return arms.some(arm=>(arm.position[0]-nx)**2+(arm.position[2]-nz)**2<(r+ROBOT_ASSUMPTIONS.arm.radius_m+.18)**2);
  }

  function* trip(robot:GroundRobot,it:Itinerary,start:number,task:RobotTask,readyForPickup:ReadonlyMap<string,number>):Generator<undefined,Run|null> {
    const {kind}=robot,spec=ROBOT_ASSUMPTIONS[kind],{path,stops,drop}=it;
    const p=scratch(),nextPose=scratch(),ticks:Tick[]=[];
    let d=0,hold=0,resume=0,stalled=0,stopIndex=0,loadedFrom=Infinity,loadedTo=Infinity,waitUntil=0,rewinds=0;
    const handoffs:Run['handoffs']=[];
    const failure=(_reason:string,_i:number)=>null;
    const checkpoints:{tick:number;d:number;x:number;z:number;stopIndex:number;handoffs:number;loadedFrom:number;loadedTo:number}[]=[];
    const position=(distance:number,pose:ShiftPose)=>{
      const cumulative=path.cumulative,points=path.points;
      let a=0,b=cumulative.length-1;
      while(b-a>1){const m=(a+b)>>1;if(cumulative[m]<=distance)a=m;else b=m;}
      const fraction=cap((distance-cumulative[a])/(cumulative[b]-cumulative[a]||1));
      pose.x=points[a][0]+(points[b][0]-points[a][0])*fraction;
      pose.z=points[a][2]+(points[b][2]-points[a][2])*fraction;
    };
    for(let i=start;i<LAST;i++){
      if((i-start&127)===127)yield;
      position(d,p);
      if(d>=path.length){
        ticks.push({x:p.x,z:p.z,distance:d,phase:'waiting'});
        return {start,finish:i,path,ticks,task,battery:robot.soc,handoffs,loadedFrom,loadedTo,charging:false};
      }
      if(!hold&&i>=waitUntil&&(checkpoints.length===0||d-checkpoints.at(-1)!.d>3))
        checkpoints.push({tick:i,d,x:p.x,z:p.z,stopIndex,handoffs:handoffs.length,loadedFrom,loadedTo});
      let next=d,phase:RobotPhase='working';
      const nextStop=stops[stopIndex],previousStop=stops[stopIndex-1];
      if(i<waitUntil){phase='waiting';}
      else if(hold>0){
        if(kind==='amr')phase='with-picker';
        hold--;
      }else{
        const dockSpeed=d<2.1||path.length-d<2.1?spec.docking_max_speed_m_s:spec.speed_m_s;
        const own=(nextStop&&Math.abs(nextStop.at-d)<2.7?nextStop:previousStop&&d-previousStop.at<2.7?previousStop:undefined)?.picker;
        const human=humanAhead(i,p.x,p.z,path,d,nextStop?.at??path.length,spec.slow_radius_m+.35,spec.size_m.w/2+.28,own);
        const incident=robot.id==='AGV-01'&&timeAt(i)>=blockage.at_s&&timeAt(i)<blockage.resolved_at_s;
        const stop=human<=spec.safety_radius_m+.33;
        if(stop)resume=i+Math.ceil(spec.resume_delay_s/STEP);
        if(incident){phase='waiting';}
        else if(stop||i<resume){phase='yield';}
        else if(human<=spec.slow_radius_m+.35){phase='yield';next=d+dockSpeed*spec.warning_speed_factor*STEP;}
        else next=d+dockSpeed*STEP;
        if(nextStop&&next>=nextStop.at){
          if(nextStop.picker&&timeAt(i+1)<(readyForPickup.get(nextStop.picker)??-Infinity)){next=d;phase='waiting';}
          else next=nextStop.at;
        }
        else if(loadedTo===Infinity&&next>=drop)next=drop;
      }
      next=Math.min(path.length,next);
      position(next,nextPose);
      if(collision(robot,i,p.x,p.z,nextPose.x,nextPose.z)){
        if(next===d||collision(robot,i,p.x,p.z,p.x,p.z)){
          if(++rewinds>5)return failure('rewind',i);
          const until=Math.min(i+12+rewinds*6,LAST-2);
          let index=checkpoints.length-1;
          const safe=(cp:typeof checkpoints[number])=>{
            if(cp.tick+6>=i||cp.tick<i-90)return false;
            for(let at=cp.tick;at<until;at++)if(collision(robot,at,cp.x,cp.z,cp.x,cp.z))return false;
            return true;
          };
          while(index>=0&&!safe(checkpoints[index]))index--;
          if(index<0)return failure('collision',i);
          const cp=checkpoints[index];
          checkpoints.length=index;
          ticks.length=cp.tick-start;
          handoffs.length=cp.handoffs;
          d=cp.d;stopIndex=cp.stopIndex;loadedFrom=cp.loadedFrom;loadedTo=cp.loadedTo;
          hold=0;resume=0;stalled=0;waitUntil=until;i=cp.tick-1;
          continue;
        }
        next=d;phase='waiting';
      }
      if(nextStop&&next>=nextStop.at){
        hold=kind==='amr'?16:12;
        const at=timeAt(i+1+hold);
        if(nextStop.picker)handoffs.push({picker:nextStop.picker,at});
        loadedFrom=Math.min(loadedFrom,at);stopIndex++;
      }else if(next>d&&loadedTo===Infinity&&next>=drop)loadedTo=timeAt(i+1);
      if(next===d&&i>=waitUntil&&(phase==='yield'||phase==='waiting')){if(++stalled>68)return failure(phase,i);}else stalled=0;
      ticks.push({x:p.x,z:p.z,distance:d,phase});
      d=next;
    }
    return null;
  }

  const orders=[...drivers,...pickers].flatMap(actor=>actor.jobs.B.filter(job=>job.release<SHIFT_DURATION_S)
    .map(job=>({actor,job}))).sort((a,b)=>a.job.release-b.job.release);
  // Dispatch a small group of released orders to the same packing post in a single
  // tote run. Original IDs and release times stay in the demand ledger.
  const batched=new Set<typeof orders[number]>();
  const batches=orders.map(order=>{
    if(batched.has(order))return [];
    batched.add(order);
    const {actor,job}=order;
    if(!actor.cart)return [order];
    const compatible=orders.filter(candidate=>candidate.actor.cart&&!batched.has(candidate)
      &&candidate.job.release>=job.release&&candidate.job.release<=job.release+112
      &&distance(actor.paths.B.points[0],candidate.actor.paths.B.points[0])<.1
      &&distance(finish(actor.paths.B),finish(candidate.actor.paths.B))<=11);
    const batch=[order,...compatible.slice(0,2)];
    for(const entry of batch)batched.add(entry);
    return batch;
  }).filter(batch=>batch.length).sort((a,b)=>a.at(-1)!.job.release-b.at(-1)!.job.release);
  const delivered:Run[]=[];
  // Dispatcher log: what the greedy assignment actually compared for every task. Recording
  // only; it never feeds back into the choice, so the schedule is identical with or without it.
  const decisions:AssignmentDecision[]=[];
  for(const batch of batches){
    yield;
    const {actor,job}=batch[0],release=batch.at(-1)!.job.release;
    const actors=[...new Set(batch.map(order=>order.actor))].sort((a,b)=>b.paths.B.length-a.paths.B.length);
    const pickupRelease=new Map(batch.map(({actor,job})=>[actor.id,job.release]));
    const kind=actor.cart?'amr':'agv';
    const estimate=(r:GroundRobot)=>Math.max(r.ready,toTick(release))
      +(distance(r.dock.position,actor.paths.B.points[0])+distance(r.dock.position,finish(actor.paths.B)))/ROBOT_ASSUMPTIONS[kind].speed_m_s/STEP;
    const candidates=ground.filter(r=>r.kind===kind).sort((a,b)=>estimate(a)-estimate(b));
    const tried=kind==='amr'?10:8,outcomes=new Map<string,AssignmentOutcome>();
    const task={id:actor.id+'-'+job.index,orders:batch.map(({actor,job})=>actor.id+'-'+job.index),release_s:release,
      action:kind==='amr'?'Отбор с '+actors.map(a=>a.id).join(', ')+' → упаковка':'Перевозка паллеты'};
    let chosen:Run|undefined,best:GroundRobot|undefined;
    for(const robot of candidates.slice(0,tried)){
      const itineraryForRobot=itinerary(robot,actors);
      yield;
      const inbound=itineraryForRobot.stops[0].at/ROBOT_ASSUMPTIONS[kind].speed_m_s;
      const first=Math.max(0,robot.ready,toTick(Math.max(job.release,release-inbound)));
      const minTicks=itineraryForRobot.path.length/ROBOT_ASSUMPTIONS[kind].speed_m_s/STEP;
      if(first+minTicks>(chosen?.finish??LAST-1)){outcomes.set(robot.id,'later-finish');continue;}
      outcomes.set(robot.id,'path-conflict');
      const gap=first-robot.ready;
      const wantsCharge=robot.soc<mandatory || robot.soc<opportunity&&gap>=chargeTicks
        || robot.soc-(minTicks*STEP+50)/runtime(kind)<mandatory;
      const earliest=robot.ready+(wantsCharge?chargeTicks:0);
      for(let start=Math.max(first,earliest);start<Math.min(first+205/STEP,(chosen?.finish??LAST)-minTicks);start+=10){
        if(kind==='amr'&&actor.zone===overflow.zone_id&&timeAt(start)>=overflow.at_s&&timeAt(start)<overflow.resolved_at_s)continue;
        const run=yield* trip(robot,itineraryForRobot,start,{...task,release_s:job.release},pickupRelease);
        yield;
        if(!run)continue;
        if(wantsCharge){run.battery=target;run.charging=true;}
        outcomes.set(robot.id,wantsCharge?'needs-charge':'later-finish');
        if(!chosen||run.finish<chosen.finish){chosen=run;best=robot;}
        break;
      }
    }
    if(!chosen||!best)continue;
    decisions.push({task_id:task.id,release_s:release,at_s:timeAt(chosen.start),finish_s:timeAt(chosen.finish),robot_id:best.id,kind,action:task.action,
      charging:chosen.charging,candidates:candidates.map((r,i)=>({robot_id:r.id,eta_s:Math.round(timeAt(estimate(r))*10)/10,
        outcome:r===best?'chosen':i<tried?outcomes.get(r.id)??'path-conflict':'not-tried'}))});
    best.runs.push(chosen);
    best.soc=cap(chosen.battery-(chosen.finish-chosen.start)*STEP/runtime(kind));
    best.ready=chosen.finish+2;
    const accepted=best,run=chosen,bit=1<<accepted.slot;
    const bay=cell(accepted.dock.position[0],accepted.dock.position[2]);
    run.ticks.forEach((p,i)=>{
      const tick=run.start+i,offset=tick*cells;
      traffic[offset+bay]&=~bit;
      traffic[offset+cell(p.x,p.z)]|=bit;
      accepted.x[tick]=p.x;accepted.z[tick]=p.z;
    });
    for(const handoff of chosen.handoffs)workingStations.get(handoff.picker)?.handoffs.push(handoff.at);
    delivered.push(chosen);
  }

  const long = bundle.layout.modules.filter(m=>m.family==='LONG').map(m=>modules.find(n=>n.module_id===m.module_id)!);
  const ceiling = Math.max(...modules.map(m=>m.outer_bounds_world.max[1]))+.85;
  const droneHome:XYZ=[78,0,1.7];
  const scanRows = [...new Set(long.map(m=>m.outer_bounds_world.min[2]))].sort((a,b)=>a-b);
  const scanTargets = scanRows.map(z=>long.filter(m=>m.outer_bounds_world.min[2]===z));
  const grid:XYZ[]=[droneHome];
  scanTargets.forEach((row,i)=>{
    const min=Math.min(...row.map(m=>m.outer_bounds_world.min[0])),max=Math.max(...row.map(m=>m.outer_bounds_world.max[0]));
    const z=(row[0].outer_bounds_world.min[2]+row[0].outer_bounds_world.max[2])/2;
    grid.push([i%2?max:min,0,z],[i%2?min:max,0,z]);
  });
  grid.push(droneHome);
  const scanPath=shiftPath(grid,'inventory_LONG_rows');
  const droneSpec=ROBOT_ASSUMPTIONS.drone, scanSeconds=scanPath.length/droneSpec.speed_m_s, lift=4;
  const docks=[...ground.map(r=>r.dock.position),droneHome];
  const jam=ROBOT_EVENTS.find(event=>event.kind==='belt-jam')!;
  // The main belt is shared up to the branch. Redirect the first PK03 box that
  // has not reached its take-off at the moment of the incident.
  const diverted=shift.beltJobs.find((job,index)=>index%packing.length===2&&job.release+(job.packAt-2.6)/shift.beltSpeed>=jam.at_s);
  const packingJobs=shift.beltJobs.map((job,index)=>{
    // Keep overflow on the four staffed posts. Automation takes the other
    // cartons in alternating order, using the same belt nodes and releases.
    const requested=index%5===4?2+Math.floor(index/5)%4:index%2;
    const station=job===diverted?1:requested;
    const route=shift.beltPlans[station];
    const duration=route.path.length/shift.beltSpeed+10;
    return {id:job.id,release:job.release,station,incident:job===diverted?'belt-jam':null,duration,...route,arrive:job.release+route.packAt/shift.beltSpeed};
  });

  function groundPose(robot:GroundRobot,t:number):RobotPose {
    const tick=t/STEP+PRE;
    let index=robot.runs.length-1;
    while(index>=0&&robot.runs[index].start>tick)index--;
    const run=robot.runs[index] as Run|undefined;
    const common={id:robot.id,kind:robot.kind,activity:0};
    if(run&&tick<run.finish){
      const u=tick-run.start,i=Math.floor(u),a=run.ticks[i],b=run.ticks[i+1],f=u-i;
      const p=scratch(),d=a.distance+(b.distance-a.distance)*f;
      sampleShiftPath(run.path,d,p,true);
      const battery=cap(run.battery-u*STEP/runtime(robot.kind));
      const reserved:XYZ[]=[];
      const moving=a.distance!==b.distance;
      const phase=battery<mandatory&&a.phase!=='yield'?'to-charge':a.phase;
      const handoff=phase==='with-picker'?run.handoffs.find(stop=>t>=stop.at-8&&t<stop.at):undefined;
      const task=handoff?{...run.task,picker:handoff.picker,action:'Отбор с '+handoff.picker}:run.task;
      if(moving){
        reserved.push([p.x,0,p.z]);
        for(let j=0;j<run.path.cumulative.length;j++){
          const at=run.path.cumulative[j];if(at>d&&at<d+4)reserved.push(run.path.points[j]);
        }
        const last=scratch();sampleShiftPath(run.path,d+4,last,false);reserved.push([last.x,0,last.z]);
      }
      return {...common,position:[p.x,0,p.z],yaw:p.yaw,phase,battery,task,moving,
        loaded:t>=run.loadedFrom&&t<run.loadedTo,reserved};
    }
    const next=robot.runs[index+1];
    const base=run?cap(run.battery-(run.finish-run.start)*STEP/runtime(robot.kind)):initialCharge(robot.kind,Number(robot.id.slice(4))-1);
    const chargeStart=run?.finish??0;
    const session=next?.charging||!next&&base<opportunity;
    const charging=session&&tick>=chargeStart&&tick<chargeStart+chargeTicks;
    const battery=session?base+(target-base)*cap((tick-chargeStart)/chargeTicks):base;
    return {...common,position:robot.dock.position,yaw:0,phase:charging?'charging':'waiting',battery,
      moving:false,loaded:false,task:null,reserved:[]};
  }

  function sample(raw:number) {
    const t=normalizeShiftTime(raw),robots:RobotPose[]=ground.map(r=>groundPose(r,t));
    const belt=[];
    const armJobs=new Map<number,typeof packingJobs[number]>();
    for(const job of packingJobs){
      const elapsed=t-job.release;
      if(elapsed<0)break;
      if(elapsed>=job.duration)continue;
      const atStation=t>=job.arrive&&t<job.arrive+10;
      if(atStation&&job.station<arms.length){
        if(!armJobs.has(job.station)&&t<job.arrive+9)armJobs.set(job.station,job);
        if(armJobs.get(job.station)===job&&t>=job.arrive+2&&t<job.arrive+6.5)continue;
      }
      const p=scratch(),travel=Math.min(elapsed,Math.max(job.arrive-job.release,elapsed-10));
      sampleShiftPath(job.path,travel*shift.beltSpeed,p,true);
      p.y=job.path.points[0][1];belt.push(p);
    }
    for(const [i,station] of armStations.entries()) {
      const arm=arms[i],job=armJobs.get(i);
      const elapsed=job?t-job.arrive:0;
      robots.push({id:arm.id,kind:'arm',position:arm.position,yaw:-Math.PI/2,battery:null,reserved:[],
        phase:job?'working':'waiting',task:job?{id:job.id,release_s:job.release,action:'Упаковка · '+station.pack_id}:null,
        moving:false,loaded:!!job&&elapsed>=2&&elapsed<6.5,activity:job?elapsed/9:0});
    }
    const flightBudget=droneSpec.flight_min*60;
    const initial=.94,firstPatrol=Math.floor((initial-mandatory)*flightBudget/scanSeconds)*scanSeconds+lift*2;
    const regularPatrol=Math.floor((target-mandatory)*flightBudget/scanSeconds)*scanSeconds+lift*2;
    const flightClock=t+22,regular=flightClock>=firstPatrol+chargeTicks*STEP;
    const departure=regular?firstPatrol+chargeTicks*STEP+Math.floor((flightClock-firstPatrol-chargeTicks*STEP)/(regularPatrol+chargeTicks*STEP))*(regularPatrol+chargeTicks*STEP):0;
    const elapsed=flightClock-departure,patrol=regular?regularPatrol:firstPatrol,energy=regular?target:initial;
    const flying=elapsed<patrol,level=cap(Math.min(elapsed,patrol-elapsed)/lift),p=scratch();
    const leg=flying?(Math.max(0,Math.min(patrol-lift*2,elapsed-lift))%scanSeconds):0;
    sampleShiftPath(scanPath,leg*droneSpec.speed_m_s,p,true);
    const at:XYZ=[p.x,.22+(ceiling-.22)*level,p.z];
    const scanned=level===1?long.find(m=>{const b=m.outer_bounds_world;return p.x>=b.min[0]&&p.x<=b.max[0]&&p.z>=b.min[2]&&p.z<=b.max[2];}):undefined;
    const afterFlight=cap(energy-patrol/flightBudget);
    robots.push({id:'UAV-01',kind:'drone',position:at,yaw:p.yaw,battery:flying?energy-elapsed/flightBudget:afterFlight+(target-afterFlight)*cap((elapsed-patrol)/(chargeTicks*STEP)),
      phase:flying?'working':'charging',task:flying?{id:scanned?.module_id??'LONG',release_s:departure-22,action:'Инвентаризация LONG'}:null,
      moving:flying,loaded:false,activity:scanned?scanned.outer_bounds_world.max[1]:0,reserved:[]});
    return {robots,belt};
  }

  let sampledAt=-1,frame:ReturnType<typeof sample>;
  function at(t:number) {
    if(t!==sampledAt){frame=sample(t);sampledAt=t;}
    return frame;
  }
  return {
    at,docks,workerAt,packingJobs,
    demand:orders.map(({actor,job})=>({id:actor.id+'-'+job.index,kind:actor.cart?'amr':'agv',release_s:job.release})),
    decisions,
    deliveries:delivered.flatMap(run=>run.task.orders!.map(id=>({id,at_s:run.loadedTo}))),
    snapshot(t:number) {
      const {robots}=at(t);
      const summary={working:0,yielding:0,charging:0,waiting:0};
      for(const robot of robots)summary[robot.phase==='yield'?'yielding':robot.phase==='charging'?'charging':robot.phase==='waiting'?'waiting':robot.phase==='to-charge'?'charging':'working']++;
      return {copy:'C' as const,assumptions:ROBOT_ASSUMPTIONS,robots,summary,robot_events:ROBOT_EVENTS,
        source_kind:'visual_fixture' as const,engine_operation:false as const};
    }
  };
}

export function createTwinRobots(bundle: WarehouseBundle, plan: WarehouseLayoutPlan|null, shift: TwinShiftGenerator) {
  const steps=buildTwinRobots(bundle,plan,shift);
  for(;;){const step=steps.next();if(step.done)return step.value;}
}
export type TwinRobots=ReturnType<typeof createTwinRobots>;
/** The same schedule computed in idle slices (~7 s of work on a laptop), so the
 * page keeps drawing while C is prepared in the background. */
export function createTwinRobotsAsync(bundle: WarehouseBundle, plan: WarehouseLayoutPlan|null, shift: TwinShiftGenerator, signal?: AbortSignal, urgent?:()=>boolean):Promise<TwinRobots> {
  return runInIdle(buildTwinRobots(bundle,plan,shift),signal,urgent);
}
/** Drives a generator in idle slices so long precomputation never blocks drawing.
 * A scene that fills every frame leaves no idle time, so while `urgent` (someone is waiting
 * for the result) it takes fixed 16 ms slices instead of 4 ms every 120 ms. */
export function runInIdle<T>(steps:Generator<unknown,T>, signal?: AbortSignal, urgent?:()=>boolean):Promise<T> {
  const idle=typeof requestIdleCallback==='function'
    // A forced (timed-out) callback reports no idle time; it still gets a short fixed slice so
    // the build finishes, but never long enough to drop a frame (P1-5 measured 250–860 ms stalls).
    ?(run:(budget:()=>number)=>void)=>requestIdleCallback(deadline=>{const end=performance.now()+(deadline.didTimeout?4:deadline.timeRemaining());run(()=>end-performance.now());},{timeout:120})
    :(run:(budget:()=>number)=>void)=>setTimeout(()=>{const end=performance.now()+6;run(()=>end-performance.now());},0);
  return new Promise((resolve,reject)=>{
    const slice=(budget:()=>number)=>{
      if(signal?.aborted)return reject(new DOMException('Aborted','AbortError'));
      try{
        // At least one unit per slice, then only while the time budget lasts; units must stay small.
        do{const step=steps.next();if(step.done)return resolve(step.value);}while(budget()>0);
      }catch(error){return reject(error);}
      if(urgent?.())setTimeout(()=>{const end=performance.now()+16;slice(()=>end-performance.now());},0);else idle(slice);
    };
    idle(slice);
  });
}
