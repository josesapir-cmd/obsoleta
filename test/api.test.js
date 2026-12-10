'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { fetchPreview } = require('../preview');

let server;
let base;
let site;
let siteUrl;
let uploadDir;
let cookieOf;

function client() {
  let cookie = '';
  const call = async (method, url, body, headers = { 'X-Requested-With': 'obsoleta' }) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', cookie, ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  call.cookie = () => cookie;
  return call;
}

async function login() {
  const res = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'obsoleta' },
    body: JSON.stringify({ email: 'ana@example.com', password: cookieOf.password }),
  });
  return res.headers.get('set-cookie').split(';')[0];
}

before(async () => {
  uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsoleta-test-'));
  cookieOf = { password: 'senha-da-ana-123' };
  site = http.createServer((req, res) => {
    if (req.url === '/redir') return res.writeHead(302, { Location: '/pagina' }).end();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<html><head><title>Fallback</title>
      <meta property="og:title" content="Livraria &amp; Caf&#233;">
      <meta content='Um lugar "bom"' property='og:description'>
      <meta property="og:image" content="https://cdn.example.com/capa.jpg">
      <meta property="og:site_name" content="Exemplo"></head></html>`);
  }).listen(0);
  await new Promise((r) => site.once('listening', r));
  siteUrl = `http://127.0.0.1:${site.address().port}`;
  const app = createApp({
    dbPath: ':memory:',
    uploadDir,
    filesDir: `${uploadDir}-arquivos`,
    previewAllowPrivate: true,
    admin: { name: 'Ana', email: 'ana@example.com', password: 'senha-da-ana-123' },
  });
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(() => {
  server.close();
  site.close();
  fs.rmSync(uploadDir, { recursive: true, force: true });
  fs.rmSync(`${uploadDir}-arquivos`, { recursive: true, force: true });
});

test('exige login e o cabeçalho anti-CSRF', async () => {
  const anon = client();
  assert.equal((await anon('GET', '/state')).status, 401);
  assert.equal((await anon('POST', '/login', { email: 'ana@example.com', password: 'senha-da-ana-123' }, {})).status, 403);
  assert.equal((await anon('POST', '/login', { email: 'ana@example.com', password: 'errada' })).status, 401);
});

test('fluxo de tarefas, referências e permissões', async () => {
  const ana = client();
  assert.equal((await ana('POST', '/login', { email: 'ANA@example.com', password: 'senha-da-ana-123' })).status, 200);

  // pessoas: só admin cria; senha curta é recusada
  assert.equal((await ana('POST', '/users', { name: 'Beto', email: 'beto@example.com', password: 'curta' })).status, 400);
  const beto = (await ana('POST', '/users', { name: 'Beto', email: 'beto@example.com', password: 'senha-do-beto-123' })).body.id;
  const b = client();
  assert.equal((await b('POST', '/login', { email: 'beto@example.com', password: 'senha-do-beto-123' })).status, 200);
  assert.equal((await b('GET', '/users')).status, 403);
  assert.equal((await b('POST', '/users', { name: 'X', email: 'x@example.com', password: 'senha-qualquer-1' })).status, 403);

  // categorias e tarefas
  const c1 = (await ana('POST', '/categories', { name: 'Jurídico' })).body.id;
  const c2 = (await ana('POST', '/categories', { name: 'Ponto' })).body.id;
  const t1 = (await b('POST', '/tasks', { category_id: c1, title: 'Abrir CNPJ', assignees: [beto] })).body.id;
  const t2 = (await b('POST', '/tasks', { category_id: c1, title: 'Contrato social' })).body.id;
  const t3 = (await b('POST', '/tasks', { category_id: c2, title: 'Visitar imóveis' })).body.id;
  assert.equal((await b('POST', '/tasks', { category_id: 999, title: 'x' })).status, 400);
  assert.equal((await b('PATCH', `/tasks/${t1}`, { status: 'inventado' })).status, 400);

  // mover t3 para antes de t2 em c1
  assert.equal((await b('PATCH', `/tasks/${t3}`, { category_id: c1, before_id: t2, status: 'doing' })).status, 200);
  let s = (await ana('GET', '/state')).body;
  assert.deepEqual(s.tasks.filter((t) => t.category_id === c1).map((t) => t.id), [t1, t3, t2]);
  assert.equal(s.tasks.find((t) => t.id === t3).status, 'doing');
  assert.deepEqual(s.tasks.find((t) => t.id === t1).assignees, [beto]);

  // categoria com tarefas não pode ser excluída; reordenação funciona
  assert.equal((await ana('DELETE', `/categories/${c1}`)).status, 409);
  assert.equal((await ana('DELETE', `/categories/${c2}`)).status, 200);
  const c3 = (await ana('POST', '/categories', { name: 'Acervo' })).body.id;
  await ana('PATCH', `/categories/${c3}`, { position: 0, color: 'azul' });
  s = (await ana('GET', '/state')).body;
  assert.deepEqual(s.categories.map((c) => c.id), [c3, c1]);

  // referências: só http(s)
  const th = (await ana('POST', '/themes', { name: 'Fornecedores' })).body.id;
  assert.equal((await ana('POST', '/refs', { theme_id: th, title: 'x', url: 'javascript:alert(1)' })).status, 400);
  const r = await ana('POST', '/refs', { theme_id: th, title: 'Distribuidora', url: 'exemplo.com.br/catalogo' });
  assert.equal(r.status, 201);
  s = (await ana('GET', '/state')).body;
  assert.equal(s.refs[0].url, 'https://exemplo.com.br/catalogo');

  // desativar encerra a sessão; admin não se rebaixa
  assert.equal((await ana('PATCH', `/users/${beto}`, { active: false })).status, 200);
  assert.equal((await b('GET', '/state')).status, 401);
  assert.equal((await b('POST', '/login', { email: 'beto@example.com', password: 'senha-do-beto-123' })).status, 401);
  const anaId = (await ana('GET', '/me')).body.id;
  assert.equal((await ana('PATCH', `/users/${anaId}`, { is_admin: false })).status, 400);

  // troca de senha
  assert.equal((await ana('POST', '/me/password', { current: 'errada', next: 'nova-senha-da-ana' })).status, 400);
  assert.equal((await ana('POST', '/me/password', { current: 'senha-da-ana-123', next: 'nova-senha-da-ana' })).status, 200);
  assert.equal((await ana('GET', '/me')).status, 200);
  cookieOf.password = 'nova-senha-da-ana';
});

test('prévia de link: lê Open Graph e recusa destinos internos', async () => {
  const p = await fetchPreview(`${siteUrl}/redir`, { allowPrivate: true });
  assert.deepEqual(p, { title: 'Livraria & Café', description: 'Um lugar "bom"', image: 'https://cdn.example.com/capa.jpg', site: 'Exemplo' });
  assert.equal(await fetchPreview(`${siteUrl}/pagina`), null);
  assert.equal(await fetchPreview('http://localhost/'), null);
  assert.equal(await fetchPreview('http://[::1]/'), null);
  assert.equal(await fetchPreview('http://169.254.169.254/latest/meta-data/'), null);
  assert.equal(await fetchPreview('http://[::ffff:127.0.0.1]/'), null);
});

test('referência guarda a prévia e aceita imagens', async () => {
  const cookie = await login();
  const call = async (method, url, body, type = 'application/json') => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': type, 'X-Requested-With': 'obsoleta', cookie },
      body: type === 'application/json' && body ? JSON.stringify(body) : body,
    });
    return res;
  };
  const th = (await (await call('POST', '/themes', { name: 'Inspirações' })).json()).id;
  const ref = (await (await call('POST', '/refs', { theme_id: th, title: 'Vitrine', url: `${siteUrl}/pagina` })).json()).id;
  let s = await (await call('GET', '/state')).json();
  assert.equal(s.refs.find((r) => r.id === ref).preview_title, 'Livraria & Café');

  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  assert.equal((await call('POST', `/refs/${ref}/images`, '<svg onload=alert(1)>', 'image/svg+xml')).status, 400);
  assert.equal((await call('POST', `/refs/${ref}/images`, Buffer.alloc(11 * 1024 * 1024), 'image/png')).status, 413);
  const up = await call('POST', `/refs/${ref}/images`, png, 'image/png');
  assert.equal(up.status, 201);
  const imgId = (await up.json()).id;
  s = await (await call('GET', '/state')).json();
  assert.deepEqual(s.refs.find((r) => r.id === ref).images, [imgId]);

  // reações: liga, desliga, recusa emoji fora da lista
  const react = (emoji) => call('POST', `/images/${imgId}/reactions`, { emoji });
  assert.deepEqual(await (await react('❤️')).json(), { on: true });
  await react('👍');
  assert.deepEqual(await (await react('👍')).json(), { on: false });
  assert.equal((await react('💩')).status, 400);
  assert.equal((await call('POST', '/images/99999/reactions', { emoji: '👍' })).status, 404);
  s = await (await call('GET', '/state')).json();
  assert.deepEqual(s.reactions, { [imgId]: { '❤️': [1] } });

  const got = await call('GET', `/images/${imgId}`);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), png);
  assert.equal((await fetch(`${base}/images/${imgId}`)).status, 401);

  assert.equal(fs.readdirSync(uploadDir).length, 1);
  assert.equal((await call('DELETE', `/refs/${ref}`)).status, 200);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.readdirSync(uploadDir).length, 0);
  assert.equal((await call('GET', `/images/${imgId}`)).status, 404);
  assert.deepEqual((await (await call('GET', '/state')).json()).reactions, {});
});

test('bloqueia após tentativas repetidas de login', async () => {
  const c = client();
  let last;
  for (let i = 0; i < 9; i++) last = await c('POST', '/login', { email: 'ninguem@example.com', password: 'x' });
  assert.equal(last.status, 429);
});

test('comentários, menções e permissão de exclusão', async () => {
  const ana = client();
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  await ana('POST', '/users', { name: 'Caio', email: 'caio@example.com', password: 'senha-do-caio-123' });
  const caioFull = (await ana('POST', '/users', { name: 'Caio Reis', email: 'caioreis@example.com', password: 'senha-do-caio-456' })).body.id;
  const caio = client();
  await caio('POST', '/login', { email: 'caioreis@example.com', password: 'senha-do-caio-456' });

  const cat = (await ana('POST', '/categories', { name: 'Obra' })).body.id;
  const task = (await ana('POST', '/tasks', { category_id: cat, title: 'Orçar estantes' })).body.id;
  assert.equal((await ana('POST', '/comments', { kind: 'task', id: 99999, body: 'x' })).status, 404);
  assert.equal((await ana('POST', '/comments', { kind: 'users', id: 1, body: 'x' })).status, 400);
  assert.equal((await ana('POST', '/comments', { kind: 'task', id: task, body: '  ' })).status, 400);

  // "@Caio Reis" menciona só o nome mais longo; "@Ana" (a própria autora) não gera menção
  const c1 = (await ana('POST', '/comments', { kind: 'task', id: task, body: 'Oi @caio reis, vê isso? cc @Ana email@caio.com' })).body.id;
  let s = (await caio('GET', '/state')).body;
  assert.deepEqual(s.mentions.map((m) => [m.comment_id, m.kind, m.target_id]), [[c1, 'task', task]]);
  assert.equal(s.tasks.find((t) => t.id === task).comments, 1);
  assert.equal((await ana('GET', '/state')).body.mentions.length, 0);
  const caioShort = client();
  await caioShort('POST', '/login', { email: 'caio@example.com', password: 'senha-do-caio-123' });
  assert.equal((await caioShort('GET', '/state')).body.mentions.length, 0);

  assert.equal((await caio('GET', `/comments?kind=task&id=${task}`)).body.length, 1);
  await caio('POST', '/comments/seen', { kind: 'task', id: task });
  assert.equal((await caio('GET', '/state')).body.mentions.length, 0);

  // reações em comentários
  assert.deepEqual((await caio('POST', `/comments/${c1}/reactions`, { emoji: '👍' })).body, { on: true });
  await ana('POST', `/comments/${c1}/reactions`, { emoji: '👍' });
  await ana('POST', `/comments/${c1}/reactions`, { emoji: '😂' });
  assert.deepEqual((await ana('POST', `/comments/${c1}/reactions`, { emoji: '😂' })).body, { on: false });
  assert.equal((await ana('POST', `/comments/${c1}/reactions`, { emoji: 'x' })).status, 400);
  assert.equal((await ana('POST', '/comments/99999/reactions', { emoji: '👍' })).status, 404);
  const listed = (await ana('GET', `/comments?kind=task&id=${task}`)).body;
  assert.deepEqual(Object.keys(listed[0].reactions), ['👍']);
  assert.equal(listed[0].reactions['👍'].length, 2);

  // só o autor ou admin exclui
  assert.equal((await caio('DELETE', `/comments/${c1}`)).status, 403);
  const c2 = (await caio('POST', '/comments', { kind: 'task', id: task, body: 'Vejo sim' })).body.id;
  assert.equal((await ana('DELETE', `/comments/${c2}`)).status, 200);

  // excluir a tarefa leva os comentários junto
  await ana('DELETE', `/tasks/${task}`);
  assert.equal((await ana('GET', `/comments?kind=task&id=${task}`)).status, 404);
  assert.equal(caioFull > 0, true);
});

test('passkeys: desafio é emitido e respostas inválidas são recusadas', async () => {
  const anon = client();
  const opt = await anon('POST', '/passkeys/login/options', {});
  assert.equal(opt.status, 200);
  assert.equal(opt.body.options.rpId, '127.0.0.1');
  assert.ok(opt.body.options.challenge.length > 20);
  const fake = { id: 'abc', rawId: 'abc', type: 'public-key', response: {} };
  assert.equal((await anon('POST', '/passkeys/login/verify', { flow: opt.body.flow, response: fake })).status, 401);
  // o desafio vale uma vez só
  assert.equal((await anon('POST', '/passkeys/login/verify', { flow: opt.body.flow, response: fake })).status, 400);
  assert.equal((await anon('POST', '/passkeys/register/options', {})).status, 401);

  const ana = client();
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  const reg = await ana('POST', '/passkeys/register/options', {});
  assert.equal(reg.body.options.user.name, 'ana@example.com');
  assert.equal((await ana('POST', '/passkeys/register/verify', { flow: reg.body.flow, response: fake })).status, 400);
  // um desafio de login não serve para cadastrar
  const other = await anon('POST', '/passkeys/login/options', {});
  assert.equal((await ana('POST', '/passkeys/register/verify', { flow: other.body.flow, response: fake })).status, 400);
  assert.deepEqual((await ana('GET', '/passkeys')).body, []);
});

test('arquivos: envio, download seguro, mover, excluir e backup', async () => {
  const cookie = await login();
  const call = (method, url, body, headers = {}) =>
    fetch(base + url, {
      method,
      headers: { 'X-Requested-With': 'obsoleta', cookie, ...(body && !headers['X-File-Name'] ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body && !headers['X-File-Name'] ? JSON.stringify(body) : body,
    });
  const f1 = (await (await call('POST', '/folders', { name: 'Contratos' })).json()).id;
  const f2 = (await (await call('POST', '/folders', { name: 'Sócios' })).json()).id;

  const up = (name, body) => call('POST', `/folders/${f1}/files`, body, { 'X-File-Name': encodeURIComponent(name) });
  assert.equal((await up('vazio.txt', Buffer.alloc(0))).status, 400);
  assert.equal((await call('POST', `/folders/${f1}/files`, Buffer.from('x'), { 'X-File-Name': '%E0%A4%A' })).status, 400);
  const pdf = (await (await up('Contrato de aluguel – loja.pdf', Buffer.from('%PDF-1.4 teste'))).json()).id;
  const html = (await (await up('../../pagina.html', Buffer.from('<script>alert(1)</script>'))).json()).id;

  let s = await (await call('GET', '/state')).json();
  assert.deepEqual(s.files.map((f) => f.name).sort(), ['....pagina.html', 'Contrato de aluguel – loja.pdf']);

  // PDF abre no navegador; HTML nunca é servido como página
  const a = await call('GET', `/files/${pdf}`);
  assert.equal(a.headers.get('content-type'), 'application/pdf');
  assert.match(a.headers.get('content-disposition'), /^inline; .*filename\*=UTF-8''Contrato%20de%20aluguel/);
  assert.equal(await a.text(), '%PDF-1.4 teste');
  assert.match((await call('GET', `/files/${pdf}?download`)).headers.get('content-disposition'), /^attachment/);
  const h = await call('GET', `/files/${html}`);
  assert.equal(h.headers.get('content-type'), 'application/octet-stream');
  assert.match(h.headers.get('content-disposition'), /^attachment/);
  assert.equal((await fetch(`${base}/files/${pdf}`)).status, 401);

  // renomear e mover; pasta com arquivos não é excluída
  assert.equal((await call('PATCH', `/files/${pdf}`, { name: 'Aluguel.pdf', folder_id: f2 })).status, 200);
  s = await (await call('GET', '/state')).json();
  assert.deepEqual(s.files.find((f) => f.id === pdf), { ...s.files.find((f) => f.id === pdf), name: 'Aluguel.pdf', folder_id: f2 });
  assert.equal((await call('DELETE', `/folders/${f2}`)).status, 409);

  // backup: gzip com o banco e os arquivos
  const bk = await call('GET', '/backup');
  assert.equal(bk.status, 200);
  const tar = require('node:zlib').gunzipSync(Buffer.from(await bk.arrayBuffer()));
  const names = [];
  for (let off = 0; off + 512 <= tar.length; ) {
    const name = tar.toString('utf8', off, off + 100).replace(/\0.*$/, '');
    if (!name) break;
    const size = parseInt(tar.toString('ascii', off + 124, off + 135), 8);
    names.push(name);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  assert.equal(names[0], 'obsoleta.db');
  assert.equal(names.filter((n) => n.startsWith('files/')).length, 2);
  assert.equal(tar.toString('latin1', 512, 528), 'SQLite format 3\0');

  assert.equal((await call('DELETE', `/files/${html}`)).status, 200);
  assert.equal((await call('GET', `/files/${html}`)).status, 404);
});

test('novidades: registra o que os outros fizeram e marca como visto', async () => {
  const ana = client();
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  await ana('POST', '/users', { name: 'Dora', email: 'dora@example.com', password: 'senha-da-dora-123' });
  const dora = client();
  await dora('POST', '/login', { email: 'dora@example.com', password: 'senha-da-dora-123' });
  // quem acabou de chegar começa sem pendências
  assert.equal((await dora('GET', '/state')).body.activity_unread, 0);
  await ana('POST', '/activity/seen', {});

  const cat = (await dora('POST', '/categories', { name: 'Marketing' })).body.id;
  const task = (await dora('POST', '/tasks', { category_id: cat, title: 'Criar logo' })).body.id;
  await dora('PATCH', `/tasks/${task}`, { status: 'done' });
  await dora('PATCH', `/tasks/${task}`, { before_id: null }); // só reordenar não gera novidade
  await dora('POST', '/comments', { kind: 'task', id: task, body: 'Ficou pronto' });
  const th = (await dora('POST', '/themes', { name: 'Marca' })).body.id;
  const ref = (await dora('POST', '/refs', { theme_id: th, title: 'Paleta' })).body.id;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  for (let i = 0; i < 3; i++) {
    await fetch(`${base}/refs/${ref}/images`, { method: 'POST', headers: { 'X-Requested-With': 'obsoleta', 'Content-Type': 'image/png', cookie: dora.cookie() }, body: png });
  }

  // a autora não é notificada das próprias ações
  assert.equal((await dora('GET', '/state')).body.activity_unread, 0);
  assert.equal((await ana('GET', '/state')).body.activity_unread, 7);
  const feed = (await ana('GET', '/activity')).body;
  assert.deepEqual(
    feed.slice(0, 7).map((a) => a.text),
    ['anexou imagens à referência', 'adicionou a referência', 'criou o tema', 'comentou em', 'concluiu a tarefa', 'criou a tarefa', 'criou a categoria']
  );
  assert.ok(feed.slice(0, 7).every((a) => a.unread));
  assert.equal(feed[3].detail, 'Ficou pronto');
  assert.equal(feed[3].target_id, task);

  await ana('POST', '/activity/seen', {});
  assert.equal((await ana('GET', '/state')).body.activity_unread, 0);
  assert.ok((await ana('GET', '/activity')).body.every((a) => !a.unread));
});

test('dependências entre tarefas: sem ciclos, e concluir avisa o que liberou', async () => {
  const ana = client();
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  const dora = client();
  await dora('POST', '/login', { email: 'dora@example.com', password: 'senha-da-dora-123' });
  await dora('POST', '/activity/seen', {});
  const cat = (await ana('POST', '/categories', { name: 'Abertura' })).body.id;
  const mk = async (title) => (await ana('POST', '/tasks', { category_id: cat, title })).body.id;
  const contrato = await mk('Contrato social');
  const cnpj = await mk('Abrir CNPJ');
  const conta = await mk('Abrir conta PJ');

  assert.equal((await ana('PATCH', `/tasks/${cnpj}`, { depends_on: [contrato] })).status, 200);
  assert.equal((await ana('PATCH', `/tasks/${conta}`, { depends_on: [cnpj] })).status, 200);
  assert.equal((await ana('PATCH', `/tasks/${cnpj}`, { depends_on: [cnpj] })).status, 400);
  assert.equal((await ana('PATCH', `/tasks/${cnpj}`, { depends_on: [99999] })).status, 400);
  // ciclo indireto: contrato -> conta -> cnpj -> contrato
  const cyc = await ana('PATCH', `/tasks/${contrato}`, { depends_on: [conta] });
  assert.equal(cyc.status, 400);
  assert.match(cyc.body.error, /circular/);

  const s = (await ana('GET', '/state')).body;
  assert.deepEqual(s.tasks.find((t) => t.id === cnpj).depends_on, [contrato]);
  assert.deepEqual(s.tasks.find((t) => t.id === contrato).depends_on, []);

  await ana('PATCH', `/tasks/${contrato}`, { status: 'done' });
  const feed = (await dora('GET', '/activity')).body;
  assert.equal(feed[0].text, 'concluiu a tarefa');
  assert.equal(feed[0].detail, 'Liberou: Abrir CNPJ');

  // excluir uma tarefa remove as dependências ligadas a ela
  await ana('DELETE', `/tasks/${cnpj}`);
  assert.deepEqual((await ana('GET', '/state')).body.tasks.find((t) => t.id === conta).depends_on, []);
});

test('atualização ao vivo: avisa quem está conectado quando algo muda', async () => {
  const ana = client();
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  assert.equal((await fetch(`${base}/events`)).status, 401);
  const ac = new AbortController();
  const res = await fetch(`${base}/events`, { headers: { cookie: ana.cookie() }, signal: ac.signal });
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const until = async (re) => {
    while (!re.test(buf)) buf += dec.decode((await reader.read()).value);
  };
  await until(/event: hello\ndata: [a-f0-9]{12}\n\n/);
  await ana('GET', '/state'); // leitura não avisa
  await ana('POST', '/categories', { name: 'Ao vivo' });
  await until(/event: change/);
  assert.equal(buf.match(/event: change/g).length, 1);
  ac.abort();
});

test('busca em comentários ignora acentos e exige todos os termos', async () => {
  const ana = client();
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  const cat = (await ana('POST', '/categories', { name: 'Busca' })).body.id;
  const task = (await ana('POST', '/tasks', { category_id: cat, title: 'Alvará' })).body.id;
  await ana('POST', '/comments', { kind: 'task', id: task, body: 'A prefeitura pediu a certidão de ocupação do imóvel' });
  const find = async (text) => (await ana('GET', `/search?q=${encodeURIComponent(text)}`)).body;
  assert.equal((await find('CERTIDAO ocupacao')).length, 1);
  assert.equal((await find('certidão'))[0].target_id, task);
  assert.equal((await find('certidão bombeiros')).length, 0);
  assert.deepEqual(await find('   '), []);
  assert.equal((await fetch(`${base}/search?q=x`)).status, 401);
});

test('conta corrente: lançar, permissões, anexos e acerto', async () => {
  const ana = client(); // admin
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  const dora = client();
  await dora('POST', '/login', { email: 'dora@example.com', password: 'senha-da-dora-123' });
  const caio = client();
  await caio('POST', '/login', { email: 'caioreis@example.com', password: 'senha-do-caio-456' });
  const doraId = (await dora('GET', '/me')).body.id;

  assert.equal((await dora('POST', '/expenses', { date: '2026-11-20', description: 'Taxa da junta', amount_cents: 0 })).status, 400);
  assert.equal((await dora('POST', '/expenses', { date: '2026-11-20', description: 'Taxa da junta', amount_cents: 12.5 })).status, 400);
  assert.equal((await dora('POST', '/expenses', { description: 'Sem data', amount_cents: 100 })).status, 400);
  const e1 = (await dora('POST', '/expenses', { date: '2026-11-20', description: 'Taxa da junta', amount_cents: 23450 })).body.id;
  const e2 = (await caio('POST', '/expenses', { date: '2026-11-21', description: 'Contador', amount_cents: 80000, paid_by: doraId })).body.id;

  let s = (await ana('GET', '/state')).body;
  assert.equal(s.expenses.find((e) => e.id === e1).paid_by, doraId);
  assert.equal(s.expenses.filter((e) => e.paid_by === doraId).reduce((n, e) => n + e.amount_cents, 0), 103450);

  // Caio lançou e2 (pode editar), mas não tem nada a ver com e1
  assert.equal((await caio('PATCH', `/expenses/${e1}`, { amount_cents: 1 })).status, 403);
  assert.equal((await caio('DELETE', `/expenses/${e1}`)).status, 403);
  assert.equal((await caio('PATCH', `/expenses/${e2}`, { amount_cents: 85000 })).status, 200);
  assert.equal((await caio('PATCH', `/expenses/${e2}`, { settled: true })).status, 403);
  const feed = (await ana('GET', '/activity')).body;
  assert.equal(feed[0].text, 'alterou o gasto');
  assert.match(feed[0].detail, /valor de R\$ 800,00 para R\$ 850,00/);

  // anexos
  const up = (who, id) =>
    fetch(`${base}/expenses/${id}/files`, { method: 'POST', headers: { 'X-Requested-With': 'obsoleta', 'X-File-Name': 'recibo.pdf', cookie: who.cookie() }, body: Buffer.from('%PDF recibo') });
  assert.equal((await up(caio, e1)).status, 403);
  const fileId = (await (await up(dora, e1)).json()).id;
  s = (await ana('GET', '/state')).body;
  assert.deepEqual(s.expenses.find((e) => e.id === e1).files, [{ id: fileId, name: 'recibo.pdf', size: 11 }]);
  const got = await fetch(`${base}/expense-files/${fileId}`, { headers: { cookie: caio.cookie() } });
  assert.equal(await got.text(), '%PDF recibo');
  assert.equal((await fetch(`${base}/expense-files/${fileId}`)).status, 401);
  assert.equal((await caio('DELETE', `/expense-files/${fileId}`)).status, 403);

  // acerto: só admin; depois disso o gasto fica travado para quem não é admin
  assert.equal((await dora('POST', '/expenses/settle', {})).status, 403);
  const settle = await ana('POST', '/expenses/settle', {});
  assert.deepEqual(settle.body, { count: 2, total_cents: 108450 });
  assert.equal((await ana('POST', '/expenses/settle', {})).status, 400);
  assert.equal((await dora('PATCH', `/expenses/${e1}`, { amount_cents: 1 })).status, 403);
  assert.equal((await dora('DELETE', `/expenses/${e1}`)).status, 403);
  assert.equal((await ana('PATCH', `/expenses/${e1}`, { settled: false })).status, 200);
  assert.equal((await dora('DELETE', `/expenses/${e1}`)).status, 200);
  assert.equal((await fetch(`${base}/expense-files/${fileId}`, { headers: { cookie: caio.cookie() } })).status, 404);
});

test('concluir e desfazer em seguida não deixa rastro nas novidades', async () => {
  const ana = client();
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  const dora = client();
  await dora('POST', '/login', { email: 'dora@example.com', password: 'senha-da-dora-123' });
  const cat = (await ana('POST', '/categories', { name: 'Enganos' })).body.id;
  const task = (await ana('POST', '/tasks', { category_id: cat, title: 'Limpeza do subsolo' })).body.id;
  await dora('POST', '/activity/seen', {});
  await ana('PATCH', `/tasks/${task}`, { status: 'done' });
  assert.equal((await dora('GET', '/state')).body.activity_unread, 1);
  await ana('PATCH', `/tasks/${task}`, { status: 'todo' });
  assert.equal((await dora('GET', '/state')).body.activity_unread, 0);
  assert.ok(!(await dora('GET', '/activity')).body.some((a) => a.target_id === task && /concluiu|reabriu/.test(a.text)));
  // uma conclusão de verdade continua aparecendo
  await ana('PATCH', `/tasks/${task}`, { status: 'done' });
  assert.equal((await dora('GET', '/activity')).body[0].text, 'concluiu a tarefa');
});

test('cardápio: importa planilha, reconhece itens comparáveis e guarda o rascunho', async () => {
  const ana = client();
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  const month = new Date().toISOString().slice(0, 7);
  const line = (...cells) => cells.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';');
  const header = line('cafe', 'endereco', 'distancia_km', 'nota', 'avaliacoes', 'faixa_preco', 'situacao', 'url_maps', 'categoria', 'item', 'descricao', 'variacao', 'preco', 'data_foto', 'url_foto', 'leitura', 'observacoes', 'tipo_casa', 'referencia');
  const row = (cafe, dist, cat, item, variacao, preco, data, leitura, tipo = 'café especial', ref = '') =>
    line(cafe, 'Rua A, 1', dist, '4,7', '120', 'R$ 20–40', 'aberto', 'https://maps.google.com/?cid=1', cat, item, 'texto; com "aspas"', variacao, preco, data, 'https://lh3.googleusercontent.com/x', leitura, '', tipo, ref);
  const csv = [
    header,
    row('Casa Um', '0,50', 'CAFÉS', 'Espresso (40ml)', '', '9,00', month, 'ok'),
    row('Casa Um', '0,50', 'CAFÉS', 'Espresso duplo (80ml)', '', '13,00', month, 'ok'),
    row('Casa Um', '0,50', 'CAFÉS', 'Cappuccino Nude®', '', '18,00', month, 'ok'),
    row('Casa Um', '0,50', 'COMBOS', 'Croissant e Espresso', '', '34,00', month, 'ok'),
    row('Casa Um', '0,50', 'DOCES', 'Cookie', '2 UN', '10,00', month, 'ok'),
    row('Casa Um', '0,50', 'DOCES', 'Cookie', '1 UN', '6,00', month, 'ok'),
    row('Casa Dois', '1,20', 'cafés', 'expresso simples', '', '8,00', '2024-01', 'ok', 'padaria artesanal', 'sim'),
    row('Casa Dois', '1,20', 'cafés', 'café com leite', '', '12,00', month, 'incerto', 'padaria artesanal', 'sim'),
    row('Casa Dois', '1,20', 'cafés', 'cappuccino', '', '', month, 'ilegível', 'padaria artesanal', 'sim'),
  ].join('\r\n');
  const send = (body) => fetch(`${base}/market/import`, { method: 'POST', headers: { 'X-Requested-With': 'obsoleta', 'Content-Type': 'text/csv', cookie: ana.cookie() }, body });
  assert.equal((await send('nada;aqui\n1;2')).status, 400);
  assert.deepEqual(await (await send(`\ufeff${csv}`)).json(), { houses: 2, items: 9, anchors: 5 });

  let m = (await ana('GET', '/market')).body;
  assert.deepEqual(m.houses.map((h) => [h.name, h.tipo, h.is_ref, h.distance_km, h.items]), [['Casa Um', 'cafe', 0, 0.5, 6], ['Casa Dois', 'padaria', 1, 1.2, 3]]);
  const [um, dois] = m.houses.map((h) => h.id);
  assert.deepEqual(m.points.Espresso.map((p) => [p.house, p.cents, p.q]), [[dois, 800, 'B'], [um, 900, 'A']]);
  assert.deepEqual(m.points['Espresso duplo'].map((p) => p.cents), [1300]);
  assert.deepEqual(m.points.Cookie.map((p) => [p.cents, p.label]), [[600, 'Cookie · 1 UN']]);
  assert.equal(m.points['Latte ou café com leite'][0].q, 'C');
  assert.equal(m.points.Cappuccino, undefined); // versão com leite vegetal e linha sem preço não contam

  // reimportar a mesma casa substitui os itens em vez de duplicar
  await send([header, row('Casa Um', '0,50', 'CAFÉS', 'Espresso', '', '10,00', month, 'ok')].join('\n'));
  m = (await ana('GET', '/market')).body;
  assert.equal(m.houses.find((h) => h.id === um).items, 1);
  assert.deepEqual(m.points.Espresso.map((p) => p.cents), [800, 1000]);

  // rascunho
  assert.equal((await ana('PATCH', '/market/draft', { anchor: 'Inexistente', included: true })).status, 400);
  assert.equal((await ana('PATCH', '/market/draft', { anchor: 'Espresso', price_cents: -5 })).status, 400);
  await ana('PATCH', '/market/draft', { anchor: 'Espresso', included: true, price_cents: 950 });
  await ana('PATCH', '/market/draft', { anchor: 'Espresso', price_cents: null });
  await ana('PATCH', '/market/draft', { anchor: 'Cookie', included: true });
  m = (await ana('GET', '/market')).body;
  assert.deepEqual(m.draft, { Espresso: { included: true, price_cents: null }, Cookie: { included: true, price_cents: null } });

  // ajustar e remover casa
  assert.equal((await ana('PATCH', `/market/houses/${um}`, { tipo: 'outro' })).status, 400);
  assert.equal((await ana('PATCH', `/market/houses/${um}`, { instagram: 'https://evil.example/x' })).status, 400);
  await ana('PATCH', `/market/houses/${um}`, { instagram: '@casa.um' });
  assert.equal((await ana('GET', '/market')).body.houses.find((h) => h.id === um).instagram, 'https://www.instagram.com/casa.um/');
  await ana('PATCH', `/market/houses/${um}`, { instagram: 'https://www.instagram.com/casaum_rj/?hl=pt' });
  assert.equal((await ana('GET', '/market')).body.houses.find((h) => h.id === um).instagram, 'https://www.instagram.com/casaum_rj/');
  await ana('PATCH', `/market/houses/${um}`, { tipo: 'brunch', is_ref: true });
  await ana('DELETE', `/market/houses/${dois}`);
  m = (await ana('GET', '/market')).body;
  assert.deepEqual(m.houses.map((h) => [h.name, h.tipo, h.is_ref]), [['Casa Um', 'brunch', 1]]);
  assert.deepEqual(m.points.Espresso.map((p) => p.cents), [1000]);
  assert.equal((await fetch(`${base}/market`)).status, 401);
});

test('catálogo de livros: importa, busca, filtra, seleciona e recebe notas depois', async () => {
  const ana = client(); // admin
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  const dora = client();
  await dora('POST', '/login', { email: 'dora@example.com', password: 'senha-da-dora-123' });
  const line = (...cells) => cells.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';');
  const head = ['grupo', 'selo', 'titulo', 'autores', 'isbn', 'ano_publicacao', 'data_lancamento', 'genero', 'preco', 'disponibilidade', 'sinopse', 'capa_url', 'url', 'amazon_nota'];
  const csv = [
    line(...head),
    line('Companhia das Letras', 'Alfaguara', 'Cidades da planície', 'Cormac McCarthy', '9788556522023', '2024', '2024-02-27', 'Literatura Estrangeira', '92,90', 'Disponível', 'Faroeste; com "aspas"', 'https://cdn.example.com/a.jpg', 'https://www.example.com/a', ''),
    line('Companhia das Letras', 'Companhia das Letras', 'Capitães da areia', 'Jorge Amado', '978-85-359-1169-5', '2008', '2008-03-10', 'Literatura Brasileira', '79,90', 'Esgotado', 'Meninos de Salvador', 'http://inseguro.example/x.jpg', 'https://www.example.com/b', ''),
    line('Intrínseca', 'Intrínseca', 'O mundo depois de nós', 'Rumaan Alam', '9786555606393', '2023', '2023-11-03', 'Ficção Literária; Thriller', '69,90', 'Disponível', '', '', 'https://www.example.com/c', ''),
    line('Fósforo', 'Fósforo', 'Sem identificação', 'Alguém', '', '', '', '', '', '', '', '', '', ''),
  ].join('\r\n');
  const send = (who, body) => fetch(`${base}/books/import`, { method: 'POST', headers: { 'X-Requested-With': 'obsoleta', 'Content-Type': 'text/csv', cookie: who.cookie() }, body });
  assert.equal((await send(dora, csv)).status, 403);
  assert.equal((await send(ana, 'a;b\n1;2')).status, 400);
  assert.deepEqual(await (await send(ana, csv)).json(), { added: 3, updated: 0, skipped: 1 });
  assert.deepEqual(await (await send(ana, csv)).json(), { added: 0, updated: 0, skipped: 1 });

  const list = async (qs) => (await dora('GET', `/books?${qs}`)).body;
  let r = await list('');
  assert.equal(r.total, 3);
  assert.deepEqual(r.items.map((b) => b.titulo), ['Cidades da planície', 'O mundo depois de nós', 'Capitães da areia']); // mais recentes primeiro
  assert.equal(r.items[2].capa_url, ''); // capa sem https é descartada
  assert.equal(r.items[2].isbn, '9788535911695');
  assert.deepEqual((await list('q=capitaes+AMADO')).items.map((b) => b.titulo), ['Capitães da areia']);
  assert.equal((await list('q=planicie+amado')).total, 0);
  assert.equal((await list('selo=Alfaguara')).total, 1);
  assert.equal((await list('grupo=' + encodeURIComponent('Companhia das Letras') + '&disponibilidade=' + encodeURIComponent('Disponível'))).total, 1);
  assert.deepEqual((await list('genero=Thriller')).items.map((b) => b.titulo), ['O mundo depois de nós']);
  assert.deepEqual((await list('sort=preco_menor')).items.map((b) => b.preco_cents), [6990, 7990, 9290]);
  assert.deepEqual(r.selos.map((x) => [x.selo, x.n]), [['Alfaguara', 1], ['Companhia das Letras', 1], ['Intrínseca', 1]]);
  assert.ok(r.generos.some((x) => x.name === 'Thriller' && x.n === 1));

  // seleção por pessoa
  const id = r.items[0].id;
  assert.deepEqual((await dora('POST', `/books/${id}/pick`, {})).body, { on: true });
  await ana('POST', `/books/${id}/pick`, {});
  assert.equal((await list('picked=meus')).total, 1);
  assert.equal((await list('picked=todos')).items[0].picks.length, 2);
  assert.deepEqual((await dora('POST', `/books/${id}/pick`, {})).body, { on: false });
  assert.equal((await list('picked=meus')).total, 0);
  assert.equal((await list('picked=todos')).total, 1);

  // planilha parcial de notas: atualiza só o que traz, ignora livro desconhecido
  const notas = [line('isbn', 'amazon_nota', 'amazon_avaliacoes', 'goodreads_nota'), line('9788556522023', '4,6', '1280', '4,1'), line('9780000000000', '5,0', '3', '')].join('\n');
  assert.deepEqual(await (await send(ana, notas)).json(), { added: 0, updated: 1, skipped: 1 });
  const book = (await dora('GET', `/books/${id}`)).body;
  assert.equal(book.amazon_nota, '4,6');
  assert.equal(book.goodreads_nota, '4,1');
  assert.equal(book.sinopse, 'Faroeste; com "aspas"'); // o resto ficou intacto
  assert.equal(book.busca, undefined);
  assert.equal((await fetch(`${base}/books`)).status, 401);
});

test('tarefas recorrentes: geram tarefas, lembram por e-mail e lançam na conta corrente', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsoleta-rec-'));
  const mails = [];
  const app = createApp({
    dbPath: ':memory:',
    uploadDir: path.join(dir, 'u'),
    filesDir: path.join(dir, 'f'),
    admin: { name: 'Ana', email: 'ana@example.com', password: 'senha-da-ana-123' },
    mailer: async (m) => {
      if (m.subject.includes('FALHA')) throw new Error('recusado');
      mails.push(m);
    },
  });
  const srv = app.listen(0);
  await new Promise((r) => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}/api`;
  let cookie = '';
  const call = async (method, p, body) => {
    const res = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'obsoleta', cookie }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  try {
    await call('POST', '/login', { email: 'ana@example.com', password: 'senha-da-ana-123' });
    const beto = (await call('POST', '/users', { name: 'Beto', email: 'beto@example.com', password: 'senha-do-beto-123' })).body.id;
    const cat = (await call('POST', '/categories', { name: 'Pagamentos' })).body.id;
    const state = async () => (await call('GET', '/state')).body;
    assert.equal((await state()).mail_enabled, true);

    // validações
    assert.equal((await call('POST', '/recurrences', { title: 'Aluguel', category_id: cat })).status, 400);
    assert.equal((await call('POST', '/recurrences', { title: 'Aluguel', category_id: cat, first_due: '2030-01-31', interval_months: 5 })).status, 400);
    assert.equal((await call('POST', '/recurrences', { title: 'Aluguel', category_id: cat, first_due: '2030-01-31', remind: [2] })).status, 400);

    // dia 31 todo mês: em fevereiro cai no último dia
    const rec = (await call('POST', '/recurrences', { title: 'Aluguel', category_id: cat, first_due: '2030-01-31', amount_cents: 450000, assignees: [beto], lead_days: 10, remind: [3, 0, -1] })).body.id;
    assert.equal((await state()).tasks.length, 0); // ainda longe do vencimento
    const at = (iso) => new Date(`${iso}T15:00:00Z`); // meio-dia em São Paulo
    assert.deepEqual(await app.locals.tick(at('2030-01-20')), { created: 0, reminded: 0 });
    assert.deepEqual(await app.locals.tick(at('2030-01-21')), { created: 1, reminded: 0 });
    assert.deepEqual(await app.locals.tick(at('2030-01-22')), { created: 0, reminded: 0 }); // não duplica
    let s = await state();
    const jan = s.tasks[0];
    assert.deepEqual([jan.title, jan.due_date, jan.amount_cents, jan.recurrence_id, jan.assignees, jan.status], ['Aluguel — jan/2030', '2030-01-31', 450000, rec, [beto], 'todo']);
    assert.equal(s.recurrences[0].first_due, '2030-01-31');

    // lembretes: 3 dias antes, no dia, e um de atraso; nunca repetidos
    assert.equal((await app.locals.tick(at('2030-01-27'))).reminded, 0);
    assert.equal((await app.locals.tick(new Date('2030-01-28T09:00:00Z'))).reminded, 0); // 6h em São Paulo: cedo demais
    assert.equal((await app.locals.tick(at('2030-01-28'))).reminded, 1);
    assert.equal((await app.locals.tick(at('2030-01-29'))).reminded, 0);
    assert.equal((await app.locals.tick(at('2030-01-31'))).reminded, 1);
    assert.equal((await app.locals.tick(at('2030-02-01'))).reminded, 1);
    assert.equal((await app.locals.tick(at('2030-02-02'))).reminded, 0);
    assert.deepEqual(mails.map((m) => m.subject), [
      'Aluguel — jan/2030 vence em 3 dias (31/01) — falta o boleto',
      'Aluguel — jan/2030 vence hoje (31/01) — falta o boleto',
      'Aluguel — jan/2030 está atrasado (venceu em 31/01)',
    ]);
    assert.deepEqual(mails[0].to, ['beto@example.com']);
    assert.deepEqual(mails[2].to.sort(), ['ana@example.com', 'beto@example.com']); // atraso vai para todos
    assert.match(mails[0].text, /Valor previsto: R\$ 4\.500,00/);
    assert.match(mails[0].text, /boleto deste mês ainda não foi anexado/);

    // registrar o pagamento: lança na conta corrente em nome de quem pagou e conclui a tarefa
    const exp = (await call('POST', '/expenses', { date: '2030-02-02', description: 'Aluguel — jan/2030', amount_cents: 450000, paid_by: beto, task_id: jan.id })).body.id;
    s = await state();
    assert.deepEqual([s.tasks[0].status, s.tasks[0].expense_id], ['done', exp]);
    assert.equal(s.expenses[0].paid_by, beto);
    mails.length = 0;
    assert.equal((await app.locals.tick(at('2030-02-02'))).reminded, 0); // no dia do pagamento ainda não cobra
    assert.equal((await app.locals.tick(at('2030-02-03'))).reminded, 1); // pago sem comprovante: um pedido, a quem pagou
    assert.deepEqual([mails[0].subject, mails[0].to], ['Aluguel — jan/2030: falta anexar o comprovante', ['beto@example.com']]);
    assert.equal((await app.locals.tick(at('2030-02-04'))).reminded, 0); // e só um
    mails.length = 0;

    // fevereiro: gerada 10 dias antes do dia 28
    assert.equal((await app.locals.tick(at('2030-02-17'))).created, 0);
    assert.equal((await app.locals.tick(at('2030-02-18'))).created, 1);
    s = await state();
    const fev = s.tasks.find((t) => t.due_date === '2030-02-28');
    assert.equal(fev.title, 'Aluguel — fev/2030');

    // tarefa criada em cima da hora: sai só o lembrete mais recente, não um de cada marco
    await call('PATCH', `/recurrences/${rec}`, { remind: [7, 3, 1, 0], has_boleto: false });
    assert.equal((await state()).recurrences[0].has_boleto, false);
    assert.equal((await app.locals.tick(at('2030-02-28'))).reminded, 1);
    assert.deepEqual(mails.map((m) => m.subject), ['Aluguel — fev/2030 vence hoje (28/02)']); // sem boleto, não reclama dele

    // excluir a tarefa gerada não a faz voltar; pausar e excluir a recorrência
    await call('DELETE', `/tasks/${fev.id}`);
    assert.equal((await app.locals.tick(at('2030-02-28'))).created, 0);
    await call('PATCH', `/recurrences/${rec}`, { active: false });
    assert.equal((await app.locals.tick(at('2030-03-25'))).created, 0);
    assert.equal((await state()).recurrences[0].next_due, null);
    assert.equal((await call('DELETE', `/categories/${cat}`)).status, 409);
    assert.equal((await call('DELETE', `/recurrences/${rec}`)).status, 200);
    assert.equal((await state()).tasks[0].recurrence_id, null);

    // sem a recorrência, o mês continua sendo um pagamento (avulso): excluir o gasto o reabre
    const orphan = (await state()).tasks[0];
    assert.deepEqual([orphan.is_payment, orphan.has_boleto, orphan.remind], [true, false, [7, 3, 1, 0]]);
    await call('DELETE', `/expenses/${exp}`);
    assert.deepEqual([(await state()).tasks[0].expense_id, (await state()).tasks[0].status], [null, 'todo']);

    // e-mail de teste
    assert.deepEqual((await call('POST', '/mail/test', {})).body, { to: 'ana@example.com' });
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pagamentos mensais: boleto, pagamento (sócio ou empresa), comprovante e abertura antecipada', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsoleta-pag-'));
  const mails = [];
  const app = createApp({
    dbPath: ':memory:',
    uploadDir: path.join(dir, 'u'),
    filesDir: path.join(dir, 'f'),
    admin: { name: 'Ana', email: 'ana@example.com', password: 'senha-da-ana-123' },
    mailer: async (m) => mails.push(m),
  });
  const srv = app.listen(0);
  await new Promise((r) => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}/api`;
  const session = () => {
    let cookie = '';
    const call = async (method, p, body) => {
      const res = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'obsoleta', cookie }, body: body ? JSON.stringify(body) : undefined });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    call.up = (p, name, body) => fetch(url + p, { method: 'POST', headers: { 'X-Requested-With': 'obsoleta', 'X-File-Name': encodeURIComponent(name), cookie }, body });
    call.get = (p) => fetch(url + p, { headers: { cookie } });
    return call;
  };
  const stored = () => fs.readdirSync(path.join(dir, 'f')).length;
  const at = (iso) => new Date(`${iso}T15:00:00Z`);
  try {
    const ana = session();
    await ana('POST', '/login', { email: 'ana@example.com', password: 'senha-da-ana-123' });
    const betoId = (await ana('POST', '/users', { name: 'Beto', email: 'beto@example.com', password: 'senha-do-beto-123' })).body.id;
    const beto = session();
    await beto('POST', '/login', { email: 'beto@example.com', password: 'senha-do-beto-123' });
    const cat = (await ana('POST', '/categories', { name: 'Pagamentos' })).body.id;
    const rec = (await ana('POST', '/recurrences', { title: 'Condomínio', category_id: cat, first_due: '2030-01-10', amount_cents: 80000, assignees: [betoId], lead_days: 10, remind: [3, 0, -1] })).body.id;
    const state = async () => (await ana('GET', '/state')).body;
    assert.equal((await state()).recurrences[0].has_boleto, true);

    // abrir um mês antes da hora: só vencimentos de verdade, e só uma vez
    assert.equal((await ana('POST', `/recurrences/${rec}/open`, { due: '2030-03-11' })).status, 400);
    assert.equal((await ana('POST', `/recurrences/${rec}/open`, { due: '2029-12-10' })).status, 400);
    const mar = (await beto('POST', `/recurrences/${rec}/open`, { due: '2030-03-10' })).body.id;
    assert.equal((await ana('POST', `/recurrences/${rec}/open`, { due: '2030-03-10' })).status, 400);
    await app.locals.tick(at('2030-01-02'));
    let s = await state();
    const jan = s.tasks.find((t) => t.occurrence_date === '2030-01-10');
    assert.deepEqual([jan.title, jan.docs, jan.paid_company], ['Condomínio — jan/2030', [], false]);
    assert.equal(s.tasks.find((t) => t.id === mar).occurrence_date, '2030-03-10');
    await app.locals.tick(at('2030-03-05')); // março já aberto não é gerado de novo
    assert.equal((await state()).tasks.filter((t) => t.occurrence_date === '2030-03-10').length, 1);

    // documentos do mês: qualquer sócio anexa; tipo é obrigatório; só quem anexou ou admin remove
    assert.equal((await beto.up(`/payments/${jan.id}/files?kind=recibo`, 'x.pdf', Buffer.from('%PDF'))).status, 400);
    assert.equal((await beto.up('/payments/99999/files?kind=boleto', 'x.pdf', Buffer.from('%PDF'))).status, 404);
    const solta = (await ana('POST', '/tasks', { category_id: cat, title: 'Tarefa comum' })).body.id;
    assert.equal((await beto.up(`/payments/${solta}/files?kind=boleto`, 'x.pdf', Buffer.from('%PDF'))).status, 404); // só pagamentos de recorrência
    const boleto = (await (await ana.up(`/payments/${jan.id}/files?kind=boleto`, 'boleto jan.pdf', Buffer.from('%PDF boleto'))).json()).id;
    s = await state();
    assert.deepEqual(s.tasks.find((t) => t.id === jan.id).docs.map((d) => [d.kind, d.name]), [['boleto', 'boleto jan.pdf']]);
    const got = await beto.get(`/payment-files/${boleto}`);
    assert.equal(await got.text(), '%PDF boleto');
    assert.match(got.headers.get('content-disposition'), /^inline/);
    assert.equal((await fetch(`${url}/payment-files/${boleto}`)).status, 401);
    assert.equal((await beto('DELETE', `/payment-files/${boleto}`)).status, 403);

    // com o boleto anexado, o lembrete não reclama mais dele
    await app.locals.tick(at('2030-01-07'));
    assert.deepEqual(mails.map((m) => m.subject), ['Condomínio — jan/2030 vence em 3 dias (10/01)']);

    // valor e vencimento do mês são ajustáveis; mudar o vencimento reabre os lembretes
    assert.equal((await beto('PATCH', `/payments/${jan.id}`, { amount_cents: -5 })).status, 400);
    assert.equal((await beto('PATCH', `/payments/${jan.id}`, { due_date: '' })).status, 400);
    assert.equal((await beto('PATCH', `/payments/${jan.id}`, { amount_cents: 83250, due_date: '2030-01-15' })).status, 200);
    s = await state();
    const j2 = s.tasks.find((t) => t.id === jan.id);
    assert.deepEqual([j2.amount_cents, j2.due_date, j2.occurrence_date], [83250, '2030-01-15', '2030-01-10']); // o mês de referência não muda
    assert.equal(s.recurrences[0].amount_cents, 80000); // o valor padrão da recorrência fica como estava
    mails.length = 0;
    await app.locals.tick(at('2030-01-12'));
    assert.deepEqual(mails.map((m) => m.subject), ['Condomínio — jan/2030 vence em 3 dias (15/01)']);

    // pago pela conta da empresa: conclui o mês sem lançar nada na conta corrente dos sócios
    assert.equal((await beto('PATCH', `/payments/${jan.id}`, { paid_company: true })).status, 400);
    assert.equal((await beto('PATCH', `/payments/${jan.id}`, { paid_company: true, paid_amount_cents: 83250, paid_date: '2030-01-14' })).status, 200);
    s = await state();
    const j3 = s.tasks.find((t) => t.id === jan.id);
    assert.deepEqual([j3.status, j3.paid_company, j3.paid_amount_cents, j3.paid_date, j3.expense_id], ['done', true, 83250, '2030-01-14', null]);
    assert.equal(s.expenses.length, 0);
    mails.length = 0;
    await app.locals.tick(at('2030-01-15'));
    assert.deepEqual(mails.map((m) => [m.subject, m.to]), [['Condomínio — jan/2030: falta anexar o comprovante', ['beto@example.com']]]);
    // com comprovante anexado, ninguém é cobrado
    const comp = (await (await beto.up(`/payments/${mar}/files?kind=comprovante`, 'pix.png', Buffer.from('png'))).json()).id;
    await beto('PATCH', `/payments/${mar}`, { paid_company: true, paid_amount_cents: 80000, paid_date: '2030-01-14' });
    mails.length = 0;
    await app.locals.tick(at('2030-01-16'));
    assert.equal(mails.length, 0);

    // desfazer: o mês volta a ficar em aberto
    await beto('PATCH', `/payments/${jan.id}`, { paid_company: false });
    s = await state();
    assert.deepEqual([s.tasks.find((t) => t.id === jan.id).status, s.tasks.find((t) => t.id === jan.id).paid_amount_cents], ['todo', null]);

    // pago por um sócio: lança na conta corrente; excluir o gasto reabre o mês; não dá para pagar duas vezes
    const exp = (await beto('POST', '/expenses', { date: '2030-01-15', description: 'Condomínio — jan/2030', amount_cents: 83250, paid_by: betoId, task_id: jan.id })).body.id;
    assert.equal((await beto('PATCH', `/payments/${jan.id}`, { paid_company: true, paid_amount_cents: 1, paid_date: '2030-01-15' })).status, 400);
    assert.equal((await state()).tasks.find((t) => t.id === jan.id).status, 'done');
    await beto('DELETE', `/expenses/${exp}`);
    s = await state();
    assert.deepEqual([s.tasks.find((t) => t.id === jan.id).status, s.tasks.find((t) => t.id === jan.id).expense_id], ['todo', null]);

    // limpeza: remover documento e excluir o pagamento apagam os arquivos do disco
    assert.equal(stored(), 2);
    const settle = () => new Promise((r) => setTimeout(r, 50)); // a remoção do disco é assíncrona
    assert.equal((await ana('DELETE', `/payment-files/${boleto}`)).status, 200);
    await settle();
    assert.equal(stored(), 1);
    assert.equal((await beto('DELETE', `/payment-files/${comp}`)).status, 200);
    await ana.up(`/payments/${mar}/files?kind=boleto`, 'b.pdf', Buffer.from('%PDF'));
    await settle();
    assert.equal(stored(), 1);
    await ana('DELETE', `/tasks/${mar}`);
    await settle();
    assert.equal(stored(), 0);
    // um mês cuja tarefa foi excluída pode ser reaberto de propósito
    assert.equal((await ana('POST', `/recurrences/${rec}/open`, { due: '2030-03-10' })).status, 201);
    assert.equal((await ana('POST', `/recurrences/${rec}/open`, { due: '2030-03-10' })).status, 400);
    assert.equal((await ana.get(`/payment-files/${comp}`)).status, 404);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migração: o que foi lançado no modelo antigo vira pagamento mensal com comprovante', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsoleta-mig-'));
  const opts = { dbPath: path.join(dir, 'db.sqlite'), uploadDir: path.join(dir, 'u'), filesDir: path.join(dir, 'f'), admin: { name: 'Ana', email: 'ana@example.com', password: 'senha-da-ana-123' } };
  let app = createApp(opts);
  const db = app.locals.db;
  try {
    // Estado como o sistema antigo deixava: tarefa sem mês de referência, comprovante preso ao gasto.
    db.exec(`
      INSERT INTO categories (id, name, position) VALUES (1, 'Pagamentos', 1);
      INSERT INTO recurrences (id, title, amount_cents, category_id, first_due, interval_months, lead_days, remind, note, active, created_by) VALUES (1, 'Aluguel', 450000, 1, '2026-11-05', 1, 10, '3,0', '', 1, 1);
      INSERT INTO expenses (id, date, description, amount_cents, paid_by, created_by) VALUES (1, '2026-11-04', 'Aluguel — nov/2026', 450000, 1, 1), (2, '2026-11-09', 'Tinta', 9000, 1, 1);
      INSERT INTO tasks (id, category_id, title, status, due_date, created_by, recurrence_id, amount_cents, expense_id, position) VALUES
        (1, 1, 'Aluguel — nov/2026', 'done', '2026-11-08', 1, 1, 450000, 1, 1),
        (2, 1, 'Aluguel — dez/2026', 'todo', '2026-12-05', 1, 1, 450000, NULL, 2),
        (3, 1, 'Comprar tinta', 'done', NULL, 1, NULL, NULL, 2, 3);
      INSERT INTO recurrence_runs (recurrence_id, due_date, task_id) VALUES (1, '2026-11-05', 1);
      INSERT INTO expense_files (id, expense_id, name, filename, size, uploaded_by) VALUES (1, 1, 'comprovante.pdf', 'aaa.pdf', 10, 1), (2, 2, 'nota.pdf', 'bbb.pdf', 10, 1);
      UPDATE tasks SET occurrence_date = NULL;
    `);
    db.close();
    app = createApp(opts); // a migração roda na partida
    const d = app.locals.db;
    const rows = d.prepare('SELECT id, occurrence_date FROM tasks ORDER BY id').all();
    assert.deepEqual(rows.map((r) => r.occurrence_date), ['2026-11-05', '2026-12-05', null]); // do registro de geração; sem ele, do vencimento
    assert.deepEqual(d.prepare('SELECT task_id, kind, name, filename FROM payment_files').all().map((r) => ({ ...r })), [{ task_id: 1, kind: 'comprovante', name: 'comprovante.pdf', filename: 'aaa.pdf' }]);
    assert.deepEqual(d.prepare('SELECT id FROM expense_files').all().map((r) => r.id), [2]); // anexo de gasto comum não é tocado
    assert.equal(d.prepare('SELECT has_boleto FROM recurrences').get().has_boleto, 1);
    d.close();
    app = createApp(opts); // rodar de novo não duplica nada
    assert.equal(app.locals.db.prepare('SELECT COUNT(*) AS n FROM payment_files').get().n, 1);
  } finally {
    try { app.locals.db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fornecedores: chave PIX validada, ligada à recorrência e levada ao lembrete', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsoleta-pix-'));
  const mails = [];
  const app = createApp({ dbPath: ':memory:', uploadDir: path.join(dir, 'u'), filesDir: path.join(dir, 'f'), admin: { name: 'Ana', email: 'ana@example.com', password: 'senha-da-ana-123' }, mailer: async (m) => mails.push(m) });
  const srv = app.listen(0);
  await new Promise((r) => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}/api`;
  const session = () => {
    let cookie = '';
    return async (method, p, body) => {
      const res = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'obsoleta', cookie }, body: body ? JSON.stringify(body) : undefined });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return { status: res.status, body: await res.json().catch(() => null) };
    };
  };
  try {
    const ana = session();
    await ana('POST', '/login', { email: 'ana@example.com', password: 'senha-da-ana-123' });
    const betoId = (await ana('POST', '/users', { name: 'Beto', email: 'beto@example.com', password: 'senha-do-beto-123' })).body.id;
    const beto = session();
    await beto('POST', '/login', { email: 'beto@example.com', password: 'senha-do-beto-123' });
    const state = async () => (await ana('GET', '/state')).body;

    // chaves inválidas são recusadas com o motivo; válidas são guardadas normalizadas
    const no = async (body) => (await ana('POST', '/suppliers', { name: 'X', ...body })).status;
    assert.equal(await no({ pix_type: 'cpf', pix_key: '529.982.247-26' }), 400); // dígito verificador errado
    assert.equal(await no({ pix_type: 'cpf', pix_key: '111.111.111-11' }), 400);
    assert.equal(await no({ pix_type: 'cnpj', pix_key: '11.222.333/0001-80' }), 400);
    assert.equal(await no({ pix_type: 'email', pix_key: 'sem-arroba' }), 400);
    assert.equal(await no({ pix_type: 'telefone', pix_key: '99999-9999' }), 400); // sem DDD
    assert.equal(await no({ pix_type: 'aleatoria', pix_key: '123' }), 400);
    assert.equal(await no({ pix_type: 'boleto', pix_key: '123' }), 400);
    assert.equal(await no({ pix_key: '11.222.333/0001-81' }), 400); // chave sem tipo
    assert.equal((await ana('POST', '/suppliers', { pix_type: 'cpf', pix_key: '529.982.247-25' })).status, 400); // sem nome

    const imob = (await ana('POST', '/suppliers', { name: 'Imobiliária Laranjeiras', pix_type: 'cnpj', pix_key: '11.222.333/0001-81', pix_holder: 'Imobiliária Laranjeiras Ltda' })).body.id;
    assert.equal((await ana('POST', '/suppliers', { name: 'imobiliária laranjeiras' })).status, 400); // nome repetido
    const cases = [['cpf', '529.982.247-25', '52998224725'], ['email', ' Financeiro@Exemplo.com ', 'financeiro@exemplo.com'], ['telefone', '(21) 99876-5432', '+5521998765432'], ['aleatoria', '123E4567-E89B-12D3-A456-426614174000', '123e4567-e89b-12d3-a456-426614174000']];
    for (const [type, typed] of cases) assert.equal((await beto('POST', '/suppliers', { name: `Fornecedor ${type}`, pix_type: type, pix_key: typed })).status, 201); // qualquer sócio cadastra
    const semPix = (await ana('POST', '/suppliers', { name: 'Condomínio do prédio' })).body.id; // fornecedor de boleto, sem PIX
    let s = await state();
    assert.equal(s.suppliers.find((x) => x.id === imob).pix_key, '11222333000181');
    for (const [type, , stored] of cases) assert.equal(s.suppliers.find((x) => x.name === `Fornecedor ${type}`).pix_key, stored);
    assert.deepEqual([s.suppliers.find((x) => x.id === semPix).pix_type, s.suppliers.find((x) => x.id === semPix).pix_key], [null, null]);
    assert.equal((await fetch(`${url}/suppliers`, { method: 'POST', headers: { 'X-Requested-With': 'obsoleta' } })).status, 401);

    // recorrência paga por PIX, ligada ao fornecedor
    const cat = (await ana('POST', '/categories', { name: 'Pagamentos' })).body.id;
    assert.equal((await ana('POST', '/recurrences', { title: 'Aluguel', category_id: cat, first_due: '2030-01-10', supplier_id: 99999 })).status, 400);
    const rec = (await ana('POST', '/recurrences', { title: 'Aluguel', category_id: cat, first_due: '2030-01-10', amount_cents: 600000, assignees: [betoId], has_boleto: false, supplier_id: imob, remind: [3, 0] })).body.id;
    s = await state();
    assert.deepEqual([s.recurrences[0].supplier_id, s.recurrences[0].has_boleto], [imob, false]);

    // o lembrete leva a chave e não fala de boleto
    await app.locals.tick(new Date('2030-01-07T15:00:00Z'));
    assert.equal(mails[0].subject, 'Aluguel — jan/2030 vence em 3 dias (10/01)');
    assert.match(mails[0].text, /PIX de Imobiliária Laranjeiras \(CNPJ\): 11\.222\.333\/0001-81 — titular: Imobiliária Laranjeiras Ltda\./);
    assert.match(mails[0].text, /Pagamentos: registre o pagamento/);
    assert.doesNotMatch(mails[0].text, /boleto/);

    // trocar a chave fica registrado nas novidades, com o antes e o depois
    assert.equal((await beto('PATCH', `/suppliers/${imob}`, { pix_type: 'email', pix_key: 'cobranca@imob.example' })).status, 200);
    assert.equal((await beto('PATCH', `/suppliers/${imob}`, { pix_key: 'outra coisa' })).status, 400); // a nova chave precisa valer para o tipo guardado
    const feed = (await ana('GET', '/activity')).body;
    const change = (feed.items || feed).find((a) => a.text === 'mudou o PIX do fornecedor');
    assert.equal(change.detail, 'De CNPJ 11.222.333/0001-81 para e-mail cobranca@imob.example');
    assert.equal((await beto('PATCH', `/suppliers/${imob}`, { note: 'Atende das 9h às 18h' })).status, 200); // sem mexer na chave
    assert.equal((await state()).suppliers.find((x) => x.id === imob).pix_key, 'cobranca@imob.example');

    // tirar o PIX, e avisar no lembrete que a chave falta
    assert.equal((await ana('PATCH', `/suppliers/${imob}`, { pix_type: '', pix_key: '' })).status, 200);
    mails.length = 0;
    await app.locals.tick(new Date('2030-01-10T15:00:00Z'));
    assert.match(mails[0].text, /a chave ainda não foi cadastrada/);

    // excluir o fornecedor solta a recorrência, que continua existindo
    assert.equal((await ana('DELETE', `/suppliers/${imob}`)).status, 200);
    s = await state();
    assert.equal(s.recurrences.find((r) => r.id === rec).supplier_id, null);
    assert.equal(s.suppliers.some((x) => x.id === imob), false);
    assert.equal((await ana('PATCH', `/recurrences/${rec}`, { supplier_id: semPix })).status, 200);
    assert.equal((await ana('PATCH', `/recurrences/${rec}`, { supplier_id: null })).status, 200);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('arquivos: renomear tirando a extensão não estraga o download', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsoleta-ext-'));
  const opts = { dbPath: path.join(dir, 'db.sqlite'), uploadDir: path.join(dir, 'u'), filesDir: path.join(dir, 'f'), admin: { name: 'Ana', email: 'ana@example.com', password: 'senha-da-ana-123' } };
  let app = createApp(opts);
  let srv = app.listen(0);
  await new Promise((r) => srv.once('listening', r));
  let url = `http://127.0.0.1:${srv.address().port}/api`;
  let cookie = '';
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'obsoleta', cookie, ...headers }, body: Buffer.isBuffer(body) ? body : body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return res;
  };
  const up = async (folder, name, body) => (await (await call('POST', `/folders/${folder}/files`, body, { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) })).json()).id;
  const disp = async (id, q = '') => (await call('GET', `/files/${id}${q}`)).headers;
  try {
    await call('POST', '/login', { email: 'ana@example.com', password: 'senha-da-ana-123' });
    const folder = (await (await call('POST', '/folders', { name: 'Contratos' })).json()).id;
    const pdf = await up(folder, 'Contrato de locação.pdf', Buffer.from('%PDF-1.7 contrato'));
    const docx = await up(folder, 'minuta.docx', Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('....[Content_Types].xml....word/document.xml')]));
    const csv = await up(folder, 'notas.csv', Buffer.from('a;b\n1;2'));
    const solto = await up(folder, 'LEIAME', Buffer.from('texto'));
    const state = async () => (await (await call('GET', '/state')).json()).files;
    let files = await state();
    const ext = (id) => files.find((f) => f.id === id).ext;
    assert.deepEqual([ext(pdf), ext(docx), ext(csv), ext(solto)], ['pdf', 'docx', 'csv', '']);

    // tirar o .pdf do nome: o nome mostrado fica sem, o download continua sendo um PDF
    assert.equal((await call('PATCH', `/files/${pdf}`, { name: 'Contrato de locação' })).status, 200);
    files = await state();
    assert.deepEqual([files.find((f) => f.id === pdf).name, ext(pdf)], ['Contrato de locação', 'pdf']);
    let h = await disp(pdf);
    assert.equal(h.get('content-type'), 'application/pdf'); // continua abrindo no navegador
    assert.match(h.get('content-disposition'), /^inline; .*filename\*=UTF-8''Contrato%20de%20loca%C3%A7%C3%A3o\.pdf$/);
    h = await disp(pdf, '?download');
    assert.match(h.get('content-disposition'), /^attachment; filename="Contrato de loca__o\.pdf"/);

    // nome com outra "extensão" ou com ponto no meio: a verdadeira vai no fim, sem duplicar a que já está lá
    await call('PATCH', `/files/${docx}`, { name: 'minuta v2.1' });
    assert.match((await disp(docx)).get('content-disposition'), /filename="minuta v2\.1\.docx"/);
    await call('PATCH', `/files/${docx}`, { name: 'minuta.DOCX' });
    assert.match((await disp(docx)).get('content-disposition'), /filename="minuta\.DOCX"/);
    await call('PATCH', `/files/${pdf}`, { name: 'contrato.docx' }); // trocar a extensão no nome não muda o tipo do arquivo
    assert.match((await disp(pdf)).get('content-disposition'), /filename="contrato\.docx\.pdf"/);
    assert.match((await disp(solto)).get('content-disposition'), /filename="LEIAME"/); // sem extensão conhecida, nada é inventado

    // arquivos que já tinham perdido a extensão antes desta versão voltam a baixar certo
    srv.close();
    app.locals.db.exec(`UPDATE files SET ext = NULL; UPDATE files SET name = 'Contrato sem extensão' WHERE id = ${pdf}; UPDATE files SET name = 'notas' WHERE id = ${csv}`);
    app.locals.db.close();
    app = createApp(opts);
    srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    url = `http://127.0.0.1:${srv.address().port}/api`;
    files = await state();
    assert.deepEqual([ext(pdf), ext(csv)], ['pdf', '']); // o PDF é reconhecido pelo conteúdo; o CSV, sem pista, fica sem
    assert.match((await disp(pdf)).get('content-disposition'), /filename\*=UTF-8''Contrato%20sem%20extens%C3%A3o\.pdf$/);
  } finally {
    srv.close();
    try { app.locals.db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pagamentos avulsos: lançar com fornecedor e vencimento, documentos, conta corrente e lembretes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsoleta-avulso-'));
  const mails = [];
  const app = createApp({ dbPath: ':memory:', uploadDir: path.join(dir, 'u'), filesDir: path.join(dir, 'f'), admin: { name: 'Ana', email: 'ana@example.com', password: 'senha-da-ana-123' }, mailer: async (m) => mails.push(m) });
  const srv = app.listen(0);
  await new Promise((r) => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}/api`;
  let cookie = '';
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'obsoleta', cookie, ...headers }, body: Buffer.isBuffer(body) ? body : body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  try {
    await call('POST', '/login', { email: 'ana@example.com', password: 'senha-da-ana-123' });
    const beto = (await call('POST', '/users', { name: 'Beto', email: 'beto@example.com', password: 'senha-do-beto-123' })).body.id;
    const cat = (await call('POST', '/categories', { name: 'Obra' })).body.id;
    const arq = (await call('POST', '/suppliers', { name: 'Estúdio de arquitetura', pix_type: 'email', pix_key: 'financeiro@estudio.example', pix_holder: 'Estúdio Ltda' })).body.id;
    const state = async () => (await call('GET', '/state')).body;

    // validações
    assert.equal((await call('POST', '/payments', { category_id: cat, due_date: '2030-03-10' })).status, 400); // sem descrição
    assert.equal((await call('POST', '/payments', { title: 'Parcela', category_id: cat })).status, 400); // sem vencimento
    assert.equal((await call('POST', '/payments', { title: 'Parcela', category_id: cat, due_date: '2030-03-10', amount_cents: -1 })).status, 400);
    assert.equal((await call('POST', '/payments', { title: 'Parcela', category_id: cat, due_date: '2030-03-10', supplier_id: 999 })).status, 400);
    assert.equal((await call('POST', '/payments', { title: 'Parcela', category_id: cat, due_date: '2030-03-10', remind: [2] })).status, 400);

    const id = (await call('POST', '/payments', { title: 'Projeto de arquitetura — parcela 2/4', category_id: cat, due_date: '2030-03-10', amount_cents: 850000, supplier_id: arq, assignees: [beto] })).body.id;
    let t = (await state()).tasks.find((x) => x.id === id);
    assert.deepEqual(
      [t.is_payment, t.recurrence_id, t.supplier_id, t.has_boleto, t.remind, t.amount_cents, t.due_date, t.occurrence_date, t.status, t.assignees],
      [true, null, arq, false, [3, 0, -1], 850000, '2030-03-10', '2030-03-10', 'todo', [beto]]
    );

    // lembrete com a chave PIX do fornecedor e sem falar em boleto
    await app.locals.tick(new Date('2030-03-07T15:00:00Z'));
    assert.equal(mails[0].subject, 'Projeto de arquitetura — parcela 2/4 vence em 3 dias (10/03)');
    assert.match(mails[0].text, /PIX de Estúdio de arquitetura \(e-mail\): financeiro@estudio\.example — titular: Estúdio Ltda/);
    assert.deepEqual(mails[0].to, ['beto@example.com']);

    // ajustes: descrição, valor, vencimento, forma, lembretes
    assert.equal((await call('PATCH', `/payments/${id}`, { title: '' })).status, 400);
    assert.equal((await call('PATCH', `/payments/${id}`, { title: 'Arquitetura — parcela 2/4', amount_cents: 900000, due_date: '2030-03-12', has_boleto: true, remind: [0] })).status, 200);
    t = (await state()).tasks.find((x) => x.id === id);
    assert.deepEqual([t.title, t.amount_cents, t.due_date, t.has_boleto, t.remind], ['Arquitetura — parcela 2/4', 900000, '2030-03-12', true, [0]]);
    mails.length = 0;
    await app.locals.tick(new Date('2030-03-12T15:00:00Z'));
    assert.equal(mails[0].subject, 'Arquitetura — parcela 2/4 vence hoje (12/03) — falta o boleto');

    // documentos e registro em nome de um sócio: vai para a conta corrente e conclui; excluir o gasto reabre
    const up = await fetch(`${url}/payments/${id}/files?kind=comprovante`, { method: 'POST', headers: { 'X-Requested-With': 'obsoleta', 'X-File-Name': 'pix.pdf', cookie }, body: Buffer.from('%PDF') });
    assert.equal(up.status, 201);
    const exp = (await call('POST', '/expenses', { date: '2030-03-12', description: 'Arquitetura — parcela 2/4', amount_cents: 900000, paid_by: beto, task_id: id })).body.id;
    let s = await state();
    assert.deepEqual([s.tasks.find((x) => x.id === id).status, s.tasks.find((x) => x.id === id).expense_id, s.expenses[0].paid_by], ['done', exp, beto]);
    await call('DELETE', `/expenses/${exp}`);
    assert.equal((await state()).tasks.find((x) => x.id === id).status, 'todo');
    assert.equal((await call('PATCH', `/payments/${id}`, { paid_company: true, paid_amount_cents: 900000, paid_date: '2030-03-12' })).status, 200);
    assert.equal((await state()).tasks.find((x) => x.id === id).status, 'done');

    // tarefa comum não vira pagamento; num pagamento mensal, fornecedor e forma são os da recorrência
    const comum = (await call('POST', '/tasks', { category_id: cat, title: 'Comprar tinta' })).body.id;
    assert.equal((await call('PATCH', `/payments/${comum}`, { amount_cents: 100 })).status, 404);
    const rec = (await call('POST', '/recurrences', { title: 'Aluguel', category_id: cat, first_due: '2030-03-20' })).body.id;
    const mes = (await call('POST', `/recurrences/${rec}/open`, { due: '2030-03-20' })).body.id;
    assert.equal((await call('PATCH', `/payments/${mes}`, { supplier_id: arq })).status, 400);
    assert.equal((await call('PATCH', `/payments/${mes}`, { amount_cents: 500000 })).status, 200);

    // excluir o fornecedor solta o pagamento, que continua existindo
    await call('DELETE', `/suppliers/${arq}`);
    assert.equal((await state()).tasks.find((x) => x.id === id).supplier_id, null);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('@todos menciona todas as pessoas ativas, menos quem escreveu', async () => {
  const ana = client();
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  const users = (await ana('GET', '/users')).body;
  const active = users.filter((u) => u.active).map((u) => u.id);
  const cat = (await ana('POST', '/categories', { name: 'Avisos' })).body.id;
  const task = (await ana('POST', '/tasks', { category_id: cat, title: 'Reunião de sócios' })).body.id;
  const unseen = async (who) => (await who('GET', '/state')).body.mentions.filter((m) => m.kind === 'task' && m.target_id === task).length;

  await ana('POST', '/comments', { kind: 'task', id: task, body: 'Pessoal, reunião amanhã às 10h. @todos' });
  const others = [];
  for (const u of users.filter((x) => x.active && x.email !== 'ana@example.com')) {
    const c = client();
    const pw = { 'dora@example.com': 'senha-da-dora-123' }[u.email];
    if (!pw) continue;
    await c('POST', '/login', { email: u.email, password: pw });
    others.push(c);
  }
  assert.ok(others.length >= 1 && active.length >= 2);
  for (const c of others) assert.equal(await unseen(c), 1);
  assert.equal(await unseen(ana), 0); // quem escreveu não se menciona

  // "@todosnoite" e e-mails não contam; "@Todos," conta
  await ana('POST', '/comments', { kind: 'task', id: task, body: 'escreva para contato@todos.com ou @todosnoite' });
  for (const c of others) assert.equal(await unseen(c), 1);
  await others[0]('POST', '/comments/seen', { kind: 'task', id: task });
  await ana('POST', '/comments', { kind: 'task', id: task, body: 'Ok, @Todos, confirmado.' });
  assert.equal(await unseen(others[0]), 1);
});

test('PDF: visualizador servido pelo sistema e comentários por página', async () => {
  const ana = client();
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  const dora = client();
  await dora('POST', '/login', { email: 'dora@example.com', password: 'senha-da-dora-123' });
  const doraId = (await dora('GET', '/me')).body.id;

  // o PDF.js vem do próprio sistema (a política de segurança não deixa buscar fora)
  const root = base.replace(/\/api$/, '');
  for (const p of ['/vendor/pdfjs/build/pdf.min.mjs', '/vendor/pdfjs/build/pdf.worker.min.mjs']) {
    const r = await fetch(root + p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type'), /javascript/);
  }
  assert.equal((await fetch(root + '/vendor/pdfjs/package.json')).status, 404); // só as pastas necessárias
  assert.match((await fetch(root + '/')).headers.get('content-security-policy'), /script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'/);

  const folder = (await ana('POST', '/folders', { name: 'Contratos PDF' })).body.id;
  const up = await fetch(`${base}/folders/${folder}/files`, { method: 'POST', headers: { 'X-Requested-With': 'obsoleta', 'X-File-Name': 'contrato.pdf', cookie: ana.cookie() }, body: Buffer.from('%PDF-1.7 contrato') });
  const file = (await up.json()).id;
  // o PDF abre no navegador e aceita leitura por partes (o visualizador carrega só o que precisa)
  const part = await fetch(`${base}/files/${file}`, { headers: { cookie: ana.cookie(), Range: 'bytes=0-4' } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), '%PDF-');

  // comentários: com página, sem página (o documento inteiro); página só em arquivo
  assert.equal((await ana('POST', '/comments', { kind: 'file', id: file, body: 'Cláusula 4 está errada, @Dora', page: 3 })).status, 201);
  assert.equal((await ana('POST', '/comments', { kind: 'file', id: file, body: 'Revisar o contrato todo' })).status, 201);
  assert.equal((await ana('POST', '/comments', { kind: 'file', id: file, body: 'x', page: 0 })).status, 400);
  assert.equal((await ana('POST', '/comments', { kind: 'file', id: file, body: 'x', page: '2' })).status, 400);
  assert.equal((await ana('POST', '/comments', { kind: 'file', id: 999999, body: 'x', page: 1 })).status, 404);
  const task = (await ana('POST', '/tasks', { category_id: (await ana('POST', '/categories', { name: 'PDF' })).body.id, title: 't' })).body.id;
  assert.equal((await ana('POST', '/comments', { kind: 'task', id: task, body: 'x', page: 1 })).status, 400);

  const list = (await dora('GET', `/comments?kind=file&id=${file}`)).body;
  assert.deepEqual(list.map((c) => [c.page, c.body]), [[3, 'Cláusula 4 está errada, @Dora'], [null, 'Revisar o contrato todo']]);
  const st = (await dora('GET', '/state')).body;
  assert.equal(st.files.find((f) => f.id === file).comments, 2);
  assert.deepEqual(st.mentions.filter((m) => m.kind === 'file').map((m) => [m.target_id, m.page]), [[file, 3]]);
  const feed = (await dora('GET', '/activity')).body;
  assert.ok(feed.some((a) => a.kind === 'files' && a.target_id === file && a.title === 'contrato.pdf' && a.detail.startsWith('Página 3: Cláusula 4')));
  const found = (await dora('GET', '/search?q=clausula')).body;
  assert.deepEqual(found.map((c) => [c.kind, c.target_id, c.page]), [['file', file, 3]]);
  assert.ok(doraId);

  // excluir o arquivo leva os comentários junto
  assert.equal((await ana('DELETE', `/files/${file}`)).status, 200);
  assert.equal((await ana('GET', `/comments?kind=file&id=${file}`)).status, 404);
  assert.equal((await dora('GET', '/state')).body.mentions.filter((m) => m.kind === 'file').length, 0);
});

test('aba 3D: o estudo vem do próprio sistema, só para quem entrou, isolado do resto', async () => {
  const anon = await fetch(`${base}/estudo-3d`);
  assert.equal(anon.status, 401);
  const ana = client();
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  const res = await fetch(`${base}/estudo-3d`, { headers: { cookie: ana.cookie() } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/html/);
  const csp = res.headers.get('content-security-policy');
  assert.match(csp, /sandbox allow-scripts;/); // sem allow-same-origin: não lê cookies nem chama a API
  assert.match(csp, /default-src 'none'/); // nem busca nada fora
  assert.match(csp, /frame-ancestors 'self'/);
  assert.match(await res.text(), /<title>Obsoleta — estudo preliminar em 3D<\/title>/);
  assert.match((await fetch(base.replace(/\/api$/, '/'))).headers.get('content-security-policy'), /frame-src 'self' https:\/\/www\.instagram\.com/);
});

test('anexos em comentários: enviar, baixar, permissões e limpeza', async () => {
  const ana = client(); // admin
  await ana('POST', '/login', { email: 'ana@example.com', password: cookieOf.password });
  const dora = client();
  await dora('POST', '/login', { email: 'dora@example.com', password: 'senha-da-dora-123' });
  const filesDir = `${uploadDir}-arquivos`;
  const stored = () => fs.readdirSync(filesDir).length;
  const before = stored();
  const cat = (await ana('POST', '/categories', { name: 'Anexos' })).body.id;
  const task = (await ana('POST', '/tasks', { category_id: cat, title: 'Contrato de aluguel' })).body.id;
  const up = (who, commentId, name, body) =>
    fetch(`${base}/comments/${commentId}/files`, { method: 'POST', headers: { 'X-Requested-With': 'obsoleta', 'X-File-Name': encodeURIComponent(name), cookie: who.cookie() }, body });

  // comentário sem texto só vale quando vem com anexo
  assert.equal((await dora('POST', '/comments', { kind: 'task', id: task, body: '' })).status, 400);
  const c1 = (await dora('POST', '/comments', { kind: 'task', id: task, body: '', with_files: true })).body.id;
  const c2 = (await dora('POST', '/comments', { kind: 'task', id: task, body: 'Segue a minuta' })).body.id;
  assert.equal((await up(ana, c1, 'x.pdf', Buffer.from('%PDF'))).status, 403); // só a autora anexa
  assert.equal((await up(dora, 99999, 'x.pdf', Buffer.from('%PDF'))).status, 404);
  const f1 = (await (await up(dora, c1, 'minuta v2.pdf', Buffer.from('%PDF minuta'))).json()).id;
  const f2 = (await (await up(dora, c2, 'foto.png', Buffer.from('png!'))).json()).id;
  assert.equal(stored(), before + 2);

  const thread = (await ana('GET', `/comments?kind=task&id=${task}`)).body;
  assert.deepEqual(thread.map((c) => [c.body, c.files]), [['', [{ id: f1, name: 'minuta v2.pdf', size: 11 }]], ['Segue a minuta', [{ id: f2, name: 'foto.png', size: 4 }]]]);
  const got = await fetch(`${base}/comment-files/${f1}`, { headers: { cookie: ana.cookie() } });
  assert.equal(await got.text(), '%PDF minuta');
  assert.equal(got.headers.get('content-type'), 'application/pdf');
  assert.equal((await fetch(`${base}/comment-files/${f1}`)).status, 401);

  // remover um anexo; excluir o comentário; excluir a tarefa — os arquivos somem do disco
  const caio = client();
  await caio('POST', '/login', { email: 'caioreis@example.com', password: 'senha-do-caio-456' });
  assert.equal((await caio('DELETE', `/comment-files/${f2}`)).status, 403);
  assert.equal((await dora('DELETE', `/comment-files/${f2}`)).status, 200);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(stored(), before + 1);
  const f3 = (await (await up(dora, c2, 'outra.png', Buffer.from('png2'))).json()).id;
  assert.equal((await dora('DELETE', `/comments/${c2}`)).status, 200);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal((await fetch(`${base}/comment-files/${f3}`, { headers: { cookie: ana.cookie() } })).status, 404);
  assert.equal(stored(), before + 1);
  await ana('DELETE', `/tasks/${task}`);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(stored(), before);
});

// ---------- votação dos sócios ----------

const votacao = require('../votacao');

test('votação: selo sobre os cinco sócios, "Outra" não decide, múltipla seleção por item', () => {
  const unica = { tipo: 'unica', opcoes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'outra', outra: true }] };
  const v = (...ids) => ids.map((x) => ({ escolhas: [x] }));
  const selo = (votes) => votacao.tally(unica, votes, 5);
  assert.deepEqual([selo(v('a', 'a', 'a', 'a', 'a')).selo, selo(v('a', 'a', 'a', 'a', 'a')).opcao], ['unanimidade', 'a']);
  assert.deepEqual([selo(v('b', 'b', 'b', 'b', 'a')).selo, selo(v('b', 'b', 'b', 'b', 'a')).votos_lider], ['maioria', 4]);
  assert.deepEqual([selo(v('c', 'c', 'c', 'a', 'b')).selo, selo(v('c', 'c', 'c', 'a', 'b')).opcao], ['maioria', 'c']);
  assert.equal(selo(v('a', 'a', 'b', 'b', 'c')).selo, 'sem_maioria'); // 2-2-1
  assert.equal(selo(v('a', 'a', 'b', 'b', 'c')).opcao, null);
  // a conta é sobre os cinco, não sobre quem já votou: 3 votos iguais com 2 faltando é maioria, não unanimidade
  const parcial = selo(v('a', 'a', 'a'));
  assert.deepEqual([parcial.selo, parcial.faltam], ['maioria', 2]);
  assert.equal(selo(v('a', 'a')).selo, 'sem_maioria');
  assert.equal(selo([]).selo, 'sem_maioria');
  // "Outra / quero discutir" entra na contagem, mas nunca vira decisão
  const discutir = selo(v('outra', 'outra', 'outra', 'a', 'a'));
  assert.deepEqual([discutir.selo, discutir.discutir, discutir.opcao], ['sem_maioria', 3, null]);
  // múltipla seleção: um selo por item
  const multi = { tipo: 'multipla', opcoes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'outra', outra: true }] };
  const m = votacao.tally(multi, [{ escolhas: ['a', 'b'] }, { escolhas: ['a', 'b'] }, { escolhas: ['a', 'b'] }, { escolhas: ['a'] }, { escolhas: ['a', 'outra'] }], 5);
  assert.deepEqual(m.itens.map((x) => [x.id, x.votos, x.selo]), [['a', 5, 'unanimidade'], ['b', 3, 'maioria'], ['c', 0, 'sem_maioria']]);
  assert.deepEqual(m.aprovados, ['a', 'b']);
  // opção tirada do arquivo depois de votada aparece à parte
  assert.deepEqual(votacao.tally(unica, [{ escolhas: ['z'] }], 5).removidas, { z: 1 });
});

test('votação: o arquivo de questões é conferido ao ler', () => {
  const ok = { id: 'r1', titulo: 'R', encerramento: '2030-01-01T23:59:00-03:00', questoes: [{ id: 'q1', bloco: 'B', titulo: 'T', tipo: 'unica', opcoes: [{ id: 'a', texto: 'A' }, { id: 'b', texto: 'B' }] }] };
  const parse = (o) => votacao.parseRound('r.json', JSON.stringify(o));
  const r = parse(ok);
  assert.deepEqual(r.questoes[0].opcoes.map((o) => o.id), ['a', 'b', 'outra']); // "Outra" entra sozinha
  const broken = (change, msg) => assert.throws(() => parse({ ...ok, ...change }), msg);
  broken({ encerramento: '20/12/2026' }, /encerramento/);
  broken({ questoes: [{ ...ok.questoes[0], tipo: 'livre' }] }, /tipo/);
  broken({ questoes: [ok.questoes[0], ok.questoes[0]] }, /repetido/);
  broken({ questoes: [{ ...ok.questoes[0], opcoes: [{ id: 'a', texto: 'A' }] }] }, /duas opções/);
  broken({ questoes: [{ ...ok.questoes[0], opcoes: [{ id: 'a', texto: 'A' }, { id: 'outra', texto: 'x' }] }] }, /reservado/);
  assert.throws(() => votacao.parseRound('r.json', '{ quebrado'), /JSON inválido/);
  // a rodada de verdade do projeto é válida
  const real = votacao.loadRounds(path.join(__dirname, '..', 'votacao'));
  assert.equal(real[0].questoes.length, 19);
  assert.deepEqual(real[0].questoes.filter((x) => x.tipo === 'multipla').map((x) => x.id), ['q07']);
});

test('votação: um voto por sócio, troca com histórico, resultado oculto até votar, bloqueio após o prazo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsoleta-vot-'));
  const polls = path.join(dir, 'votacao');
  fs.mkdirSync(polls);
  const question = (id, tipo = 'unica') => ({ id, bloco: 'Gestão', titulo: `Questão ${id}`, contexto: '', tipo, opcoes: [{ id: 'a', texto: 'A' }, { id: 'b', texto: 'B' }, { id: 'c', texto: 'C' }] });
  fs.writeFileSync(path.join(polls, '1-aberta.json'), JSON.stringify({ id: 'aberta', titulo: 'Aberta', encerramento: '2030-06-30T23:59:00-03:00', questoes: [question('q1'), question('q2', 'multipla')] }));
  fs.writeFileSync(path.join(polls, '2-encerrada.json'), JSON.stringify({ id: 'velha', titulo: 'Encerrada', encerramento: '2030-01-01T00:00:00-03:00', questoes: [question('q1')] }));
  let clock = Date.parse('2030-03-01T12:00:00Z');
  const app = createApp({ dbPath: ':memory:', uploadDir: path.join(dir, 'u'), filesDir: path.join(dir, 'f'), pollsDir: polls, now: () => clock, admin: { name: 'Ana', email: 'ana@example.com', password: 'senha-da-ana-123' } });
  const srv = app.listen(0);
  await new Promise((r) => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}/api`;
  const session = () => {
    let cookie = '';
    return async (method, p, body) => {
      const res = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'obsoleta', cookie }, body: body ? JSON.stringify(body) : undefined });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return { status: res.status, body: await res.json().catch(() => null) };
    };
  };
  try {
    const ana = session();
    await ana('POST', '/login', { email: 'ana@example.com', password: 'senha-da-ana-123' });
    const people = {};
    for (const name of ['Beto', 'Caio', 'Dani', 'Eva']) {
      const email = `${name.toLowerCase()}@example.com`;
      people[name] = { id: (await ana('POST', '/users', { name, email, password: `senha-de-${name}-123` })).body.id, call: session() };
      await people[name].call('POST', '/login', { email, password: `senha-de-${name}-123` });
    }
    // quem não é sócio não vota nem conta no quórum
    const gerente = (await ana('POST', '/users', { name: 'Gerente', email: 'gerente@example.com', password: 'senha-do-gerente-1', vota: false })).body.id;
    const ger = session();
    await ger('POST', '/login', { email: 'gerente@example.com', password: 'senha-do-gerente-1' });
    const beto = people.Beto.call;
    const caio = people.Caio.call;
    const get = async (who, round = 'aberta', qid = 'q1') => (await who('GET', '/votacao')).body.rodadas.find((r) => r.id === round).questoes.find((x) => x.id === qid);
    const vote = (who, escolhas, comentario, round = 'aberta', qid = 'q1') => who('PUT', `/votacao/${round}/${qid}`, { escolhas, comentario });
    const st = (await ana('GET', '/votacao')).body;
    assert.deepEqual([st.eleitores.length, st.pode_votar, st.eleitores.some((u) => u.id === gerente)], [5, true, false]);
    assert.equal((await ger('GET', '/votacao')).body.pode_votar, false);
    assert.equal((await vote(ger, ['a'])).status, 403);
    assert.equal((await fetch(`${url}/votacao`)).status, 401);

    // validações
    assert.equal((await vote(beto, [])).status, 400);
    assert.equal((await vote(beto, ['a', 'b'])).status, 400); // escolha única
    assert.equal((await vote(beto, ['z'])).status, 400);
    assert.equal((await vote(beto, ['outra'])).status, 400); // "Outra" exige comentário
    assert.equal((await vote(beto, ['outra'], '   ')).status, 400);
    assert.equal((await beto('PUT', '/votacao/aberta/q99', { escolhas: ['a'] })).status, 404);

    // resultado oculto para quem ainda não votou: só a contagem de quem votou
    assert.equal((await vote(beto, ['a'], 'prefiro igual')).status, 200);
    let qCaio = await get(caio);
    assert.deepEqual([qCaio.visivel, qCaio.votaram, qCaio.eleitores, qCaio.meu_voto, qCaio.resultado], [false, 1, 5, null, undefined]);
    const raw = JSON.stringify((await caio('GET', '/votacao')).body);
    assert.ok(!raw.includes('prefiro igual')); // o comentário do Beto nem sai do servidor
    let qBeto = await get(beto);
    assert.equal(qBeto.visivel, true);
    assert.deepEqual(qBeto.resultado.votos.map((v) => [v.user_id, v.escolhas, v.comentario]), [[people.Beto.id, ['a'], 'prefiro igual']]);
    assert.equal((await get(beto, 'aberta', 'q2')).visivel, false); // visibilidade é por questão

    // um voto por sócio: votar de novo troca o voto, não soma
    clock += 60_000;
    assert.equal((await vote(beto, ['b'])).status, 200);
    clock += 60_000;
    assert.deepEqual((await vote(beto, ['b'])).body, { ok: true, alterado: false }); // igual ao atual: não vira histórico
    assert.equal((await vote(beto, ['outra'], 'quero conversar sobre isso')).status, 200);
    qBeto = await get(beto);
    assert.equal(qBeto.votaram, 1);
    assert.deepEqual(qBeto.resultado.votos.length, 1);
    assert.deepEqual(qBeto.meu_voto.escolhas, ['outra']);
    assert.deepEqual(qBeto.resultado.votos[0].historico.map((h) => [h.escolhas, h.comentario, h.em]), [
      [['a'], 'prefiro igual', '2030-03-01 12:00:00'],
      [['b'], '', '2030-03-01 12:01:00'],
      [['outra'], 'quero conversar sobre isso', '2030-03-01 12:02:00'],
    ]);
    assert.equal(qBeto.resultado.selo, 'sem_maioria');

    // quatro de cinco na mesma opção: maioria; o quinto completa a unanimidade
    await vote(beto, ['c']);
    for (const name of ['Caio', 'Dani', 'Eva']) await vote(people[name].call, ['c']);
    qCaio = await get(caio);
    assert.deepEqual([qCaio.visivel, qCaio.votaram, qCaio.resultado.selo, qCaio.resultado.opcao, qCaio.resultado.votos_lider, qCaio.resultado.faltam], [true, 4, 'maioria', 'c', 4, 1]);
    await vote(ana, ['c']);
    assert.equal((await get(ana)).resultado.selo, 'unanimidade');

    // múltipla seleção, com "Outra" junto
    assert.equal((await vote(beto, ['a', 'c', 'outra'], 'e também X', 'aberta', 'q2')).status, 200);
    assert.deepEqual((await get(beto, 'aberta', 'q2')).meu_voto.escolhas, ['a', 'c', 'outra']);

    // as novidades dizem que a pessoa votou, nunca em quê
    const feed = (await caio('GET', '/activity')).body;
    const entry = feed.find((a) => a.kind === 'votacao' && a.user_id === people.Beto.id);
    assert.ok(entry && /^(votou|mudou o voto) na votação$/.test(entry.text) && entry.detail.startsWith('Questão'));
    assert.ok(!feed.some((a) => a.kind === 'votacao' && /quero conversar|prefiro/.test(a.detail)));

    // rodada encerrada: somente leitura, e o resultado aparece para todos, inclusive quem não votou
    const velha = await get(caio, 'velha');
    assert.deepEqual([velha.visivel, velha.meu_voto, velha.resultado.votaram], [true, null, 0]);
    assert.equal((await vote(caio, ['a'], '', 'velha')).status, 409);
    const ger1 = await get(ger, 'velha');
    assert.equal(ger1.visivel, true);
    // o prazo passa: a rodada aberta também fecha
    clock = Date.parse('2030-07-01T03:00:00Z'); // 1 minuto depois de 30/06 23:59 em Brasília
    assert.equal((await vote(caio, ['a'])).status, 409);
    const closed = (await ger('GET', '/votacao')).body.rodadas.find((r) => r.id === 'aberta');
    assert.deepEqual([closed.encerrada, closed.questoes[0].visivel, closed.questoes[0].resultado.selo], [true, true, 'unanimidade']);
    assert.deepEqual((await get(caio)).meu_voto.escolhas, ['c']); // o voto continua lá

    // tirar alguém do quórum muda a base do selo
    await ana('PATCH', `/users/${people.Eva.id}`, { vota: false });
    const sem = await get(ana);
    assert.deepEqual([sem.eleitores, sem.votaram, sem.resultado.selo], [4, 4, 'unanimidade']);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
