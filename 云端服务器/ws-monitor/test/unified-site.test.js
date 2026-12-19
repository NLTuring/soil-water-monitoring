import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { Store } from '../lib/store.js'
import { hashPassword } from '../lib/auth.js'
import { createDemo, stations as virtualStations } from '../demo-site/demo/preview.mjs'
import { dashboardHandler } from '../demo-site/lib/web-router.js'

const password = 'Unified-test-only-operator-829374'
function request (handler, method, url, body = '', extra = {}) {
  const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
    method, url, headers: { host: 'localhost:13381', authorization: 'Basic ' + Buffer.from(`operator:${password}`).toString('base64'), ...extra }
  })
  const res = { headers: {}, setHeader (k,v) { this.headers[k] = v },
    writeHead (status, headers = {}) { this.status=status; Object.assign(this.headers,headers); return this },
    end (value='') { this.body=String(value); return this } }
  return Promise.resolve(handler(req,res)).then(() => res)
}

test('unified pages mix real and virtual stations but keep each store isolated', async t => {
  const real = new Store(':memory:'), sim = new Store(':memory:')
  t.after(() => { real.close(); sim.close() })
  const id='ws_dev_real1', now=Date.now(), device={id,username:id,clientId:'r2lab_real1',up:'r2lab/real1/up',down:'r2lab/real1/down',ack:'r2lab/real1/ack',g2:true,name:'真实探针',region:'青岛'}
  const realConfig={web:{host:'127.0.0.1',port:13381,unifiedUi:true,users:[{username:'operator',passwordHash:hashPassword(password),role:'simulator'}]},map:{venueFallback:{name:'青岛人工智能国际客厅',lat:36.16,lon:120.49,source:'测试近似坐标'}},devices:[device]}
  real.record({receivedAt:now,deviceId:id,clientId:device.clientId,topic:device.up,direction:'up',qos:1,payload:JSON.stringify({v:1,device_id:id,boot_id:'12345678',seq:1,valid:true,temperature_c:19,moisture_pct:40,ec_us_cm:350,ph:6.9})})
  const fakeBroker={stations:{list:()=>[device]},r2:{},aedes:{clients:{}}},demo=createDemo(sim,'demo-only',Math.floor(now/30000)*30000)
  const handler=dashboardHandler({config:realConfig,store:real,broker:fakeBroker,simulation:demo.controls,r2Adapter:{handleR2:async()=>{},r2Links:()=>null,r2Page:()=>false},locationSummary:()=>'<p>real location</p>',sampleSummary:()=>'<p>real tasks</p>',log:console.error})
  const home=await request(handler,'GET','/')
  assert.equal(home.status,200)
  assert.match(home.body,/真实探针/)
  assert.match(home.body,/上海浦东（模拟）/)
  assert.match(home.body,/模拟站 · 非现场/)
  const actual=await request(handler,'GET',`/station?id=${id}`)
  assert.equal(actual.status,200);assert.match(actual.body,/青岛人工智能国际客厅/);assert.match(actual.body,/测试近似坐标/);assert.match(actual.body,/这不是设备 GNSS 结果/)
  const registryEdit=await request(handler,'POST','/stations/edit','stationId=x&name=y',{origin:'http://localhost:13381','content-type':'application/x-www-form-urlencoded','content-length':'16'})
  assert.equal(registryEdit.status,403)
  const simulatedR2=await request(handler,'GET',`/api/v1/stations/${virtualStations[0].id}/state`)
  assert.equal(simulatedR2.status,404)
  const virtual=await request(handler,'GET',`/station?id=${virtualStations[0].id}`)
  assert.equal(virtual.status,200);assert.match(virtual.body,/虚拟设备配置与动作/);assert.match(virtual.body,/模拟下发配置/);assert.doesNotMatch(virtual.body,/设备设置与现场影像/)
  const countBefore=real.counts(id),simCountBefore=sim.counts(virtualStations[0].id)
  const csrf=/action="\/api\/simulation\/config\?id=[^"]+" class="fields"><input type="hidden" name="csrf" value="([a-f0-9]{64})"/.exec(virtual.body)?.[1]
  assert.ok(csrf)
  const form=new URLSearchParams({csrf,base_version:'1',sample_s:'45',upload_min:'3',photo_plan:'120,600'}).toString()
  const posted=await request(handler,'POST',`/api/simulation/config?id=${virtualStations[0].id}`,form,{'origin':'http://localhost:13381','content-type':'application/x-www-form-urlencoded','content-length':String(Buffer.byteLength(form))})
  assert.equal(posted.status,303)
  let staged=demo.controls.tasks(virtualStations[0].id)[0]
  if(staged.state==='queued'){demo.controls.advance(staged.created_at+250);staged=demo.controls.tasks(virtualStations[0].id)[0]}
  assert.equal(staged.state,'accepted')
  demo.controls.advance(staged.changed_at+300);assert.equal(demo.controls.tasks(virtualStations[0].id)[0].state,'running')
  demo.controls.advance(staged.changed_at+800)
  const photo=demo.controls.submitAction(virtualStations[0].id,'4')
  demo.controls.advance(photo.created_at+250);demo.controls.advance(photo.created_at+600);demo.controls.advance(photo.created_at+1200)
  assert.equal(demo.controls.tasks(virtualStations[0].id)[0].result.saved,4)
  const afterConfig=demo.controls.config(virtualStations[0].id)
  assert.equal(afterConfig.version,2);assert.equal(afterConfig.sample_s,45);assert.deepEqual(afterConfig.photo_plan,[120,600])
  assert.deepEqual(real.counts(id),countBefore)
  const simCountAfter=sim.counts(virtualStations[0].id)
  assert.ok(simCountAfter.messages>=simCountBefore.messages)
  const wrongSite=await request(handler,'POST',`/api/simulation/action?id=${id}`,'operation=4',{'origin':'http://localhost:13381','content-type':'application/x-www-form-urlencoded'})
  assert.equal(wrongSite.status,404)
  const mapPage=await request(handler,'GET','/map')
  assert.equal(mapPage.status,200)
  assert.match(mapPage.body,/场馆默认位置 · 无设备定位/)
  assert.match(mapPage.body,/36\.160000°/)
  const keyed=dashboardHandler({config:{...realConfig,map:{tiandituKey:'a'.repeat(32)}},store:real,broker:fakeBroker,simulation:demo.controls,log:console.error})
  const analysisPage=await request(keyed,'GET','/map')
  assert.equal(analysisPage.status,200)
  for (const id of ['map-select','map-view','map-clear','terrain-panel','terrain-canvas']) assert.ok(analysisPage.body.includes(`id="${id}"`),id)
  assert.ok(analysisPage.body.includes('/static/terrain.js'))
  assert.ok(analysisPage.body.includes('"analysis":true,"live":true'))
  const mapScript=await request(keyed,'GET','/static/map-client.js')
  assert.equal(mapScript.status,200)
  assert.match(mapScript.body,/if \(!data\.analysis\) return/)
  assert.doesNotMatch(mapScript.body,/if \(!data\.demo\) return/)
  assert.equal((await request(keyed,'GET','/static/terrain.js')).status,200)
  const map=await request(handler,'GET','/api/demo-map')
  assert.equal(map.status,200)
  const points=JSON.parse(map.body).stations
  assert.ok(points.some(p=>p.id===id&&p.source==='venue-default-approximate'))
  assert.ok(points.some(p=>p.id===virtualStations[0].id&&p.source==='simulated'))
})
