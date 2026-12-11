'use strict';
const crypto = require('node:crypto');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const crcTable = Array.from({length:256}, (_, n) => {
  for (let i=0; i<8; i++) n = (n>>>1) ^ ((n&1) ? 0xedb88320 : 0);
  return n >>> 0;
});

// STORE 不二次压缩照片。只保留目录，边写边分段，拒绝截断的 ZIP32。
function zip(write) {
  const names = new Set(), directory = [];
  let size = 0;
  async function emit(bytes) {
    if (size + bytes.length >= 0xffffffff) throw Error('ZIP32 size');
    await write(bytes);
    size += bytes.length;
  }
  return {
    async file(name, data) {
      if (names.has(name) || names.size>=65534 || /(^|\/)\.\.?(\/|$)|^\/|[\\\x00]/.test(name)) throw Error('ZIP path');
      names.add(name);
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const label = Buffer.from(name), header = Buffer.alloc(30), entry = Buffer.alloc(46);
      let crc = -1;
      for (let i=0;i<bytes.length;i++) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
      header.writeUInt32LE(0x04034b50);
      header.writeUInt16LE(20,4);
      header.writeUInt16LE(0x800,6);
      header.writeUInt16LE(33,12);
      header.writeUInt32LE((~crc)>>>0,14);
      header.writeUInt32LE(bytes.length,18);
      header.writeUInt32LE(bytes.length,22);
      header.writeUInt16LE(label.length,26);
      entry.writeUInt32LE(0x02014b50);
      entry.writeUInt16LE(20,4);
      header.copy(entry,6,4);
      entry.writeUInt32LE(size,42);
      directory.push(entry,label);
      await emit(Buffer.concat([header,label]));
      await emit(bytes);
    },
    async close() {
      const offset=size, end=Buffer.alloc(22);
      await emit(Buffer.concat(directory));
      end.writeUInt32LE(0x06054b50);
      end.writeUInt16LE(names.size,8);
      end.writeUInt16LE(names.size,10);
      end.writeUInt32LE(size-offset,12);
      end.writeUInt32LE(offset,16);
      await emit(end);
      return { names:[...names], bytes:size };
    }
  };
}

const xml = value => String(value??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'')
  .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
async function workbook(table) {
  const chunks=[], book=zip(b=>chunks.push(b));
  const schemas='http://schemas.openxmlformats.org/', ns=schemas+'spreadsheetml/2006/main';
  const link=schemas+'officeDocument/2006/relationships';
  const rels=items=>'<Relationships xmlns="'+schemas+'package/2006/relationships">'+items+'</Relationships>';
  const rel=(id,type,path)=>'<Relationship Id="rId'+id+'" Type="'+link+'/'+type+'" Target="'+path+'"/>';
  const content=(path,type)=>'<Override PartName="/xl/'+path+'" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.'+type+'+xml"/>';
  let sheets='', links='', types=content('workbook.xml','sheet.main'), i=0;
  for (const [name,rows] of Object.entries(table)) {
    const path='worksheets/sheet'+(++i)+'.xml';
    sheets+='<sheet name="'+xml(name)+'" sheetId="'+i+'" r:id="rId'+i+'"/>';
    links+=rel(i,'worksheet',path);
    types+=content(path,'worksheet');
    const body=rows.map(row=>'<row>'+row.map(value=>{
      if (String(value??'').length>32767) throw Error('Excel cell too long');
      return '<c t="inlineStr"><is><t xml:space="preserve">'+xml(value)+'</t></is></c>';
    }).join('')+'</row>').join('');
    await book.file('xl/'+path,'<worksheet xmlns="'+ns+'"><sheetData>'+body+'</sheetData></worksheet>');
  }
  await book.file('[Content_Types].xml','<Types xmlns="'+schemas+'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'+types+'</Types>');
  await book.file('_rels/.rels',rels(rel(1,'officeDocument','xl/workbook.xml')));
  await book.file('xl/workbook.xml','<workbook xmlns="'+ns+'" xmlns:r="'+link+'"><sheets>'+sheets+'</sheets></workbook>');
  await book.file('xl/_rels/workbook.xml.rels',rels(links));
  await book.close();
  return Buffer.concat(chunks);
}

function report(project,summary) {
  const lines = ['项目总报告',project.name,project.id,'完工 '+project.completedAt,'导出 '+project.exportedAt,
    ...summary.flatMap(([heading,rows])=>[heading+'（'+rows.length+'）',...rows])];
  const rows=lines.flatMap(l=>String(l).replace(/\s+/g,' ').match(/.{1,44}/gu)||['']);
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [4 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> >>'];
  const kids=[];
  for (let i=0;i<rows.length;i+=40) {
    const stream='BT /F1 11 Tf 42 802 Td 19 TL\n'+rows.slice(i,i+40).map(l=>'<'+Buffer.from(l,'utf16le').swap16().toString('hex')+'> Tj T*').join('\n')+'\nET\n';
    kids.push((objects.length+1)+' 0 R');
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents '+(objects.length+2)+' 0 R >>',
      '<< /Length '+stream.length+' >>\nstream\n'+stream+'endstream');
  }
  objects[1]='<< /Type /Pages /Count '+kids.length+' /Kids ['+kids.join(' ')+'] >>';
  let pdf='%PDF-1.4\n', xref='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n';
  objects.forEach((obj,i)=>{
    xref+=String(pdf.length).padStart(10,'0')+' 00000 n \n';
    pdf+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';
  });
  return Buffer.from(pdf+xref+'trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+pdf.length+'\n%%EOF\n');
}

function writer({projectId,actorUserId,archiveId,exportedAt,add,authorize}) {
  const expiresAt=new Date(Date.parse(exportedAt)+86400000).toISOString();
  const digest=crypto.createHash('sha256'), parts=[];
  const block=Buffer.alloc(384*1024);
  let used=0;
  async function flush() {
    if (!used) return;
    const bytes=block.subarray(0,used), index=parts.length, sha256=hash(bytes);
    await authorize();
    await add('project_archive_parts',{_id:archiveId+'_'+index,archiveId,actorUserId,projectId,index,
      sha256,expiresAt,base64:bytes.toString('base64')});
    parts.push(sha256);
    used=0;
  }
  const pack=zip(async bytes=>{
    digest.update(bytes);
    for(let pos=0;pos<bytes.length;) {
      const take=Math.min(block.length-used,bytes.length-pos);
      bytes.copy(block,used,pos,pos+take);
      pos+=take;used+=take;
      if(used===block.length) await flush();
    }
  });
  return {file:pack.file, async finish({project,summary,table,panorama}) {
    await pack.file('项目总报告.pdf',report(project,summary));
    await pack.file('项目明细.xlsx',await workbook(table));
    await pack.file('全景链接清单.txt','\ufeff'+panorama.join('\r\n'));
    const output=await pack.close();
    await flush();
    return {...output,sha256:digest.digest('hex'),parts,expiresAt};
  }};
}

// 北京时间按完工日周年划分，闰日的非闰年周年取二月最后一天。
function tier(completedAt,now) {
  const start=new Date(Date.parse(completedAt)+28800000);
  if(!Number.isFinite(+start) || Date.parse(completedAt)>+now) return null;
  const due=years=>{
    const y=start.getUTCFullYear()+years,m=start.getUTCMonth();
    return Date.UTC(y,m,Math.min(start.getUTCDate(),new Date(Date.UTC(y,m+1,0)).getUTCDate()))-28800000;
  };
  return +now>=due(5)?'期满待负责人决定':+now>=due(1)?'归档期':'在线期';
}
module.exports={writer,tier};
