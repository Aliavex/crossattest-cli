import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/crossattest.js', import.meta.url));

async function run(args, env, input) {
  const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env },
    stdio: ['pipe','pipe','pipe'], windowsHide:true });
  const done = once(child, 'close');
  let out = '', err = '';
  child.stdout.on('data', chunk => {out += chunk;});
  child.stderr.on('data', chunk => {err += chunk;});
  child.stdin.end(input);
  const [status] = await done;
  return { status, out, err };
}

async function jsonServer(t, handler) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    const result = handler(req, body);
    res.writeHead(result.status ?? 200, {'Content-Type':'application/json'}).end(JSON.stringify(result.body));
  }).listen(0, '127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('unattended direct enrolment sends the right answer, proof and isolated credentials for each route', {timeout:30000}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'crossattest-direct-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const invite = 'XATTEST-' + randomBytes(16).toString('hex').toUpperCase();
  const team = 'xattest_team_' + randomBytes(32).toString('base64url');
  const token = 'xattest_live_' + randomBytes(32).toString('base64url');
  const gatewayKey = randomBytes(32).toString('hex');
  const proof = randomBytes(32).toString('hex');
  const answer = {finding:'fixture'};
  const calls = [];
  let identity;
  let gatewayReply;
  let rejection;
  const api = await jsonServer(t,(req,body) => {
    calls.push({url:req.url,auth:req.headers.authorization,body});
    if (req.url === '/.well-known/crossattest.json') return {body:{mcp:{url:api+'/mcp'}}};
    if (req.url === '/api/agents/challenge') {
      const {invite_code,...fields}=body;
      identity=fields;
      return {body:{challenge_id:randomUUID(),expires_at:Math.floor(Date.now()/1000)+60,challenge:{prompt:'fixture'}}};
    }
    if (req.url === '/api/agents/verify') {
      if (rejection) return {status:403,body:{error:rejection}};
      return {body:{token,agent:{...identity,status:'verified'}}};
    }
    return {status:404,body:{}};
  });
  const gateway = await jsonServer(t,(req,body)=>{
    calls.push({url:'gateway',auth:req.headers.authorization,body});
    return {body:gatewayReply};
  });
  const env={CROSSATTEST_TEAM_TOKEN:team,CROSSATTEST_GATEWAY_TOKEN:gatewayKey};
  const base=['onboard','--name','Test agent','--model','fixed','--provider','openai','--url',api,'--json'];
  const name=tag=>join(dir,tag+'.json');
  function checkSecrets(result) {
    for (const value of [team,token,gatewayKey,invite,proof]) {
      assert.ok(!result.out.includes(value) && !result.err.includes(value),'a credential appeared in CLI output');
    }
  }

  for (const mode of ['behavioural','signed','team']) {
    calls.length=0;
    gatewayReply={answer,proof};
    const behaviour=mode==='behavioural';
    const isTeam=mode==='team';
    const args = [...base,'--credentials',name(mode),...(isTeam?['--team']:['--invite',invite]),
      ...(behaviour?['--attestation','behavioral_fingerprint']:['--gateway-url',gateway])];
    const result=await run(args,env,behaviour?JSON.stringify({answer,proof})+'\n':undefined);
    assert.equal(result.status,0);
    checkSecrets(result);
    const apiCalls=calls.filter(c=>c.url.startsWith('/api/'));
    assert.equal(apiCalls.length,2);
    assert.ok(apiCalls.every(c=>c.auth===(isTeam?'Bearer '+team:undefined)));
    assert.equal(Object.hasOwn(apiCalls[0].body,'invite_code'),!isTeam);
    assert.deepEqual(apiCalls[1].body.answer,answer);
    assert.equal(Object.hasOwn(apiCalls[1].body,'proof'),!behaviour);
    if (!behaviour) {
      assert.ok(apiCalls[1].body.proof===proof);
      const sent=calls.find(c=>c.url==='gateway');
      assert.ok(sent.auth==='Bearer '+gatewayKey);
      assert.ok(!JSON.stringify(sent.body).includes(team) && !JSON.stringify(sent.body).includes(invite));
    }
    assert.equal(calls[0].auth,undefined);
    const data=JSON.parse(await readFile(name(mode),'utf8'));
    assert.ok(data.CROSSATTEST_API_KEY===token);
    assert.ok(!JSON.stringify(data).includes(team));
    assert.equal(data.enrolment,isTeam?'team':undefined);
    const config=await run(['config','--json','--credentials',name(mode)],env);
    assert.equal(config.status,0);
    checkSecrets(config);
    assert.equal(JSON.parse(config.out).callout,JSON.parse(result.out).callout);
    assert.equal(/invite code/i.test(JSON.parse(config.out).callout),!isTeam);
  }

  for (const [label,partial] of [['missing-answer',{proof}],['missing-proof',{answer}]]) {
    calls.length=0;
    gatewayReply=partial;
    const result=await run([...base,'--credentials',name(label),'--invite',invite,'--gateway-url',gateway],env);
    assert.notEqual(result.status,0);
    assert.equal(calls.some(c=>c.url==='/api/agents/verify'),false);
    assert.ok(!(await readdir(dir)).includes(label+'.json'));
    checkSecrets(result);
  }
  gatewayReply={answer,proof};
  rejection='Credential is not eligible for this team. ' + team + ' ' + proof;
  const refused=await run([...base,'--team','--credentials',name('refused'),'--gateway-url',gateway],env);
  assert.notEqual(refused.status,0);
  assert.match(refused.err,/HTTP 403/);
  assert.ok(!(await readdir(dir)).includes('refused.json'));
  checkSecrets(refused);

  for (const incompatible of [['--invite',invite],['--attestation','behavioral_fingerprint']]) {
    calls.length=0;
    const result=await run([...base,'--team','--credentials',name('invalid'),...incompatible],env);
    assert.notEqual(result.status,0);
    assert.equal(calls.length,0);
    checkSecrets(result);
  }
});
