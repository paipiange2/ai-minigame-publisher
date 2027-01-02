import { createSaveStore } from "./save-store.mjs";

export const createStore = options => createSaveStore({...options,storage:localStorage});
export function write(entries) {
  for (const [key,value] of Object.entries(entries)) localStorage.setItem(key,value);
}
