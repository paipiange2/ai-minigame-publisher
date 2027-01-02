import { createIndexedSaveStore } from "./idb-save-store.mjs";

export function open() {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open("harbor",1);
    request.onupgradeneeded=()=>request.transaction.abort(); // Seed must exist.
    request.onerror=()=>reject(request.error);
    request.onsuccess=()=>resolve(request.result);
  });
}
const db=await open();
db.onversionchange=()=>db.close();
export const createStore = (options,connection=db) => createIndexedSaveStore({...options,db:connection,store:"slots"});

// Inject faults from a second real connection, outside the preview transaction.
export async function write(entries) {
  const other=await open();
  try {
    await new Promise((resolve,reject)=>{
      const tx=other.transaction("slots","readwrite");
      tx.oncomplete=()=>resolve();
      tx.onabort=()=>reject(tx.error);
      for (const [key,value] of Object.entries(entries)) tx.objectStore("slots").put(value,key);
    });
  } finally { other.close(); }
}
