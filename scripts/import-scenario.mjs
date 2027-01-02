import { createHash } from "node:crypto";

export function importScenario(status,click) {
  // Derive the slot names and signed bytes without the browser's storage module.
  const slot=name=>`easygame:slot:["航海","${name}"]`;
  const a=slot("海港"),b=slot("灯塔"),reserved=slot("预留");
  const sealed=(key,depth)=>{
    const data={depth},raw=JSON.stringify({version:2,data});
    const hash=createHash("sha256").update(JSON.stringify([key,raw])).digest("hex");
    return JSON.stringify({version:2,data,checksum:"sha256:"+hash});
  };
  const suffixes=["",".bak",".corrupt",".rev",".schema"];
  const keys=["p","q","race",a,b,...suffixes.map(s=>slot("冲突"+s))].flatMap(k=>suffixes.map(s=>k+s));
  keys.push("missing","future","invalid","checked",reserved);
  const initial={
    p:' \n{ "version":1, "data":{"meters":24} }\t',"p.bak":'{"version":1,"data":{"meters":8}}',
    "p.corrupt":"旧损坏记录","p.rev":"9","p.schema":"1",
    q:'{"version":1,"data":',"q.bak":'{"version":1,"data":{"meters":36}}',
    race:'{"version":2,"data":{"depth":42}}',
    future:'{"version":3,"data":{"depth":4}}',invalid:'{"version":2,"data":{"depth":-1}}',
    checked:sealed("checked",6),[reserved]:'{"version":2,"data":{"depth":7}}'
  };
  const source={...initial,race:'{"version":2,"data":{"depth":55}}',
    "race.bak":'{"version":2,"data":{"depth":12}}',"race.corrupt":"旧损坏记录","race.rev":"7","race.schema":"2"};
  const target={...source};
  for(const suffix of suffixes) target[slot("冲突"+suffix)+suffix]=source["race"+suffix];
  const imported={...target,[a]:sealed(a,24),[a+".rev"]:"1",[a+".schema"]:"2"};
  const recovered={...imported,[b]:sealed(b,36),[b+".rev"]:"1",[b+".schema"]:"2"};
  const cleared={...recovered,[a+".rev"]:"2"};
  delete cleared[a];
  const start="甲新建·可导入24 / 乙新建·可恢复36";
  const end="甲新建·已占用 / 乙继续36·已占用";
  const sequence=[
    [status(start),initial],
    [click("empty","没有旧档可导入"),initial],
    [click("blocked","四种旧档均受保护"),initial],
    [status(start,{reload:true}),initial],
    [click("source","旧档五键变化均已拦截"),source],
    [click("target","目标五键变化均已拦截"),target],
    [click("apply","甲已导入"),imported],
    [click("repeat","甲未重复写入"),imported],
    [status("甲继续24·已占用 / 乙新建·可恢复36",{reopen:true}),imported],
    [click("retry","甲拒绝重新导入"),imported],
    [click("recover","乙已从备份导入"),recovered],
    [status("甲继续24·已占用 / 乙继续36·已占用",{reopen:true}),recovered],
    [click("clear","甲已清档"),cleared],
    [status(end,{reopen:true}),cleared],
    [click("retry","甲拒绝重新导入"),cleared],
    [status(end,{reload:true}),cleared]
  ];
  return {keys,initial,replay:sequence.map(([step])=>step),states:sequence.map(([,state])=>state)};
}
