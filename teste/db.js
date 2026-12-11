// Guarda livros e posições no próprio aparelho (IndexedDB).
const DB_NAME = 'leio-teste'; // separado do Leio principal: livros e posições do teste não se misturam
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('content')) db.createObjectStore('content', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    Promise.resolve(fn(t)).then(r => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export async function listBooks() {
  return tx(['meta'], 'readonly', t => req(t.objectStore('meta').getAll()));
}
export async function getMeta(id) {
  return tx(['meta'], 'readonly', t => req(t.objectStore('meta').get(id)));
}
export async function getContent(id) {
  return tx(['content'], 'readonly', t => req(t.objectStore('content').get(id)));
}
export async function saveBook(meta, content) {
  return tx(['meta', 'content'], 'readwrite', t => { t.objectStore('meta').put(meta); t.objectStore('content').put(content); });
}
export async function putMeta(meta) {
  return tx(['meta'], 'readwrite', t => { t.objectStore('meta').put(meta); });
}
export async function deleteBook(id) {
  return tx(['meta', 'content'], 'readwrite', t => { t.objectStore('meta').delete(id); t.objectStore('content').delete(id); });
}
