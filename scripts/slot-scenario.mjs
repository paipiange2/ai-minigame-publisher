import { createHash } from "node:crypto";

// Calculate all expected bytes independently of the browser's slot codec.
export function slotScenario(status, click) {
  const a='easygame:slot:["航海","海港"]', b='easygame:slot:["航海","海港.bak"]';
  const keys=[a,b].flatMap(k=>[k,k+".bak",k+".corrupt",k+".rev",k+".schema"]);
  const save=(key,depth,version=2)=>{
    const data=version===1?{meters:depth}:{depth};
    const raw=JSON.stringify({version,data});
    const hash=createHash("sha256").update(JSON.stringify([key,raw])).digest("hex");
    return JSON.stringify({version,data,checksum:"sha256:"+hash});
  };
  const initial={[a]:save(a,24,1),[b]:save(b,32)};
  const upgraded={...initial,[a]:save(a,24),[a+".bak"]:initial[a],[a+".rev"]:"1",[a+".schema"]:"2"};
  const waiting={...upgraded,[b+".rev"]:"1"};
  const left={...waiting,[a]:save(a,48),[a+".bak"]:upgraded[a],[a+".rev"]:"3"};
  const saved={...left,[b]:save(b,72),[b+".bak"]:initial[b],[b+".rev"]:"2",[b+".schema"]:"2"};
  const damaged={...saved,[a]:saved[a].replace('"depth":48','"depth":99')};
  const fixed={...saved,[a]:upgraded[a],[a+".corrupt"]:damaged[a],[a+".rev"]:"4"};
  const swapped={...fixed,[a]:saved[b]};
  const restored={...fixed,[a+".corrupt"]:saved[b],[a+".rev"]:"5"};
  const cleared={...restored,[a+".rev"]:"6"};
  for(const suffix of ["",".bak",".corrupt"]) delete cleared[a+suffix];
  const both={...cleared,[b]:saved[b].replace('"depth":72','"depth":71'),
    [b+".bak"]:initial[b].replace('"depth":32','"depth":31')};
  const sequence=[
    [status("甲升级24 / 乙继续32"),initial],[click("apply","甲已写入"),upgraded],
    [status("甲继续24 / 乙继续32",{reload:true}),upgraded],
    [click("hold","乙等待中"),waiting],[click("save","甲已保存48"),left],[click("finish","乙已保存72"),saved],
    [status("甲继续48 / 乙继续72",{reopen:true}),saved],[click("damage","甲数值已改变"),damaged],
    [status("甲恢复24 / 乙继续72",{reload:true}),damaged],[click("apply","甲已写入"),fixed],
    [status("甲继续24 / 乙继续72",{reopen:true}),fixed],[click("swap","乙档已错写"),swapped],
    [status("甲恢复24 / 乙继续72",{reopen:true}),swapped],[click("apply","甲已写入"),restored],
    [status("甲继续24 / 乙继续72",{reload:true}),restored],[click("clear","甲已清档"),cleared],
    [status("甲新建 / 乙继续72",{reopen:true}),cleared],[click("both","乙双档已损坏"),both],
    [status("甲新建 / 乙锁定",{reload:true}),both],[status("甲新建 / 乙锁定",{reopen:true}),both]
  ];
  return {keys,initial,replay:sequence.map(([step])=>step),states:sequence.map(([,state])=>state)};
}
