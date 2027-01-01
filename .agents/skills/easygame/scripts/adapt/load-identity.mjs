// performance.timeOrigin is an epoch timestamp. A host/VM clock correction
// can move both origins backwards while Chromium creates fresh documents.
export function loadIdentityError(loads, index, embedded) {
  const load=loads[index], previous=loads[index-1];
  const identified=loads.some(l=>Object.hasOwn(l,"documentId") || Object.hasOwn(l,"gameDocumentId"));
  if(identified) {
    const seen=new Set();
    for(const item of loads.slice(0,index+1)) {
      const {documentId:top,gameDocumentId:game}=item;
      if((top!==game)!==embedded) return "wrong game document";
      for(const id of embedded?[top,game]:[top]) {
        if(typeof id!=="string" || !/^[0-9a-f]{32}$/.test(id) || seen.has(id)) return "stale or invalid document identity";
        seen.add(id);
      }
    }
  }
  const rollback=identified && previous && load.timeOrigin<previous.timeOrigin &&
    load.gameTimeOrigin<previous.gameTimeOrigin;
  for(const key of ["timeOrigin","gameTimeOrigin"]) {
    if(!Number.isFinite(load[key]) || load[key]<=0 || (previous && !rollback && load[key]<=previous[key]))
      return `stale or invalid ${key}`;
  }
  if(embedded?load.gameTimeOrigin<=load.timeOrigin:load.gameTimeOrigin!==load.timeOrigin)
    return "wrong game document";
}
