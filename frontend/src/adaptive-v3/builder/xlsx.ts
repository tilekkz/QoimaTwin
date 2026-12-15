/**
 * Minimal .xlsx reader and writer: sheets as rows of plain cell values.
 * An .xlsx file is a ZIP of SpreadsheetML parts. Reading inflates entries with the platform's
 * DecompressionStream; writing stores entries uncompressed. No formulas, styles or dates:
 * the builder only exchanges ids, text, numbers and booleans.
 * Regex XML parsing (not DOMParser) so the same code runs in the browser and in Node tests.
 */
export type Cell=string|number|boolean|null;
export type Sheet={name:string;rows:Cell[][];date1904?:boolean;errors?:string[]};

/* ---------- ZIP ---------- */
const u16=(b:Uint8Array,o:number)=>b[o]|b[o+1]<<8;
const u32=(b:Uint8Array,o:number)=>(b[o]|b[o+1]<<8|b[o+2]<<16|b[o+3]<<24)>>>0;
async function inflate(data:Uint8Array){
 const stream=new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
 return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function unzip(bytes:Uint8Array){
 let eocd=-1;
 for(let i=bytes.length-22;i>=Math.max(0,bytes.length-22-65535);i--)if(u32(bytes,i)===0x06054b50){eocd=i;break;}
 if(eocd<0)throw Error('XLSX_NOT_ZIP');
 const files=new Map<string,Uint8Array>(),utf8=new TextDecoder();
 for(let n=u16(bytes,eocd+10),p=u32(bytes,eocd+16);n>0;n--){
  if(u32(bytes,p)!==0x02014b50)throw Error('XLSX_BAD_DIRECTORY');
  const method=u16(bytes,p+10),size=u32(bytes,p+20),nameLen=u16(bytes,p+28),local=u32(bytes,p+42);
  const name=utf8.decode(bytes.subarray(p+46,p+46+nameLen));
  p+=46+nameLen+u16(bytes,p+30)+u16(bytes,p+32);
  const start=local+30+u16(bytes,local+26)+u16(bytes,local+28),data=bytes.subarray(start,start+size);
  if(method===0)files.set(name,data);else if(method===8)files.set(name,await inflate(data));else throw Error('XLSX_UNSUPPORTED_COMPRESSION');
 }
 return files;
}
const CRC=Array.from({length:256},(_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^c>>>1:c>>>1;return c>>>0;});
function crc32(b:Uint8Array){let c=0xffffffff;for(const x of b)c=CRC[(c^x)&255]^c>>>8;return (c^0xffffffff)>>>0;}
function zip(entries:[string,string][]):Uint8Array{
 const enc=new TextEncoder(),parts:Uint8Array[]=[],central:Uint8Array[]=[];let offset=0;
 const head=(size:number)=>{const b=new Uint8Array(size);const v=new DataView(b.buffer);return {b,v};};
 for(const [name,text] of entries){
  const n=enc.encode(name),data=enc.encode(text),crc=crc32(data);
  // Fixed DOS date 1980-01-01 keeps the bytes reproducible.
  const l=head(30);l.v.setUint32(0,0x04034b50,true);l.v.setUint16(4,20,true);l.v.setUint16(6,0x0800,true);l.v.setUint16(12,0x21,true);
  l.v.setUint32(14,crc,true);l.v.setUint32(18,data.length,true);l.v.setUint32(22,data.length,true);l.v.setUint16(26,n.length,true);
  const c=head(46);c.v.setUint32(0,0x02014b50,true);c.v.setUint16(4,20,true);c.v.setUint16(6,20,true);c.v.setUint16(8,0x0800,true);c.v.setUint16(14,0x21,true);
  c.v.setUint32(16,crc,true);c.v.setUint32(20,data.length,true);c.v.setUint32(24,data.length,true);c.v.setUint16(28,n.length,true);c.v.setUint32(42,offset,true);
  parts.push(l.b,n,data);central.push(c.b,n);offset+=30+n.length+data.length;
 }
 const size=central.reduce((s,b)=>s+b.length,0),e=head(22);
 e.v.setUint32(0,0x06054b50,true);e.v.setUint16(8,entries.length,true);e.v.setUint16(10,entries.length,true);e.v.setUint32(12,size,true);e.v.setUint32(16,offset,true);
 const all=[...parts,...central,e.b],out=new Uint8Array(all.reduce((s,b)=>s+b.length,0));let p=0;for(const b of all){out.set(b,p);p+=b.length;}
 return out;
}

/* ---------- SpreadsheetML ---------- */
const unescape=(s:string)=>s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi,(_,hex,dec,name)=>
 hex?String.fromCodePoint(parseInt(hex,16)):dec?String.fromCodePoint(+dec):({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"} as Record<string,string>)[name.toLowerCase()]);
const escape=(s:string)=>s.replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]!);
const attr=(tag:string,name:string)=>{const m=tag.match(new RegExp(`\\s${name}="([^"]*)"`));return m?unescape(m[1]):null;};
// Text runs only: <t>, never phonetic <rPh> hints.
const texts=(xml:string)=>[...xml.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g,'').matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g)].map(m=>unescape(m[1])).join('');
const column=(ref:string)=>{let n=0;for(const ch of ref.replace(/\d+$/,''))n=n*26+ch.charCodeAt(0)-64;return n-1;};
export const letters=(i:number)=>{let s='';for(i++;i>0;i=Math.floor((i-1)/26))s=String.fromCharCode(65+(i-1)%26)+s;return s;};

export async function readXlsx(bytes:Uint8Array,fact=false):Promise<Sheet[]>{
 const files=await unzip(bytes),utf8=new TextDecoder(),part=(p:string)=>{const f=files.get(p);return f?utf8.decode(f):null;};
 const workbook=part('xl/workbook.xml');if(!workbook)throw Error('XLSX_NO_WORKBOOK');
 const date1904=fact&&/^(1|true)$/.test(attr(workbook.match(/<(?:\w+:)?workbookPr\b[^>]*>/)?.[0]??'','date1904')??'');
 const rels=new Map([...(part('xl/_rels/workbook.xml.rels')??'').matchAll(/<(?:\w+:)?Relationship\b[^>]*>/g)].map(m=>[attr(m[0],'Id'),attr(m[0],'Target')]));
 const shared=[...(part('xl/sharedStrings.xml')??'').matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g)].map(m=>texts(m[1]));
 return [...workbook.matchAll(/<(?:\w+:)?sheet\b[^>]*>/g)].map(m=>{
  const name=attr(m[0],'name')!,target=rels.get(attr(m[0],'r:id'))??'';
  const xml=part(target.startsWith('/')?target.slice(1):'xl/'+target.replace(/^\.\//,''));if(!xml)throw Error('XLSX_NO_SHEET:'+name);
  const rows:Cell[][]=[],errors:string[]=[];
  for(const r of xml.matchAll(/<(?:\w+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g)){
   const index=Number(attr(r[1],'r')??rows.length+1)-1,row:Cell[]=[];
   for(const c of (r[2]??'').matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)){
    const ref=attr(c[1],'r'),type=attr(c[1],'t')??'n',body=c[2]??'',v=body.match(/<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/)?.[1];
    if(fact&&type==='e')errors.push(`${name}!${ref??letters(row.length)+(index+1)}: ${unescape(v??'ошибка Excel')}.`);
    const value:Cell=fact&&type==='d'?unescape(v??'').replace(/^(\d{4}-\d{2}-\d{2})$/,'$1 00:00'):type==='s'?shared[Number(v)]??null:type==='inlineStr'?texts(body):type==='str'?unescape(v??''):type==='b'?v==='1':type==='e'?null:v==null?null:Number(v);
    row[ref?column(ref):row.length]=value;
   }
   rows[index]=Array.from(row,x=>x??null);
  }
  return {name,rows:Array.from(rows,x=>x??[]),...(date1904?{date1904:true}:{}),...(errors.length?{errors}:{})};
 });
}

export function writeXlsx(sheets:Sheet[]):Uint8Array{
 const ns='http://schemas.openxmlformats.org/spreadsheetml/2006/main',rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
 const cell=(v:Cell,ref:string)=>v===null||v===''?'':typeof v==='number'?`<c r="${ref}"><v>${v}</v></c>`:typeof v==='boolean'?`<c r="${ref}" t="b"><v>${+v}</v></c>`:`<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escape(v)}</t></is></c>`;
 const sheet=(s:Sheet)=>`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${ns}"><sheetData>${s.rows.map((r,i)=>`<row r="${i+1}">${r.map((v,j)=>cell(v,letters(j)+(i+1))).join('')}</row>`).join('')}</sheetData></worksheet>`;
 return zip([
  ['[Content_Types].xml',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_,i)=>`<Override PartName="/xl/worksheets/sheet${i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`],
  ['_rels/.rels',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
  ['xl/workbook.xml',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${ns}" xmlns:r="${rel}"><sheets>${sheets.map((s,i)=>`<sheet name="${escape(s.name)}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join('')}</sheets></workbook>`],
  ['xl/_rels/workbook.xml.rels',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_,i)=>`<Relationship Id="rId${i+1}" Type="${rel}/worksheet" Target="worksheets/sheet${i+1}.xml"/>`).join('')}</Relationships>`],
  ...sheets.map((s,i)=>[`xl/worksheets/sheet${i+1}.xml`,sheet(s)] as [string,string]),
 ]);
}
