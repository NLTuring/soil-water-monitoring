import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../lib/store.js'
import { startWeb } from '../lib/web.js'
import { startBroker } from '../lib/broker.js'
import { hashPassword } from '../lib/auth.js'

test('web station forms: admin only, same-origin token, one-time credentials, filtered views', async () => {
  const hash = hashPassword('local-test-password')
  const config = {mqtt:{host:'127.0.0.1',port:0}, devices:[], observers:[], web:{host:'127.0.0.1',port:0,users:[{username:'admin',passwordHash:hash},{username:'reader',role:'viewer',passwordHash:hash}]}}
  const store = new Store(':memory:')
  const broker = await startBroker({config,store,log:()=>{}})
  const web = await startWeb({config,broker,store,log:()=>{}})
  const base='http://127.0.0.1:'+web.port
  const auth = name => ({Authorization:'Basic '+Buffer.from(`${name}:local-test-password`).toString('base64')})
  const submit = (form, name='admin', origin=base, path='/stations/create') => fetch(base+path,{method:'POST',headers:{...auth(name),Origin:origin},body:new URLSearchParams(form),redirect:'manual'})
  try {
    assert.equal((await fetch(base+'/stations')).status,401)
    const get = await fetch(base+'/stations',{headers:auth('admin')})
    const csrf=(await get.text()).match(/name="csrf" value="([a-f0-9]{64})"/)[1]
    const draft={id:'lab01',name:'合成点 <A>',region:'测试区',note:'测试用',csrf}
    for(const r of [await submit(draft,'reader'),await submit(draft,'admin','http://other.invalid'),await submit({...draft,csrf:'wrong'})]) assert.equal(r.status,403)
    assert.equal(broker.stations.list().length,0)
    const created=await submit(draft);assert.equal(created.status,201);assert.equal(created.headers.get('cache-control'),'no-store')
    const result=await created.text(); assert.match(result,/ws_air_lab01/); assert.doesNotMatch(result,/合成点 <A>/)
    assert.equal((await submit(draft)).status,409)
    const edited=await submit({...draft,stationId:'ws_dev_lab01',name:'河岸监测'},'admin',base,'/stations/edit');assert.equal(edited.status,303)
    for(const path of ['/','/station?id=ws_dev_lab01','/map','/region?region=测试区&period=7d','/ops','/stations']) {
      const r=await fetch(base+path,{headers:auth('reader')});assert.equal(r.status,200,path);const body=await r.text();assert.doesNotMatch(body,/name="csrf"|scrypt\$/)
    }
    assert.equal((await fetch(base+'/station?id=unknown',{headers:auth('admin')})).status,404)
    assert.equal((await fetch(base+'/region?period=bad',{headers:auth('reader')})).status,400)
  } finally { await web.close(); await broker.close(); store.close() }
})
