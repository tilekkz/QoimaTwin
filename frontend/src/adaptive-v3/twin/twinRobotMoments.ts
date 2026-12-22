import {SHIFT_DURATION_S} from './twinShiftProblems';
import type {AssignmentDecision, AssignmentOutcome, RobotPose} from './twinRobots';

export type RobotMomentKind='share'|'yield'|'charge';
/** A moment of the computed robot schedule worth showing: what happens, who does it and when. */
export type RobotMoment={kind:RobotMomentKind;robot_id:string;at_s:number;from_s:number;until_s:number;distance_m?:number;battery?:number;task_id?:string};
export type RobotMoments=Record<RobotMomentKind,RobotMoment|null>;
type Person={x:number;z:number;moving:boolean};
type Source={at(t:number):readonly RobotPose[];people(t:number):readonly Person[];decisions:readonly AssignmentDecision[]};

const STEP_S=.5, LEAD_S=5;
export const OUTCOME_LABEL:Record<AssignmentOutcome,string>={chosen:'выбран','later-finish':'закончит позже','path-conflict':'путь занят','needs-charge':'сначала зарядка','not-tried':'дальше в очереди'};

/** Reads the finished schedule once and picks one clear example of each kind. Nothing is staged:
 *  a kind that never happens in this schedule stays null. A generator, so the page can spread the work. */
export function* findRobotMoments(source:Source,duration=SHIFT_DURATION_S):Generator<undefined,RobotMoments> {
  const last=new Map<string,RobotPose>(),open=new Map<string,{from:number;near:number;stood:number}>();
  const yields:RobotMoment[]=[],charges:RobotMoment[]=[];
  for(let t=0;t<=duration;t+=STEP_S){
    if(t%4===0)yield;
    const robots=source.at(t);let people:readonly Person[]|null=null;
    for(const r of robots){
      if(r.kind!=='amr'&&r.kind!=='agv')continue;
      const before=last.get(r.id);last.set(r.id,r);
      if(r.phase==='yield'){
        people??=source.people(t);let near=Infinity;
        for(const p of people)if(p.moving)near=Math.min(near,Math.hypot(p.x-r.position[0],p.z-r.position[2]));
        const seen=open.get(r.id);
        if(seen){seen.near=Math.min(seen.near,near);if(!r.moving)seen.stood+=STEP_S;}
        else if(before)open.set(r.id,{from:t,near,stood:r.moving?0:STEP_S});
      }else{
        const seen=open.get(r.id);open.delete(r.id);
        // A clear example: someone walks past close by, the robot really stands, then drives on.
        if(seen&&r.moving&&seen.near<4&&seen.stood>=2&&t-seen.from<=16)yields.push({kind:'yield',robot_id:r.id,at_s:seen.from,from_s:Math.max(0,seen.from-LEAD_S),until_s:t,distance_m:seen.near});
      }
      if(r.phase==='charging'&&before&&before.phase!=='charging')charges.push({kind:'charge',robot_id:r.id,at_s:t,from_s:Math.max(0,t-LEAD_S*2),until_s:t+20,battery:r.battery??0});
    }
  }
  yields.sort((a,b)=>a.distance_m!-b.distance_m!||a.at_s-b.at_s);charges.sort((a,b)=>a.battery!-b.battery!||a.at_s-b.at_s);
  // A rich choice (several different reasons to pass others over) that comes early in the shift.
  const reasons=(d:AssignmentDecision)=>new Set(d.candidates.filter(c=>c.outcome!=='chosen'&&c.outcome!=='not-tried').map(c=>c.outcome)).size;
  const early=[...source.decisions].filter(d=>d.at_s>=LEAD_S&&d.at_s<duration-30&&d.candidates.length>2).sort((a,b)=>(reasons(b)-b.at_s/900)-(reasons(a)-a.at_s/900));
  // A machine with a good charge makes the example easy to follow.
  const share=early.find(d=>(source.at(d.at_s).find(r=>r.id===d.robot_id)?.battery??0)>=.5)??early[0];
  return {yield:yields[0]??null,charge:charges[0]??null,
    share:share?{kind:'share',robot_id:share.robot_id,at_s:share.at_s,from_s:share.at_s,until_s:share.finish_s,task_id:share.task_id}:null};
}
