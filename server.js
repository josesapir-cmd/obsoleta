'use strict';

const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const votacao = require('./votacao');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { DatabaseSync } = require('node:sqlite');
const { fetchPreview } = require('./preview');
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server');

const SESSION_DAYS = 30;
const MIN_PASSWORD = 10;
const STATUSES = ['todo', 'doing', 'done'];
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES_PER_REF = 30;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
// Só estes tipos abrem no navegador; o resto é sempre baixado, para que um arquivo
// enviado (HTML, SVG...) nunca rode como página do próprio sistema.
const INLINE_TYPES = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  txt: 'text/plain; charset=utf-8',
};
const REACTIONS = ['👍', '❤️', '😂', '😮', '🤔', '👎'];
const COLORS = ['vinho', 'ambar', 'oliva', 'petroleo', 'azul', 'ameixa', 'grafite'];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => {
  throw new HttpError(400, msg);
};

// ---------- validação ----------

function text(v, label, max, required = false) {
  if (v == null) v = '';
  if (typeof v !== 'string') bad(`${label}: valor inválido.`);
  v = v.trim();
  if (required && !v) bad(`${label} é obrigatório.`);
  if (v.length > max) bad(`${label}: máximo de ${max} caracteres.`);
  return v;
}

function intId(v, label = 'Identificador') {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < 1) bad(`${label} inválido.`);
  return n;
}

function httpUrl(v) {
  let s = text(v, 'Link', 2000);
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    bad('Link inválido.');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') bad('O link precisa ser http ou https.');
  return u.href;
}

// Chaves PIX: guardadas já normalizadas (só dígitos, minúsculas), como o banco as aceita ao colar.
const PIX_TYPES = { cnpj: 'CNPJ', cpf: 'CPF', email: 'e-mail', telefone: 'celular', aleatoria: 'chave aleatória' };
function cpfOk(d) {
  const dv = (n) => {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += Number(d[i]) * (n + 1 - i);
    return ((sum * 10) % 11) % 10;
  };
  return !/^(\d)\1+$/.test(d) && dv(9) === Number(d[9]) && dv(10) === Number(d[10]);
}
// Vale também para o CNPJ com letras: cada caractere entra na conta pelo código menos 48.
function cnpjOk(c) {
  const dv = (n) => {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += (c.charCodeAt(i) - 48) * (((n - 1 - i) % 8) + 2);
    return sum % 11 < 2 ? 0 : 11 - (sum % 11);
  };
  return !/^0+$/.test(c) && dv(12) === Number(c[12]) && dv(13) === Number(c[13]);
}
function pixKey(type, raw) {
  if (!Object.hasOwn(PIX_TYPES, type)) bad('Tipo de chave PIX inválido.');
  let v = text(raw, 'Chave PIX', 140, true);
  if (type === 'cpf') {
    v = v.replace(/[.\s-]/g, '');
    if (!/^\d{11}$/.test(v) || !cpfOk(v)) bad('CPF inválido: confira os dígitos.');
  } else if (type === 'cnpj') {
    v = v.replace(/[.\/\s-]/g, '').toUpperCase();
    if (!/^[0-9A-Z]{12}\d{2}$/.test(v) || !cnpjOk(v)) bad('CNPJ inválido: confira os dígitos.');
  } else if (type === 'email') {
    v = v.toLowerCase();
    if (v.length > 77 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) bad('E-mail inválido.');
  } else if (type === 'telefone') {
    let d = v.replace(/[\s()+.-]/g, '');
    if (/^\d{10,11}$/.test(d)) d = `55${d}`;
    if (!/^55\d{10,11}$/.test(d)) bad('Celular inválido: informe DDD e número.');
    v = `+${d}`;
  } else {
    v = v.toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)) bad('Chave aleatória inválida: são 32 letras e números separados por hifens.');
  }
  return v;
}
function pixLabel(type, key) {
  if (type === 'cpf') return key.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  if (type === 'cnpj') return key.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5');
  if (type === 'telefone') return key.replace(/^\+55(\d{2})(\d{4,5})(\d{4})$/, '+55 ($1) $2-$3');
  return key;
}

function dueDate(v) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) {
    bad('Prazo inválido.');
  }
  return v;
}

function email(v) {
  const s = text(v, 'E-mail', 200, true).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) bad('E-mail inválido.');
  return s;
}

function password(v) {
  if (typeof v !== 'string' || v.length < MIN_PASSWORD) {
    bad(`A senha precisa ter pelo menos ${MIN_PASSWORD} caracteres.`);
  }
  if (v.length > 200) bad('Senha longa demais.');
  return v;
}

// ---------- senhas e sessões ----------

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(pw, stored) {
  const [, saltHex, hashHex] = stored.split('$');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Tipo decidido pelo conteúdo do arquivo, nunca pelo que o navegador declara.
function imageType(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  const head = buf.toString('latin1', 0, 12);
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif';
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) return 'image/webp';
  return null;
}

// ---------- pesquisa de mercado: leitura da planilha e itens-âncora ----------

const foldText = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

// CSV separado por ponto e vírgula, com campos entre aspas (o formato pedido à coleta).
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cur = '';
  let quoted = false;
  const src = text.replace(/^\ufeff/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ';') {
      row.push(cur);
      cur = '';
    } else if (ch === '\n') {
      row.push(cur);
      rows.push(row);
      row = [];
      cur = '';
    } else if (ch !== '\r') {
      cur += ch;
    }
  }
  if (cur || row.length) {
    row.push(cur);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim()));
}

// Seções da tela de Cardápio e os itens comparáveis de cada uma.
const MARKET_SECTIONS = [
  { title: 'Cafés quentes', items: ['Espresso', 'Espresso duplo', 'Filtrado da casa', 'Filtrado por método ou grão especial', 'Macchiato', 'Cappuccino', 'Latte ou café com leite', 'Flat white', 'Mocha'] },
  { title: 'Gelados e outras bebidas', items: ['Cold brew', 'Iced latte', 'Espresso tônica', 'Chocolate quente', 'Matcha latte', 'Suco de laranja', 'Água'] },
  { title: 'Para comer', items: ['Pão de queijo (porção varia)', 'Pão na chapa', 'Croissant simples', 'Misto quente', 'Queijo quente', 'Bolo (fatia)', 'Cookie', 'Brownie'] },
];
const MARKET_ANCHORS = MARKET_SECTIONS.flatMap((sec) => sec.items);
const HOUSE_TYPES = ['cafe', 'padaria', 'brunch', 'livraria'];

// Reconhece, pelo nome escrito no cardápio, os itens que dá para comparar entre casas.
// Fica de fora o que distorce a comparação: combos, versões com sabor, leite vegetal, adicionais.
const ML = '( ?\\(?\\d+ ?ml\\)?)?';
const whole = (pattern, value) => new RegExp(`^(?:${pattern})$`).test(value);
function anchorOf(item, variation, category) {
  const it = foldText(item).replace(/\s+/g, ' ');
  const v = foldText(variation);
  const cat = foldText(category);
  if (/combo|combinado/.test(cat) || it.includes('nude') || v.includes('adicional') || v.includes('vegetal')) return '';
  if (whole(`(cafe )?(espresso|expresso)( simples| curto| classico| padrao)?${ML}`, it) && !cat.includes('gelad') && !/long|duplo|x2/.test(v)) return 'Espresso';
  if (whole('(espresso|expresso)( simples)? ?/ ?(duplo|carioca)', it)) return /duplo|x2/.test(v) ? 'Espresso duplo' : 'Espresso';
  if (whole(`(double espresso|(espresso|expresso) duplo)${ML}`, it)) return 'Espresso duplo';
  if (whole(`(cafe da casa|coado|filtrado da casa( \\(batch brew\\))?|filtrado do dia|cafe coado especial hario system)${ML}`, it)) return 'Filtrado da casa';
  if (whole(`(filtrado( \\(filter\\)| v60| especial| visitante| microlote)?|v60|coados|cafe na prensa)${ML}`, it) && !cat.includes('gelad') && !v.includes('x2')) {
    return 'Filtrado por método ou grão especial';
  }
  if (whole(`cap+uc+ino( italiano| tradicional)?${ML}`, it) || ((it === 'cappuccino / latte' || it === 'cappuccino / duplo') && v === 'cappuccino')) return 'Cappuccino';
  if (whole(`(latte|cafe com leite|pingado|latte macchiato)${ML}`, it) || (it === 'cappuccino / latte' && v === 'latte')) return 'Latte ou café com leite';
  if (whole(`flat white${ML}`, it)) return 'Flat white';
  if (whole(`macchiat+o${ML}`, it)) return 'Macchiato';
  if (whole(`(mocha|mocaccino|mochaccino|mocaccino caramelo)${ML}`, it)) return 'Mocha';
  if (whole(`chocolate quente( cremoso| \\(hot chocolate\\))?${ML}`, it)) return 'Chocolate quente';
  if (whole(`cold ?brew${ML}`, it)) return 'Cold brew';
  if (whole('(espresso|expresso) tonica', it)) return 'Espresso tônica';
  if (whole('(iced latte|latte gelado( \\(iced latte\\))?|iced latte/latte gelado)', it) && !v) return 'Iced latte';
  if (whole('matcha latte( quente| \\(quente ou gelado\\))?', it) && (v === '' || v === 'quente')) return 'Matcha latte';
  if (whole('suco de laranja( natural| \\(laranja legal\\))?', it)) return 'Suco de laranja';
  if (whole('agua( mineral| prata( [sc]/ gas)?| com gas| sem gas| com (ou|e) sem gas| - ?\\d+ml)?( ?-? ?\\d+ ?ml)?', it)) return 'Água';
  if (it.startsWith('pao de queijo')) return 'Pão de queijo (porção varia)';
  if (it === 'croissant' || it === 'croissant na chapa') return 'Croissant simples';
  if (whole('(bolo|bolo do dia|bolos caseiros|bolo \\(cake\\)|bolo da estacao|bolo do dia \\(consultar sabor\\))', it)) return 'Bolo (fatia)';
  if (it.startsWith('cookie') && !v.includes('2 un')) return 'Cookie';
  if (whole('brownie( traco| chocolatudo)?', it) && !v.includes('sorvete')) return 'Brownie';
  if ((it === 'misto quente' || it === 'misto na torrada petropolis') && !v.includes('croissant')) return 'Misto quente';
  if (it === 'queijo quente' && !v.includes('croissant')) return 'Queijo quente';
  if (it.startsWith('pao na chapa')) return 'Pão na chapa';
  return '';
}

// Colunas de texto do catálogo de livros, com o tamanho máximo de cada uma. São as mesmas da
// planilha de coleta; as de notas (Amazon, Goodreads, Skoob) chegam depois, em planilhas parciais.
const BOOK_COLS = {
  grupo: 80, selo: 80, titulo: 300, subtitulo: 300, autores: 300, origem_autor: 200, titulo_original: 300, tradutor: 200, isbn: 13,
  ano_publicacao: 4, data_lancamento: 10, edicao_numero: 4, edicao_obs: 120, edicoes_no_catalogo: 4, formato: 60, paginas: 6, dimensoes: 60,
  genero: 200, classificacao: 200, temas: 600, serie: 200, premios: 400, preco: 12, disponibilidade: 40, sinopse: 2000, sobre_autor: 1500,
  capa_url: 600, url: 600, isbn_ebook: 13, isbn_audiolivro: 13, link_amazon: 600, amazon_nota: 6, amazon_avaliacoes: 10, amazon_ranking: 60,
  amazon_preco: 12, goodreads_nota: 6, goodreads_avaliacoes: 10, goodreads_resenhas: 10, skoob_nota: 6, skoob_avaliacoes: 10, skoob_leram: 10,
  skoob_querem_ler: 10, data_consulta: 10, tiragem: 20,
};
const BOOK_URL_COLS = ['capa_url', 'url', 'link_amazon'];

function fileName(v) {
  let s;
  try {
    s = decodeURIComponent(typeof v === 'string' ? v : '');
  } catch {
    s = '';
  }
  s = s.replace(/[\u0000-\u001f\u007f/\\]/g, '').trim();
  if (!s || s.length > 200) bad('Nome de arquivo inválido (máximo de 200 caracteres).');
  return s;
}

// Extensão de um arquivo guardado. O conteúdo manda quando é inequívoco (um PDF é PDF mesmo que o
// nome diga outra coisa); para o resto vale a extensão do nome, se parecer uma (tem ao menos uma letra).
const nameExt = (name) => {
  const m = /\.([a-z0-9]{1,5})$/i.exec(name || '');
  return m && /[a-z]/i.test(m[1]) ? m[1].toLowerCase() : '';
};
function sniffExt(file) {
  let buf;
  try {
    const fd = fs.openSync(file, 'r');
    buf = Buffer.alloc(65536);
    buf = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0));
    fs.closeSync(fd);
  } catch {
    return null;
  }
  const head = buf.subarray(0, 16);
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return ['pdf'];
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return ['png'];
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return ['jpg', 'jpeg'];
  if (head.subarray(0, 4).toString('latin1') === 'GIF8') return ['gif'];
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return ['webp'];
  if (head.subarray(0, 4).toString('latin1') === 'PK\x03\x04') {
    const txt = buf.toString('latin1');
    if (txt.includes('word/')) return ['docx', 'docm', 'dotx'];
    if (txt.includes('xl/')) return ['xlsx', 'xlsm', 'xltx'];
    if (txt.includes('ppt/')) return ['pptx', 'ppsx', 'potx'];
    if (txt.includes('application/vnd.oasis.opendocument.text')) return ['odt'];
    if (txt.includes('application/vnd.oasis.opendocument.spreadsheet')) return ['ods'];
    if (txt.includes('application/vnd.oasis.opendocument.presentation')) return ['odp'];
  }
  return null; // zip genérico, texto, formatos antigos do Office: fica a extensão do nome
}
function fileExt(file, name) {
  const fromName = nameExt(name);
  const sniffed = sniffExt(file);
  if (!sniffed) return fromName;
  return sniffed.includes(fromName) ? fromName : sniffed[0];
}

// Cabeçalho de uma entrada de arquivo .tar (formato ustar), para o backup.
function tarHeader(name, size, mtimeMs) {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100);
  b.write('0000600\0', 100);
  b.write('0000000\0', 108);
  b.write('0000000\0', 116);
  b.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  b.write(`${Math.floor(mtimeMs / 1000).toString(8).padStart(11, '0')}\0`, 136);
  b.write('        ', 148);
  b.write('0', 156);
  b.write('ustar\0', 257);
  b.write('00', 263);
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return b;
}

// ---------- app ----------

function createApp({ dbPath, uploadDir, filesDir, production = false, admin, previewAllowPrivate = false, appOrigin, mailer = null, timeZone = 'America/Sao_Paulo', pollsDir = path.join(__dirname, 'votacao'), now = () => Date.now() } = {}) {
  if (!uploadDir || !filesDir) throw new Error('uploadDir e filesDir são obrigatórios.');
  // Rodadas de votação: lidas e conferidas na partida; um arquivo com erro impede o app de subir.
  const rounds = votacao.loadRounds(pollsDir);
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.mkdirSync(filesDir, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      pass_hash TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT 'grafite',
      position INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY,
      category_id INTEGER NOT NULL REFERENCES categories(id),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'todo',
      due_date TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS task_assignees (
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      PRIMARY KEY (task_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS themes (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS refs (
      id INTEGER PRIMARY KEY,
      theme_id INTEGER NOT NULL REFERENCES themes(id),
      title TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS ref_images (
      id INTEGER PRIMARY KEY,
      ref_id INTEGER NOT NULL REFERENCES refs(id) ON DELETE CASCADE,
      filename TEXT NOT NULL UNIQUE,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      target_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id),
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS files (
      id INTEGER PRIMARY KEY,
      folder_id INTEGER NOT NULL REFERENCES folders(id),
      name TEXT NOT NULL,
      filename TEXT NOT NULL UNIQUE,
      size INTEGER NOT NULL,
      uploaded_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY,
      date TEXT NOT NULL,
      description TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      paid_by INTEGER NOT NULL REFERENCES users(id),
      note TEXT NOT NULL DEFAULT '',
      settled_at TEXT,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS expense_files (
      id INTEGER PRIMARY KEY,
      expense_id INTEGER NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      filename TEXT NOT NULL UNIQUE,
      size INTEGER NOT NULL,
      uploaded_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS market_houses (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      address TEXT NOT NULL DEFAULT '',
      distance_km REAL,
      rating REAL,
      reviews INTEGER,
      price_range TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      maps_url TEXT NOT NULL DEFAULT '',
      tipo TEXT NOT NULL DEFAULT 'cafe',
      is_ref INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS market_items (
      id INTEGER PRIMARY KEY,
      house_id INTEGER NOT NULL REFERENCES market_houses(id) ON DELETE CASCADE,
      category TEXT NOT NULL DEFAULT '',
      item TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      variation TEXT NOT NULL DEFAULT '',
      price_cents INTEGER,
      photo_month TEXT NOT NULL DEFAULT '',
      photo_url TEXT NOT NULL DEFAULT '',
      reading TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      anchor TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS market_items_anchor ON market_items (anchor);
    CREATE TABLE IF NOT EXISTS menu_draft (
      anchor TEXT PRIMARY KEY,
      included INTEGER NOT NULL DEFAULT 0,
      price_cents INTEGER,
      updated_by INTEGER REFERENCES users(id),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS book_picks (
      book_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (book_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS passkeys (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      credential_id TEXT NOT NULL UNIQUE,
      public_key BLOB NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      rp_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS task_deps (
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      depends_on_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      PRIMARY KEY (task_id, depends_on_id)
    );
    CREATE TABLE IF NOT EXISTS activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      text TEXT NOT NULL,
      kind TEXT NOT NULL,
      target_id INTEGER,
      title TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS comment_files (
      id INTEGER PRIMARY KEY,
      comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      filename TEXT NOT NULL UNIQUE,
      size INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS comment_reactions (
      comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      emoji TEXT NOT NULL,
      PRIMARY KEY (comment_id, user_id, emoji)
    );
    CREATE TABLE IF NOT EXISTS image_reactions (
      image_id INTEGER NOT NULL REFERENCES ref_images(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      emoji TEXT NOT NULL,
      PRIMARY KEY (image_id, user_id, emoji)
    );
    CREATE INDEX IF NOT EXISTS comments_target ON comments (kind, target_id);
    CREATE TABLE IF NOT EXISTS comment_mentions (
      comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      seen INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (comment_id, user_id)
    );
  `);

  // Catálogo de livros: uma linha por edição (ISBN). "chave" é o ISBN ou, na falta dele, o endereço da página.
  db.exec(
    `CREATE TABLE IF NOT EXISTS books (
       id INTEGER PRIMARY KEY, chave TEXT NOT NULL UNIQUE, busca TEXT NOT NULL DEFAULT '', preco_cents INTEGER,
       ${Object.keys(BOOK_COLS).map((c) => `${c} TEXT NOT NULL DEFAULT ''`).join(', ')}
     );
     CREATE INDEX IF NOT EXISTS books_selo ON books (grupo, selo);
     CREATE INDEX IF NOT EXISTS books_data ON books (data_lancamento);`
  );

  // Tarefas recorrentes (pagamentos com data certa). Cada vencimento gera uma tarefa, uma única vez.
  db.exec(`
    CREATE TABLE IF NOT EXISTS recurrences (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      amount_cents INTEGER,
      category_id INTEGER NOT NULL REFERENCES categories(id),
      first_due TEXT NOT NULL,
      interval_months INTEGER NOT NULL DEFAULT 1,
      lead_days INTEGER NOT NULL DEFAULT 10,
      remind TEXT NOT NULL DEFAULT '3,0',
      note TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      created_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS recurrence_assignees (
      recurrence_id INTEGER NOT NULL REFERENCES recurrences(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id),
      PRIMARY KEY (recurrence_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS recurrence_runs (
      recurrence_id INTEGER NOT NULL REFERENCES recurrences(id) ON DELETE CASCADE,
      due_date TEXT NOT NULL,
      task_id INTEGER,
      PRIMARY KEY (recurrence_id, due_date)
    );
    CREATE TABLE IF NOT EXISTS reminders_sent (
      task_id INTEGER NOT NULL,
      offset_days INTEGER NOT NULL,
      sent_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (task_id, offset_days)
    );
  `);
  // Migração: tarefas de pagamento guardam a recorrência, o valor previsto e o gasto lançado.
  {
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    for (const col of ['recurrence_id', 'amount_cents', 'expense_id']) {
      if (!taskCols.includes(col)) db.exec(`ALTER TABLE tasks ADD COLUMN ${col} INTEGER`);
    }
  }
  // Pagamentos mês a mês: cada tarefa gerada por uma recorrência é o pagamento de um mês, com
  // boleto e comprovante próprios. Quando a empresa paga, o valor fica na tarefa (não há gasto de sócio).
  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_files (
      id INTEGER PRIMARY KEY,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      filename TEXT NOT NULL UNIQUE,
      size INTEGER NOT NULL,
      uploaded_by INTEGER REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  {
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    for (const [col, type] of [['occurrence_date', 'TEXT'], ['paid_company', 'INTEGER NOT NULL DEFAULT 0'], ['paid_amount_cents', 'INTEGER'], ['paid_date', 'TEXT']]) {
      if (!taskCols.includes(col)) db.exec(`ALTER TABLE tasks ADD COLUMN ${col} ${type}`);
    }
    if (!db.prepare('PRAGMA table_info(recurrences)').all().some((c) => c.name === 'has_boleto')) {
      db.exec('ALTER TABLE recurrences ADD COLUMN has_boleto INTEGER NOT NULL DEFAULT 1');
    }
    // Fornecedores: quem recebe um pagamento, com a chave PIX já guardada para os que não mandam boleto.
    db.exec(`
      CREATE TABLE IF NOT EXISTS suppliers (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        pix_type TEXT,
        pix_key TEXT,
        pix_holder TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    if (!db.prepare('PRAGMA table_info(recurrences)').all().some((c) => c.name === 'supplier_id')) {
      db.exec('ALTER TABLE recurrences ADD COLUMN supplier_id INTEGER');
    }
    // Pagamento avulso: tarefa marcada como pagamento, sem recorrência, com fornecedor, forma e lembretes
    // próprios. Nos pagamentos mensais esses campos ficam vazios e valem os da recorrência.
    const cols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    for (const [col, type] of [['is_payment', 'INTEGER NOT NULL DEFAULT 0'], ['supplier_id', 'INTEGER'], ['has_boleto', 'INTEGER'], ['remind', 'TEXT']]) {
      if (!cols.includes(col)) db.exec(`ALTER TABLE tasks ADD COLUMN ${col} ${type}`);
    }
    // Adapta o que já foi lançado no modelo anterior (roda a cada partida; só age no que falta):
    // 1) cada tarefa recorrente passa a saber de qual vencimento ela é;
    db.exec(`UPDATE tasks SET occurrence_date = COALESCE((SELECT due_date FROM recurrence_runs r WHERE r.task_id = tasks.id), due_date)
             WHERE recurrence_id IS NOT NULL AND occurrence_date IS NULL`);
    // 2) comprovantes anexados ao gasto de um pagamento recorrente passam a ser o comprovante daquele mês.
    const legacy = db.prepare(
      `SELECT f.id, f.name, f.filename, f.size, f.uploaded_by, f.created_at, t.id AS task_id
       FROM expense_files f JOIN tasks t ON t.expense_id = f.expense_id WHERE t.recurrence_id IS NOT NULL`
    ).all();
    if (legacy.length) {
      db.exec('BEGIN IMMEDIATE');
      for (const f of legacy) {
        db.prepare("INSERT INTO payment_files (task_id, kind, name, filename, size, uploaded_by, created_at) VALUES (?, 'comprovante', ?, ?, ?, ?, ?)").run(f.task_id, f.name, f.filename, f.size, f.uploaded_by, f.created_at);
        db.prepare('DELETE FROM expense_files WHERE id = ?').run(f.id);
      }
      db.exec('COMMIT');
      console.log(`Migração: ${legacy.length} comprovante(s) movido(s) para os pagamentos mensais.`);
    }
  }

  // Arquivos guardam a extensão à parte do nome: renomear (até tirando o ".pdf") não estraga o download.
  if (!db.prepare('PRAGMA table_info(files)').all().some((c) => c.name === 'ext')) db.exec('ALTER TABLE files ADD COLUMN ext TEXT');
  {
    const pending = db.prepare('SELECT id, name, filename FROM files WHERE ext IS NULL').all();
    for (const f of pending) db.prepare('UPDATE files SET ext = ? WHERE id = ?').run(fileExt(path.join(filesDir, f.filename), f.name), f.id);
    const fixed = pending.filter((f) => db.prepare('SELECT ext FROM files WHERE id = ?').get(f.id).ext && !nameExt(f.name)).length;
    if (fixed) console.log(`Migração: ${fixed} arquivo(s) sem extensão no nome voltam a baixar com a extensão certa.`);
  }

  // Votação dos sócios: voto atual (um por sócio em cada questão, garantido pela chave) e histórico
  // de cada vez que alguém votou ou mudou o voto. Quem não tem "vota" não vota nem conta no quórum.
  if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'vota')) db.exec('ALTER TABLE users ADD COLUMN vota INTEGER NOT NULL DEFAULT 1');
  db.exec(`
    CREATE TABLE IF NOT EXISTS poll_votes (
      round_id TEXT NOT NULL,
      question_id TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id),
      choices TEXT NOT NULL,
      comment TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (round_id, question_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS poll_vote_history (
      id INTEGER PRIMARY KEY,
      round_id TEXT NOT NULL,
      question_id TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id),
      choices TEXT NOT NULL,
      comment TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);

  // Comentários em PDFs da aba Arquivos guardam a página a que se referem.
  if (!db.prepare('PRAGMA table_info(comments)').all().some((c) => c.name === 'page')) db.exec('ALTER TABLE comments ADD COLUMN page INTEGER');

  // Migração: Instagram das casas da pesquisa de cardápios.
  if (!db.prepare('PRAGMA table_info(market_houses)').all().some((c) => c.name === 'instagram')) {
    db.exec("ALTER TABLE market_houses ADD COLUMN instagram TEXT NOT NULL DEFAULT ''");
  }

  // Migração: até qual novidade cada pessoa já viu.
  if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'activity_seen')) {
    db.exec('ALTER TABLE users ADD COLUMN activity_seen INTEGER NOT NULL DEFAULT 0');
  }

  // Migração: colunas da prévia de link, acrescentadas depois da primeira versão.
  const refCols = db.prepare('PRAGMA table_info(refs)').all().map((c) => c.name);
  for (const col of ['preview_title', 'preview_desc', 'preview_image', 'preview_site']) {
    if (!refCols.includes(col)) db.exec(`ALTER TABLE refs ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
  }

  const q = (sql) => db.prepare(sql);
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  // Registro de novidades (o sininho). Ações repetidas da mesma pessoa sobre o mesmo item
  // em poucos minutos (várias imagens, edições seguidas) contam uma vez só.
  function log(req, what, kind, targetId, title, detail = '') {
    const last = q('SELECT * FROM activity ORDER BY id DESC LIMIT 1').get();
    if (
      last &&
      last.user_id === req.user.id &&
      last.text === what &&
      last.kind === kind &&
      last.target_id === (targetId ?? null) &&
      last.detail === detail &&
      Date.parse(`${last.created_at.replace(' ', 'T')}Z`) > Date.now() - 10 * 60 * 1000
    ) {
      return;
    }
    const r = q('INSERT INTO activity (user_id, text, kind, target_id, title, detail) VALUES (?, ?, ?, ?, ?, ?)').run(
      req.user.id,
      what,
      kind,
      targetId ?? null,
      title,
      detail
    );
    if (Number(r.lastInsertRowid) % 200 === 0) q('DELETE FROM activity WHERE id <= ?').run(Number(r.lastInsertRowid) - 2000);
  }
  const STATUS_LABEL = { todo: 'A fazer', doing: 'Em andamento', done: 'Concluída' };

  // Primeiro acesso: cria o administrador a partir das variáveis de ambiente.
  if (q('SELECT COUNT(*) AS n FROM users').get().n === 0) {
    if (!admin || !admin.email || !admin.password) {
      throw new Error(
        'Banco vazio: defina ADMIN_EMAIL e ADMIN_PASSWORD (e opcionalmente ADMIN_NAME) para criar o primeiro usuário.'
      );
    }
    q('INSERT INTO users (name, email, pass_hash, is_admin) VALUES (?, ?, ?, 1)').run(
      text(admin.name || 'Admin', 'Nome', 80, true),
      email(admin.email),
      hashPassword(password(admin.password))
    );
  }

  const app = express();
  app.disable('x-powered-by');
  if (production) app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; img-src 'self' data: blob: https:; frame-src 'self' https://www.instagram.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow',
    });
    if (production) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  // Sempre revalida (ETag): depois de um deploy, ninguém fica preso a uma versão antiga da tela.
  app.use(express.static(path.join(__dirname, 'public'), { cacheControl: false, setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));
  // Visualizador de PDF: só as partes do PDF.js que o navegador usa (código, fontes, mapas, decodificadores).
  const pdfjs = path.dirname(require.resolve('pdfjs-dist/package.json'));
  for (const dir of ['build', 'cmaps', 'standard_fonts', 'wasm', 'iccs']) {
    app.use(`/vendor/pdfjs/${dir}`, express.static(path.join(pdfjs, dir), { index: false, cacheControl: false, setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));
  }

  // Identifica a versão da interface; muda a cada deploy que altere a pasta public.
  const publicDir = path.join(__dirname, 'public');
  const uiVersion = fs
    .readdirSync(publicDir)
    .sort()
    .reduce((h, f) => h.update(f).update(fs.readFileSync(path.join(publicDir, f))), crypto.createHash('sha256'))
    .digest('hex')
    .slice(0, 12);

  // Atualização ao vivo: cada navegador mantém uma conexão aberta (/api/events) e é avisado
  // quando qualquer pessoa altera algo, para buscar os dados novos na hora.
  const liveClients = new Set();
  let liveTimer = null;
  function broadcast() {
    if (liveTimer) return;
    liveTimer = setTimeout(() => {
      liveTimer = null;
      for (const client of liveClients) client.write('event: change\ndata: 1\n\n');
    }, 150);
  }

  const api = express.Router();
  app.use('/api', api);

  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    lastOrigin = `${req.protocol}://${req.get('host')}`;
    // Cabeçalho próprio: um site de terceiros não consegue enviá-lo sem CORS (proteção CSRF).
    if (req.method !== 'GET' && req.get('X-Requested-With') !== 'obsoleta') {
      throw new HttpError(403, 'Requisição recusada.');
    }
    if (req.method !== 'GET') {
      res.on('finish', () => {
        if (res.statusCode < 400) broadcast();
      });
    }
    next();
  });
  api.use(express.json({ limit: '100kb' }));
  api.use((req, res, next) => {
    if (req.method !== 'GET' && (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body))) {
      req.body = {};
    }
    next();
  });

  // ---------- autenticação ----------

  const cookieOpts = `HttpOnly; SameSite=Lax; Path=/${production ? '; Secure' : ''}`;
  const readSid = (req) => {
    const m = /(?:^|;\s*)sid=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '');
    return m ? m[1] : null;
  };

  const attempts = new Map();
  const WINDOW_MS = 15 * 60 * 1000;
  const MAX_ATTEMPTS = 8;
  function throttle(key) {
    const now = Date.now();
    if (attempts.size > 5000) {
      for (const [k, v] of attempts) if (v.reset < now) attempts.delete(k);
    }
    const a = attempts.get(key);
    if (a && a.reset > now && a.count >= MAX_ATTEMPTS) {
      throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos e tente de novo.');
    }
    return () => {
      const cur = attempts.get(key);
      if (cur && cur.reset > now) cur.count += 1;
      else attempts.set(key, { count: 1, reset: now + WINDOW_MS });
    };
  }

  function startSession(res, user) {
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    q('DELETE FROM sessions WHERE expires_at < ?').run(now);
    q('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(token), user.id, now + SESSION_DAYS * 86400000);
    res.set('Set-Cookie', `sid=${token}; Max-Age=${SESSION_DAYS * 86400}; ${cookieOpts}`);
  }

  const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, is_admin: !!u.is_admin, vota: !!u.vota });

  api.post('/login', (req, res) => {
    const mail = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const pw = typeof req.body.password === 'string' ? req.body.password.slice(0, 200) : '';
    const fail = throttle(`${req.ip}|${mail}`);
    const user = q('SELECT * FROM users WHERE email = ?').get(mail);
    const ok = verifyPassword(pw, user ? user.pass_hash : DUMMY_HASH) && user && user.active;
    if (!ok) {
      fail();
      throw new HttpError(401, 'E-mail ou senha incorretos.');
    }
    startSession(res, user);
    res.json(publicUser(user));
  });

  // ---------- passkeys (WebAuthn) ----------

  // A passkey vale para um domínio. Por padrão usamos o endereço pelo qual o app foi acessado;
  // APP_ORIGIN fixa esse valor se o proxy do host não repassar o endereço corretamente.
  function relyingParty(req) {
    const origin = appOrigin || `${req.protocol}://${req.get('host')}`;
    return { origin, rpID: new URL(origin).hostname };
  }

  const flows = new Map();
  function newFlow(challenge, userId = null) {
    const now = Date.now();
    for (const [k, v] of flows) if (v.expires < now) flows.delete(k);
    if (flows.size > 1000) throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos e tente de novo.');
    const id = crypto.randomBytes(16).toString('hex');
    flows.set(id, { challenge, userId, expires: now + 5 * 60 * 1000 });
    return id;
  }
  function takeFlow(id, userId = null) {
    const flow = typeof id === 'string' ? flows.get(id) : null;
    flows.delete(id);
    if (!flow || flow.expires < Date.now() || flow.userId !== userId) bad('A solicitação expirou. Tente de novo.');
    return flow;
  }

  api.post('/passkeys/login/options', async (req, res) => {
    const { rpID } = relyingParty(req);
    const options = await generateAuthenticationOptions({ rpID, userVerification: 'preferred' });
    res.json({ flow: newFlow(options.challenge), options });
  });

  api.post('/passkeys/login/verify', async (req, res) => {
    const fail = throttle(`passkey|${req.ip}`);
    const flow = takeFlow(req.body.flow);
    const { origin, rpID } = relyingParty(req);
    const response = req.body.response;
    const key = response && typeof response.id === 'string' ? q('SELECT * FROM passkeys WHERE credential_id = ?').get(response.id) : null;
    const user = key && q('SELECT * FROM users WHERE id = ? AND active = 1').get(key.user_id);
    let result = null;
    if (user) {
      try {
        result = await verifyAuthenticationResponse({
          response,
          expectedChallenge: flow.challenge,
          expectedOrigin: origin,
          expectedRPID: rpID,
          requireUserVerification: false,
          credential: {
            id: key.credential_id,
            publicKey: new Uint8Array(key.public_key),
            counter: key.counter,
            transports: key.transports ? key.transports.split(',') : undefined,
          },
        });
      } catch (e) {
        console.warn(`Passkey recusada (${origin}): ${e.message}`);
      }
    }
    if (!result || !result.verified) {
      fail();
      throw new HttpError(401, 'Não foi possível entrar com essa passkey.');
    }
    q("UPDATE passkeys SET counter = ?, last_used_at = datetime('now') WHERE id = ?").run(result.authenticationInfo.newCounter, key.id);
    startSession(res, user);
    res.json(publicUser(user));
  });

  api.post('/logout', (req, res) => {
    const sid = readSid(req);
    if (sid) q('DELETE FROM sessions WHERE token_hash = ?').run(sha256(sid));
    res.set('Set-Cookie', `sid=; Max-Age=0; ${cookieOpts}`);
    res.json({ ok: true });
  });

  api.use((req, res, next) => {
    const sid = readSid(req);
    const user =
      sid &&
      q(
        `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`
      ).get(sha256(sid), Date.now());
    if (!user) throw new HttpError(401, 'Sessão expirada. Entre novamente.');
    req.user = user;
    req.sidHash = sha256(sid);
    next();
  });

  // Aba 3D: o estudo preliminar da loja, uma página autossuficiente (three.js embutido). Fica isolada
  // numa moldura sem acesso ao sistema: roda scripts, mas sem a origem do site, sem rede e sem cookies.
  api.get('/estudo-3d', (req, res) => {
    res.set({
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; sandbox allow-scripts; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-cache',
    });
    res.sendFile(path.join(__dirname, 'assets', 'estudo-3d.html'));
  });

  const adminOnly = (req, res, next) => {
    if (!req.user.is_admin) throw new HttpError(403, 'Apenas administradores.');
    next();
  };

  api.get('/me', (req, res) => res.json(publicUser(req.user)));

  api.get('/events', (req, res) => {
    if (liveClients.size >= 100) throw new HttpError(503, 'Muitas conexões abertas.');
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write(`retry: 3000\nevent: hello\ndata: ${uiVersion}\n\n`);
    liveClients.add(res);
    // Mantém a conexão viva através de proxies que derrubam conexões paradas.
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      liveClients.delete(res);
    });
  });

  api.post('/me/password', (req, res) => {
    const fail = throttle(`pw|${req.user.id}`);
    if (typeof req.body.current !== 'string' || !verifyPassword(req.body.current, req.user.pass_hash)) {
      fail();
      bad('Senha atual incorreta.');
    }
    const next = password(req.body.next);
    q('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(next), req.user.id);
    q('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(req.user.id, req.sidHash);
    res.json({ ok: true });
  });

  api.get('/passkeys', (req, res) => {
    res.json(q('SELECT id, name, rp_id, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY id').all(req.user.id));
  });

  api.post('/passkeys/register/options', async (req, res) => {
    const { rpID } = relyingParty(req);
    const existing = q('SELECT credential_id, transports FROM passkeys WHERE user_id = ?').all(req.user.id);
    if (existing.length >= 10) bad('Limite de 10 passkeys por pessoa. Remova alguma antes.');
    const options = await generateRegistrationOptions({
      rpName: 'Obsoleta',
      rpID,
      userName: req.user.email,
      userDisplayName: req.user.name,
      userID: new TextEncoder().encode(`u${req.user.id}`),
      attestationType: 'none',
      excludeCredentials: existing.map((k) => ({ id: k.credential_id, transports: k.transports ? k.transports.split(',') : undefined })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
    });
    res.json({ flow: newFlow(options.challenge, req.user.id), options });
  });

  api.post('/passkeys/register/verify', async (req, res) => {
    const flow = takeFlow(req.body.flow, req.user.id);
    const { origin, rpID } = relyingParty(req);
    let result;
    try {
      result = await verifyRegistrationResponse({
        response: req.body.response,
        expectedChallenge: flow.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: false,
      });
    } catch (e) {
      console.warn(`Cadastro de passkey recusado (${origin}): ${e.message}`);
      bad('Não foi possível cadastrar a passkey.');
    }
    if (!result.verified) bad('Não foi possível cadastrar a passkey.');
    const cred = result.registrationInfo.credential;
    q('INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, name, rp_id) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      req.user.id,
      cred.id,
      Buffer.from(cred.publicKey),
      cred.counter,
      (cred.transports || []).join(','),
      text(req.body.name, 'Nome', 60) || 'Passkey',
      rpID
    );
    res.status(201).json({ ok: true });
  });

  api.delete('/passkeys/:id', (req, res) => {
    q('DELETE FROM passkeys WHERE id = ? AND user_id = ?').run(intId(req.params.id), req.user.id);
    res.json({ ok: true });
  });

  // ---------- estado ----------

  api.get('/state', (req, res) => {
    const assignees = new Map();
    for (const r of q('SELECT task_id, user_id FROM task_assignees ORDER BY user_id').all()) {
      if (!assignees.has(r.task_id)) assignees.set(r.task_id, []);
      assignees.get(r.task_id).push(r.user_id);
    }
    const images = new Map();
    for (const r of q('SELECT id, ref_id FROM ref_images ORDER BY id').all()) {
      if (!images.has(r.ref_id)) images.set(r.ref_id, []);
      images.get(r.ref_id).push(r.id);
    }
    const deps = new Map();
    for (const r of q('SELECT task_id, depends_on_id FROM task_deps ORDER BY depends_on_id').all()) {
      if (!deps.has(r.task_id)) deps.set(r.task_id, []);
      deps.get(r.task_id).push(r.depends_on_id);
    }
    const receipts = new Map();
    for (const r of q('SELECT id, expense_id, name, size FROM expense_files ORDER BY id').all()) {
      if (!receipts.has(r.expense_id)) receipts.set(r.expense_id, []);
      receipts.get(r.expense_id).push({ id: r.id, name: r.name, size: r.size });
    }
    const counts = new Map();
    for (const r of q('SELECT kind, target_id, COUNT(*) AS n FROM comments GROUP BY kind, target_id').all()) {
      counts.set(`${r.kind}:${r.target_id}`, r.n);
    }
    // { idDaImagem: { emoji: [idsDeQuemReagiu] } }
    const reactions = {};
    for (const r of q('SELECT image_id, emoji, user_id FROM image_reactions ORDER BY rowid').all()) {
      ((reactions[r.image_id] ||= {})[r.emoji] ||= []).push(r.user_id);
    }
    const docs = new Map();
    for (const f of q('SELECT id, task_id, kind, name, size, uploaded_by FROM payment_files ORDER BY id').all()) {
      if (!docs.has(f.task_id)) docs.set(f.task_id, []);
      docs.get(f.task_id).push({ id: f.id, kind: f.kind, name: f.name, size: f.size, uploaded_by: f.uploaded_by });
    }
    const recAssignees = new Map();
    for (const r of q('SELECT recurrence_id, user_id FROM recurrence_assignees ORDER BY user_id').all()) {
      if (!recAssignees.has(r.recurrence_id)) recAssignees.set(r.recurrence_id, []);
      recAssignees.get(r.recurrence_id).push(r.user_id);
    }
    res.json({
      mail_enabled: !!mailer,
      suppliers: q('SELECT id, name, pix_type, pix_key, pix_holder, note FROM suppliers ORDER BY name COLLATE NOCASE').all(),
      recurrences: q('SELECT id, title, amount_cents, category_id, first_due, interval_months, lead_days, remind, note, active, has_boleto, supplier_id FROM recurrences ORDER BY title COLLATE NOCASE')
        .all()
        .map((r) => ({ ...r, active: !!r.active, has_boleto: !!r.has_boleto, remind: r.remind ? r.remind.split(',').map(Number) : [], assignees: recAssignees.get(r.id) || [], next_due: nextDue(r) })),
      activity_unread: q('SELECT COUNT(*) AS n FROM activity WHERE id > ? AND user_id <> ?').get(req.user.activity_seen, req.user.id).n,
      reactions,
      mentions: q(
        `SELECT c.id AS comment_id, c.kind, c.target_id, c.page, c.user_id, c.body, c.created_at
         FROM comment_mentions m JOIN comments c ON c.id = m.comment_id
         WHERE m.user_id = ? AND m.seen = 0 ORDER BY c.id DESC`
      ).all(req.user.id),
      users: q('SELECT id, name, active FROM users ORDER BY name COLLATE NOCASE').all(),
      categories: q('SELECT id, name, color FROM categories ORDER BY position, id').all(),
      tasks: q(
        `SELECT id, category_id, title, description, status, due_date, created_by, recurrence_id, amount_cents, expense_id,
                occurrence_date, paid_company, paid_amount_cents, paid_date, is_payment, supplier_id, has_boleto, remind
         FROM tasks ORDER BY position, id`
      )
        .all()
        .map((t) => ({
          ...t,
          is_payment: !!t.is_payment,
          has_boleto: t.has_boleto == null ? null : !!t.has_boleto,
          remind: t.remind == null ? null : t.remind ? t.remind.split(',').map(Number) : [],
          paid_company: !!t.paid_company, docs: docs.get(t.id) || [], assignees: assignees.get(t.id) || [], depends_on: deps.get(t.id) || [], comments: counts.get(`task:${t.id}`) || 0 })),
      themes: q('SELECT id, name FROM themes ORDER BY position, id').all(),
      folders: q('SELECT id, name FROM folders ORDER BY position, id').all(),
      expenses: q('SELECT id, date, description, amount_cents, paid_by, note, settled_at, created_by FROM expenses ORDER BY date DESC, id DESC')
        .all()
        .map((e) => ({ ...e, files: receipts.get(e.id) || [] })),
      files: q('SELECT id, folder_id, name, ext, size, uploaded_by, created_at FROM files ORDER BY name COLLATE NOCASE')
        .all()
        .map((f) => ({ ...f, comments: counts.get(`file:${f.id}`) || 0 })),
      refs: q(
        `SELECT id, theme_id, title, url, note, created_by, preview_title, preview_desc, preview_image, preview_site
         FROM refs ORDER BY title COLLATE NOCASE`
      )
        .all()
        .map((r) => ({ ...r, images: images.get(r.id) || [], comments: counts.get(`ref:${r.id}`) || 0 })),
    });
  });

  api.get('/activity', (req, res) => {
    res.json(
      q('SELECT id, user_id, text, kind, target_id, title, detail, created_at FROM activity WHERE user_id <> ? ORDER BY id DESC LIMIT 100')
        .all(req.user.id)
        .map((a) => ({ ...a, unread: a.id > req.user.activity_seen }))
    );
  });

  api.post('/activity/seen', (req, res) => {
    const max = q('SELECT COALESCE(MAX(id), 0) AS id FROM activity').get().id;
    const upTo = Number.isSafeInteger(req.body.id) ? Math.min(req.body.id, max) : max;
    q('UPDATE users SET activity_seen = MAX(activity_seen, ?) WHERE id = ?').run(upTo, req.user.id);
    res.json({ ok: true });
  });

  // ---------- listas ordenadas (categorias e temas) ----------

  function orderedList(route, table, childTable, childFk, label, extra, created) {
    const reorder = (id, index) => {
      const ids = q(`SELECT id FROM ${table} WHERE id <> ? ORDER BY position, id`)
        .all(id)
        .map((r) => r.id);
      const i = Number.isInteger(index) ? Math.max(0, Math.min(index, ids.length)) : ids.length;
      ids.splice(i, 0, id);
      const upd = q(`UPDATE ${table} SET position = ? WHERE id = ?`);
      ids.forEach((rowId, pos) => upd.run(pos, rowId));
    };

    api.post(route, (req, res) => {
      const name = text(req.body.name, 'Nome', 60, true);
      const id = tx(() => {
        const newId = Number(q(`INSERT INTO ${table} (name) VALUES (?)`).run(name).lastInsertRowid);
        if (extra) extra(newId, req.body);
        reorder(newId, null);
        log(req, created, table, newId, name);
        return newId;
      });
      res.status(201).json({ id });
    });

    api.patch(`${route}/:id`, (req, res) => {
      const id = intId(req.params.id);
      tx(() => {
        if (!q(`SELECT id FROM ${table} WHERE id = ?`).get(id)) throw new HttpError(404, `${label} não encontrado.`);
        if ('name' in req.body) {
          q(`UPDATE ${table} SET name = ? WHERE id = ?`).run(text(req.body.name, 'Nome', 60, true), id);
        }
        if (extra) extra(id, req.body);
        if ('position' in req.body) reorder(id, Number(req.body.position));
      });
      res.json({ ok: true });
    });

    api.delete(`${route}/:id`, (req, res) => {
      const id = intId(req.params.id);
      if (q(`SELECT 1 FROM ${childTable} WHERE ${childFk} = ? LIMIT 1`).get(id)) {
        throw new HttpError(409, 'Mova ou exclua os itens daqui antes de excluir.');
      }
      try {
        q(`DELETE FROM ${table} WHERE id = ?`).run(id);
      } catch {
        throw new HttpError(409, 'Há uma tarefa recorrente usando isto. Mude a categoria dela antes de excluir.');
      }
      res.json({ ok: true });
    });
  }

  orderedList('/categories', 'categories', 'tasks', 'category_id', 'Categoria', (id, body) => {
    if ('color' in body) {
      if (!COLORS.includes(body.color)) bad('Cor inválida.');
      q('UPDATE categories SET color = ? WHERE id = ?').run(body.color, id);
    }
  }, 'criou a categoria');
  orderedList('/themes', 'themes', 'refs', 'theme_id', 'Tema', null, 'criou o tema');
  orderedList('/folders', 'folders', 'files', 'folder_id', 'Pasta', null, 'criou a pasta');

  // ---------- tarefas ----------

  function setAssignees(taskId, list) {
    if (!Array.isArray(list) || list.length > 50) bad('Responsáveis inválidos.');
    const ids = [...new Set(list.map((v) => intId(v, 'Responsável')))];
    q('DELETE FROM task_assignees WHERE task_id = ?').run(taskId);
    for (const uid of ids) {
      if (!q('SELECT id FROM users WHERE id = ?').get(uid)) bad('Responsável inexistente.');
      q('INSERT INTO task_assignees (task_id, user_id) VALUES (?, ?)').run(taskId, uid);
    }
  }

  function placeTask(taskId, categoryId, beforeId) {
    if (!q('SELECT id FROM categories WHERE id = ?').get(categoryId)) bad('Categoria inexistente.');
    const ids = q('SELECT id FROM tasks WHERE category_id = ? AND id <> ? ORDER BY position, id')
      .all(categoryId, taskId)
      .map((r) => r.id);
    let i = beforeId == null ? -1 : ids.indexOf(beforeId);
    if (i < 0) i = ids.length;
    ids.splice(i, 0, taskId);
    const upd = q('UPDATE tasks SET category_id = ?, position = ? WHERE id = ?');
    ids.forEach((id, pos) => upd.run(categoryId, pos, id));
  }

  const depIds = (taskId) => q('SELECT depends_on_id AS id FROM task_deps WHERE task_id = ? ORDER BY depends_on_id').all(taskId).map((r) => r.id);

  // "A depende de B": recusa a própria tarefa e ciclos (B já depender de A, direta ou indiretamente).
  function setDeps(taskId, list) {
    if (!Array.isArray(list) || list.length > 50) bad('Dependências inválidas.');
    const ids = [...new Set(list.map((v) => intId(v, 'Dependência')))];
    for (const dep of ids) {
      if (dep === taskId) bad('Uma tarefa não pode depender dela mesma.');
      const row = q('SELECT title FROM tasks WHERE id = ?').get(dep);
      if (!row) bad('Dependência inexistente.');
      const seen = new Set();
      const stack = [dep];
      while (stack.length) {
        const cur = stack.pop();
        if (cur === taskId) bad(`Dependência circular: "${row.title}" já depende desta tarefa.`);
        if (seen.has(cur)) continue;
        seen.add(cur);
        stack.push(...depIds(cur));
      }
    }
    q('DELETE FROM task_deps WHERE task_id = ?').run(taskId);
    for (const dep of ids) q('INSERT INTO task_deps (task_id, depends_on_id) VALUES (?, ?)').run(taskId, dep);
  }

  // Tarefas que estavam esperando só por esta e ficam liberadas quando ela é concluída.
  function unblockedBy(taskId) {
    return q(
      `SELECT t.title FROM task_deps d JOIN tasks t ON t.id = d.task_id
       WHERE d.depends_on_id = ? AND t.status <> 'done' AND NOT EXISTS (
         SELECT 1 FROM task_deps o JOIN tasks b ON b.id = o.depends_on_id
         WHERE o.task_id = d.task_id AND b.status <> 'done')`
    )
      .all(taskId)
      .map((t) => t.title);
  }

  const assigneeNames = (taskId) =>
    q('SELECT u.name FROM task_assignees a JOIN users u ON u.id = a.user_id WHERE a.task_id = ? ORDER BY u.name COLLATE NOCASE')
      .all(taskId)
      .map((u) => u.name)
      .join(', ');

  const status = (v) => (STATUSES.includes(v) ? v : bad('Situação inválida.'));

  api.post('/tasks', (req, res) => {
    const b = req.body;
    const categoryId = intId(b.category_id, 'Categoria');
    const id = tx(() => {
      if (!q('SELECT id FROM categories WHERE id = ?').get(categoryId)) bad('Categoria inexistente.');
      const newId = Number(
        q(
          `INSERT INTO tasks (category_id, title, description, status, due_date, created_by)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(
          categoryId,
          text(b.title, 'Título', 200, true),
          text(b.description, 'Descrição', 5000),
          'status' in b ? status(b.status) : 'todo',
          dueDate(b.due_date),
          req.user.id
        ).lastInsertRowid
      );
      if ('assignees' in b) setAssignees(newId, b.assignees);
      if ('depends_on' in b) setDeps(newId, b.depends_on);
      placeTask(newId, categoryId, null);
      log(req, 'criou a tarefa', 'tasks', newId, text(b.title, 'Título', 200, true), assigneeNames(newId));
      return newId;
    });
    res.status(201).json({ id });
  });

  api.patch('/tasks/:id', (req, res) => {
    const id = intId(req.params.id);
    const b = req.body;
    tx(() => {
      const t = q('SELECT * FROM tasks WHERE id = ?').get(id);
      if (!t) throw new HttpError(404, 'Tarefa não encontrada.');
      q(
        `UPDATE tasks SET title = ?, description = ?, status = ?, due_date = ?, updated_at = datetime('now')
         WHERE id = ?`
      ).run(
        'title' in b ? text(b.title, 'Título', 200, true) : t.title,
        'description' in b ? text(b.description, 'Descrição', 5000) : t.description,
        'status' in b ? status(b.status) : t.status,
        'due_date' in b ? dueDate(b.due_date) : t.due_date,
        id
      );
      const before = assigneeNames(id);
      const depsBefore = depIds(id).join();
      if ('assignees' in b) setAssignees(id, b.assignees);
      if ('depends_on' in b) setDeps(id, b.depends_on);
      const categoryId = 'category_id' in b ? intId(b.category_id, 'Categoria') : t.category_id;
      if ('before_id' in b) {
        placeTask(id, categoryId, b.before_id == null ? null : intId(b.before_id));
      } else if (categoryId !== t.category_id) {
        placeTask(id, categoryId, null);
      }
      const now = q('SELECT * FROM tasks WHERE id = ?').get(id);
      // Concluir e reabrir em seguida (ou o contrário) é um engano desfeito: em vez de registrar
      // duas novidades, a primeira é retirada.
      const opposite = now.status === 'done' ? 'reabriu a tarefa' : t.status === 'done' ? 'concluiu a tarefa' : null;
      const justDid =
        now.status !== t.status &&
        opposite &&
        q(
          `SELECT id, text FROM activity WHERE kind = 'tasks' AND target_id = ? AND user_id = ?
           AND created_at > datetime('now', '-2 minutes') ORDER BY id DESC LIMIT 1`
        ).get(id, req.user.id);
      if (justDid && justDid.text === opposite) {
        q('DELETE FROM activity WHERE id = ?').run(justDid.id);
      } else if (now.status !== t.status) {
        if (now.status === 'done') {
          const freed = unblockedBy(id);
          log(req, 'concluiu a tarefa', 'tasks', id, now.title, freed.length ? `Liberou: ${freed.join(', ')}` : '');
        }
        else if (t.status === 'done') log(req, 'reabriu a tarefa', 'tasks', id, now.title);
        else log(req, 'mudou a situação da tarefa', 'tasks', id, now.title, STATUS_LABEL[now.status]);
      }
      if (depIds(id).join() !== depsBefore) {
        const names = depIds(id).map((d) => q('SELECT title FROM tasks WHERE id = ?').get(d).title);
        log(req, 'alterou as dependências da tarefa', 'tasks', id, now.title, names.length ? `Depende de: ${names.join(', ')}` : 'Sem dependências');
      }
      const after = assigneeNames(id);
      if (after !== before) log(req, 'alterou os responsáveis da tarefa', 'tasks', id, now.title, after || 'Sem responsável');
      if (now.category_id !== t.category_id) {
        log(req, 'moveu a tarefa', 'tasks', id, now.title, `Para ${q('SELECT name FROM categories WHERE id = ?').get(now.category_id).name}`);
      }
      if (now.title !== t.title || now.description !== t.description || now.due_date !== t.due_date) {
        log(req, 'editou a tarefa', 'tasks', id, now.title);
      }
    });
    res.json({ ok: true });
  });

  api.delete('/tasks/:id', (req, res) => {
    const gone = q('SELECT title FROM tasks WHERE id = ?').get(intId(req.params.id));
    if (gone) log(req, 'excluiu a tarefa', 'tasks', null, gone.title);
    deleteComments('task', intId(req.params.id));
    q('SELECT filename FROM payment_files WHERE task_id = ?').all(intId(req.params.id)).forEach((f) => fs.rm(path.join(filesDir, f.filename), { force: true }, () => {}));
    q('DELETE FROM tasks WHERE id = ?').run(intId(req.params.id));
    res.json({ ok: true });
  });

  // ---------- referências ----------

  const themeId = (v) => {
    const id = intId(v, 'Tema');
    if (!q('SELECT id FROM themes WHERE id = ?').get(id)) bad('Tema inexistente.');
    return id;
  };

  async function savePreview(id, url) {
    const p = url ? await fetchPreview(url, { allowPrivate: previewAllowPrivate }) : null;
    q('UPDATE refs SET preview_title = ?, preview_desc = ?, preview_image = ?, preview_site = ? WHERE id = ?').run(
      p ? p.title : '',
      p ? p.description : '',
      p ? p.image : '',
      p ? p.site : '',
      id
    );
  }

  api.post('/refs', async (req, res) => {
    const b = req.body;
    const url = httpUrl(b.url);
    const r = q('INSERT INTO refs (theme_id, title, url, note, created_by) VALUES (?, ?, ?, ?, ?)').run(
      themeId(b.theme_id),
      text(b.title, 'Título', 200, true),
      url,
      text(b.note, 'Anotação', 5000),
      req.user.id
    );
    const id = Number(r.lastInsertRowid);
    log(req, 'adicionou a referência', 'refs', id, text(b.title, 'Título', 200, true));
    await savePreview(id, url);
    res.status(201).json({ id });
  });

  api.patch('/refs/:id', async (req, res) => {
    const id = intId(req.params.id);
    const b = req.body;
    const r = q('SELECT * FROM refs WHERE id = ?').get(id);
    if (!r) throw new HttpError(404, 'Referência não encontrada.');
    const url = 'url' in b ? httpUrl(b.url) : r.url;
    q('UPDATE refs SET theme_id = ?, title = ?, url = ?, note = ? WHERE id = ?').run(
      'theme_id' in b ? themeId(b.theme_id) : r.theme_id,
      'title' in b ? text(b.title, 'Título', 200, true) : r.title,
      url,
      'note' in b ? text(b.note, 'Anotação', 5000) : r.note,
      id
    );
    const now = q('SELECT * FROM refs WHERE id = ?').get(id);
    if (now.title !== r.title || now.url !== r.url || now.note !== r.note || now.theme_id !== r.theme_id) {
      log(req, 'editou a referência', 'refs', id, now.title);
    }
    // Busca a prévia de novo se o link mudou ou se ainda não há nenhuma guardada.
    if (url !== r.url || (url && !r.preview_title && !r.preview_desc && !r.preview_image)) await savePreview(id, url);
    res.json({ ok: true });
  });

  const removeFile = (filename) => fs.rm(path.join(uploadDir, filename), { force: true }, () => {});

  api.delete('/refs/:id', (req, res) => {
    const id = intId(req.params.id);
    const files = q('SELECT filename FROM ref_images WHERE ref_id = ?').all(id);
    const gone = q('SELECT title FROM refs WHERE id = ?').get(id);
    if (gone) log(req, 'excluiu a referência', 'refs', null, gone.title);
    deleteComments('ref', id);
    q('DELETE FROM refs WHERE id = ?').run(id);
    files.forEach((f) => removeFile(f.filename));
    res.json({ ok: true });
  });

  // ---------- imagens das referências ----------

  api.post(
    '/refs/:id/images',
    express.raw({ type: () => true, limit: MAX_IMAGE_BYTES }),
    (req, res) => {
      const id = intId(req.params.id);
      const ref = q('SELECT title FROM refs WHERE id = ?').get(id);
      if (!ref) throw new HttpError(404, 'Referência não encontrada.');
      const mime = Buffer.isBuffer(req.body) ? imageType(req.body) : null;
      if (!mime) bad('Envie uma imagem JPEG, PNG, WebP ou GIF.');
      if (q('SELECT COUNT(*) AS n FROM ref_images WHERE ref_id = ?').get(id).n >= MAX_IMAGES_PER_REF) {
        bad(`Limite de ${MAX_IMAGES_PER_REF} imagens por referência.`);
      }
      const filename = crypto.randomBytes(16).toString('hex');
      fs.writeFileSync(path.join(uploadDir, filename), req.body, { flag: 'wx' });
      const r = q('INSERT INTO ref_images (ref_id, filename, mime, size, created_by) VALUES (?, ?, ?, ?, ?)').run(
        id,
        filename,
        mime,
        req.body.length,
        req.user.id
      );
      log(req, 'anexou imagens à referência', 'refs', id, ref.title);
      res.status(201).json({ id: Number(r.lastInsertRowid) });
    }
  );

  api.get('/images/:id', (req, res) => {
    const img = q('SELECT filename, mime FROM ref_images WHERE id = ?').get(intId(req.params.id));
    if (!img) throw new HttpError(404, 'Imagem não encontrada.');
    res.set({ 'Content-Type': img.mime, 'Cache-Control': 'private, max-age=31536000, immutable' });
    res.sendFile(img.filename, { root: uploadDir, headers: { 'Content-Type': img.mime } }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: 'Imagem não encontrada.' });
    });
  });

  // Liga ou desliga a reação da própria pessoa.
  api.post('/images/:id/reactions', (req, res) => {
    const id = intId(req.params.id);
    if (!q('SELECT id FROM ref_images WHERE id = ?').get(id)) throw new HttpError(404, 'Imagem não encontrada.');
    const emoji = req.body.emoji;
    if (!REACTIONS.includes(emoji)) bad('Reação inválida.');
    const removed = q('DELETE FROM image_reactions WHERE image_id = ? AND user_id = ? AND emoji = ?').run(id, req.user.id, emoji).changes;
    if (!removed) q('INSERT INTO image_reactions (image_id, user_id, emoji) VALUES (?, ?, ?)').run(id, req.user.id, emoji);
    res.json({ on: !removed });
  });

  api.delete('/images/:id', (req, res) => {
    const id = intId(req.params.id);
    const img = q('SELECT filename FROM ref_images WHERE id = ?').get(id);
    if (img) {
      q('DELETE FROM ref_images WHERE id = ?').run(id);
      removeFile(img.filename);
    }
    res.json({ ok: true });
  });

  // ---------- arquivos ----------

  const folderId = (v) => {
    const id = intId(v, 'Pasta');
    if (!q('SELECT id FROM folders WHERE id = ?').get(id)) bad('Pasta inexistente.');
    return id;
  };

  // O corpo da requisição é o próprio arquivo, gravado direto em disco (sem passar pela memória).
  async function receiveUpload(req) {
    const name = fileName(req.get('X-File-Name'));
    const tooBig = () => new HttpError(413, 'Arquivo grande demais (máximo de 50 MB).');
    if (Number(req.get('Content-Length')) > MAX_FILE_BYTES) throw tooBig();
    const stored = crypto.randomBytes(16).toString('hex');
    const full = path.join(filesDir, stored);
    let size = 0;
    const limiter = new Transform({
      transform(chunk, enc, cb) {
        size += chunk.length;
        cb(size > MAX_FILE_BYTES ? tooBig() : null, chunk);
      },
    });
    try {
      await pipeline(req, limiter, fs.createWriteStream(full, { flags: 'wx' }));
      if (!size) bad('Arquivo vazio.');
    } catch (e) {
      fs.rm(full, { force: true }, () => {});
      // Fica no log do servidor para diagnosticar envios que falham (rede, limite, disco).
      console.warn(`Envio de arquivo falhou em ${req.originalUrl}: "${name}", ${size} de ${req.get('Content-Length') || '?'} bytes — ${e.message}`);
      throw e.status ? e : new HttpError(400, 'O envio foi interrompido. Tente de novo.');
    }
    return { name, stored, size };
  }

  // f.ext (só os arquivos da aba Arquivos têm) é a extensão verdadeira; o nome mostrado pode não tê-la.
  function sendStored(req, res, f) {
    if (!f) throw new HttpError(404, 'Arquivo não encontrado.');
    const ext = f.ext != null ? f.ext : f.name.includes('.') ? f.name.split('.').pop().toLowerCase() : '';
    const name = ext && !f.name.toLowerCase().endsWith(`.${ext}`) ? `${f.name}.${ext}` : f.name;
    const inline = Object.hasOwn(INLINE_TYPES, ext) && req.query.download === undefined;
    const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    res.sendFile(
      f.filename,
      {
        root: filesDir,
        headers: {
          'Content-Type': inline ? INLINE_TYPES[ext] : 'application/octet-stream',
          'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
          'Cache-Control': 'private, no-cache',
        },
      },
      (err) => {
        if (err && !res.headersSent) res.status(404).json({ error: 'Arquivo não encontrado.' });
      }
    );
  }

  api.post('/folders/:id/files', async (req, res) => {
    const folder = folderId(req.params.id);
    const { name, stored, size } = await receiveUpload(req);
    const r = q('INSERT INTO files (folder_id, name, ext, filename, size, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)').run(folder, name, fileExt(path.join(filesDir, stored), name), stored, size, req.user.id);
    log(req, 'enviou o arquivo', 'files', Number(r.lastInsertRowid), name, `Na pasta ${q('SELECT name FROM folders WHERE id = ?').get(folder).name}`);
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  });

  api.get('/files/:id', (req, res) => {
    sendStored(req, res, q('SELECT name, ext, filename FROM files WHERE id = ?').get(intId(req.params.id)));
  });

  api.patch('/files/:id', (req, res) => {
    const id = intId(req.params.id);
    const f = q('SELECT * FROM files WHERE id = ?').get(id);
    if (!f) throw new HttpError(404, 'Arquivo não encontrado.');
    q('UPDATE files SET name = ?, folder_id = ? WHERE id = ?').run(
      'name' in req.body ? fileName(encodeURIComponent(text(req.body.name, 'Nome', 200, true))) : f.name,
      'folder_id' in req.body ? folderId(req.body.folder_id) : f.folder_id,
      id
    );
    res.json({ ok: true });
  });

  api.delete('/files/:id', (req, res) => {
    const id = intId(req.params.id);
    const f = q('SELECT name, filename FROM files WHERE id = ?').get(id);
    if (f) {
      log(req, 'excluiu o arquivo', 'files', null, f.name);
      deleteComments('file', id);
      q('DELETE FROM files WHERE id = ?').run(id);
      fs.rm(path.join(filesDir, f.filename), { force: true }, () => {});
    }
    res.json({ ok: true });
  });

  // Apaga os comentários de um item (tarefa ou referência) junto com os arquivos anexados a eles.
  function deleteComments(kind, targetId) {
    const files = q('SELECT f.filename FROM comment_files f JOIN comments c ON c.id = f.comment_id WHERE c.kind = ? AND c.target_id = ?').all(kind, targetId);
    q('DELETE FROM comments WHERE kind = ? AND target_id = ?').run(kind, targetId);
    files.forEach((f) => fs.rm(path.join(filesDir, f.filename), { force: true }, () => {}));
  }

  // ---------- tarefas recorrentes e lembretes ----------

  let lastOrigin = '';
  const REMIND_OPTIONS = [7, 3, 1, 0, -1]; // dias antes do vencimento; -1 = um dia depois (atrasado)
  const pad = (n) => String(n).padStart(2, '0');
  // "Hoje" e a hora valem no fuso da livraria, não no do servidor.
  function localNow(now = new Date()) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((x) => [x.type, x.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
  }
  const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  const daysBetween = (from, to) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000);
  // k-ésimo vencimento: mesmo dia do primeiro, a cada N meses; em mês mais curto cai no último dia.
  function occurrence(rec, k) {
    const [y, m, d] = rec.first_due.split('-').map(Number);
    const total = y * 12 + (m - 1) + k * rec.interval_months;
    const year = Math.floor(total / 12);
    const month = (total % 12) + 1;
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return `${year}-${pad(month)}-${pad(Math.min(d, last))}`;
  }
  function nextDue(rec, today = localNow().date) {
    if (!rec.active) return null;
    for (let k = 0; k < 2000; k++) {
      const d = occurrence(rec, k);
      if (d >= today) return d;
    }
    return null;
  }
  const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  const brDate = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

  function createOccurrence(rec, due) {
    return tx(() => {
      const label = rec.interval_months >= 12 ? due.slice(0, 4) : `${MONTHS[Number(due.slice(5, 7)) - 1]}/${due.slice(0, 4)}`;
      const taskId = Number(
        q('INSERT INTO tasks (category_id, title, description, status, due_date, created_by, recurrence_id, amount_cents, occurrence_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          rec.category_id,
          `${rec.title} — ${label}`,
          rec.note,
          'todo',
          due,
          rec.created_by,
          rec.id,
          rec.amount_cents,
          due
        ).lastInsertRowid
      );
      for (const a of q('SELECT user_id FROM recurrence_assignees WHERE recurrence_id = ?').all(rec.id)) {
        q('INSERT INTO task_assignees (task_id, user_id) VALUES (?, ?)').run(taskId, a.user_id);
      }
      placeTask(taskId, rec.category_id, null);
      q('INSERT INTO recurrence_runs (recurrence_id, due_date, task_id) VALUES (?, ?, ?)').run(rec.id, due, taskId);
      return taskId;
    });
  }

  // Cria as tarefas dos vencimentos que entram na janela de antecedência. Cada vencimento
  // gera tarefa uma única vez: se alguém excluir a tarefa, ela não volta.
  function generateTasks(today) {
    let created = 0;
    for (const rec of q('SELECT * FROM recurrences WHERE active = 1').all()) {
      if (!q('SELECT id FROM categories WHERE id = ?').get(rec.category_id)) continue;
      const since = rec.created_at.slice(0, 10) < rec.first_due ? rec.first_due : rec.created_at.slice(0, 10);
      const until = addDays(today, rec.lead_days);
      for (let k = 0; k < 2000; k++) {
        const due = occurrence(rec, k);
        if (due > until) break;
        if (due < since || q('SELECT 1 FROM recurrence_runs WHERE recurrence_id = ? AND due_date = ?').get(rec.id, due)) continue;
        createOccurrence(rec, due);
        created += 1;
      }
    }
    if (created) broadcast();
    return created;
  }

  // Lembretes seguem a situação do mês. Antes do pagamento: um por marco (7, 3, 1 dia antes, no dia,
  // atrasado), dizendo se o boleto ainda falta; se vários marcos já passaram, só o mais recente sai.
  // Depois do pagamento: um único pedido de comprovante, se ele não foi anexado.
  const RECEIPT_REMINDER = 99;
  async function sendReminders(today) {
    if (!mailer) return 0;
    let sent = 0;
    const link = appOrigin || lastOrigin ? `${appOrigin || lastOrigin}/#pagamentos` : '';
    const everyone = () => q('SELECT name, email FROM users WHERE active = 1').all();
    const send = async (t, offsets, people, subject, lines) => {
      try {
        await mailer({ to: people.map((u) => u.email), subject, text: [...lines, '', link, '', '— Obsoleta'].filter((line, i, all) => line || all[i - 1]).join('\n') });
        for (const o of offsets) q('INSERT OR IGNORE INTO reminders_sent (task_id, offset_days) VALUES (?, ?)').run(t.id, o);
        sent += 1;
      } catch (e) {
        console.warn(`Lembrete por e-mail falhou (${t.title}): ${e.message}`);
      }
    };
    const tasks = q(
      `SELECT * FROM (
         SELECT t.id, t.title, t.status, t.due_date, t.amount_cents, t.expense_id, t.paid_company, t.paid_date,
                COALESCE(r.remind, t.remind, '') AS remind, COALESCE(r.has_boleto, t.has_boleto, 0) AS has_boleto,
                s.name AS supplier, s.pix_type, s.pix_key, s.pix_holder
         FROM tasks t LEFT JOIN recurrences r ON r.id = t.recurrence_id
         LEFT JOIN suppliers s ON s.id = COALESCE(r.supplier_id, t.supplier_id)
         WHERE t.due_date IS NOT NULL AND (t.recurrence_id IS NOT NULL OR t.is_payment = 1)
       ) WHERE remind <> ''`
    ).all();
    for (const t of tasks) {
      const has = (kind) => !!q('SELECT 1 FROM payment_files WHERE task_id = ? AND kind = ? LIMIT 1').get(t.id, kind);
      let assignees = q('SELECT u.name, u.email FROM task_assignees a JOIN users u ON u.id = a.user_id WHERE a.task_id = ? AND u.active = 1').all(t.id);
      if (!assignees.length) assignees = everyone();

      if (t.status === 'done') {
        const expense = t.expense_id && q('SELECT date, paid_by FROM expenses WHERE id = ?').get(t.expense_id);
        const paidOn = expense ? expense.date : t.paid_company ? t.paid_date : null;
        if (!paidOn || paidOn >= today || daysBetween(paidOn, today) > 30 || has('comprovante')) continue;
        if (q('SELECT 1 FROM reminders_sent WHERE task_id = ? AND offset_days = ?').get(t.id, RECEIPT_REMINDER)) continue;
        const payer = expense && q('SELECT name, email FROM users WHERE id = ? AND active = 1').get(expense.paid_by);
        await send(t, [RECEIPT_REMINDER], payer ? [payer] : assignees, `${t.title}: falta anexar o comprovante`, [
          `${t.title} consta como pago em ${brDate(paidOn)}, mas o comprovante ainda não foi anexado.`,
          'Anexe em Financeiro → Pagamentos.',
        ]);
        continue;
      }

      const left = daysBetween(today, t.due_date);
      const reached = t.remind.split(',').map(Number).filter((o) => left <= o);
      if (!reached.length) continue;
      const offset = Math.min(...reached);
      if (left < -7) continue; // vencido há mais de uma semana (mês antigo aberto agora, por exemplo): não ressuscita avisos
      if (q('SELECT 1 FROM reminders_sent WHERE task_id = ? AND offset_days = ?').get(t.id, offset)) continue;
      const missingBoleto = !!t.has_boleto && !has('boleto');
      const when = left < 0 ? `está atrasado (venceu em ${brDate(t.due_date)})` : left === 0 ? `vence hoje (${brDate(t.due_date)})` : `vence em ${left} ${left === 1 ? 'dia' : 'dias'} (${brDate(t.due_date)})`;
      // Atraso é assunto de todos; os outros lembretes vão só para os responsáveis.
      await send(t, reached, left < 0 ? everyone() : assignees, `${t.title} ${when}${missingBoleto && left >= 0 ? ' — falta o boleto' : ''}`, [
        `${t.title} ${when}.`,
        t.amount_cents ? `Valor previsto: ${money(t.amount_cents)}.` : '',
        missingBoleto ? 'O boleto deste mês ainda não foi anexado.' : '',
        t.pix_key ? `PIX de ${t.supplier} (${PIX_TYPES[t.pix_type]}): ${pixLabel(t.pix_type, t.pix_key)}${t.pix_holder ? ` — titular: ${t.pix_holder}` : ''}.` : '',
        !t.has_boleto && !t.pix_key ? 'Pagamento por PIX, mas a chave ainda não foi cadastrada no fornecedor.' : '',
        `Responsáveis: ${assignees.map((u) => u.name).join(', ')}.`,
        '',
        `Em Financeiro → Pagamentos: ${t.has_boleto ? 'anexe o boleto, ' : ''}registre o pagamento em nome de quem pagou e anexe o comprovante.`,
      ]);
    }
    return sent;
  }

  // Chamado periodicamente: gera tarefas e, a partir das 8h locais, envia os lembretes do dia.
  async function tick(now = new Date()) {
    const { date, hour } = localNow(now);
    const created = generateTasks(date);
    const reminded = hour >= 8 ? await sendReminders(date) : 0;
    return { created, reminded };
  }

  function recurrenceFields(b, current) {
    const amount = 'amount_cents' in b ? b.amount_cents : current ? current.amount_cents : null;
    if (amount !== null && (!Number.isSafeInteger(amount) || amount <= 0 || amount > 1e11)) bad('Valor inválido.');
    const firstDue = 'first_due' in b ? dueDate(b.first_due) : current && current.first_due;
    if (!firstDue) bad('Informe o primeiro vencimento.');
    const interval = 'interval_months' in b ? b.interval_months : current ? current.interval_months : 1;
    if (![1, 2, 3, 6, 12].includes(interval)) bad('Periodicidade inválida.');
    const lead = 'lead_days' in b ? b.lead_days : current ? current.lead_days : 10;
    if (!Number.isInteger(lead) || lead < 0 || lead > 60) bad('Antecedência inválida.');
    let remind = current ? current.remind : '3,0';
    if ('remind' in b) {
      if (!Array.isArray(b.remind) || b.remind.some((o) => !REMIND_OPTIONS.includes(o))) bad('Lembretes inválidos.');
      remind = [...new Set(b.remind)].sort((x, y) => y - x).join(',');
    }
    const categoryId = 'category_id' in b ? intId(b.category_id, 'Categoria') : current && current.category_id;
    if (!q('SELECT id FROM categories WHERE id = ?').get(categoryId)) bad('Categoria inexistente.');
    let supplierId = current ? current.supplier_id : null;
    if ('supplier_id' in b) {
      supplierId = b.supplier_id == null ? null : intId(b.supplier_id, 'Fornecedor');
      if (supplierId && !q('SELECT id FROM suppliers WHERE id = ?').get(supplierId)) bad('Fornecedor inexistente.');
    }
    return {
      title: 'title' in b ? text(b.title, 'Nome', 120, true) : current && current.title,
      amount,
      categoryId,
      firstDue,
      interval,
      lead,
      remind,
      note: 'note' in b ? text(b.note, 'Observação', 2000) : current ? current.note : '',
      active: 'active' in b ? (b.active ? 1 : 0) : current ? current.active : 1,
      hasBoleto: 'has_boleto' in b ? (b.has_boleto ? 1 : 0) : current ? current.has_boleto : 1,
      supplierId,
    };
  }
  function setRecurrenceAssignees(id, list) {
    if (!Array.isArray(list) || list.length > 50) bad('Responsáveis inválidos.');
    q('DELETE FROM recurrence_assignees WHERE recurrence_id = ?').run(id);
    for (const uid of [...new Set(list.map((v) => intId(v, 'Responsável')))]) {
      if (!q('SELECT id FROM users WHERE id = ?').get(uid)) bad('Responsável inexistente.');
      q('INSERT INTO recurrence_assignees (recurrence_id, user_id) VALUES (?, ?)').run(id, uid);
    }
  }

  api.post('/recurrences', (req, res) => {
    const f = recurrenceFields(req.body, null);
    if (!f.title) bad('Nome é obrigatório.');
    const id = tx(() => {
      const newId = Number(
        q('INSERT INTO recurrences (title, amount_cents, category_id, first_due, interval_months, lead_days, remind, note, active, has_boleto, supplier_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          f.title, f.amount, f.categoryId, f.firstDue, f.interval, f.lead, f.remind, f.note, f.active, f.hasBoleto, f.supplierId, req.user.id
        ).lastInsertRowid
      );
      if ('assignees' in req.body) setRecurrenceAssignees(newId, req.body.assignees);
      log(req, 'criou a tarefa recorrente', 'recurrences', newId, f.title, f.amount ? money(f.amount) : '');
      return newId;
    });
    generateTasks(localNow().date);
    res.status(201).json({ id });
  });

  api.patch('/recurrences/:id', (req, res) => {
    const id = intId(req.params.id);
    const cur = q('SELECT * FROM recurrences WHERE id = ?').get(id);
    if (!cur) throw new HttpError(404, 'Tarefa recorrente não encontrada.');
    const f = recurrenceFields(req.body, cur);
    tx(() => {
      q('UPDATE recurrences SET title = ?, amount_cents = ?, category_id = ?, first_due = ?, interval_months = ?, lead_days = ?, remind = ?, note = ?, active = ?, has_boleto = ?, supplier_id = ? WHERE id = ?').run(
        f.title, f.amount, f.categoryId, f.firstDue, f.interval, f.lead, f.remind, f.note, f.active, f.hasBoleto, f.supplierId, id
      );
      if ('assignees' in req.body) setRecurrenceAssignees(id, req.body.assignees);
      if (f.amount !== cur.amount_cents) log(req, 'mudou o valor da tarefa recorrente', 'recurrences', id, f.title, `De ${cur.amount_cents ? money(cur.amount_cents) : 'sem valor'} para ${f.amount ? money(f.amount) : 'sem valor'}`);
    });
    generateTasks(localNow().date);
    res.json({ ok: true });
  });

  // Excluir a recorrência para de gerar tarefas; as já criadas ficam no quadro.
  api.delete('/recurrences/:id', (req, res) => {
    const id = intId(req.params.id);
    const cur = q('SELECT title FROM recurrences WHERE id = ?').get(id);
    if (cur) {
      // Os meses já abertos continuam sendo pagamentos, agora avulsos, com o fornecedor e a forma que tinham.
      q(
        `UPDATE tasks SET is_payment = 1, supplier_id = (SELECT supplier_id FROM recurrences WHERE id = ?), has_boleto = (SELECT has_boleto FROM recurrences WHERE id = ?),
         remind = (SELECT remind FROM recurrences WHERE id = ?), recurrence_id = NULL WHERE recurrence_id = ?`
      ).run(id, id, id, id);
      q('DELETE FROM recurrences WHERE id = ?').run(id);
      log(req, 'excluiu a tarefa recorrente', 'recurrences', null, cur.title);
    }
    res.json({ ok: true });
  });

  // ---------- fornecedores (com a chave PIX guardada) ----------

  function supplierFields(b, current) {
    const name = text('name' in b ? b.name : current && current.name, 'Nome', 120, true);
    if (q('SELECT id FROM suppliers WHERE name = ? COLLATE NOCASE AND id <> ?').get(name, current ? current.id : 0)) bad('Já existe um fornecedor com esse nome.');
    let type = current ? current.pix_type : null;
    let key = current ? current.pix_key : null;
    if ('pix_type' in b || 'pix_key' in b) {
      type = 'pix_type' in b ? b.pix_type || null : type;
      const raw = 'pix_key' in b ? b.pix_key : key;
      if (!type) {
        if (typeof raw === 'string' && raw.trim()) bad('Escolha o tipo da chave PIX.');
        key = null;
      } else {
        key = pixKey(type, raw);
      }
    }
    return {
      name,
      type,
      key,
      holder: 'pix_holder' in b ? text(b.pix_holder, 'Titular', 120) : current ? current.pix_holder : '',
      note: 'note' in b ? text(b.note, 'Observação', 2000) : current ? current.note : '',
    };
  }
  const pixText = (type, key) => (key ? `${PIX_TYPES[type]} ${pixLabel(type, key)}` : 'sem PIX');

  api.post('/suppliers', (req, res) => {
    const f = supplierFields(req.body, null);
    const id = Number(q('INSERT INTO suppliers (name, pix_type, pix_key, pix_holder, note, created_by) VALUES (?, ?, ?, ?, ?, ?)').run(f.name, f.type, f.key, f.holder, f.note, req.user.id).lastInsertRowid);
    log(req, 'cadastrou o fornecedor', 'suppliers', id, f.name, `PIX: ${pixText(f.type, f.key)}`);
    res.status(201).json({ id });
  });

  api.patch('/suppliers/:id', (req, res) => {
    const cur = q('SELECT * FROM suppliers WHERE id = ?').get(intId(req.params.id));
    if (!cur) throw new HttpError(404, 'Fornecedor não encontrado.');
    const f = supplierFields(req.body, cur);
    q('UPDATE suppliers SET name = ?, pix_type = ?, pix_key = ?, pix_holder = ?, note = ? WHERE id = ?').run(f.name, f.type, f.key, f.holder, f.note, cur.id);
    // Trocar a chave muda para onde o dinheiro vai: fica registrado para todos verem, com o antes e o depois.
    if (f.key !== cur.pix_key || f.type !== cur.pix_type) log(req, 'mudou o PIX do fornecedor', 'suppliers', cur.id, f.name, `De ${pixText(cur.pix_type, cur.pix_key)} para ${pixText(f.type, f.key)}`);
    else if (f.name !== cur.name || f.holder !== cur.pix_holder) log(req, 'alterou o fornecedor', 'suppliers', cur.id, f.name);
    res.json({ ok: true });
  });

  api.delete('/suppliers/:id', (req, res) => {
    const cur = q('SELECT id, name FROM suppliers WHERE id = ?').get(intId(req.params.id));
    if (cur) {
      tx(() => {
        q('UPDATE recurrences SET supplier_id = NULL WHERE supplier_id = ?').run(cur.id);
        q('UPDATE tasks SET supplier_id = NULL WHERE supplier_id = ?').run(cur.id);
        q('DELETE FROM suppliers WHERE id = ?').run(cur.id);
        log(req, 'excluiu o fornecedor', 'suppliers', null, cur.name);
      });
    }
    res.json({ ok: true });
  });

  // Abre antes da hora o pagamento de um vencimento futuro (o boleto chegou cedo, por exemplo).
  api.post('/recurrences/:id/open', (req, res) => {
    const rec = q('SELECT * FROM recurrences WHERE id = ?').get(intId(req.params.id));
    if (!rec) throw new HttpError(404, 'Tarefa recorrente não encontrada.');
    const due = dueDate(req.body.due);
    let valid = false;
    for (let k = 0; k < 2000 && !valid; k++) {
      const d = occurrence(rec, k);
      if (d === due) valid = true;
      if (d > due) break;
    }
    if (!valid) bad('Essa data não é um vencimento desta recorrência.');
    const run = q('SELECT task_id FROM recurrence_runs WHERE recurrence_id = ? AND due_date = ?').get(rec.id, due);
    if (run && q('SELECT 1 FROM tasks WHERE id = ?').get(run.task_id)) bad('Esse vencimento já foi aberto.');
    if (!q('SELECT id FROM categories WHERE id = ?').get(rec.category_id)) bad('A categoria desta recorrência não existe mais.');
    // Vencimento cuja tarefa foi excluída pode ser reaberto de propósito.
    q('DELETE FROM recurrence_runs WHERE recurrence_id = ? AND due_date = ?').run(rec.id, due);
    const taskId = createOccurrence(rec, due);
    broadcast();
    res.status(201).json({ id: taskId });
  });

  // ---------- pagamentos mensais: valor e vencimento do mês, documentos, pagamento pela empresa ----------

  function paymentTask(id) {
    const t = q('SELECT * FROM tasks WHERE id = ? AND (recurrence_id IS NOT NULL OR is_payment = 1)').get(intId(id));
    if (!t) throw new HttpError(404, 'Pagamento não encontrado.');
    return t;
  }

  // Campos próprios de um pagamento avulso (num mensal, vêm da recorrência).
  function oneOffFields(b, current) {
    const out = {};
    if ('supplier_id' in b) {
      out.supplier_id = b.supplier_id == null ? null : intId(b.supplier_id, 'Fornecedor');
      if (out.supplier_id && !q('SELECT id FROM suppliers WHERE id = ?').get(out.supplier_id)) bad('Fornecedor inexistente.');
    }
    if ('has_boleto' in b) out.has_boleto = b.has_boleto ? 1 : 0;
    if ('remind' in b) {
      if (!Array.isArray(b.remind) || b.remind.some((o) => !REMIND_OPTIONS.includes(o))) bad('Lembretes inválidos.');
      out.remind = [...new Set(b.remind)].sort((x, y) => y - x).join(',');
    }
    if ('title' in b) out.title = text(b.title, 'Descrição', 200, true);
    if (current && current.recurrence_id != null && Object.keys(out).length) bad('Num pagamento mensal, fornecedor, forma e lembretes são os da recorrência.');
    return out;
  }

  // Pagamento que não se repete (uma parcela, um serviço pontual): uma tarefa no quadro, no mesmo
  // esquema dos mensais: documentos, registro em nome de um sócio ou da empresa, lembretes.
  api.post('/payments', (req, res) => {
    const b = req.body;
    const f = oneOffFields({ remind: [3, 0, -1], has_boleto: false, ...b }, null);
    if (!f.title) bad('Descrição é obrigatória.');
    const due = dueDate(b.due_date);
    if (!due) bad('Informe o vencimento.');
    const amount = b.amount_cents ?? null;
    if (amount !== null && (!Number.isSafeInteger(amount) || amount <= 0 || amount > 1e11)) bad('Valor inválido.');
    const categoryId = intId(b.category_id, 'Categoria');
    if (!q('SELECT id FROM categories WHERE id = ?').get(categoryId)) bad('Categoria inexistente.');
    const id = tx(() => {
      const newId = Number(
        q(
          `INSERT INTO tasks (category_id, title, description, status, due_date, created_by, amount_cents, occurrence_date, is_payment, supplier_id, has_boleto, remind)
           VALUES (?, ?, ?, 'todo', ?, ?, ?, ?, 1, ?, ?, ?)`
        ).run(categoryId, f.title, text(b.description, 'Observação', 5000), due, req.user.id, amount, due, f.supplier_id ?? null, f.has_boleto, f.remind).lastInsertRowid
      );
      setAssignees(newId, 'assignees' in b ? b.assignees : [req.user.id]);
      placeTask(newId, categoryId, null);
      const supplier = f.supplier_id && q('SELECT name FROM suppliers WHERE id = ?').get(f.supplier_id).name;
      log(req, 'lançou o pagamento', 'payments', newId, f.title, [amount ? money(amount) : 'sem valor', `vence em ${brDate(due)}`, supplier].filter(Boolean).join(' · '));
      return newId;
    });
    res.status(201).json({ id });
  });

  api.patch('/payments/:id', (req, res) => {
    const t = paymentTask(req.params.id);
    const b = req.body;
    const own = oneOffFields(b, t);
    tx(() => {
      for (const [col, v] of Object.entries(own)) q(`UPDATE tasks SET ${col} = ? WHERE id = ?`).run(v, t.id);
      if ('has_boleto' in own || 'remind' in own) q('DELETE FROM reminders_sent WHERE task_id = ? AND offset_days <> ?').run(t.id, RECEIPT_REMINDER);
      if (own.title && own.title !== t.title) log(req, 'renomeou o pagamento', 'payments', t.id, own.title, `Antes: ${t.title}`);
      if ('amount_cents' in b) {
        if (b.amount_cents !== null && (!Number.isSafeInteger(b.amount_cents) || b.amount_cents <= 0 || b.amount_cents > 1e11)) bad('Valor inválido.');
        q('UPDATE tasks SET amount_cents = ? WHERE id = ?').run(b.amount_cents, t.id);
        if (b.amount_cents !== t.amount_cents) log(req, 'ajustou o valor do pagamento', 'payments', t.id, t.title, `De ${t.amount_cents ? money(t.amount_cents) : 'sem valor'} para ${b.amount_cents ? money(b.amount_cents) : 'sem valor'}`);
      }
      if ('due_date' in b) {
        const due = dueDate(b.due_date);
        if (!due) bad('Informe o vencimento.');
        if (due !== t.due_date) {
          q('UPDATE tasks SET due_date = ? WHERE id = ?').run(due, t.id);
          q('DELETE FROM reminders_sent WHERE task_id = ? AND offset_days <> ?').run(t.id, RECEIPT_REMINDER); // novo vencimento, novos lembretes
          log(req, 'mudou o vencimento do pagamento', 'payments', t.id, t.title, `Para ${brDate(due)}`);
        }
      }
      if ('paid_company' in b) {
        if (b.paid_company) {
          if (t.expense_id) bad('Este pagamento já está lançado na conta corrente de um sócio.');
          if (!Number.isSafeInteger(b.paid_amount_cents) || b.paid_amount_cents <= 0 || b.paid_amount_cents > 1e11) bad('Valor inválido.');
          const date = dueDate(b.paid_date) || localNow().date;
          q("UPDATE tasks SET paid_company = 1, paid_amount_cents = ?, paid_date = ?, status = 'done', updated_at = datetime('now') WHERE id = ?").run(b.paid_amount_cents, date, t.id);
          log(req, 'registrou o pagamento pela conta da empresa', 'payments', t.id, t.title, money(b.paid_amount_cents));
        } else if (t.paid_company) {
          q("UPDATE tasks SET paid_company = 0, paid_amount_cents = NULL, paid_date = NULL, status = 'todo' WHERE id = ?").run(t.id);
          log(req, 'desfez o pagamento', 'payments', t.id, t.title);
        }
      }
    });
    res.json({ ok: true });
  });

  api.post('/payments/:id/files', async (req, res) => {
    const t = paymentTask(req.params.id);
    const kind = req.query.kind;
    if (kind !== 'boleto' && kind !== 'comprovante') bad('Tipo de documento inválido.');
    if (q('SELECT COUNT(*) AS n FROM payment_files WHERE task_id = ? AND kind = ?').get(t.id, kind).n >= 20) bad('Limite de 20 arquivos por tipo de documento.');
    const { name, stored, size } = await receiveUpload(req);
    const r = q('INSERT INTO payment_files (task_id, kind, name, filename, size, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)').run(t.id, kind, name, stored, size, req.user.id);
    log(req, kind === 'boleto' ? 'anexou o boleto de' : 'anexou o comprovante de', 'payments', t.id, t.title);
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  });

  api.get('/payment-files/:id', (req, res) => {
    sendStored(req, res, q('SELECT name, filename FROM payment_files WHERE id = ?').get(intId(req.params.id)));
  });

  api.delete('/payment-files/:id', (req, res) => {
    const id = intId(req.params.id);
    const f = q('SELECT filename, uploaded_by FROM payment_files WHERE id = ?').get(id);
    if (f) {
      if (f.uploaded_by !== req.user.id && !req.user.is_admin) throw new HttpError(403, 'Só quem anexou ou um admin pode remover o documento.');
      q('DELETE FROM payment_files WHERE id = ?').run(id);
      fs.rm(path.join(filesDir, f.filename), { force: true }, () => {});
    }
    res.json({ ok: true });
  });

  api.post('/mail/test', adminOnly, async (req, res) => {
    if (!mailer) bad('O envio de e-mail não está configurado no servidor.');
    try {
      await mailer({ to: [req.user.email], subject: 'Teste de lembrete da Obsoleta', text: 'Se você recebeu esta mensagem, os lembretes por e-mail estão funcionando.\n\n— Obsoleta' });
    } catch (e) {
      throw new HttpError(502, `O serviço de e-mail recusou o envio: ${e.message}`);
    }
    res.json({ to: req.user.email });
  });

  // ---------- conta corrente dos sócios ----------

  const money = (cents) => `R$ ${(cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const userName = (id) => (q('SELECT name FROM users WHERE id = ?').get(id) || {}).name || 'alguém';

  function expenseFields(b, current) {
    const date = 'date' in b ? dueDate(b.date) : current && current.date;
    if (!date) bad('Data é obrigatória.');
    const cents = 'amount_cents' in b ? b.amount_cents : current && current.amount_cents;
    if (!Number.isSafeInteger(cents) || cents <= 0 || cents > 1e11) bad('Valor inválido.');
    const paidBy = 'paid_by' in b ? intId(b.paid_by, 'Quem pagou') : current && current.paid_by;
    if (!q('SELECT id FROM users WHERE id = ?').get(paidBy)) bad('Pessoa inexistente.');
    return {
      date,
      cents,
      paidBy,
      description: 'description' in b ? text(b.description, 'Descrição', 200, true) : current && current.description,
      note: 'note' in b ? text(b.note, 'Observação', 2000) : current ? current.note : '',
    };
  }

  // Dinheiro pede mais cuidado: só quem lançou, quem pagou ou um admin altera um gasto;
  // depois de acertado, só um admin.
  function editableExpense(req, id) {
    const e = q('SELECT * FROM expenses WHERE id = ?').get(intId(id));
    if (!e) throw new HttpError(404, 'Gasto não encontrado.');
    const own = e.created_by === req.user.id || e.paid_by === req.user.id;
    if (!req.user.is_admin && (!own || e.settled_at)) {
      throw new HttpError(403, e.settled_at ? 'Esse gasto já foi acertado; só um admin pode alterá-lo.' : 'Só quem lançou, quem pagou ou um admin pode alterar esse gasto.');
    }
    return e;
  }

  api.post('/expenses', (req, res) => {
    const f = expenseFields({ paid_by: req.user.id, ...req.body }, null);
    if (!f.description) bad('Descrição é obrigatória.');
    const r = q('INSERT INTO expenses (date, description, amount_cents, paid_by, note, created_by) VALUES (?, ?, ?, ?, ?, ?)').run(
      f.date,
      f.description,
      f.cents,
      f.paidBy,
      f.note,
      req.user.id
    );
    const expenseId = Number(r.lastInsertRowid);
    log(req, 'lançou o gasto', 'expenses', expenseId, f.description, `${money(f.cents)} · pago por ${userName(f.paidBy)}`);
    // Lançamento feito a partir de uma tarefa de pagamento: liga os dois e conclui a tarefa.
    if (req.body.task_id != null) {
      const task = q('SELECT id, title, status FROM tasks WHERE id = ?').get(intId(req.body.task_id, 'Tarefa'));
      if (task) {
        q("UPDATE tasks SET expense_id = ?, status = 'done', updated_at = datetime('now') WHERE id = ?").run(expenseId, task.id);
        if (task.status !== 'done') log(req, 'concluiu a tarefa', 'tasks', task.id, task.title, `Pagamento lançado na conta corrente: ${money(f.cents)}`);
      }
    }
    res.status(201).json({ id: expenseId });
  });

  api.patch('/expenses/:id', (req, res) => {
    const e = editableExpense(req, req.params.id);
    const f = expenseFields(req.body, e);
    let settledAt = e.settled_at;
    if ('settled' in req.body && !!req.body.settled !== !!e.settled_at) {
      if (!req.user.is_admin) throw new HttpError(403, 'Só um admin marca ou desmarca um gasto como acertado.');
      settledAt = req.body.settled ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null;
    }
    q('UPDATE expenses SET date = ?, description = ?, amount_cents = ?, paid_by = ?, note = ?, settled_at = ? WHERE id = ?').run(
      f.date,
      f.description,
      f.cents,
      f.paidBy,
      f.note,
      settledAt,
      e.id
    );
    const changes = [];
    if (f.cents !== e.amount_cents) changes.push(`valor de ${money(e.amount_cents)} para ${money(f.cents)}`);
    if (f.paidBy !== e.paid_by) changes.push(`quem pagou de ${userName(e.paid_by)} para ${userName(f.paidBy)}`);
    if (f.date !== e.date) changes.push('data');
    if (f.description !== e.description) changes.push(`descrição (era "${e.description}")`);
    if (!!settledAt !== !!e.settled_at) changes.push(settledAt ? 'marcado como acertado' : 'reaberto');
    if (changes.length) log(req, 'alterou o gasto', 'expenses', e.id, f.description, `Mudou: ${changes.join('; ')}`);
    res.json({ ok: true });
  });

  api.delete('/expenses/:id', (req, res) => {
    const e = editableExpense(req, req.params.id);
    const files = q('SELECT filename FROM expense_files WHERE expense_id = ?').all(e.id);
    log(req, 'excluiu o gasto', 'expenses', null, e.description, `${money(e.amount_cents)} · pago por ${userName(e.paid_by)}`);
    // Excluir o gasto de um pagamento mensal desfaz o pagamento: o mês volta a constar como a pagar.
    q("UPDATE tasks SET expense_id = NULL, status = CASE WHEN recurrence_id IS NULL AND is_payment = 0 THEN status ELSE 'todo' END WHERE expense_id = ?").run(e.id);
    q('DELETE FROM expenses WHERE id = ?').run(e.id);
    files.forEach((f) => fs.rm(path.join(filesDir, f.filename), { force: true }, () => {}));
    res.json({ ok: true });
  });

  // Fecha o acerto: tudo que está em aberto passa a constar como acertado.
  api.post('/expenses/settle', adminOnly, (req, res) => {
    const open = q('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS total FROM expenses WHERE settled_at IS NULL').get();
    if (!open.n) bad('Não há gastos em aberto.');
    q("UPDATE expenses SET settled_at = datetime('now') WHERE settled_at IS NULL").run();
    log(req, 'fechou o acerto da conta corrente', 'expenses', null, `${open.n} gasto(s)`, `Total acertado: ${money(open.total)}`);
    res.json({ count: open.n, total_cents: open.total });
  });

  api.post('/expenses/:id/files', async (req, res) => {
    const e = editableExpense(req, req.params.id);
    if (q('SELECT COUNT(*) AS n FROM expense_files WHERE expense_id = ?').get(e.id).n >= 20) bad('Limite de 20 anexos por gasto.');
    const { name, stored, size } = await receiveUpload(req);
    const r = q('INSERT INTO expense_files (expense_id, name, filename, size, uploaded_by) VALUES (?, ?, ?, ?, ?)').run(e.id, name, stored, size, req.user.id);
    log(req, 'anexou comprovante ao gasto', 'expenses', e.id, e.description);
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  });

  api.get('/expense-files/:id', (req, res) => {
    sendStored(req, res, q('SELECT name, filename FROM expense_files WHERE id = ?').get(intId(req.params.id)));
  });

  api.delete('/expense-files/:id', (req, res) => {
    const id = intId(req.params.id);
    const f = q('SELECT expense_id, filename FROM expense_files WHERE id = ?').get(id);
    if (f) {
      editableExpense(req, f.expense_id);
      q('DELETE FROM expense_files WHERE id = ?').run(id);
      fs.rm(path.join(filesDir, f.filename), { force: true }, () => {});
    }
    res.json({ ok: true });
  });

  // ---------- cardápio: nosso rascunho contra os preços da região ----------

  const cents = (v) => {
    const m = /^(\d{1,6})(?:[.,](\d{1,2}))?$/.exec(String(v || '').trim().replace(/^R\$\s*/i, ''));
    return m ? Number(m[1]) * 100 + Number((m[2] || '0').padEnd(2, '0')) : null;
  };
  const decimal = (v) => {
    const n = parseFloat(String(v || '').replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  };
  const cut = (v, max) => String(v || '').trim().slice(0, max);
  const httpsOrEmpty = (v) => (/^https:\/\//i.test(String(v || '').trim()) ? cut(v, 2000) : '');
  // Aceita "@casa", "casa" ou o endereço completo; guarda sempre o endereço do perfil.
  const instagramUrl = (v) => {
    const raw = String(v || '').trim();
    if (!raw) return '';
    const m = /^(?:https?:\/\/(?:www\.)?instagram\.com\/)?@?([A-Za-z0-9._]{1,30})\/?(?:\?.*)?$/.exec(raw);
    if (!m) bad('Instagram inválido. Use o @ do perfil ou o endereço instagram.com/perfil.');
    return `https://www.instagram.com/${m[1]}/`;
  };
  const TIPO_FROM_SHEET = { 'cafe especial': 'cafe', 'padaria artesanal': 'padaria', 'cafe-restaurante / brunch': 'brunch', 'livraria com cafe': 'livraria' };

  // Recebe a planilha da coleta. Cada casa presente no arquivo tem seus itens substituídos,
  // então reimportar uma casa (cardápio novo) não duplica nada; as demais ficam como estão.
  api.post('/market/import', express.text({ type: () => true, limit: '8mb' }), (req, res) => {
    const rows = parseCsv(typeof req.body === 'string' ? req.body : '');
    if (rows.length < 2) bad('Planilha vazia ou em formato não reconhecido.');
    const header = rows[0].map((h) => foldText(h));
    const col = (name) => header.indexOf(name);
    for (const required of ['cafe', 'item', 'preco']) {
      if (col(required) < 0) bad(`A planilha precisa ter a coluna "${required}". Use o arquivo gerado pela coleta, separado por ponto e vírgula.`);
    }
    if (rows.length > 20001) bad('Planilha grande demais (máximo de 20.000 linhas).');
    const get = (row, name) => (col(name) >= 0 ? row[col(name)] || '' : '');
    const byHouse = new Map();
    for (const row of rows.slice(1)) {
      const name = cut(get(row, 'cafe'), 120);
      if (!name) continue;
      if (!byHouse.has(name)) byHouse.set(name, []);
      byHouse.get(name).push(row);
    }
    if (!byHouse.size) bad('Nenhuma casa encontrada na planilha.');
    let items = 0;
    let anchors = 0;
    tx(() => {
      for (const [name, houseRows] of byHouse) {
        const first = houseRows[0];
        const tipo = TIPO_FROM_SHEET[foldText(get(first, 'tipo_casa'))];
        const existing = q('SELECT id FROM market_houses WHERE name = ?').get(name);
        const id = existing
          ? existing.id
          : Number(q('INSERT INTO market_houses (name) VALUES (?)').run(name).lastInsertRowid);
        q('UPDATE market_houses SET address = ?, distance_km = ?, rating = ?, reviews = ?, price_range = ?, status = ?, maps_url = ? WHERE id = ?').run(
          cut(get(first, 'endereco'), 300),
          decimal(get(first, 'distancia_km')),
          decimal(get(first, 'nota')),
          /^\d+$/.test(get(first, 'avaliacoes').trim()) ? Number(get(first, 'avaliacoes')) : null,
          cut(get(first, 'faixa_preco'), 40),
          cut(get(first, 'situacao'), 40),
          httpsOrEmpty(get(first, 'url_maps')),
          id
        );
        // Tipo e "referência" só vêm da planilha quando ela traz essas colunas; senão vale o que já foi ajustado na tela.
        if (tipo) q('UPDATE market_houses SET tipo = ? WHERE id = ?').run(tipo, id);
        if (col('referencia') >= 0) q('UPDATE market_houses SET is_ref = ? WHERE id = ?').run(foldText(get(first, 'referencia')) === 'sim' ? 1 : 0, id);
        if (get(first, 'instagram').trim()) q('UPDATE market_houses SET instagram = ? WHERE id = ?').run(instagramUrl(get(first, 'instagram')), id);
        q('DELETE FROM market_items WHERE house_id = ?').run(id);
        const insert = q(
          `INSERT INTO market_items (house_id, category, item, description, variation, price_cents, photo_month, photo_url, reading, notes, anchor)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        for (const row of houseRows) {
          const item = cut(get(row, 'item'), 200);
          if (!item) continue;
          const price = cents(get(row, 'preco'));
          const anchor = price ? anchorOf(item, get(row, 'variacao'), get(row, 'categoria')) : '';
          insert.run(
            id,
            cut(get(row, 'categoria'), 120),
            item,
            cut(get(row, 'descricao'), 600),
            cut(get(row, 'variacao'), 120),
            price,
            /^\d{4}-\d{2}$/.test(get(row, 'data_foto').trim()) ? get(row, 'data_foto').trim() : '',
            httpsOrEmpty(get(row, 'url_foto')),
            cut(foldText(get(row, 'leitura')), 20),
            cut(get(row, 'observacoes'), 600),
            anchor
          );
          items += 1;
          if (anchor) anchors += 1;
        }
      }
      log(req, 'importou cardápios da região', 'market', null, `${byHouse.size} casa(s)`, `${items} itens, ${anchors} comparáveis`);
    });
    res.json({ houses: byHouse.size, items, anchors });
  });

  api.get('/market', (req, res) => {
    // Qualidade do preço: A = leitura clara e foto com até 12 meses; B = foto mais antiga; C = leitura incerta.
    const limit = new Date();
    limit.setMonth(limit.getMonth() - 12);
    const recent = limit.toISOString().slice(0, 7);
    const quality = (r) => (r.reading !== 'ok' ? 'C' : r.photo_month && r.photo_month >= recent ? 'A' : 'B');
    const rank = { A: 0, B: 1, C: 2 };
    // Um preço por casa e item: o de melhor qualidade e, entre esses, o menor (a versão básica).
    const best = new Map();
    for (const r of q("SELECT * FROM market_items WHERE anchor <> '' AND price_cents IS NOT NULL ORDER BY id").all()) {
      const key = `${r.anchor}|${r.house_id}`;
      const cur = best.get(key);
      const ql = quality(r);
      if (!cur || rank[ql] < rank[cur.q] || (ql === cur.q && r.price_cents < cur.cents)) {
        best.set(key, { anchor: r.anchor, house: r.house_id, cents: r.price_cents, q: ql, label: r.variation ? `${r.item} · ${r.variation}` : r.item, month: r.photo_month, url: r.photo_url });
      }
    }
    const points = {};
    for (const { anchor, ...point } of best.values()) (points[anchor] ||= []).push(point);
    for (const list of Object.values(points)) list.sort((a, b) => a.cents - b.cents || a.house - b.house);
    const draft = {};
    for (const d of q('SELECT anchor, included, price_cents FROM menu_draft').all()) draft[d.anchor] = { included: !!d.included, price_cents: d.price_cents };
    res.json({
      sections: MARKET_SECTIONS,
      houses: q(
        `SELECT h.id, h.name, h.address, h.distance_km, h.rating, h.reviews, h.price_range, h.status, h.maps_url, h.instagram, h.tipo, h.is_ref,
                (SELECT COUNT(*) FROM market_items i WHERE i.house_id = h.id) AS items
         FROM market_houses h ORDER BY h.distance_km IS NULL, h.distance_km, h.name`
      ).all(),
      points,
      draft,
    });
  });

  api.patch('/market/draft', (req, res) => {
    const b = req.body;
    if (!MARKET_ANCHORS.includes(b.anchor)) bad('Item inválido.');
    const cur = q('SELECT * FROM menu_draft WHERE anchor = ?').get(b.anchor) || { included: 0, price_cents: null };
    const included = 'included' in b ? (b.included ? 1 : 0) : cur.included;
    let price = cur.price_cents;
    if ('price_cents' in b) {
      if (b.price_cents !== null && (!Number.isSafeInteger(b.price_cents) || b.price_cents <= 0 || b.price_cents > 1e7)) bad('Preço inválido.');
      price = b.price_cents;
    }
    q(
      `INSERT INTO menu_draft (anchor, included, price_cents, updated_by) VALUES (?, ?, ?, ?)
       ON CONFLICT(anchor) DO UPDATE SET included = excluded.included, price_cents = excluded.price_cents,
         updated_by = excluded.updated_by, updated_at = datetime('now')`
    ).run(b.anchor, included, price, req.user.id);
    if (included !== cur.included) log(req, included ? 'incluiu no rascunho do cardápio' : 'tirou do rascunho do cardápio', 'market', null, b.anchor);
    if (price !== cur.price_cents) log(req, 'mudou o preço no rascunho do cardápio', 'market', null, b.anchor, price ? money(price) : 'sem preço');
    res.json({ ok: true });
  });

  api.patch('/market/houses/:id', (req, res) => {
    const id = intId(req.params.id);
    const h = q('SELECT * FROM market_houses WHERE id = ?').get(id);
    if (!h) throw new HttpError(404, 'Casa não encontrada.');
    const tipo = 'tipo' in req.body ? req.body.tipo : h.tipo;
    if (!HOUSE_TYPES.includes(tipo)) bad('Tipo de casa inválido.');
    q('UPDATE market_houses SET tipo = ?, is_ref = ?, instagram = ? WHERE id = ?').run(
      tipo,
      'is_ref' in req.body ? (req.body.is_ref ? 1 : 0) : h.is_ref,
      'instagram' in req.body ? instagramUrl(req.body.instagram) : h.instagram,
      id
    );
    res.json({ ok: true });
  });

  api.delete('/market/houses/:id', (req, res) => {
    const id = intId(req.params.id);
    const h = q('SELECT name FROM market_houses WHERE id = ?').get(id);
    if (h) {
      q('DELETE FROM market_houses WHERE id = ?').run(id);
      log(req, 'removeu da pesquisa de cardápios', 'market', null, h.name);
    }
    res.json({ ok: true });
  });

  // ---------- catálogo de livros ----------

  // Importa a planilha do catálogo. Cada linha é casada pelo ISBN: livro novo é incluído, livro
  // existente recebe só as colunas que vierem preenchidas. Assim uma planilha parcial (só ISBN e
  // notas, por exemplo) atualiza o que tem, sem apagar o resto.
  api.post('/books/import', adminOnly, async (req, res) => {
    if (Number(req.get('Content-Length')) > 80 * 1024 * 1024) throw new HttpError(413, 'Planilha grande demais (máximo de 80 MB).');
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 80 * 1024 * 1024) throw new HttpError(413, 'Planilha grande demais (máximo de 80 MB).');
      chunks.push(chunk);
    }
    const rows = parseCsv(Buffer.concat(chunks).toString('utf8'));
    if (rows.length < 2) bad('Planilha vazia ou em formato não reconhecido.');
    const header = rows[0].map((h) => foldText(h));
    if (!header.includes('isbn') && !header.includes('url')) bad('A planilha precisa ter a coluna "isbn" (ou "url"). Use o arquivo do catálogo, separado por ponto e vírgula.');
    const present = Object.keys(BOOK_COLS).filter((c) => header.includes(c));
    const at = Object.fromEntries(present.map((c) => [c, header.indexOf(c)]));
    const find = q('SELECT * FROM books WHERE chave = ?');
    const insert = q(`INSERT INTO books (chave, busca, preco_cents, ${present.join(', ')}) VALUES (?, ?, ?, ${present.map(() => '?').join(', ')})`);
    let added = 0;
    let updated = 0;
    let skipped = 0;
    tx(() => {
      for (const row of rows.slice(1)) {
        const v = {};
        for (const c of present) {
          let value = String(row[at[c]] || '').trim();
          if (c.startsWith('isbn')) value = /^\d{13}$/.test(value.replace(/\D/g, '')) ? value.replace(/\D/g, '') : '';
          value = value.slice(0, BOOK_COLS[c]);
          if (BOOK_URL_COLS.includes(c) && !/^https:\/\//i.test(value)) value = '';
          v[c] = value;
        }
        const key = v.isbn || v.url;
        if (!key) {
          skipped += 1;
          continue;
        }
        const cur = find.get(key);
        const merged = { ...(cur || {}) };
        for (const c of present) if (v[c]) merged[c] = v[c];
        if (!merged.titulo) {
          skipped += 1; // linha de notas para um livro que não está no catálogo
          continue;
        }
        const busca = foldText([merged.titulo, merged.subtitulo, merged.autores, merged.titulo_original, merged.selo, merged.temas, merged.serie, merged.isbn].join(' '));
        const m = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(merged.preco || '');
        const preco = m ? Number(m[1]) * 100 + Number((m[2] || '0').padEnd(2, '0')) : null;
        if (cur) {
          const changed = present.filter((c) => v[c] && v[c] !== cur[c]);
          if (changed.length) {
            q(`UPDATE books SET busca = ?, preco_cents = ?, ${changed.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(busca, preco, ...changed.map((c) => v[c]), cur.id);
            updated += 1;
          }
        } else {
          insert.run(key, busca, preco, ...present.map((c) => v[c]));
          added += 1;
        }
      }
      log(req, 'importou o catálogo de livros', 'books', null, `${added} novos`, `${updated} atualizados`);
    });
    res.json({ added, updated, skipped });
  });

  const BOOK_SORT = {
    recentes: "data_lancamento = '', data_lancamento DESC, ano_publicacao DESC, titulo COLLATE NOCASE",
    antigos: "ano_publicacao = '', ano_publicacao, data_lancamento, titulo COLLATE NOCASE",
    titulo: 'titulo COLLATE NOCASE',
    autor: "autores = '', autores COLLATE NOCASE, titulo COLLATE NOCASE",
    preco_menor: 'preco_cents IS NULL, preco_cents, titulo COLLATE NOCASE',
    preco_maior: 'preco_cents IS NULL, preco_cents DESC, titulo COLLATE NOCASE',
  };
  const BOOK_CARD = 'id, titulo, subtitulo, autores, grupo, selo, ano_publicacao, preco_cents, disponibilidade, capa_url, isbn, link_amazon';

  api.get('/books', (req, res) => {
    const g = (k) => (typeof req.query[k] === 'string' ? req.query[k].slice(0, 120) : '');
    const where = [];
    const args = [];
    for (const term of foldText(g('q')).split(/\s+/).filter(Boolean).slice(0, 8)) {
      where.push("busca LIKE ? ESCAPE '\\'");
      args.push(`%${term.replace(/[\\%_]/g, '\\$&')}%`);
    }
    for (const col of ['grupo', 'selo', 'disponibilidade']) {
      if (g(col)) {
        where.push(`${col} = ?`);
        args.push(g(col));
      }
    }
    if (g('genero')) {
      where.push("('; ' || genero || '; ') LIKE ?");
      args.push(`%; ${g('genero')}; %`);
    }
    if (g('picked') === 'todos') where.push('id IN (SELECT book_id FROM book_picks)');
    if (g('picked') === 'meus') {
      where.push('id IN (SELECT book_id FROM book_picks WHERE user_id = ?)');
      args.push(req.user.id);
    }
    const cond = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.min(Math.max(parseInt(g('limit'), 10) || 48, 1), 2000);
    const offset = Math.max(parseInt(g('offset'), 10) || 0, 0);
    const items = q(`SELECT ${BOOK_CARD} FROM books ${cond} ORDER BY ${BOOK_SORT[g('sort')] || BOOK_SORT.recentes} LIMIT ? OFFSET ?`).all(...args, limit, offset);
    const picks = new Map();
    for (const r of q('SELECT book_id, user_id FROM book_picks ORDER BY created_at').all()) {
      if (!picks.has(r.book_id)) picks.set(r.book_id, []);
      picks.get(r.book_id).push(r.user_id);
    }
    const generos = new Map();
    for (const r of q("SELECT genero, COUNT(*) AS n FROM books WHERE genero <> '' GROUP BY genero").all()) {
      for (const name of r.genero.split('; ')) generos.set(name, (generos.get(name) || 0) + r.n);
    }
    res.json({
      total: q(`SELECT COUNT(*) AS n FROM books ${cond}`).get(...args).n,
      catalog: q('SELECT COUNT(*) AS n FROM books').get().n,
      picked: picks.size,
      items: items.map((b) => ({ ...b, picks: picks.get(b.id) || [] })),
      selos: q('SELECT grupo, selo, COUNT(*) AS n FROM books GROUP BY grupo, selo ORDER BY grupo, n DESC').all(),
      generos: [...generos].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n).slice(0, 60),
    });
  });

  api.get('/books/:id', (req, res) => {
    const b = q('SELECT * FROM books WHERE id = ?').get(intId(req.params.id));
    if (!b) throw new HttpError(404, 'Livro não encontrado.');
    delete b.busca;
    delete b.chave;
    res.json({ ...b, picks: q('SELECT user_id FROM book_picks WHERE book_id = ? ORDER BY created_at').all(b.id).map((r) => r.user_id) });
  });

  // Liga ou desliga a seleção da própria pessoa para um livro.
  api.post('/books/:id/pick', (req, res) => {
    const b = q('SELECT id, titulo, autores FROM books WHERE id = ?').get(intId(req.params.id));
    if (!b) throw new HttpError(404, 'Livro não encontrado.');
    const removed = q('DELETE FROM book_picks WHERE book_id = ? AND user_id = ?').run(b.id, req.user.id).changes;
    if (!removed) {
      q('INSERT INTO book_picks (book_id, user_id) VALUES (?, ?)').run(b.id, req.user.id);
      log(req, 'selecionou o livro', 'books', b.id, b.titulo, b.autores);
    }
    res.json({ on: !removed });
  });

  // ---------- backup (admin) ----------

  // Um .tar.gz com uma cópia consistente do banco e todos os arquivos enviados.
  // Para restaurar: extrair o conteúdo dentro de DATA_DIR com o app parado.
  api.get('/backup', adminOnly, async (req, res) => {
    const snapshot = path.join(filesDir, `.backup-${crypto.randomBytes(8).toString('hex')}.db`);
    db.exec(`VACUUM INTO '${snapshot.replace(/'/g, "''")}'`);
    try {
      // Sessões abertas não vão para o backup: quem tiver o arquivo não entra como ninguém.
      const copy = new DatabaseSync(snapshot);
      copy.exec('DELETE FROM sessions; VACUUM;');
      copy.close();
      const entries = [['obsoleta.db', snapshot]];
      for (const [prefix, dir] of [['uploads', uploadDir], ['files', filesDir]]) {
        for (const name of fs.readdirSync(dir)) {
          if (/^[a-f0-9]{32}$/.test(name)) entries.push([`${prefix}/${name}`, path.join(dir, name)]);
        }
      }
      async function* tar() {
        for (const [name, file] of entries) {
          let stat;
          try {
            stat = fs.statSync(file);
          } catch {
            continue; // excluído enquanto o backup rodava
          }
          yield tarHeader(name, stat.size, stat.mtimeMs);
          let sent = 0;
          for await (const chunk of fs.createReadStream(file, { end: Math.max(stat.size - 1, 0) })) {
            if (stat.size === 0) break;
            sent += chunk.length;
            yield chunk;
          }
          if (sent % 512) yield Buffer.alloc(512 - (sent % 512));
        }
        yield Buffer.alloc(1024);
      }
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
      res.set({ 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="obsoleta-backup-${stamp}.tar.gz"` });
      await pipeline(Readable.from(tar()), zlib.createGzip(), res);
    } finally {
      fs.rm(snapshot, { force: true }, () => {});
    }
  });

  // ---------- busca ----------

  // A tela busca sozinha em tarefas, referências e arquivos (que já estão carregados);
  // aqui ficam só os comentários. Ignora acentos e maiúsculas; todos os termos precisam aparecer.
  const fold = (v) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  api.get('/search', (req, res) => {
    const terms = fold(typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '').split(/\s+/).filter(Boolean);
    if (!terms.length) return res.json([]);
    const out = [];
    for (const c of q('SELECT id, kind, target_id, page, user_id, body, created_at FROM comments ORDER BY id DESC').iterate()) {
      const hay = fold(c.body);
      if (!terms.every((t) => hay.includes(t))) continue;
      const at = Math.max(0, hay.indexOf(terms[0]) - 40);
      out.push({ ...c, body: (at ? '…' : '') + c.body.slice(at, at + 160) + (c.body.length > at + 160 ? '…' : '') });
      if (out.length >= 20) break;
    }
    res.json(out);
  });

  // ---------- comentários ----------

  const TARGETS = { task: 'tasks', ref: 'refs', file: 'files' };
  const titleOf = (kind, id) => q(`SELECT ${kind === 'file' ? 'name' : 'title'} AS t FROM ${TARGETS[kind]} WHERE id = ?`).get(id).t;
  function target(kind, id) {
    if (!Object.hasOwn(TARGETS, kind)) bad('Tipo de item inválido.');
    const targetId = intId(id, 'Item');
    if (!q(`SELECT id FROM ${TARGETS[kind]} WHERE id = ?`).get(targetId)) throw new HttpError(404, 'Item não encontrado.');
    return targetId;
  }

  // "@Nome Completo" de uma pessoa ativa vira menção. Nomes mais longos têm prioridade.
  // "@todos" menciona todas as pessoas ativas (quem escreveu fica de fora na hora de gravar).
  function mentionedUsers(body) {
    const users = q('SELECT id, name FROM users WHERE active = 1').all().sort((a, b) => b.name.length - a.name.length);
    const lower = body.toLowerCase();
    const found = new Set();
    const WORD = /[\p{L}\p{N}_]/u;
    for (let i = lower.indexOf('@'); i >= 0; i = lower.indexOf('@', i + 1)) {
      // O "@" precisa começar uma palavra (senão e-mails contariam como menção).
      if (i > 0 && WORD.test(body[i - 1])) continue;
      const u = users.find((c) => lower.startsWith(c.name.toLowerCase(), i + 1) && !WORD.test(body[i + 1 + c.name.length] || ''));
      if (u) {
        found.add(u.id);
        i += u.name.length;
      } else if (lower.startsWith('todos', i + 1) && !WORD.test(body[i + 6] || '')) {
        for (const x of users) found.add(x.id);
        i += 5;
      }
    }
    return found;
  }

  api.get('/comments', (req, res) => {
    const id = target(req.query.kind, req.query.id);
    const reactions = new Map();
    for (const r of q(
      `SELECT r.comment_id, r.emoji, r.user_id FROM comment_reactions r JOIN comments c ON c.id = r.comment_id
       WHERE c.kind = ? AND c.target_id = ? ORDER BY r.rowid`
    ).all(req.query.kind, id)) {
      if (!reactions.has(r.comment_id)) reactions.set(r.comment_id, {});
      (reactions.get(r.comment_id)[r.emoji] ||= []).push(r.user_id);
    }
    const files = new Map();
    for (const f of q(
      `SELECT f.id, f.comment_id, f.name, f.size FROM comment_files f JOIN comments c ON c.id = f.comment_id
       WHERE c.kind = ? AND c.target_id = ? ORDER BY f.id`
    ).all(req.query.kind, id)) {
      if (!files.has(f.comment_id)) files.set(f.comment_id, []);
      files.get(f.comment_id).push({ id: f.id, name: f.name, size: f.size });
    }
    res.json(
      q('SELECT id, user_id, page, body, created_at FROM comments WHERE kind = ? AND target_id = ? ORDER BY id')
        .all(req.query.kind, id)
        .map((c) => ({ ...c, reactions: reactions.get(c.id) || {}, files: files.get(c.id) || [] }))
    );
  });

  api.post('/comments', (req, res) => {
    const b = req.body;
    const id = target(b.kind, b.id);
    // Comentário só com anexo pode vir sem texto; os arquivos sobem em seguida, um a um.
    const body = text(b.body, 'Comentário', 5000, !b.with_files);
    // Página de um PDF: só em arquivos; sem ela, o comentário vale para o documento inteiro.
    let page = null;
    if (b.page != null) {
      if (b.kind !== 'file') bad('Só comentários em arquivos têm página.');
      page = b.page;
      if (!Number.isSafeInteger(page) || page < 1 || page > 100000) bad('Página inválida.');
    }
    const commentId = tx(() => {
      const newId = Number(
        q('INSERT INTO comments (kind, target_id, user_id, body, page) VALUES (?, ?, ?, ?, ?)').run(b.kind, id, req.user.id, body, page).lastInsertRowid
      );
      const excerpt = body.length > 140 ? `${body.slice(0, 140)}…` : body || '(anexo)';
      log(req, 'comentou em', TARGETS[b.kind], id, titleOf(b.kind, id), page ? `Página ${page}: ${excerpt}` : excerpt);
      for (const uid of mentionedUsers(body)) {
        if (uid !== req.user.id) q('INSERT INTO comment_mentions (comment_id, user_id) VALUES (?, ?)').run(newId, uid);
      }
      return newId;
    });
    res.status(201).json({ id: commentId });
  });

  api.post('/comments/seen', (req, res) => {
    const id = target(req.body.kind, req.body.id);
    q(
      `UPDATE comment_mentions SET seen = 1 WHERE user_id = ? AND comment_id IN
         (SELECT id FROM comments WHERE kind = ? AND target_id = ?)`
    ).run(req.user.id, req.body.kind, id);
    res.json({ ok: true });
  });

  // Liga ou desliga a reação da própria pessoa a um comentário.
  api.post('/comments/:id/reactions', (req, res) => {
    const id = intId(req.params.id);
    if (!q('SELECT id FROM comments WHERE id = ?').get(id)) throw new HttpError(404, 'Comentário não encontrado.');
    const emoji = req.body.emoji;
    if (!REACTIONS.includes(emoji)) bad('Reação inválida.');
    const removed = q('DELETE FROM comment_reactions WHERE comment_id = ? AND user_id = ? AND emoji = ?').run(id, req.user.id, emoji).changes;
    if (!removed) q('INSERT INTO comment_reactions (comment_id, user_id, emoji) VALUES (?, ?, ?)').run(id, req.user.id, emoji);
    res.json({ on: !removed });
  });

  api.delete('/comments/:id', (req, res) => {
    const id = intId(req.params.id);
    const c = q('SELECT user_id FROM comments WHERE id = ?').get(id);
    if (c) {
      if (c.user_id !== req.user.id && !req.user.is_admin) throw new HttpError(403, 'Só quem escreveu ou um admin pode excluir.');
      const files = q('SELECT filename FROM comment_files WHERE comment_id = ?').all(id);
      q('DELETE FROM comments WHERE id = ?').run(id);
      files.forEach((f) => fs.rm(path.join(filesDir, f.filename), { force: true }, () => {}));
    }
    res.json({ ok: true });
  });

  // Anexos de um comentário: só quem escreveu o comentário anexa ou remove.
  api.post('/comments/:id/files', async (req, res) => {
    const id = intId(req.params.id);
    const c = q('SELECT user_id FROM comments WHERE id = ?').get(id);
    if (!c) throw new HttpError(404, 'Comentário não encontrado.');
    if (c.user_id !== req.user.id) throw new HttpError(403, 'Só quem escreveu o comentário pode anexar arquivos a ele.');
    if (q('SELECT COUNT(*) AS n FROM comment_files WHERE comment_id = ?').get(id).n >= 10) bad('Limite de 10 anexos por comentário.');
    const { name, stored, size } = await receiveUpload(req);
    const r = q('INSERT INTO comment_files (comment_id, name, filename, size) VALUES (?, ?, ?, ?)').run(id, name, stored, size);
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  });

  api.get('/comment-files/:id', (req, res) => {
    sendStored(req, res, q('SELECT name, filename FROM comment_files WHERE id = ?').get(intId(req.params.id)));
  });

  api.delete('/comment-files/:id', (req, res) => {
    const id = intId(req.params.id);
    const f = q('SELECT f.filename, c.user_id FROM comment_files f JOIN comments c ON c.id = f.comment_id WHERE f.id = ?').get(id);
    if (f) {
      if (f.user_id !== req.user.id && !req.user.is_admin) throw new HttpError(403, 'Só quem escreveu ou um admin pode remover o anexo.');
      q('DELETE FROM comment_files WHERE id = ?').run(id);
      fs.rm(path.join(filesDir, f.filename), { force: true }, () => {});
    }
    res.json({ ok: true });
  });

  // ---------- pessoas (admin) ----------

  api.get('/users', adminOnly, (req, res) => {
    res.json(
      q(
        `SELECT id, name, email, is_admin, active, vota, (SELECT COUNT(*) FROM passkeys p WHERE p.user_id = users.id) AS passkeys
         FROM users ORDER BY name COLLATE NOCASE`
      ).all()
    );
  });

  api.post('/users', adminOnly, (req, res) => {
    const b = req.body;
    const mail = email(b.email);
    if (q('SELECT id FROM users WHERE email = ?').get(mail)) {
      throw new HttpError(409, 'Já existe uma pessoa com esse e-mail.');
    }
    const r = q('INSERT INTO users (name, email, pass_hash, is_admin, vota) VALUES (?, ?, ?, ?, ?)').run(
      text(b.name, 'Nome', 80, true),
      mail,
      hashPassword(password(b.password)),
      b.is_admin ? 1 : 0,
      b.vota === false ? 0 : 1
    );
    // Quem chega agora não recebe o histórico inteiro como "não lido".
    log(req, 'adicionou a pessoa', 'users', Number(r.lastInsertRowid), text(b.name, 'Nome', 80, true));
    q('UPDATE users SET activity_seen = (SELECT COALESCE(MAX(id), 0) FROM activity) WHERE id = ?').run(Number(r.lastInsertRowid));
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  });

  api.patch('/users/:id', adminOnly, (req, res) => {
    const id = intId(req.params.id);
    const b = req.body;
    tx(() => {
      const u = q('SELECT * FROM users WHERE id = ?').get(id);
      if (!u) throw new HttpError(404, 'Pessoa não encontrada.');
      const isAdmin = 'is_admin' in b ? (b.is_admin ? 1 : 0) : u.is_admin;
      const active = 'active' in b ? (b.active ? 1 : 0) : u.active;
      if (id === req.user.id && (!isAdmin || !active)) {
        bad('Você não pode remover o próprio acesso de administrador.');
      }
      const mail = 'email' in b ? email(b.email) : u.email;
      if (q('SELECT id FROM users WHERE email = ? AND id <> ?').get(mail, id)) {
        throw new HttpError(409, 'Já existe uma pessoa com esse e-mail.');
      }
      const newPw = b.password ? hashPassword(password(b.password)) : null;
      q('UPDATE users SET name = ?, email = ?, is_admin = ?, active = ?, vota = ?, pass_hash = ? WHERE id = ?').run(
        'name' in b ? text(b.name, 'Nome', 80, true) : u.name,
        mail,
        isAdmin,
        active,
        'vota' in b ? (b.vota ? 1 : 0) : u.vota,
        newPw || u.pass_hash,
        id
      );
      if ((newPw && id !== req.user.id) || !active) q('DELETE FROM sessions WHERE user_id = ?').run(id);
      if (b.clear_passkeys) q('DELETE FROM passkeys WHERE user_id = ?').run(id);
    });
    res.json({ ok: true });
  });

  // ---------- votação dos sócios ----------
  // Consultiva: registra a posição de cada sócio. Voto nominal; o resultado de uma questão (contagem,
  // quem votou em quê, comentários, histórico) só sai do servidor para quem já votou nela, ou para
  // todos depois do encerramento. Antes disso, quem não votou vê só quantos votaram.

  const electorate = () => q('SELECT id, name FROM users WHERE active = 1 AND vota = 1 ORDER BY name COLLATE NOCASE').all();
  const isOpen = (round) => now() <= round.closesAt;
  const parseChoices = (json) => {
    try {
      const v = JSON.parse(json);
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  };

  api.get('/votacao', (req, res) => {
    const voters = electorate();
    const voterIds = new Set(voters.map((u) => u.id));
    const out = rounds.map((round) => {
      const votes = q('SELECT question_id, user_id, choices, comment, updated_at FROM poll_votes WHERE round_id = ? ORDER BY updated_at').all(round.id);
      const history = q('SELECT question_id, user_id, choices, comment, created_at FROM poll_vote_history WHERE round_id = ? ORDER BY id').all(round.id);
      const open = isOpen(round);
      return {
        id: round.id,
        titulo: round.titulo,
        descricao: round.descricao,
        encerramento: round.encerramento,
        encerrada: !open,
        questoes: round.questoes.map((qq) => {
          const mine = votes.find((v) => v.question_id === qq.id && v.user_id === req.user.id);
          const counted = votes.filter((v) => v.question_id === qq.id && voterIds.has(v.user_id));
          const visible = !open || !!mine;
          const base = {
            id: qq.id,
            numero: qq.numero,
            bloco: qq.bloco,
            titulo: qq.titulo,
            contexto: qq.contexto,
            tipo: qq.tipo,
            opcoes: qq.opcoes,
            eleitores: voters.length,
            votaram: counted.length,
            meu_voto: mine ? { escolhas: parseChoices(mine.choices), comentario: mine.comment, em: mine.updated_at } : null,
            visivel: visible,
          };
          if (!visible) return base;
          const ballots = counted.map((v) => ({ user_id: v.user_id, escolhas: parseChoices(v.choices), comentario: v.comment, em: v.updated_at }));
          return {
            ...base,
            resultado: {
              ...votacao.tally(qq, ballots, voters.length),
              votos: ballots.map((b) => ({
                ...b,
                historico: history
                  .filter((h) => h.question_id === qq.id && h.user_id === b.user_id)
                  .map((h) => ({ escolhas: parseChoices(h.choices), comentario: h.comment, em: h.created_at })),
              })),
            },
          };
        }),
      };
    });
    res.json({ pode_votar: voterIds.has(req.user.id), eleitores: voters, rodadas: out });
  });

  api.put('/votacao/:round/:question', (req, res) => {
    const round = rounds.find((r) => r.id === req.params.round);
    const question = round && round.questoes.find((x) => x.id === req.params.question);
    if (!question) throw new HttpError(404, 'Questão não encontrada.');
    if (!isOpen(round)) throw new HttpError(409, 'Esta votação já foi encerrada. Os votos ficam só para consulta.');
    if (!req.user.vota) throw new HttpError(403, 'Seu cadastro não está entre os sócios que votam.');
    const b = req.body;
    if (!Array.isArray(b.escolhas) || !b.escolhas.length) bad('Escolha uma opção.');
    const choices = [...new Set(b.escolhas)];
    const valid = new Set(question.opcoes.map((o) => o.id));
    if (choices.some((c) => typeof c !== 'string' || !valid.has(c))) bad('Opção inválida.');
    if (question.tipo === 'unica' && choices.length !== 1) bad('Esta questão é de escolha única.');
    const comment = text(b.comentario, 'Comentário', 2000);
    if (choices.includes(votacao.OUTRA) && !comment) bad('Ao marcar "Outra / quero discutir", explique no comentário.');
    // Guarda na ordem das opções, para comparar e exportar sempre igual.
    const ordered = question.opcoes.map((o) => o.id).filter((id) => choices.includes(id));
    const json = JSON.stringify(ordered);
    const at = new Date(now()).toISOString().replace('T', ' ').slice(0, 19); // mesmo formato das outras datas (UTC)
    const current = q('SELECT choices, comment FROM poll_votes WHERE round_id = ? AND question_id = ? AND user_id = ?').get(round.id, question.id, req.user.id);
    if (current && current.choices === json && current.comment === comment) return res.json({ ok: true, alterado: false });
    tx(() => {
      q(
        `INSERT INTO poll_votes (round_id, question_id, user_id, choices, comment, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (round_id, question_id, user_id) DO UPDATE SET choices = excluded.choices, comment = excluded.comment, updated_at = excluded.updated_at`
      ).run(round.id, question.id, req.user.id, json, comment, at);
      q('INSERT INTO poll_vote_history (round_id, question_id, user_id, choices, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(round.id, question.id, req.user.id, json, comment, at);
      // Nas novidades aparece que a pessoa votou, nunca em quê.
      log(req, current ? 'mudou o voto na votação' : 'votou na votação', 'votacao', null, round.titulo, `Questão ${question.numero}: ${question.titulo}`);
    });
    res.json({ ok: true, alterado: true });
  });

  // ---------- erros ----------

  api.use((req, res) => res.status(404).json({ error: 'Não encontrado.' }));

  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error(err);
    const message =
      err.type === 'entity.too.large' ? 'Arquivo grande demais (máximo de 10 MB).' : status >= 500 ? 'Erro interno.' : err.message;
    res.status(status).json({ error: message });
  });

  app.locals.db = db;
  app.locals.tick = tick;
  return app;
}

module.exports = { createApp };

if (require.main === module) {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const app = createApp({
    dbPath: path.join(dataDir, 'obsoleta.db'),
    uploadDir: path.join(dataDir, 'uploads'),
    filesDir: path.join(dataDir, 'files'),
    production: process.env.NODE_ENV === 'production',
    appOrigin: process.env.APP_ORIGIN || undefined,
    timeZone: process.env.TZ_LOCAL || 'America/Sao_Paulo',
    // Lembretes por e-mail saem pela API do Resend (o Railway bloqueia SMTP no plano Hobby).
    mailer:
      process.env.RESEND_API_KEY && process.env.MAIL_FROM
        ? async ({ to, subject, text: body }) => {
            const res = await fetch('https://api.resend.com/emails', {
              method: 'POST',
              headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ from: process.env.MAIL_FROM, to, subject, text: body }),
            });
            if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
          }
        : null,
    admin: {
      name: process.env.ADMIN_NAME,
      email: process.env.ADMIN_EMAIL,
      password: process.env.ADMIN_PASSWORD,
    },
  });
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => console.log(`Obsoleta no ar em http://localhost:${port}`));
  // Tarefas recorrentes e lembretes: confere ao subir e depois a cada 15 minutos.
  const run = () => app.locals.tick().catch((e) => console.error('Falha no agendador:', e));
  run();
  setInterval(run, 15 * 60 * 1000);
}
