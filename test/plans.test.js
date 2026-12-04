'use strict';
// Adapted reference tests. Pagination/filtering now belong to the database repository.
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createPlansService,parseQuery}=require('../src/modules/goals/services/plans.service');
const {createPlansRepository}=require('../src/modules/goals/services/plans.repository');
const {createPlansController}=require('../src/modules/goals/controllers/plans.controller');
const {registerPlanReads}=require('../src/modules/goals/routes/plans.routes');
const rows=[{id:'a',title:'Banking',status:'active',description:'Delivery',startDate:'2027-01-01',endDate:'2027-06-30',visibleObjectives:4,canViewDetails:true,approvalRequired:true,graceDays:5,version:2,secret:'hidden'},{id:'b',title:'Development',status:'draft',canViewDetails:true},{id:'c',title:'Digital',status:'active',canViewDetails:true}];
const actor={id:'u'};
const repo={
  async listAuthorized(a,q) {
    const all=a.id==='u'?rows:[];
    const summary={total:all.length,draft:0,active:0,closed:0,archived:0};
    for(const row of all) summary[row.status]++;
    const matched=all.filter(p=>(q.status==='all'||p.status===q.status)
      && `${p.title} ${p.description??''}`.toLowerCase().includes(q.search.toLowerCase()))
      .sort((a,b)=>a.title.localeCompare(b.title)||a.id.localeCompare(b.id));
    return {plans:matched.slice((q.page-1)*q.limit,q.page*q.limit),summary,total:matched.length};
  },
  findAuthorized:async(a,id)=>a.id==='u'?rows.find(p=>p.id===id):null,
  canCreate:async a=>a.id==='u',isValidId:id=>/^[a-z]$/.test(id),
};
const s=createPlansService(repo);
test('all authorized totals independent of pagination',async()=>{const d=await s.list(actor,{limit:'1'});assert.equal(d.plans.length,1);assert.equal(d.summary.total,3);assert.equal(d.summary.active,2);assert.equal(d.pagination.total,3)});
test('literal search and status',async()=>{assert.equal((await s.list(actor,{search:'BANK',status:'active'})).pagination.total,1);assert.equal((await s.list(actor,{search:'.*'})).pagination.total,0)});
test('invalid filters and limits',()=>{for(const q of [{status:'x'},{status:null},{search:null},{limit:'0'},{limit:'101'},{search:[]},{page:'1.2'},{page:'100001'},{limit:true}])assert.throws(()=>parseQuery(q),{statusCode:400})});
test('details project only allowed fields',async()=>{const p=await s.detail(actor,'a');assert.equal(p.graceDays,5);assert.equal(p.secret,undefined);assert.equal((await s.detail(actor,'b')).visibleObjectives,null)});
test('missing and inaccessible details indistinguishable',async()=>{await assert.rejects(s.detail({id:'other'},'a'),{statusCode:404});await assert.rejects(s.detail(actor,'z'),{statusCode:404})});
test('unauthenticated access rejected',async()=>{await assert.rejects(s.list(null,{}),{statusCode:401});await assert.rejects(s.detail(null,'a'),{statusCode:401})});
test('invalid ID rejected',async()=>assert.rejects(s.detail(actor,'bad!'),{statusCode:400}));
test('empty population and capability',async()=>{const d=await s.list({id:'other'},{});assert.equal(d.summary.total,0);assert.equal(d.access.createPlan,false)});
test('repository refuses absent or empty filter',async()=>{for(const filter of [null,{},[],undefined]){const r=createPlansRepository({GoalPlan:{aggregate(){throw Error('must not query')},findOne(){throw Error('must not query')}},planReadFilter:async()=>filter});assert.deepEqual((await r.listAuthorized(actor,parseQuery())).plans,[]);assert.equal(await r.findAuthorized(actor,'a'),null)}});
test('repository intersects detail ID and authorization filter',async()=>{let filter;const r=createPlansRepository({GoalPlan:{findOne(f){filter=f;return{select(){return this},lean(){return this},exec:async()=>null}}},planReadFilter:async()=>({organizationId:'org'})});await r.findAuthorized(actor,'a');assert.deepEqual(filter,{$and:[{organizationId:'org'},{_id:'a'}]})});
test('controller returns expected envelope and forwards domain error to existing middleware',async()=>{const c=createPlansController({service:s,resolveActor:async()=>actor});const res={set(){},status(n){this.code=n;return this},json(body){this.body=body;return this}};await c.list({query:{}},res,e=>{throw e});assert.equal(res.code,200);assert.equal(res.body.success,true);let error;await c.detail({params:{planId:'z'}},res,e=>{error=e});assert.equal(error.statusCode,404)});
test('both routes use authentication',()=>{const calls=[];const auth=()=>{},c={list:()=>{},detail:()=>{}};registerPlanReads({get(...args){calls.push(args)}},auth,c);assert.equal(calls.length,2);assert.ok(calls.every(x=>x[1]===auth))});
