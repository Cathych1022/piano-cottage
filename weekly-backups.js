'use strict';
// Keep snapshots separate from the live localStorage record. One read/write
// transaction serializes weekly creation and pruning across open tabs.
(function(root){
  const STORE='weeks';
  function cutoff(now){
    const first=new Date(now);
    first.setHours(0,0,0,0);
    first.setDate(first.getDate()-29); // today and the preceding 29 local dates
    return first.getTime();
  }
  function transact(mode,work){
    return new Promise((resolve,reject)=>{
      const request=root.indexedDB.open('piano-cottage-weekly',1);
      request.onupgradeneeded=()=>{
        const store=request.result.createObjectStore(STORE,{keyPath:'week'});
        store.createIndex('created','created');
      };
      request.onerror=()=>reject(request.error);
      request.onsuccess=()=>{
        const db=request.result;
        try{
          const tx=db.transaction(STORE,mode);
          let result;
          tx.oncomplete=()=>resolve(result);
          tx.onabort=()=>reject(tx.error);
          work(tx.objectStore(STORE),value=>{result=value});
        }catch(error){reject(error)}
        finally{db.close()}
      };
    });
  }
  function scan(now,week,snapshot){
    const oldest=cutoff(now);
    return transact(snapshot?'readwrite':'readonly',(store,done)=>{
      // Read only metadata, not every family's photos and history.
      const rows=[];
      const keys=store.index('created').openKeyCursor(null,'prev');
      keys.onsuccess=()=>{
        const cursor=keys.result;
        if(cursor){
          if(cursor.key>=oldest)rows.push({week:cursor.primaryKey,created:cursor.key});
          else if(snapshot)store.delete(cursor.primaryKey);
          cursor.continue();
          return;
        }
        if(snapshot&&!rows.some(row=>row.week===week)){
          try{
            const data=snapshot();
            if(data){
              const meta={week,created:now.getTime()};
              store.add({...meta,data});
              rows.unshift(meta);
            }
          }catch{
            store.transaction.abort();
            return;
          }
        }
        done(rows);
      };
    });
  }
  function read(meta,now){
    return transact('readonly',(store,done)=>{
      const request=store.get(meta.week);
      request.onsuccess=()=>{
        const row=request.result;
        if(row&&row.created===meta.created&&row.created>=cutoff(now))done(row.data);
      };
    });
  }
  const api={maintain:scan,list:now=>scan(now),read};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  else root.WeeklyBackups=api;
})(globalThis);
