'use strict';

// Votação dos sócios: leitura das rodadas (arquivos JSON na pasta votacao/) e cálculo do selo.
// As regras ficam aqui, sem banco nem HTTP, para serem testadas isoladamente.

const fs = require('node:fs');
const path = require('node:path');

const OUTRA = 'outra';
const OUTRA_TEXTO = 'Outra / quero discutir';
const TIPOS = ['unica', 'multipla'];
const ID = /^[A-Za-z0-9_-]{1,40}$/;

function fail(file, msg) {
  throw new Error(`Votação: ${path.basename(file)}: ${msg}`);
}

function str(file, where, v, max, required = true) {
  if (v == null || v === '') {
    if (required) fail(file, `${where} está vazio.`);
    return '';
  }
  if (typeof v !== 'string') fail(file, `${where} precisa ser texto.`);
  if (v.length > max) fail(file, `${where} passa de ${max} caracteres.`);
  return v.trim();
}

// Lê e confere uma rodada. Qualquer erro impede o app de subir, com a mensagem no log.
function parseRound(file, raw) {
  let r;
  try {
    r = JSON.parse(raw);
  } catch (e) {
    fail(file, `JSON inválido (${e.message}).`);
  }
  if (!r || typeof r !== 'object') fail(file, 'o arquivo precisa conter um objeto.');
  if (!ID.test(r.id || '')) fail(file, '"id" da rodada inválido (letras, números, - e _).');
  const closesAt = Date.parse(r.encerramento);
  if (typeof r.encerramento !== 'string' || !/T\d{2}:\d{2}/.test(r.encerramento) || Number.isNaN(closesAt)) {
    fail(file, '"encerramento" precisa ser data e hora, por exemplo "2026-12-20T23:59:00-03:00".');
  }
  if (!Array.isArray(r.questoes) || !r.questoes.length) fail(file, '"questoes" precisa ser uma lista com ao menos uma questão.');
  const seen = new Set();
  const questoes = r.questoes.map((q, i) => {
    const where = `questão ${i + 1}`;
    if (!q || typeof q !== 'object') fail(file, `${where} inválida.`);
    if (!ID.test(q.id || '')) fail(file, `${where}: "id" inválido.`);
    if (seen.has(q.id)) fail(file, `id de questão repetido: "${q.id}".`);
    seen.add(q.id);
    if (!TIPOS.includes(q.tipo)) fail(file, `${where} (${q.id}): "tipo" precisa ser "unica" ou "multipla".`);
    if (!Array.isArray(q.opcoes) || q.opcoes.length < 2) fail(file, `${where} (${q.id}): precisa de ao menos duas opções.`);
    const ids = new Set();
    const opcoes = q.opcoes.map((o, k) => {
      if (!o || !ID.test(o.id || '')) fail(file, `${where} (${q.id}), opção ${k + 1}: "id" inválido.`);
      if (o.id === OUTRA) fail(file, `${where} (${q.id}): o id "${OUTRA}" é reservado; a opção "${OUTRA_TEXTO}" entra sozinha.`);
      if (ids.has(o.id)) fail(file, `${where} (${q.id}): id de opção repetido: "${o.id}".`);
      ids.add(o.id);
      return { id: o.id, texto: str(file, `${where} (${q.id}), opção ${o.id}`, o.texto, 300) };
    });
    return {
      id: q.id,
      numero: i + 1,
      bloco: str(file, `${where} (${q.id}): "bloco"`, q.bloco, 120),
      titulo: str(file, `${where} (${q.id}): "titulo"`, q.titulo, 300),
      contexto: str(file, `${where} (${q.id}): "contexto"`, q.contexto, 1000, false),
      tipo: q.tipo,
      opcoes: [...opcoes, { id: OUTRA, texto: OUTRA_TEXTO, outra: true }],
    };
  });
  return {
    id: r.id,
    titulo: str(file, '"titulo" da rodada', r.titulo, 200),
    descricao: str(file, '"descricao" da rodada', r.descricao, 2000, false),
    encerramento: r.encerramento,
    closesAt,
    questoes,
  };
}

function loadRounds(dir) {
  if (!fs.existsSync(dir)) return [];
  const rounds = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => parseRound(path.join(dir, f), fs.readFileSync(path.join(dir, f), 'utf8')));
  const ids = new Set();
  for (const r of rounds) {
    if (ids.has(r.id)) throw new Error(`Votação: duas rodadas com o id "${r.id}".`);
    ids.add(r.id);
  }
  return rounds;
}

// Selo de uma contagem, sempre sobre o total de sócios que votam (não sobre quem já votou).
function sealOf(count, electorate) {
  if (electorate > 0 && count === electorate) return 'unanimidade';
  if (count > electorate / 2) return 'maioria';
  return 'sem_maioria';
}

// votes: [{ escolhas: [ids] }] dos sócios que votam. Devolve contagem por opção e o selo.
// "Outra / quero discutir" nunca forma decisão: entra na contagem, mas não no selo.
// Escolha única: um selo para a questão, pela opção mais votada.
// Múltipla seleção: um selo por item (quantos marcaram aquele item).
function tally(question, votes, electorate) {
  const contagem = Object.fromEntries(question.opcoes.map((o) => [o.id, 0]));
  const removidas = {};
  for (const v of votes) {
    for (const id of v.escolhas) {
      if (id in contagem) contagem[id] += 1;
      else removidas[id] = (removidas[id] || 0) + 1; // opção tirada do arquivo depois de votada
    }
  }
  const real = question.opcoes.filter((o) => !o.outra);
  const base = { votaram: votes.length, eleitores: electorate, faltam: Math.max(0, electorate - votes.length), contagem, removidas, discutir: contagem[OUTRA] };
  if (question.tipo === 'multipla') {
    const itens = real.map((o) => ({ id: o.id, votos: contagem[o.id], selo: sealOf(contagem[o.id], electorate) }));
    return { ...base, itens, aprovados: itens.filter((x) => x.selo !== 'sem_maioria').map((x) => x.id) };
  }
  const top = Math.max(0, ...real.map((o) => contagem[o.id]));
  const leaders = real.filter((o) => contagem[o.id] === top && top > 0).map((o) => o.id);
  const selo = sealOf(top, electorate);
  return { ...base, selo, opcao: selo === 'sem_maioria' ? null : leaders[0], votos_lider: top, empate: leaders.length > 1 };
}

const SEAL_LABEL = { unanimidade: 'unanimidade', maioria: 'maioria', sem_maioria: 'sem maioria' };

module.exports = { OUTRA, OUTRA_TEXTO, loadRounds, parseRound, sealOf, tally, SEAL_LABEL };
