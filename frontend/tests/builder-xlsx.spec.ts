import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {readXlsx,writeXlsx} from '../src/adaptive-v3/builder/xlsx';
import {specToSheets,sheetsToSpec,locateSpecMessage,SheetImportError} from '../src/adaptive-v3/builder/specSheets';

// Builder Excel exchange: export → .xlsx → import gives the same spec; a workbook written by
// another tool (openpyxl: shared strings, typed cells) imports to the expected spec.
const fixture=(p:string)=>new URL('./fixtures/builder/'+p,import.meta.url);
const template=JSON.parse(readFileSync(fixture('qoima-144x72.spec.json'),'utf8'));
// Empty cells mean "backend default", so null, "" and [] fields are not written; angles pass through degrees.
const normal=(v:unknown):unknown=>Array.isArray(v)?v.map(normal):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).filter(([,x])=>x!==null&&x!==''&&!(Array.isArray(x)&&!x.length)).map(([k,x])=>[k,normal(x)])):typeof v==='number'?+v.toPrecision(12):v;

test('builder spec survives export to .xlsx and import back',async()=>{
 const bytes=writeXlsx(specToSheets(template));
 const sheets=await readXlsx(bytes);
 expect(sheets.map(s=>s.name)).toContain('README');
 const {spec}=sheetsToSpec(sheets,template.spec_id,template.name);
 expect(normal(spec)).toEqual(normal(template));
 expect((spec.modules as unknown[]).length).toBe(132);
});

test('a workbook saved by another tool imports to the expected spec',async()=>{
 const {spec,origin}=sheetsToSpec(await readXlsx(new Uint8Array(readFileSync(fixture('small-warehouse.openpyxl.xlsx')))),'small','Малый');
 expect(spec).toEqual({schema_id:'qoima.warehouse-spec.v1',spec_id:'small',name:'Малый',
  building:{width_x_m:40,length_z_m:24.5,clear_height_m:9},
  rack_types:{PAL:{label:'Паллетный «тест»',outer_xyz_m:[2.7,4.8,1.1],deck_top_y_m:[.15,1.65,3.15],bay_centres_x_m:[-.675,.675],cell_usable_xyz_m:[1.25,1.4,1],cell_payload_kg:1000,module_payload_kg:6000,access:'forklift'}},
  zones:[{zone_id:'S1',kind:'storage',label:'Хранение & резерв',rect:{min:[0,0],max:[40,20]}},{zone_id:'IN',kind:'inbound',rect:{min:[0,20],max:[40,24.5]}}],
  rack_rows:[{row_id:'R1',rack_type:'PAL',zone_id:'S1',start_xz:[3,4],count:10,pitch_m:2.8,direction_rad:0,yaw_rad:Math.PI/2}],
  ports:[{port_id:'D1',kind:'inbound',pos_xz:[20,24.5],width_m:4,vehicle:true},{port_id:'D2',kind:'outbound',pos_xz:[0,10],width_m:3.5,vehicle:false}]});
 expect(origin['zones.1']).toBe('zones!3');
 expect(locateSpecMessage('422: spec schema: zones.1.rect: Value error',origin)).toBe('422: spec schema: zones.1 (zones!3).rect: Value error');
});

test('bad cells are reported by sheet, row and column',()=>{
 const sheets=[{name:'building',rows:[['width_x_m','length_z_m','clear_height_m'],[40,'десять',9]]},
  {name:'ports',rows:[['port_id','kind','x_m','z_m','width_m','vehicle','colour'],['D1','inbound',1,0,4,'может']]}];
 try{sheetsToSpec(sheets,'x','x');throw Error('no error');}
 catch(e){
  expect(e).toBeInstanceOf(SheetImportError);
  expect((e as SheetImportError).problems).toEqual([
   {sheet:'building',row:2,column:'B',message:'нужно число'},
   {sheet:'ports',row:1,column:'G',message:'неизвестный столбец «colour»'},
   {sheet:'ports',row:2,column:'F',message:'нужно TRUE или FALSE'}]);
 }
});
