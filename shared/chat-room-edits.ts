export type EditVersion = Readonly<{revision:number; body:string; acceptedAt:string; reported?:boolean}>;
export type EditRights = Readonly<{editRevision?:number; editToken?:string; editUntil?:string; editServerNow?:string; canViewEdits?:true}>;
export function validEditHistory(value:unknown, evidence=false):value is EditVersion[] {
  return Array.isArray(value) && value.length>=1 && value.length<=21 && value.every((v,i)=>
    v && typeof v==="object" && Object.keys(v).every(k=>["revision","body","acceptedAt",...(evidence?["reported"]:[])].includes(k))
    && v.revision===i && typeof v.body==="string" && (i===0||v.body.length>0) && [...v.body].length<=10000
    && typeof v.acceptedAt==="string" && Number.isFinite(Date.parse(v.acceptedAt))
    && (v.reported===undefined || typeof v.reported==="boolean"));
}
