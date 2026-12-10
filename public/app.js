'use strict';

const STATUS = { todo: 'A fazer', doing: 'Em andamento', done: 'Concluída' };
const REACTIONS = ['👍', '❤️', '😂', '😮', '🤔', '👎'];
const COLORS = ['vinho', 'ambar', 'oliva', 'petroleo', 'azul', 'ameixa', 'grafite'];

const root = document.getElementById('app');
let me = null;
let state = null;
let stateJson = '';
let people = null; // lista completa, só para admin
let view = { '#referencias': 'refs', '#arquivos': 'files', '#conta': 'ledger', '#pagamentos': 'ledger', '#cardapio': 'market', '#catalogo': 'books', '#3d': 'model', '#votacao': 'polls' }[location.hash] || 'tasks';
let market = null; // dados da aba Cardápio, carregados só quando ela é aberta
let polls = null; // dados da aba Votação, idem
const marketUi = { tipo: 'todas', onlyA: true, selected: null, highlight: null, focus: null };
let showSettled = false;
const filter = { who: 'all', hideDone: false };
let dragId = null;
let focusCat = null;
const openEmbeds = new Set(); // referências com a publicação do Instagram aberta
const IMAGE_TYPES = 'image/jpeg,image/png,image/webp,image/gif';

// ---------- utilidades ----------

function el(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'class') n.className = v;
    else if (k === 'style') for (const [prop, value] of Object.entries(v)) n.style.setProperty(prop, value);
    else if (k in n && k !== 'list' && k !== 'form') n[k] = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...kids.flat().filter((k) => k != null && k !== false));
  return n;
}

// Ícone de traço fino (SVG), desenhado a partir de um ou mais caminhos numa grade 24×24.
function lineIcon(...paths) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: 20, height: 20, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) {
    svg.setAttribute(k, v);
  }
  for (const d of paths) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

async function api(method, url, body) {
  const res = await fetch(`/api${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'obsoleta' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.endsWith('/login') && !url.includes('/login/')) {
    me = null;
    state = null;
    render();
  }
  if (!res.ok) throw new Error(data.error || 'Algo deu errado. Tente de novo.');
  return data;
}

let toastTimer;
// Aviso no rodapé. Com `action` ({ label, run }), ganha um botão e fica mais tempo na tela.
function toast(msg, action) {
  const t = document.getElementById('toast');
  const hide = () => t.classList.remove('show', 'has-action');
  t.replaceChildren(
    msg,
    action
      ? el(
          'button',
          {
            type: 'button',
            onclick: () => {
              hide();
              action.run();
            },
          },
          action.label
        )
      : ''
  );
  t.classList.add('show');
  t.classList.toggle('has-action', !!action);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hide, action ? 8000 : 4000);
}

// Executa uma ação rápida (sem diálogo) e atualiza a tela.
async function act(fn) {
  try {
    await fn();
  } catch (e) {
    toast(e.message);
  }
  await refresh(true);
}

const userById = (id) => state.users.find((u) => u.id === id);
const initials = (name) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => p[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();

function avatar(id) {
  const u = userById(id);
  if (!u) return null;
  return el('span', { class: `avatar av-${id % 6}${u.active ? '' : ' inactive'}`, title: u.name }, initials(u.name));
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const fmtDate = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}${iso.slice(0, 4) === today().slice(0, 4) ? '' : `/${iso.slice(2, 4)}`}`;

// ---------- diálogo de formulário ----------

function formDialog({ title, fields, submit = 'Salvar', onSubmit, onDelete, deleteLabel = 'Excluir' }) {
  const getters = {};
  const picked = [];
  let addFiles = null;
  let showFiles = () => {};
  const err = el('p', { class: 'form-error', role: 'alert' });
  // Linha de andamento ("Enviando recibo.jpg (40%)"), visível dentro da janela enquanto salva.
  const status = el('p', { class: 'form-status', role: 'status', hidden: true }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span'));
  const setStatus = (text) => {
    status.lastChild.textContent = text;
  };

  const rows = fields.map((f) => {
    const id = `f-${f.name}`;
    let input;
    if (f.type === 'textarea') {
      input = el('textarea', { id, rows: 4, value: f.value || '' });
      getters[f.name] = () => input.value;
    } else if (f.type === 'select') {
      input = el(
        'select',
        { id },
        f.options.map(([v, label]) => el('option', { value: String(v), selected: v === f.value }, label))
      );
      getters[f.name] = () => (f.numeric ? Number(input.value) : input.value);
    } else if (f.type === 'checks' || f.type === 'swatch') {
      const multi = f.type === 'checks';
      const boxes = f.options.map(([v, label]) => {
        const box = el('input', {
          type: multi ? 'checkbox' : 'radio',
          name: id,
          value: String(v),
          checked: multi ? f.value.includes(v) : f.value === v,
        });
        return { v, box, node: el('label', { class: multi ? 'check' : `swatch c-${v}`, title: label }, box, multi ? label : el('span', { class: 'sr' }, label)) };
      });
      getters[f.name] = () => {
        const on = boxes.filter((b) => b.box.checked).map((b) => b.v);
        return multi ? on : on[0];
      };
      return el('fieldset', { class: 'field' }, el('legend', null, f.label), el('div', { class: multi ? 'checks' : 'swatches' }, boxes.map((b) => b.node)));
    } else if (f.type === 'picker') {
      // Escolha por busca: digita, aparecem sugestões, o escolhido vira uma etiqueta removível.
      const chosen = [...f.value];
      const label = (id) => (f.options.find(([v]) => v === id) || [])[1];
      const chips = el('div', { class: 'picked' });
      const box = el('ul', { class: 'suggest', hidden: true, role: 'listbox', id: `${id}-list` });
      let matches = [];
      let idx = 0;
      const drawChips = () => {
        chips.replaceChildren(
          ...chosen
            .filter((v) => label(v))
            .map((v) =>
              el(
                'span',
                { class: 'picked-item' },
                label(v),
                el(
                  'button',
                  {
                    type: 'button',
                    'aria-label': `Remover ${label(v)}`,
                    title: 'Remover',
                    onclick: () => {
                      chosen.splice(chosen.indexOf(v), 1);
                      dlg.dataset.dirty = '1';
                      drawChips();
                    },
                  },
                  '✕'
                )
              )
            )
        );
      };
      const pick = (v) => {
        chosen.push(v);
        input.value = '';
        box.hidden = true;
        drawChips();
        input.focus();
      };
      const drawBox = () => {
        box.replaceChildren(
          ...matches.map(([v, text], i) =>
            el(
              'li',
              {
                class: i === idx ? 'on' : '',
                role: 'option',
                'aria-selected': String(i === idx),
                onmousedown: (e) => {
                  e.preventDefault();
                  pick(v);
                },
              },
              text
            )
          )
        );
        const on = box.querySelector('.on');
        if (on) on.scrollIntoView({ block: 'nearest' });
      };
      const update = () => {
        const terms = fold(input.value).split(/\s+/).filter(Boolean);
        matches = terms.length ? f.options.filter(([v, text]) => !chosen.includes(v) && terms.every((t) => fold(text).includes(t))).slice(0, 8) : [];
        idx = 0;
        box.hidden = matches.length === 0;
        drawBox();
      };
      input = el('input', { id, type: 'text', placeholder: f.placeholder, autocomplete: 'off', role: 'combobox', 'aria-controls': `${id}-list`, 'aria-autocomplete': 'list' });
      input.addEventListener('input', update);
      input.addEventListener('blur', () => {
        box.hidden = true;
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault(); // Enter aqui escolhe a sugestão; não salva o formulário
          if (!box.hidden) pick(matches[idx][0]);
        } else if (!box.hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
          e.preventDefault();
          idx = (idx + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length;
          drawBox();
        } else if (!box.hidden && e.key === 'Escape') {
          e.preventDefault();
          box.hidden = true;
        }
      });
      drawChips();
      getters[f.name] = () => chosen.filter((v) => label(v));
      return el('div', { class: 'field' }, el('label', { for: id }, f.label), chips, el('div', { class: 'composer-box' }, input, box), f.hint && el('p', { class: 'hint' }, f.hint));
    } else if (f.type === 'files') {
      const info = el('p', { class: 'hint' }, f.hint);
      const show = () => {
        info.textContent = picked.length ? `${picked.length} ${f.any ? 'arquivo(s)' : 'imagem(ns)'} para enviar ao salvar.` : f.hint;
      };
      addFiles = (list) => {
        picked.push(...(f.any ? [...list] : imagesOnly(list)));
        show();
      };
      showFiles = show;
      input = el('input', { id, type: 'file', accept: f.any ? null : IMAGE_TYPES, multiple: true, onchange: () => { addFiles(input.files); input.value = ''; } });
      getters[f.name] = () => picked;
      return el('div', { class: 'field' }, el('label', { for: id }, f.label), input, info);
    } else if (f.type === 'checkbox') {
      input = el('input', { id, type: 'checkbox', checked: !!f.value });
      getters[f.name] = () => input.checked;
      return el('div', { class: 'field' }, el('label', { class: 'check' }, input, f.label));
    } else {
      input = el('input', {
        id,
        type: f.type || 'text',
        value: f.value || '',
        required: !!f.required,
        autocomplete: f.autocomplete || 'off',
        minLength: f.minLength,
        placeholder: f.placeholder,
        inputMode: f.inputMode,
      });
      getters[f.name] = () => input.value;
    }
    return el('div', { class: 'field' }, el('label', { for: id }, f.label), input, f.hint && el('p', { class: 'hint' }, f.hint));
  });

  const saveBtn = el('button', { class: 'btn primary', type: 'submit' }, submit);
  const dlg = el(
    'dialog',
    { class: 'modal' },
    el(
      'form',
      {
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          saveBtn.disabled = true;
          saveBtn.textContent = 'Salvando…';
          setStatus('Salvando…');
          status.hidden = false;
          try {
            const values = {};
            for (const k of Object.keys(getters)) values[k] = getters[k]();
            await onSubmit(values, setStatus);
            dlg.close();
          } catch (ex) {
            err.textContent = ex.message;
            saveBtn.disabled = false;
            saveBtn.textContent = submit;
            status.hidden = true;
            showFiles(); // arquivos que não subiram continuam na fila para a próxima tentativa
          }
        },
      },
      el('h2', null, title),
      rows,
      status,
      err,
      el(
        'div',
        { class: 'modal-actions' },
        onDelete &&
          el(
            'button',
            {
              class: 'btn danger',
              type: 'button',
              onclick: async () => {
                if (!confirm(`${deleteLabel}? Não dá para desfazer.`)) return;
                try {
                  await onDelete();
                  dlg.close();
                } catch (ex) {
                  err.textContent = ex.message;
                }
              },
            },
            deleteLabel
          ),
        el('span', { class: 'spacer' }),
        el('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancelar'),
        saveBtn
      )
    )
  );
  dlg.addEventListener('close', () => {
    dlg.remove();
    refresh(true);
  });
  if (addFiles) {
    dlg.addEventListener('dragover', (e) => hasFiles(e) && e.preventDefault());
    dlg.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      addFiles(e.dataTransfer.files);
    });
  }
  document.body.append(dlg);
  dlg.showModal();
}

// ---------- imagens ----------

const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
const imagesOnly = (list) => [...list].filter((f) => IMAGE_TYPES.split(',').includes(f.type));

// Reduz fotos grandes (celular) antes de enviar: no máximo 2000 px no maior lado.
async function shrink(file) {
  if (file.type === 'image/gif') return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 1.5e6) return file;
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
    return blob || file;
  } catch {
    return file;
  }
}

// Envia as imagens da fila, tirando cada uma só depois que subiu: se uma falhar, as que
// faltam continuam na fila e uma nova tentativa retoma de onde parou.
async function uploadImages(refId, files, say = toast) {
  let n = 0;
  const total = files.length;
  while (files.length) {
    const f = files[0];
    n += 1;
    say(`Enviando imagem ${n} de ${total}…`);
    const blob = await shrink(f);
    const res = await fetch(`/api/refs/${refId}/images`, {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'application/octet-stream', 'X-Requested-With': 'obsoleta' },
      body: blob,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Não foi possível enviar a imagem.');
    }
    files.shift();
  }
  if (n) toast(n === 1 ? 'Imagem enviada.' : `${n} imagens enviadas.`);
}

function sendImages(refId, list) {
  const files = imagesOnly(list);
  if (!files.length) return toast('Só é possível anexar imagens JPEG, PNG, WebP ou GIF.');
  return act(() => uploadImages(refId, files));
}

// Visualizador das imagens de uma referência: setas na tela, setas do teclado e deslizar no celular.
function lightbox(ids, index) {
  let i = index;
  const img = el('img', { alt: 'Imagem anexada' });
  const counter = el('span', { class: 'hint', 'aria-live': 'polite' });
  const openLink = el('a', { class: 'btn', target: '_blank', rel: 'noopener' }, 'Abrir em nova aba');
  const many = ids.length > 1;
  const reactBar = el('div', { class: 'reactions', role: 'group', 'aria-label': 'Reações' });
  const drawReactions = () => {
    const mine = state.reactions[ids[i]] || {};
    // Redesenhar troca os botões; devolve o foco ao mesmo emoji para não perder o teclado.
    const focused = [...reactBar.children].indexOf(document.activeElement);
    reactBar.replaceChildren(
      ...REACTIONS.map((emoji) => {
        const who = mine[emoji] || [];
        const on = who.includes(me.id);
        return el(
          'button',
          {
            class: `react${on ? ' on' : ''}`,
            type: 'button',
            'aria-pressed': String(on),
            title: who.length ? who.map((id) => (userById(id) || {}).name).filter(Boolean).join(', ') : 'Reagir',
            onclick: async () => {
              const imageId = ids[i];
              try {
                await api('POST', `/images/${imageId}/reactions`, { emoji });
              } catch (e) {
                toast(e.message);
              }
              await refresh(true);
              if (ids[i] === imageId) drawReactions();
            },
          },
          emoji,
          who.length > 0 && el('span', null, String(who.length))
        );
      })
    );
    if (focused >= 0) reactBar.children[focused].focus();
  };
  const show = (n) => {
    i = (n + ids.length) % ids.length;
    drawReactions();
    img.src = `/api/images/${ids[i]}`;
    openLink.href = img.src;
    counter.textContent = many ? `${i + 1} de ${ids.length}` : '';
    if (many) new Image().src = `/api/images/${ids[(i + 1) % ids.length]}`; // adianta a próxima
  };
  const nav = (dir, label, glyph) =>
    many && el('button', { class: `nav ${dir < 0 ? 'prev' : 'next'}`, type: 'button', 'aria-label': label, title: label, onclick: () => show(i + dir) }, glyph);

  let touchX = null;
  const stage = el(
    'div',
    {
      class: 'stage',
      ontouchstart: (e) => {
        touchX = e.touches.length === 1 ? e.touches[0].clientX : null;
      },
      ontouchend: (e) => {
        if (touchX == null || !many) return;
        const dx = e.changedTouches[0].clientX - touchX;
        touchX = null;
        if (Math.abs(dx) > 40) show(i + (dx < 0 ? 1 : -1));
      },
    },
    nav(-1, 'Imagem anterior', '‹'),
    img,
    nav(1, 'Próxima imagem', '›')
  );

  const dlg = el(
    'dialog',
    { class: 'modal lightbox' },
    stage,
    reactBar,
    el(
      'div',
      { class: 'modal-actions' },
      el(
        'button',
        {
          class: 'btn danger',
          type: 'button',
          onclick: async () => {
            if (!confirm('Excluir imagem? Não dá para desfazer.')) return;
            try {
              await api('DELETE', `/images/${ids[i]}`);
            } catch (e) {
              toast(e.message);
            }
            dlg.close();
          },
        },
        'Excluir imagem'
      ),
      counter,
      el('span', { class: 'spacer' }),
      openLink,
      el('button', { class: 'btn primary', type: 'button', onclick: () => dlg.close() }, 'Fechar')
    )
  );
  // No documento, e não na janela: as setas funcionam onde quer que o foco esteja.
  const onKey = (e) => {
    if (!many || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    e.preventDefault();
    show(i + (e.key === 'ArrowRight' ? 1 : -1));
  };
  document.addEventListener('keydown', onKey);
  dlg.addEventListener('close', () => {
    document.removeEventListener('keydown', onKey);
    dlg.remove();
    refresh(true);
  });
  show(i);
  document.body.append(dlg);
  dlg.showModal();
}

// ---------- texto com menções e links ----------

const WORD = /[\p{L}\p{N}_]/u;

function mentionRanges(text) {
  const users = [...state.users].sort((a, b) => b.name.length - a.name.length);
  const lower = text.toLowerCase();
  const out = [];
  for (let i = lower.indexOf('@'); i >= 0; i = lower.indexOf('@', i + 1)) {
    if (i > 0 && WORD.test(text[i - 1])) continue;
    const u = users.find((c) => lower.startsWith(c.name.toLowerCase(), i + 1) && !WORD.test(text[i + 1 + c.name.length] || ''));
    if (u) {
      out.push({ start: i, end: i + 1 + u.name.length, user: u });
      i += u.name.length;
    } else if (lower.startsWith('todos', i + 1) && !WORD.test(text[i + 6] || '')) {
      out.push({ start: i, end: i + 6, all: true });
      i += 5;
    }
  }
  return out;
}

function linkify(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    const url = m[0].replace(/[.,;:!?)]+$/, '');
    out.push(text.slice(last, m.index), el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, url));
    last = m.index + url.length;
  }
  out.push(text.slice(last));
  return out;
}

function richText(text) {
  const out = [];
  let last = 0;
  for (const r of mentionRanges(text)) {
    out.push(...linkify(text.slice(last, r.start)));
    out.push(r.all ? el('span', { class: 'mention me', title: 'Todos os sócios' }, '@todos') : el('span', { class: `mention${r.user.id === me.id ? ' me' : ''}` }, `@${r.user.name}`));
    last = r.end;
  }
  out.push(...linkify(text.slice(last)));
  return out;
}

const fmtWhen = (sql) =>
  new Date(`${sql.replace(' ', 'T')}Z`).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

// Sugestões de pessoas ao digitar "@" numa caixa de texto.
function mentionSuggest(textarea) {
  const box = el('ul', { class: 'suggest', hidden: true, role: 'listbox' });
  let items = [];
  let idx = 0;
  let start = -1;
  const pick = (u) => {
    const v = textarea.value;
    const head = `${v.slice(0, start)}@${u.all ? 'todos' : u.name} `;
    textarea.value = head + v.slice(textarea.selectionStart);
    textarea.setSelectionRange(head.length, head.length);
    box.hidden = true;
    textarea.focus();
  };
  const draw = () => {
    box.replaceChildren(
      ...items.map((u, i) =>
        el(
          'li',
          {
            class: i === idx ? 'on' : '',
            role: 'option',
            'aria-selected': String(i === idx),
            onmousedown: (e) => {
              e.preventDefault();
              pick(u);
            },
          },
          u.all ? el('span', { class: 'avatar av-all', 'aria-hidden': 'true' }, '@') : avatar(u.id),
          u.all ? el('span', null, 'todos', el('span', { class: 'hint' }, ' · avisa todos os sócios')) : u.name
        )
      )
    );
  };
  const update = () => {
    const before = textarea.value.slice(0, textarea.selectionStart);
    const m = /(^|[^\p{L}\p{N}_])@([\p{L}\p{N}_]*)$/u.exec(before);
    if (!m) {
      box.hidden = true;
      return;
    }
    start = before.length - m[2].length - 1;
    const query = m[2].toLowerCase();
    items = state.users.filter((u) => u.active && u.id !== me.id && u.name.toLowerCase().split(/\s+/).some((part) => part.startsWith(query)));
    if ('todos'.startsWith(query)) items.unshift({ all: true, name: 'todos' });
    idx = 0;
    box.hidden = items.length === 0;
    draw();
  };
  textarea.addEventListener('input', update);
  textarea.addEventListener('blur', () => {
    box.hidden = true;
  });
  textarea.addEventListener('keydown', (e) => {
    if (box.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      idx = (idx + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
      draw();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      pick(items[idx]);
    } else if (e.key === 'Escape') {
      box.hidden = true;
    } else {
      return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
  });
  return box;
}

// ---------- janela do item (leitura + comentários) ----------

// Conversa de um item (tarefa, referência): lista de comentários e caixa para escrever, com menções,
// reações e anexos. Devolve os dois blocos para quem for exibi-los (um modal, o painel de um pagamento).
// Num PDF, os comentários têm página: page() diz em que página um comentário novo entra (null: o
// documento todo), filter() escolhe os que aparecem, onPage(n) leva o leitor à página de um comentário
// e onData(lista) recebe todos a cada carga (para contar por página).
function commentThread({ kind, id, onQueue = () => {}, page = () => null, filter = () => true, onPage = null, onData = () => {}, onSent = () => {}, empty = 'Nenhum comentário ainda.' }) {
  const list = el('ol', { class: 'thread' });
  let shown = '';
  let all = [];
  let paletteFor = null; // comentário com a paleta de emojis aberta
  const load = async (keepScroll = false) => {
    try {
      all = await api('GET', `/comments?kind=${kind}&id=${id}`);
    } catch {
      return;
    }
    onData(all);
    draw(keepScroll);
  };
  const draw = (keepScroll = false) => {
    const comments = all.filter(filter);
    const json = JSON.stringify([comments, paletteFor, typeof empty === 'function' ? empty() : empty]);
    if (json === shown) return;
    shown = json;
    list.replaceChildren(
      ...(comments.length
        ? comments.map((c) => {
            const u = userById(c.user_id);
            return el(
              'li',
              { class: 'comment' },
              avatar(c.user_id),
              el(
                'div',
                null,
                el(
                  'p',
                  { class: 'comment-head' },
                  el('strong', null, u ? u.name : 'Alguém'),
                  el('span', { class: 'hint' }, fmtWhen(c.created_at)),
                  onPage && c.page && el('button', { class: 'page-chip', type: 'button', title: `Ir para a página ${c.page}`, onclick: () => onPage(c.page) }, `p. ${c.page}`),
                  onPage && !c.page && el('span', { class: 'page-chip all' }, 'documento'),
                  (c.user_id === me.id || me.is_admin) &&
                    el(
                      'button',
                      {
                        class: 'linklike',
                        type: 'button',
                        onclick: async () => {
                          if (!confirm('Excluir comentário?')) return;
                          await api('DELETE', `/comments/${c.id}`).catch((e) => toast(e.message));
                          load();
                        },
                      },
                      'excluir'
                    )
                ),
                c.body && el('p', { class: 'rich' }, richText(c.body)),
                c.files.length > 0 && commentFiles(c),
                commentReactions(c)
              )
            );
          })
        : [el('li', { class: 'hint' }, typeof empty === 'function' ? empty() : empty)])
    );
    if (keepScroll !== true) list.scrollTop = list.scrollHeight;
  };

  const react = async (commentId, emoji) => {
    paletteFor = null;
    await api('POST', `/comments/${commentId}/reactions`, { emoji }).catch((e) => toast(e.message));
    shown = '';
    load(true);
  };
  function commentReactions(c) {
    const chip = (emoji, who) => {
      const on = who.includes(me.id);
      return el(
        'button',
        {
          class: `react small${on ? ' on' : ''}`,
          type: 'button',
          'aria-pressed': String(on),
          title: who.map((id) => (userById(id) || {}).name).filter(Boolean).join(', ') || 'Reagir',
          onclick: () => react(c.id, emoji),
        },
        emoji,
        who.length > 0 && el('span', null, String(who.length))
      );
    };
    const open = paletteFor === c.id;
    return el(
      'div',
      { class: 'c-reactions' },
      open ? REACTIONS.map((emoji) => chip(emoji, c.reactions[emoji] || [])) : Object.entries(c.reactions).map(([emoji, who]) => chip(emoji, who)),
      el(
        'button',
        {
          class: 'react small add',
          type: 'button',
          'aria-label': open ? 'Fechar emojis' : 'Reagir a este comentário',
          title: open ? 'Fechar' : 'Reagir',
          'aria-expanded': String(open),
          onclick: () => {
            paletteFor = open ? null : c.id;
            shown = '';
            load(true);
          },
        },
        open ? '✕' : '☺+'
      )
    );
  }

  const err = el('p', { class: 'form-error', role: 'alert' });
  // Anexos já publicados num comentário: imagens viram miniatura, o resto vira link.
  function commentFiles(c) {
    const mine = c.user_id === me.id || me.is_admin;
    return el(
      'div',
      { class: 'c-files' },
      c.files.map((f) => {
        const href = `/api/comment-files/${f.id}`;
        const image = /\.(jpe?g|png|webp|gif)$/i.test(f.name);
        return el(
          'span',
          { class: `c-file${image ? ' image' : ''}` },
          el('a', { href, target: '_blank', rel: 'noopener', 'data-pdf': isPdfName(f.name) ? f.name : null, title: `${f.name} · ${fmtSize(f.size)}` }, image ? el('img', { src: href, alt: f.name, loading: 'lazy' }) : `📎 ${f.name}`),
          !image && el('span', { class: 'hint' }, fmtSize(f.size)),
          mine &&
            el(
              'button',
              {
                class: 'linklike',
                type: 'button',
                'aria-label': `Remover anexo ${f.name}`,
                title: 'Remover anexo',
                onclick: async () => {
                  if (!confirm(`Remover o anexo "${f.name}"?`)) return;
                  await api('DELETE', `/comment-files/${f.id}`).catch((e) => toast(e.message));
                  shown = '';
                  load(true);
                },
              },
              '✕'
            )
        );
      })
    );
  }

  // Arquivos escolhidos para o próximo comentário. Só saem da fila depois que sobem.
  const queue = [];
  let pendingComment = null; // comentário já publicado cujos anexos ainda não subiram todos
  const queueBox = el('div', { class: 'c-queue' });
  const progress = el('p', { class: 'form-status', role: 'status', hidden: true }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span'));
  const drawQueue = () => {
    onQueue(queue.length);
    queueBox.replaceChildren(
      ...queue.map((f) =>
        el(
          'span',
          { class: 'c-file' },
          `📎 ${f.name}`,
          el('span', { class: 'hint' }, fmtSize(f.size)),
          el(
            'button',
            {
              class: 'linklike',
              type: 'button',
              'aria-label': `Tirar ${f.name} da lista`,
              title: 'Tirar da lista',
              onclick: () => {
                queue.splice(queue.indexOf(f), 1);
                drawQueue();
              },
            },
            '✕'
          )
        )
      )
    );
  };
  const addToQueue = (list) => {
    for (const f of list) {
      if (f.size > MAX_FILE_BYTES) toast(`"${f.name}" passa do limite de 50 MB.`);
      else if (!f.size) toast(`"${f.name}" está vazio ou é uma pasta.`);
      else if (queue.length >= 10) toast('No máximo 10 anexos por comentário.');
      else queue.push(f);
    }
    drawQueue();
  };
  const picker = el('input', { type: 'file', multiple: true, class: 'sr', tabIndex: -1, 'aria-hidden': 'true', onchange: () => { addToQueue(picker.files); picker.value = ''; } });

  const input = el('textarea', {
    rows: 2,
    placeholder: 'Escreva um comentário. Use @ para marcar alguém.',
    'aria-label': 'Novo comentário',
    maxLength: 5000,
    // Colar uma imagem copiada (um print, por exemplo) já a coloca na lista de anexos.
    onpaste: (e) => {
      const files = [...((e.clipboardData && e.clipboardData.files) || [])];
      if (!files.length) return;
      e.preventDefault();
      addToQueue(files);
    },
  });
  const send = el('button', { class: 'btn primary', type: 'submit' }, 'Comentar');
  const suggest = mentionSuggest(input);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send.click();
  });

  const form =
    el(
      'form',
      {
        class: 'composer',
        onsubmit: async (e) => {
          e.preventDefault();
          if (!input.value.trim() && !queue.length) return;
          err.textContent = '';
          send.disabled = true;
          try {
            // Se uma tentativa anterior publicou o texto mas não os anexos, só os anexos são reenviados.
            if (!pendingComment) {
              pendingComment = (await api('POST', '/comments', { kind, id, body: input.value, with_files: queue.length > 0, page: page() ?? undefined })).id;
              input.value = '';
            }
            while (queue.length) {
              const f = queue[0];
              progress.hidden = false;
              progress.lastChild.textContent = `Enviando ${f.name}…`;
              try {
                await uploadFile(`/comments/${pendingComment}/files`, f, (frac) => {
                  progress.lastChild.textContent = `Enviando ${f.name} (${Math.round(frac * 100)}%)`;
                });
              } catch (ex) {
                throw new Error(`O comentário foi publicado, mas ${queue.length === 1 ? 'o anexo não subiu' : `${queue.length} anexos não subiram`}: ${ex.message} Clique em Comentar para tentar de novo.`);
              }
              queue.shift();
              drawQueue();
            }
            pendingComment = null;
            onSent();
          } catch (ex) {
            err.textContent = ex.message;
          }
          progress.hidden = true;
          shown = '';
          await load();
          send.disabled = false;
          input.focus();
        },
      },
      el('div', { class: 'composer-box' }, input, suggest),
      queueBox,
      progress,
      err,
      el(
        'div',
        { class: 'modal-actions' },
        picker,
        el('button', { class: 'btn quiet', type: 'button', onclick: () => picker.click() }, '📎 Anexar'),
        el('span', { class: 'hint' }, 'Ctrl+Enter envia'),
        el('span', { class: 'spacer' }),
        send
      )
    );
  const liveLoad = () => load(true);
  liveListeners.add(liveLoad);
  return {
    list,
    form,
    load,
    redraw: () => draw(true), // depois de mudar o filtro, sem buscar de novo
    focus: () => input.focus(),
    addFiles: addToQueue,
    hasDraft: () => queue.length > 0 || !!input.value.trim(),
    dispose: () => liveListeners.delete(liveLoad),
  };
}

function itemDialog({ kind, id, title, details, onEdit, actions }) {
  const thread = commentThread({
    kind,
    id,
    onQueue: (n) => {
      dlg.dataset.pending = String(n);
    },
  });
  const dlg = el(
    'dialog',
    { class: 'modal item' },
    el(
      'header',
      { class: 'item-head' },
      el('h2', null, title),
      el('div', { class: 'item-actions' }, actions && actions(() => dlg.close()), el('button', { class: 'btn', type: 'button', onclick: () => { dlg.close(); onEdit(); } }, 'Editar')),
      el('button', { class: 'icon', type: 'button', 'aria-label': 'Fechar', title: 'Fechar', onclick: () => dlg.close() }, '✕')
    ),
    typeof details === 'function' ? details(() => dlg.close()) : details,
    el('h3', null, 'Comentários'),
    thread.list,
    thread.form
  );
  // Arrastar arquivos para qualquer ponto da janela também anexa.
  dlg.addEventListener('dragover', (e) => hasFiles(e) && e.preventDefault());
  dlg.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    thread.addFiles(e.dataTransfer.files);
  });
  const timer = setInterval(() => thread.load(), 20000);
  dlg.addEventListener('close', () => {
    clearInterval(timer);
    thread.dispose();
    dlg.remove();
    refresh(true);
  });
  document.body.append(dlg);
  dlg.showModal();
  thread.load();
  api('POST', '/comments/seen', { kind, id }).catch(() => {});
}

function depList(label, tasks, close) {
  if (!tasks.length) return null;
  return el(
    'div',
    { class: 'deps' },
    el('h3', null, label),
    el(
      'ul',
      null,
      tasks.map((d) =>
        el(
          'li',
          null,
          el(
            'button',
            {
              type: 'button',
              class: d.status === 'done' ? 'done' : '',
              onclick: () => {
                close();
                taskView(d);
              },
            },
            el('span', { class: 'mark', 'aria-hidden': 'true' }, d.status === 'done' ? '✓' : '○'),
            el('span', { class: 'dep-title' }, d.title),
            el('span', { class: 'hint' }, STATUS[d.status])
          )
        )
      )
    )
  );
}

function paymentInfo(t) {
  // Tarefa comum com documentos de pagamento (dados antigos): os documentos continuam à mão aqui.
  const orphan = !isPayment(t);
  const kind = t.recurrence_id != null ? 'Pagamento recorrente' : 'Pagamento avulso';
  const paid = paidInfo(t);
  return el(
    'p',
    { class: 'pay-info' },
    el('span', { 'aria-hidden': 'true' }, t.recurrence_id != null ? '↻' : 'R$'),
    el(
      'span',
      null,
      paid
        ? paid.bare
          ? `${kind} · concluído sem registro de pagamento.`
          : `Pago: ${money(paid.amount)} ${paid.company ? 'pela conta da empresa' : `por ${paid.by}`} em ${fmtDate(paid.date)}${paid.company ? '.' : ', lançado na conta corrente.'}`
        : orphan
          ? 'Documentos de pagamento.'
          : `${kind} · ${TONES[payTone(t)].toLowerCase()}${t.amount_cents ? ` · valor previsto ${money(t.amount_cents)}` : ''}`,
      t.docs.map((f) => el('span', { class: 'attach' }, ' ', el('a', { href: `/api/payment-files/${f.id}`, target: '_blank', rel: 'noopener', 'data-pdf': isPdfName(f.name) ? f.name : null, title: `${f.kind} · ${fmtSize(f.size)}` }, `📎 ${f.name}`)))
    )
  );
}

function taskView(t) {
  const cat = state.categories.find((c) => c.id === t.category_id);
  const overdue = t.due_date && t.status !== 'done' && t.due_date < today();
  itemDialog({
    kind: 'task',
    id: t.id,
    title: t.title,
    onEdit: () => taskDialog(t),
    actions: (close) => {
      const payment = isPayment(t);
      const recorded = payment && paidInfo(t) && !paidInfo(t).bare; // desfazer é pelo painel do pagamento
      return [
        payment &&
          el(
            'button',
            {
              class: 'btn primary',
              type: 'button',
              onclick: () => {
                close();
                openPayment(t);
              },
            },
            t.status === 'done' ? 'Ver pagamento' : 'Abrir pagamento'
          ),
        !recorded &&
          el(
            'button',
            {
              class: `btn${t.status === 'done' || payment ? '' : ' done'}`,
              type: 'button',
              title: payment && t.status !== 'done' ? 'Conclui sem registrar pagamento nem lançar na conta corrente' : null,
              onclick: async () => {
                try {
                  if (!(await setStatus(t, t.status === 'done' ? 'todo' : 'done'))) return;
                } catch (e) {
                  toast(e.message);
                }
                close();
              },
            },
            t.status === 'done' ? 'Reabrir' : payment ? 'Concluir sem registrar' : '✓ Concluir'
          ),
      ];
    },
    details: (close) => el(
      'div',
      { class: 'details' },
      el(
        'p',
        { class: 'chips' },
        cat && el('span', { class: `chip c-${cat.color}` }, cat.name),
        el('span', { class: `pill s-${t.status}` }, STATUS[t.status]),
        t.due_date && el('span', { class: `due${overdue ? ' overdue' : ''}` }, `Prazo: ${fmtDate(t.due_date)}${overdue ? ' (atrasada)' : ''}`),
        t.status !== 'done' && blockers(t).length > 0 && el('span', { class: 'blocked' }, '🔒 Bloqueada')
      ),
      el(
        'p',
        { class: 'chips' },
        t.assignees.length
          ? t.assignees.map((id) => userById(id) && el('span', { class: 'person' }, avatar(id), userById(id).name))
          : el('span', { class: 'hint' }, 'Sem responsável')
      ),
      (isPayment(t) || t.docs.length > 0) && paymentInfo(t),
      t.description ? el('p', { class: 'rich' }, richText(t.description)) : el('p', { class: 'hint' }, 'Sem descrição.'),
      depList('Depende de', t.depends_on.map(taskById).filter(Boolean), close),
      depList('Libera ao ser concluída', dependents(t), close)
    ),
  });
}

function refView(r) {
  const safe = /^https?:\/\//i.test(r.url);
  const theme = state.themes.find((t) => t.id === r.theme_id);
  itemDialog({
    kind: 'ref',
    id: r.id,
    title: r.title,
    onEdit: () => refDialog(r),
    details: el(
      'div',
      { class: 'details' },
      theme && el('p', { class: 'hint' }, `Tema: ${theme.name}`),
      safe && el('p', { class: 'rich' }, el('a', { href: r.url, target: '_blank', rel: 'noopener noreferrer' }, r.url)),
      r.note && el('p', { class: 'rich' }, richText(r.note)),
      r.images.length > 0 &&
        el(
          'div',
          { class: 'thumbs big' },
          r.images.map((id, n) =>
            el('button', { class: 'thumb', type: 'button', 'aria-label': 'Ampliar imagem', onclick: () => lightbox(r.images, n) }, el('img', { src: `/api/images/${id}`, alt: '', loading: 'lazy' }), reactionBadge(id))
          )
        )
    ),
  });
}

const commentTarget = (kind, id) => (kind === 'task' ? state.tasks : kind === 'ref' ? state.refs : state.files).find((x) => x.id === id);
const targetTitle = (item) => (item ? item.title || item.name : 'item excluído');

function mentionsDialog() {
  const open = (m) => {
    const item = commentTarget(m.kind, m.target_id);
    dlg.close();
    if (!item) return toast('Esse item não existe mais.');
    if (m.kind === 'task') isPayment(item) ? openPayment(item, true) : taskView(item);
    else if (m.kind === 'file') pdfViewer({ file: item, page: m.page || 1, comments: true });
    else refView(item);
  };
  const dlg = el(
    'dialog',
    { class: 'modal item' },
    el(
      'header',
      { class: 'item-head' },
      el('h2', null, 'Menções a você'),
      el('button', { class: 'icon', type: 'button', 'aria-label': 'Fechar', title: 'Fechar', onclick: () => dlg.close() }, '✕')
    ),
    state.mentions.length === 0 && el('p', { class: 'hint' }, 'Nenhuma menção nova.'),
    el(
      'ul',
      { class: 'mention-list' },
      state.mentions.map((m) => {
        const item = commentTarget(m.kind, m.target_id);
        const u = userById(m.user_id);
        return el(
          'li',
          null,
          el(
            'button',
            { type: 'button', onclick: () => open(m) },
            el('strong', null, `${u ? u.name : 'Alguém'} em “${targetTitle(item)}”${m.page ? `, página ${m.page}` : ''}`),
            el('span', { class: 'hint' }, ` · ${fmtWhen(m.created_at)}`),
            el('span', { class: 'excerpt' }, m.body.length > 160 ? `${m.body.slice(0, 160)}…` : m.body)
          )
        );
      })
    )
  );
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

// ---------- busca (Ctrl+K) ----------

const fold = (v) => (v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function searchLocal(query) {
  const terms = fold(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const has = (...fields) => {
    const hay = fold(fields.filter(Boolean).join('\n'));
    return terms.every((t) => hay.includes(t));
  };
  const name = (list, id) => (list.find((x) => x.id === id) || {}).name || '';
  const out = [];
  for (const t of state.tasks) {
    const cat = name(state.categories, t.category_id);
    const people = t.assignees.map((id) => (userById(id) || {}).name);
    const inTitle = has(t.title);
    if (!inTitle && !has(t.title, t.description, cat, ...people)) continue;
    out.push({ type: 'Tarefa', title: t.title, sub: [cat, STATUS[t.status], people.join(', ')].filter(Boolean).join(' · '), rank: inTitle ? 0 : 1, open: () => taskView(t) });
  }
  for (const r of state.refs) {
    const theme = name(state.themes, r.theme_id);
    const inTitle = has(r.title);
    if (!inTitle && !has(r.title, r.note, r.url, r.preview_title, r.preview_desc, theme)) continue;
    out.push({ type: 'Referência', title: r.title, sub: [theme, r.note.slice(0, 80)].filter(Boolean).join(' · '), rank: inTitle ? 0 : 1, open: () => refView(r) });
  }
  for (const e of state.expenses) {
    const payer = (userById(e.paid_by) || {}).name;
    const inTitle = has(e.description);
    if (!inTitle && !has(e.description, e.note, payer, ...e.files.map((f) => f.name))) continue;
    out.push({
      type: 'Gasto',
      title: e.description,
      sub: `${money(e.amount_cents)} · ${payer} · ${fmtDate(e.date)}`,
      rank: inTitle ? 0 : 1,
      open: () => {
        view = 'ledger';
        finUi.area = 'ledger';
        if (e.settled_at) showSettled = true;
        history.replaceState(null, '', '#conta');
        render();
      },
    });
  }
  for (const f of state.files) {
    const folder = name(state.folders, f.folder_id);
    const inTitle = has(f.name);
    if (!inTitle && !has(f.name, folder)) continue;
    out.push({ type: 'Arquivo', title: f.name, sub: `${folder} · ${fmtSize(f.size)}`, rank: inTitle ? 0 : 1, open: () => window.open(`/api/files/${f.id}`, '_blank', 'noopener') });
  }
  return out.sort((a, b) => a.rank - b.rank).slice(0, 30);
}

function spotlight() {
  if (!me || !state || document.querySelector('dialog.spotlight')) return;
  let results = [];
  let idx = 0;
  let seq = 0;
  let timer;
  const list = el('ul', { class: 'spot-results', role: 'listbox', id: 'spot-results' });
  const status = el('p', { class: 'hint spot-status' }, 'Busca em tarefas, referências, arquivos, gastos e comentários.');
  const input = el('input', {
    type: 'search',
    placeholder: 'Buscar…',
    'aria-label': 'Buscar',
    'aria-controls': 'spot-results',
    autocomplete: 'off',
    spellcheck: false,
  });
  const choose = (r) => {
    dlg.close();
    r.open();
  };
  const draw = () => {
    list.replaceChildren(
      ...results.map((r, i) =>
        el(
          'li',
          { role: 'option', 'aria-selected': String(i === idx), class: i === idx ? 'on' : '', onclick: () => choose(r), onmousemove: () => { if (idx !== i) { idx = i; draw(); } } },
          el('span', { class: 'spot-type' }, r.type),
          el('span', { class: 'spot-main' }, el('strong', null, r.title), r.sub && el('span', { class: 'hint' }, r.sub))
        )
      )
    );
    const on = list.querySelector('.on');
    if (on) on.scrollIntoView({ block: 'nearest' });
    status.hidden = results.length > 0;
    if (!results.length) status.textContent = input.value.trim() ? 'Nada encontrado.' : 'Busca em tarefas, referências, arquivos, gastos e comentários.';
  };
  const run = () => {
    const query = input.value;
    const local = searchLocal(query);
    results = local;
    idx = 0;
    draw();
    clearTimeout(timer);
    const mine = ++seq;
    if (query.trim().length < 2) return;
    timer = setTimeout(async () => {
      const comments = await api('GET', `/search?q=${encodeURIComponent(query)}`).catch(() => []);
      if (mine !== seq) return; // a pessoa já digitou outra coisa
      const extra = comments
        .map((c) => {
          const item = commentTarget(c.kind, c.target_id);
          const u = userById(c.user_id);
          return (
            item && {
              type: 'Comentário',
              title: c.body,
              sub: `${u ? u.name : 'Alguém'} em “${targetTitle(item)}”${c.page ? `, página ${c.page}` : ''}`,
              open: () => (c.kind === 'task' ? taskView(item) : c.kind === 'file' ? pdfViewer({ file: item, page: c.page || 1, comments: true }) : refView(item)),
            }
          );
        })
        .filter(Boolean);
      results = [...local, ...extra];
      draw();
    }, 200);
  };
  input.addEventListener('input', run);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (results.length) idx = (idx + (e.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length;
      draw();
    } else if (e.key === 'Enter') {
      if (results[idx]) choose(results[idx]);
    } else if (e.key === 'Escape') {
      dlg.close(); // sem isto, o primeiro Esc só limpa o campo
    } else {
      return;
    }
    e.preventDefault();
  });
  const dlg = el('dialog', { class: 'modal spotlight' }, el('div', { class: 'spot-input' }, lineIcon('M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14z', 'M20 20l-4-4'), input), status, list);
  dlg.addEventListener('close', () => {
    clearTimeout(timer);
    seq += 1;
    dlg.remove();
  });
  document.body.append(dlg);
  dlg.showModal();
  input.focus();
}

document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '');
  const shortcut = ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') || (e.key === '/' && !typing);
  if (!shortcut || e.altKey) return;
  if (document.querySelector('dialog[open]')) return;
  e.preventDefault();
  spotlight();
});

// ---------- novidades (sininho) ----------

function openActivityTarget(a) {
  const go = (v, hash) => {
    view = v;
    history.replaceState(null, '', hash);
    render();
  };
  if (a.target_id == null) return toast('Esse item foi excluído.');
  if (a.kind === 'tasks') {
    const t = state.tasks.find((x) => x.id === a.target_id);
    if (!t) return toast('Essa tarefa não existe mais.');
    go('tasks', '#tarefas');
    return taskView(t);
  }
  if (a.kind === 'refs') {
    const r = state.refs.find((x) => x.id === a.target_id);
    if (!r) return toast('Essa referência não existe mais.');
    go('refs', '#referencias');
    return refView(r);
  }
  if (a.kind === 'files' || a.kind === 'folders') {
    go('files', '#arquivos');
    const f = a.kind === 'files' && state.files.find((x) => x.id === a.target_id);
    const page = /^Página (\d+):/.exec(a.detail || '');
    if (f && f.ext === 'pdf' && a.text === 'comentou em') pdfViewer({ file: f, page: page ? Number(page[1]) : 1, comments: true });
    return;
  }
  if (a.kind === 'expenses') {
    finUi.area = 'ledger';
    return go('ledger', '#conta');
  }
  if (a.kind === 'payments') {
    const t = state.tasks.find((x) => x.id === a.target_id && isPayment(x));
    if (!t) return toast('Esse pagamento não existe mais.');
    return openPayment(t);
  }
  if (a.kind === 'recurrences') {
    finUi.area = 'payments';
    go('ledger', '#pagamentos');
    return recurrencesDialog();
  }
  if (a.kind === 'suppliers') {
    finUi.area = 'payments';
    go('ledger', '#pagamentos');
    return suppliersDialog();
  }
  if (a.kind === 'books') {
    go('books', '#catalogo');
    return a.target_id ? bookDialog(a.target_id) : undefined;
  }
  if (a.kind === 'votacao') {
    go('polls', '#votacao');
    return refresh(true);
  }
  if (a.kind === 'market') {
    go('market', '#cardapio');
    return refresh(true);
  }
  if (a.kind === 'themes') return go('refs', '#referencias');
  if (a.kind === 'categories') return go('tasks', '#tarefas');
  if (a.kind === 'users' && me.is_admin) return go('people', '#pessoas');
}

async function activityDialog() {
  let items;
  try {
    items = await api('GET', '/activity');
  } catch (e) {
    return toast(e.message);
  }
  const day = (sql) => {
    const d = new Date(`${sql.replace(' ', 'T')}Z`);
    const key = d.toDateString();
    if (key === new Date().toDateString()) return 'Hoje';
    if (key === new Date(Date.now() - 86400000).toDateString()) return 'Ontem';
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'long' });
  };
  const time = (sql) => new Date(`${sql.replace(' ', 'T')}Z`).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const rows = [];
  let lastDay = null;
  for (const a of items) {
    const d = day(a.created_at);
    if (d !== lastDay) rows.push(el('li', { class: 'day' }, d));
    lastDay = d;
    const u = userById(a.user_id);
    rows.push(
      el(
        'li',
        null,
        el(
          'button',
          {
            class: a.unread ? 'unread' : '',
            type: 'button',
            onclick: () => {
              dlg.close();
              openActivityTarget(a);
            },
          },
          avatar(a.user_id),
          el(
            'span',
            { class: 'act-text' },
            el('strong', null, u ? u.name : 'Alguém'),
            ` ${a.text} `,
            el('em', null, a.title),
            a.detail && el('span', { class: 'excerpt' }, a.detail)
          ),
          el('span', { class: 'hint' }, time(a.created_at)),
          a.unread && el('span', { class: 'dot', title: 'Novo' }, el('span', { class: 'sr' }, 'novo'))
        )
      )
    );
  }
  const unread = items.filter((a) => a.unread).length;
  const dlg = el(
    'dialog',
    { class: 'modal item' },
    el(
      'header',
      { class: 'item-head' },
      el('h2', null, 'Novidades'),
      el('button', { class: 'icon', type: 'button', 'aria-label': 'Fechar', title: 'Fechar', onclick: () => dlg.close() }, '✕')
    ),
    el('p', { class: 'hint' }, items.length === 0 ? 'Nada por aqui ainda. O que os outros fizerem no sistema aparece nesta lista.' : unread ? `${unread} desde a sua última visita.` : 'Nada novo desde a sua última visita.'),
    el('ul', { class: 'activity' }, rows)
  );
  dlg.addEventListener('close', () => {
    dlg.remove();
    refresh(true);
  });
  document.body.append(dlg);
  dlg.showModal();
  if (items.length) api('POST', '/activity/seen', { id: items[0].id }).catch(() => {});
}

// ---------- dados ----------

// ---------- atualização ao vivo ----------

let live = null;
let liveVersion = null;
let wantReload = false;
const liveListeners = new Set(); // janelas abertas que também querem recarregar (conversas)

// Não mexe na tela enquanto a pessoa arrasta algo ou digita num campo da página.
function busy() {
  const a = document.activeElement;
  const typing = a && root.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.value;
  return dragId != null || !!typing;
}

// Depois de um deploy, recarrega a página sozinho — só quando não atrapalha, e uma vez por versão.
function maybeReload() {
  if (!wantReload || busy() || document.querySelector('dialog[open]')) return;
  try {
    if (sessionStorage.getItem('recarregou') === wantReload) return;
    sessionStorage.setItem('recarregou', wantReload);
  } catch {
    return;
  }
  location.reload();
}

function connectLive() {
  if (live || !me || !window.EventSource) return;
  const source = new EventSource('/api/events');
  live = source;
  source.addEventListener('hello', (e) => {
    if (liveVersion && e.data !== liveVersion) wantReload = e.data;
    liveVersion = liveVersion || e.data;
    maybeReload();
    refresh(); // pode ter perdido avisos enquanto estava desconectado
  });
  source.addEventListener('change', () => {
    refresh();
    for (const fn of liveListeners) fn();
  });
  source.onerror = () => {
    // Queda de rede: o navegador reconecta sozinho. Recusa do servidor (deploy, sessão): tentamos de novo.
    if (source.readyState !== EventSource.CLOSED) return;
    if (live === source) live = null;
    setTimeout(connectLive, 5000);
  };
}

function disconnectLive() {
  if (live) live.close();
  live = null;
}

async function refresh(force = false) {
  if (!me) return;
  connectLive();
  if (!force && busy()) return;
  try {
    const [s, p, m, v] = await Promise.all([
      api('GET', '/state'),
      me.is_admin ? api('GET', '/users') : null,
      view === 'market' ? api('GET', '/market') : null,
      view === 'polls' ? api('GET', '/votacao') : null,
    ]);
    const json = JSON.stringify([s, p, m, v]);
    if (json === stateJson && !force) return;
    stateJson = json;
    state = s;
    people = p;
    if (m) market = m;
    if (v) polls = v;
    render();
  } catch (e) {
    if (me) toast(e.message);
  }
}

// ---------- tarefas ----------

const taskById = (id) => state.tasks.find((t) => t.id === id);
// Dependências ainda não concluídas: enquanto houver alguma, a tarefa está bloqueada.
const blockers = (t) => t.depends_on.map(taskById).filter((d) => d && d.status !== 'done');
const dependents = (t) => state.tasks.filter((o) => o.depends_on.includes(t.id));


// Muda a situação; ao concluir uma tarefa bloqueada, avisa antes (não impede).
async function setStatus(t, next) {
  const open = blockers(t);
  if (next === 'done' && open.length) {
    const names = open.map((d) => `“${d.title}”`).join(', ');
    if (!confirm(`Esta tarefa depende de ${names}, que ainda não ${open.length > 1 ? 'foram concluídas' : 'foi concluída'}. Concluir mesmo assim?`)) return false;
  }
  await api('PATCH', `/tasks/${t.id}`, { status: next });
  return true;
}

function visibleTasks(categoryId) {
  return state.tasks.filter(
    (t) =>
      t.category_id === categoryId &&
      (!filter.hideDone || t.status !== 'done') &&
      (filter.who === 'all' || (filter.who === 'none' ? t.assignees.length === 0 : t.assignees.includes(Number(filter.who))))
  );
}

function taskDialog(task) {
  const activeOrAssigned = state.users.filter((u) => u.active || (task && task.assignees.includes(u.id)));
  formDialog({
    title: task.id ? 'Editar tarefa' : 'Nova tarefa',
    fields: [
      { name: 'title', label: 'Título', value: task.title, required: true },
      { name: 'description', label: 'Descrição', type: 'textarea', value: task.description },
      { name: 'category_id', label: 'Categoria', type: 'select', numeric: true, value: task.category_id, options: state.categories.map((c) => [c.id, c.name]) },
      { name: 'status', label: 'Situação', type: 'select', value: task.status, options: Object.entries(STATUS) },
      { name: 'due_date', label: 'Prazo', type: 'date', value: task.due_date },
      { name: 'assignees', label: 'Responsáveis', type: 'checks', value: task.assignees, options: activeOrAssigned.map((u) => [u.id, u.name]) },
      state.tasks.length > 1 && {
        name: 'depends_on',
        label: 'Depende de (precisa estar concluída antes)',
        type: 'picker',
        placeholder: 'Digite para buscar uma tarefa…',
        value: task.depends_on,
        options: state.categories.flatMap((c) =>
          state.tasks.filter((o) => o.category_id === c.id && o.id !== task.id).map((o) => [o.id, `${o.title} · ${c.name}${o.status === 'done' ? ' ✓' : ''}`])
        ),
      },
    ].filter(Boolean),
    onSubmit: (v) => (task.id ? api('PATCH', `/tasks/${task.id}`, v) : api('POST', '/tasks', v)),
    onDelete: task.id ? () => api('DELETE', `/tasks/${task.id}`) : null,
    deleteLabel: 'Excluir tarefa',
  });
}

function categoryDialog(cat) {
  const n = state.categories.length + (cat ? 0 : 1);
  formDialog({
    title: cat ? 'Editar categoria' : 'Nova categoria',
    fields: [
      { name: 'name', label: 'Nome', value: cat && cat.name, required: true },
      { name: 'color', label: 'Cor', type: 'swatch', value: cat ? cat.color : COLORS[state.categories.length % COLORS.length], options: COLORS.map((c) => [c, c]) },
      {
        name: 'position',
        label: 'Posição no quadro',
        type: 'select',
        numeric: true,
        value: cat ? state.categories.indexOf(cat) : n - 1,
        options: Array.from({ length: n }, (_, i) => [i, `${i + 1}ª coluna`]),
      },
    ],
    onSubmit: async (v) => {
      if (cat) return api('PATCH', `/categories/${cat.id}`, v);
      const { id } = await api('POST', '/categories', { name: v.name });
      return api('PATCH', `/categories/${id}`, { color: v.color, position: v.position });
    },
    onDelete: cat ? () => api('DELETE', `/categories/${cat.id}`) : null,
    deleteLabel: 'Excluir categoria',
  });
}

function card(t) {
  const waiting = t.status === 'done' ? [] : blockers(t);
  const overdue = t.due_date && t.status !== 'done' && t.due_date < today();
  return el(
    'li',
    {
      class: `card s-${t.status}${waiting.length ? ' is-blocked' : ''}`,
      draggable: true,
      'data-id': t.id,
      ondragstart: (e) => {
        dragId = t.id;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(t.id));
        e.currentTarget.classList.add('dragging');
      },
      ondragend: (e) => {
        dragId = null;
        e.currentTarget.classList.remove('dragging');
        clearDropMarks();
      },
    },
    el(
      'div',
      { class: 'card-top' },
      el(
        'button',
        {
          class: `check-btn${t.status === 'done' ? ' on' : ''}`,
          type: 'button',
          'aria-pressed': String(t.status === 'done'),
          'aria-label': t.status === 'done' ? `Reabrir tarefa ${t.title}` : `Concluir tarefa ${t.title}`,
          title: t.status === 'done' ? 'Reabrir tarefa' : 'Marcar como concluída',
          onclick: async () => {
            // Pagamento recorrente: registrar, conferir e desfazer são pelo painel do mês, no Financeiro.
            if (isPayment(t) && (t.status !== 'done' || !paidInfo(t).bare)) return openPayment(t);
            // Reabrir é raro e costuma ser engano: pede confirmação. Concluir é direto, com "Desfazer".
            if (t.status === 'done') {
              if (!confirm(`Reabrir a tarefa “${t.title}”? Ela volta para “A fazer”.`)) return;
              return act(() => setStatus(t, 'todo'));
            }
            const previous = t.status;
            let done = false;
            await act(async () => {
              done = await setStatus(t, 'done');
            });
            if (done) {
              toast(`Concluída: ${t.title}`, { label: 'Desfazer', run: () => act(() => api('PATCH', `/tasks/${t.id}`, { status: previous })) });
            }
          },
        },
        '✓'
      ),
      el('button', { class: 'card-title', type: 'button', onclick: () => taskView(t) }, t.title)
    ),
    waiting.length > 0 &&
      el('p', { class: 'blocked', title: waiting.map((d) => d.title).join(', ') }, `🔒 Depende de: ${waiting[0].title}${waiting.length > 1 ? ` e mais ${waiting.length - 1}` : ''}`),
    el(
      'div',
      { class: 'card-meta' },
      el(
        'button',
        {
          class: `pill s-${t.status}`,
          type: 'button',
          // A etiqueta só alterna entre "A fazer" e "Em andamento"; concluir e reabrir são pelo círculo.
          disabled: t.status === 'done',
          title: t.status === 'done' ? null : t.status === 'todo' ? 'Marcar como em andamento' : 'Voltar para a fazer',
          onclick: () => act(() => setStatus(t, t.status === 'todo' ? 'doing' : 'todo')),
        },
        STATUS[t.status]
      ),
      t.due_date && el('span', { class: `due${overdue ? ' overdue' : ''}` }, overdue ? `Atrasada · ${fmtDate(t.due_date)}` : fmtDate(t.due_date)),
      isPayment(t) &&
        el(
          'span',
          { class: 'due', title: `${t.recurrence_id != null ? 'Pagamento recorrente' : 'Pagamento avulso'}: ${TONES[payTone(t)].toLowerCase()}` },
          t.recurrence_id != null ? (t.amount_cents ? `↻ ${money(t.amount_cents)}` : '↻') : t.amount_cents ? money(t.amount_cents) : 'R$'
        ),
      t.comments > 0 && el('span', { class: 'due', title: 'Comentários' }, `💬 ${t.comments}`),
      el('span', { class: 'spacer' }),
      el('span', { class: 'avatars' }, t.assignees.map(avatar))
    )
  );
}

function clearDropMarks() {
  for (const n of document.querySelectorAll('.drop-before, .drop-end')) n.classList.remove('drop-before', 'drop-end');
}

function dropTarget(list, y) {
  for (const c of list.querySelectorAll('.card:not(.dragging)')) {
    const r = c.getBoundingClientRect();
    if (y < r.top + r.height / 2) return c;
  }
  return null;
}

function column(cat) {
  const tasks = visibleTasks(cat.id);
  const total = state.tasks.filter((t) => t.category_id === cat.id).length;
  const quick = el('input', {
    class: 'quick',
    placeholder: '+ Adicionar tarefa',
    'aria-label': `Adicionar tarefa em ${cat.name}`,
    maxLength: 200,
    onkeydown: (e) => {
      if (e.key !== 'Enter' || !quick.value.trim()) return;
      const title = quick.value;
      quick.value = '';
      focusCat = cat.id;
      const mine = filter.who !== 'all' && filter.who !== 'none' ? [Number(filter.who)] : [];
      act(() => api('POST', '/tasks', { category_id: cat.id, title, assignees: mine }));
    },
  });
  const list = el(
    'ul',
    {
      class: 'cards',
      ondragover: (e) => {
        if (dragId == null) return;
        e.preventDefault();
        clearDropMarks();
        const before = dropTarget(list, e.clientY);
        (before || list).classList.add(before ? 'drop-before' : 'drop-end');
      },
      ondrop: (e) => {
        if (dragId == null) return;
        e.preventDefault();
        const before = dropTarget(list, e.clientY);
        const id = dragId;
        dragId = null;
        act(() => api('PATCH', `/tasks/${id}`, { category_id: cat.id, before_id: before ? Number(before.dataset.id) : null }));
      },
    },
    tasks.map(card)
  );
  return el(
    'section',
    { class: `column c-${cat.color}`, 'data-cat': cat.id },
    el(
      'header',
      null,
      el('h2', null, cat.name),
      el('span', { class: 'count' }, tasks.length === total ? String(total) : `${tasks.length}/${total}`),
      el('button', { class: 'icon', type: 'button', title: 'Editar categoria', 'aria-label': `Editar categoria ${cat.name}`, onclick: () => categoryDialog(cat) }, '⋯')
    ),
    list,
    quick
  );
}

function tasksView() {
  const active = state.users.filter((u) => u.active);
  const who = el(
    'select',
    {
      'aria-label': 'Filtrar por responsável',
      onchange: () => {
        filter.who = who.value;
        render();
      },
    },
    el('option', { value: 'all' }, 'Todas as tarefas'),
    el('option', { value: String(me.id), selected: filter.who === String(me.id) }, 'Minhas tarefas'),
    active.filter((u) => u.id !== me.id).map((u) => el('option', { value: String(u.id), selected: filter.who === String(u.id) }, `De ${u.name}`)),
    el('option', { value: 'none', selected: filter.who === 'none' }, 'Sem responsável')
  );
  const hide = el('input', {
    type: 'checkbox',
    checked: filter.hideDone,
    onchange: () => {
      filter.hideDone = hide.checked;
      render();
    },
  });
  return el(
    'main',
    { class: 'tasks' },
    el('div', { class: 'toolbar' }, who, el('label', { class: 'check' }, hide, 'Ocultar concluídas'), el('span', { class: 'spacer' }), el(
        'button',
        {
          class: 'btn',
          type: 'button',
          onclick: () => {
            view = 'ledger';
            finUi.area = 'payments';
            history.replaceState(null, '', '#pagamentos');
            render();
          },
        },
        '↻ Pagamentos recorrentes'
      )
    ),
    el(
      'div',
      { class: 'board' },
      state.categories.map(column),
      el(
        'section',
        { class: 'column ghost' },
        el('button', { class: 'btn', type: 'button', onclick: () => categoryDialog(null) }, '+ Nova categoria'),
        state.categories.length === 0 &&
          el('p', { class: 'hint' }, 'Comece criando as categorias do quadro — por exemplo, as frentes de trabalho da abertura. Depois adicione tarefas em cada uma.')
      )
    )
  );
}

// ---------- referências ----------

function refDialog(ref) {
  formDialog({
    title: ref.id ? 'Editar referência' : 'Nova referência',
    fields: [
      { name: 'title', label: 'Título', value: ref.title, required: true },
      { name: 'url', label: 'Link (opcional)', value: ref.url, placeholder: 'https://' },
      { name: 'note', label: 'Anotação', type: 'textarea', value: ref.note },
      { name: 'theme_id', label: 'Tema', type: 'select', numeric: true, value: ref.theme_id, options: state.themes.map((t) => [t.id, t.name]) },
      { name: 'files', label: 'Anexar imagens', type: 'files', hint: 'Escolha arquivos ou arraste imagens para esta janela.' },
    ],
    onSubmit: async ({ files, ...v }, say) => {
      const id = ref.id || (await api('POST', '/refs', v)).id;
      if (ref.id) await api('PATCH', `/refs/${id}`, v);
      ref.id = id; // se o envio de imagem falhar, salvar de novo não duplica a referência
      try {
        await uploadImages(id, files, say);
      } catch (ex) {
        throw new Error(`A referência foi salva, mas ${files.length} imagem(ns) não subiram: ${ex.message} Clique em Salvar para tentar de novo.`);
      }
    },
    onDelete: ref.id ? () => api('DELETE', `/refs/${ref.id}`) : null,
    deleteLabel: 'Excluir referência',
  });
}

function themeDialog(theme) {
  const n = state.themes.length + (theme ? 0 : 1);
  formDialog({
    title: theme ? 'Editar tema' : 'Novo tema',
    fields: [
      { name: 'name', label: 'Nome', value: theme && theme.name, required: true },
      {
        name: 'position',
        label: 'Posição',
        type: 'select',
        numeric: true,
        value: theme ? state.themes.indexOf(theme) : n - 1,
        options: Array.from({ length: n }, (_, i) => [i, `${i + 1}º`]),
      },
    ],
    onSubmit: async (v) => {
      if (theme) return api('PATCH', `/themes/${theme.id}`, v);
      const { id } = await api('POST', '/themes', { name: v.name });
      return api('PATCH', `/themes/${id}`, { position: v.position });
    },
    onDelete: theme ? () => api('DELETE', `/themes/${theme.id}`) : null,
    deleteLabel: 'Excluir tema',
  });
}

function host(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

// Publicações, reels e vídeos públicos do Instagram têm visualização incorporada própria.
function instagramEmbed(url) {
  const m = /^https:\/\/(?:www\.)?instagram\.com\/(?:[\w.]+\/)?(p|reels?|tv)\/([\w-]+)/i.exec(url);
  if (!m) return null;
  const kind = m[1].toLowerCase().startsWith('reel') ? 'reel' : m[1].toLowerCase();
  return `https://www.instagram.com/${kind}/${m[2]}/embed/`;
}

function linkPreview(r) {
  const embed = instagramEmbed(r.url);
  if (embed) {
    const open = openEmbeds.has(r.id);
    return el(
      'div',
      { class: 'embed' },
      el(
        'button',
        {
          class: 'btn quiet',
          type: 'button',
          'aria-expanded': String(open),
          onclick: () => {
            if (open) openEmbeds.delete(r.id);
            else openEmbeds.add(r.id);
            render();
          },
        },
        open ? 'Ocultar publicação' : 'Ver publicação do Instagram'
      ),
      open && el('iframe', { src: embed, title: `Publicação do Instagram: ${r.title}`, loading: 'lazy', referrerPolicy: 'no-referrer' })
    );
  }
  if (!r.preview_title && !r.preview_desc && !r.preview_image) return null;
  const img =
    r.preview_image &&
    el('img', { src: r.preview_image, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onerror: (e) => e.currentTarget.remove() });
  return el(
    'a',
    { class: 'preview', href: r.url, target: '_blank', rel: 'noopener noreferrer' },
    img,
    el(
      'span',
      { class: 'preview-text' },
      r.preview_title && r.preview_title !== r.title && el('strong', null, r.preview_title),
      r.preview_desc && el('span', null, r.preview_desc)
    )
  );
}

// Resumo das reações sobre a miniatura: os emojis usados e o total.
function reactionBadge(imageId) {
  const entries = Object.entries(state.reactions[imageId] || {});
  if (!entries.length) return null;
  const total = entries.reduce((n, [, who]) => n + who.length, 0);
  return el('span', { class: 'thumb-reactions' }, `${entries.map(([emoji]) => emoji).slice(0, 3).join('')} ${total}`);
}

function refItem(r) {
  const safe = /^https?:\/\//i.test(r.url);
  const by = userById(r.created_by);
  const picker = el('input', {
    type: 'file',
    accept: IMAGE_TYPES,
    multiple: true,
    hidden: true,
    onchange: () => sendImages(r.id, picker.files),
  });
  return el(
    'li',
    {
      class: 'ref',
      ondragover: (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.currentTarget.classList.add('drop-here');
      },
      ondragleave: (e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove('drop-here');
      },
      ondrop: (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.currentTarget.classList.remove('drop-here');
        sendImages(r.id, e.dataTransfer.files);
      },
    },
    el(
      'div',
      { class: 'ref-head' },
      safe ? el('a', { href: r.url, target: '_blank', rel: 'noopener noreferrer' }, r.title) : el('strong', null, r.title),
      el('button', { class: 'icon', type: 'button', title: 'Editar referência', 'aria-label': `Editar ${r.title}`, onclick: () => refDialog(r) }, '⋯')
    ),
    r.note && el('p', { class: 'note' }, r.note),
    safe && linkPreview(r),
    r.images.length > 0 &&
      el(
        'div',
        { class: 'thumbs' },
        r.images.map((id, n) =>
          el('button', { class: 'thumb', type: 'button', 'aria-label': 'Ampliar imagem', onclick: () => lightbox(r.images, n) }, el('img', { src: `/api/images/${id}`, alt: '', loading: 'lazy' }), reactionBadge(id))
        )
      ),
    el(
      'p',
      { class: 'hint ref-foot' },
      el('span', null, [safe && host(r.url), by && `por ${by.name}`].filter(Boolean).join(' · ')),
      el('span', { class: 'spacer' }),
      picker,
      el('button', { class: 'btn quiet small', type: 'button', onclick: () => refView(r) }, r.comments ? `💬 ${r.comments}` : 'Comentar'),
      el('button', { class: 'btn quiet small', type: 'button', onclick: () => picker.click() }, '+ Imagem')
    )
  );
}

function refsView() {
  return el(
    'main',
    { class: 'refs' },
    el('div', { class: 'toolbar' }, el('button', { class: 'btn', type: 'button', onclick: () => themeDialog(null) }, '+ Novo tema')),
    state.themes.length === 0 &&
      el('p', { class: 'hint empty' }, 'Nenhum tema ainda. Crie temas para agrupar links, documentos e anotações que o grupo precisa ter à mão.'),
    el(
      'div',
      { class: 'themes' },
      state.themes.map((t) => {
        const refs = state.refs.filter((r) => r.theme_id === t.id);
        return el(
          'section',
          { class: 'theme' },
          el(
            'header',
            null,
            el('h2', null, t.name),
            el('span', { class: 'count' }, String(refs.length)),
            el('button', { class: 'icon', type: 'button', title: 'Editar tema', 'aria-label': `Editar tema ${t.name}`, onclick: () => themeDialog(t) }, '⋯')
          ),
          el('ul', null, refs.map(refItem)),
          el('button', { class: 'btn quiet', type: 'button', onclick: () => refDialog({ theme_id: t.id }) }, '+ Adicionar referência')
        );
      })
    )
  );
}

// ---------- arquivos ----------

const MAX_FILE_BYTES = 50 * 1024 * 1024;

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} MB`;
}

function uploadFile(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api${url}`);
    xhr.setRequestHeader('X-Requested-With', 'obsoleta');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let msg = 'Não foi possível enviar o arquivo.';
      try {
        msg = JSON.parse(xhr.responseText).error || msg;
      } catch {}
      reject(new Error(msg));
    };
    xhr.onerror = () => reject(new Error('A conexão caiu durante o envio.'));
    xhr.ontimeout = () => reject(new Error('O envio demorou demais e foi interrompido.'));
    xhr.timeout = 5 * 60 * 1000;
    xhr.send(file);
  });
}

async function sendFiles(url, list) {
  const files = [...list];
  if (!files.length) return;
  dragId = -1; // segura a atualização automática da tela durante o envio
  try {
    let n = 0;
    for (const f of files) {
      n += 1;
      if (f.size > MAX_FILE_BYTES) throw new Error(`"${f.name}" passa do limite de 50 MB.`);
      if (!f.size) throw new Error(`"${f.name}" está vazio (ou é uma pasta — envie os arquivos de dentro dela).`);
      const label = files.length > 1 ? `Enviando ${n} de ${files.length}` : 'Enviando';
      toast(`${label}: ${f.name}…`);
      await uploadFile(url, f, (frac) => toast(`${label}: ${f.name} (${Math.round(frac * 100)}%)`));
    }
    toast(n === 1 ? 'Arquivo enviado.' : `${n} arquivos enviados.`);
  } catch (e) {
    toast(e.message);
  }
  dragId = null;
  await refresh(true);
}

function fileDialog(f) {
  formDialog({
    title: 'Editar arquivo',
    fields: [
      { name: 'name', label: 'Nome', value: f.name, required: true, hint: f.ext ? `Pode tirar o .${f.ext} do nome se quiser: o arquivo continua sendo baixado como .${f.ext}.` : null },
      { name: 'folder_id', label: 'Pasta', type: 'select', numeric: true, value: f.folder_id, options: state.folders.map((d) => [d.id, d.name]) },
    ],
    onSubmit: (v) => api('PATCH', `/files/${f.id}`, v),
    onDelete: () => api('DELETE', `/files/${f.id}`),
    deleteLabel: 'Excluir arquivo',
  });
}

function folderDialog(folder) {
  const n = state.folders.length + (folder ? 0 : 1);
  formDialog({
    title: folder ? 'Editar pasta' : 'Nova pasta',
    fields: [
      { name: 'name', label: 'Nome', value: folder && folder.name, required: true },
      {
        name: 'position',
        label: 'Posição',
        type: 'select',
        numeric: true,
        value: folder ? state.folders.indexOf(folder) : n - 1,
        options: Array.from({ length: n }, (_, i) => [i, `${i + 1}ª`]),
      },
    ],
    onSubmit: async (v) => {
      if (folder) return api('PATCH', `/folders/${folder.id}`, v);
      const { id } = await api('POST', '/folders', { name: v.name });
      return api('PATCH', `/folders/${id}`, { position: v.position });
    },
    onDelete: folder ? () => api('DELETE', `/folders/${folder.id}`) : null,
    deleteLabel: 'Excluir pasta',
  });
}

// ---------- visualizador de PDF, com comentários por página ----------
// O PDF.js (o motor de PDF do Firefox) vem do próprio sistema, carregado só na primeira vez que alguém
// abre um PDF. Arquivos da aba Arquivos têm conversa por página; os outros PDFs (boletos, anexos)
// abrem só para leitura.

let pdfjsReady = null;
function loadPdfjs() {
  pdfjsReady ||= import('/vendor/pdfjs/build/pdf.min.mjs').then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/build/pdf.worker.min.mjs';
    return lib;
  });
  pdfjsReady.catch(() => {
    pdfjsReady = null; // falhou (rede, deploy no meio): tenta de novo na próxima vez
  });
  return pdfjsReady;
}

// Links para PDFs anexados (boleto, comprovante, anexo de comentário) abrem no visualizador.
const isPdfName = (name) => /\.pdf$/i.test(name || '');
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[data-pdf]');
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  const file = a.dataset.fileId && state.files.find((f) => f.id === Number(a.dataset.fileId));
  pdfViewer(file ? { file } : { url: a.getAttribute('href'), name: a.dataset.pdf });
});

// opts: { file } (aba Arquivos, com comentários) ou { url, name } (só leitura); page: onde abrir;
// comments: abrir já com a conversa à vista (no celular, ela fica recolhida).
async function pdfViewer({ file, url, name, page = 1, comments = false }) {
  const src = file ? `/api/files/${file.id}` : url;
  const title = file ? file.name : name;
  const ui = { page, total: 0, zoom: 1, mode: 'page', docWide: false, side: comments || matchMedia('(min-width: 900px)').matches, perPage: new Map(), general: 0 };
  let pdf = null;
  let thread = null;
  const pages = []; // { box, canvas, badge, w, h, task, rendered }
  const scroller = el('div', { class: 'pdfv-pages', tabIndex: -1 });
  const pageInput = el('input', { type: 'text', inputMode: 'numeric', class: 'pdfv-pagenum', value: String(page), 'aria-label': 'Página' });
  const totalLabel = el('span', { class: 'hint' });
  const zoomLabel = el('span', { class: 'pdfv-zoom hint' }, '100%');
  const status = el('p', { class: 'pdfv-status hint' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), ' Carregando o PDF…');
  scroller.append(status);

  // ----- conversa por página -----
  let side = null;
  let modeBtns = null;
  let composerNote = null;
  let sideToggle = null;
  const docWide = el('input', {
    type: 'checkbox',
    onchange: () => {
      ui.docWide = docWide.checked;
      paintComposer();
    },
  });
  if (file) {
    thread = commentThread({
      kind: 'file',
      id: file.id,
      page: () => (ui.docWide ? null : ui.page),
      filter: (c) => (ui.mode === 'all' ? true : c.page === ui.page),
      onPage: (n) => goTo(n),
      onData: (list) => {
        ui.perPage = new Map();
        ui.general = 0;
        for (const c of list) {
          if (c.page) ui.perPage.set(c.page, (ui.perPage.get(c.page) || 0) + 1);
          else ui.general += 1;
        }
        paintCounts();
      },
      // Depois de um comentário sobre o documento todo, o próximo volta a ser da página.
      onSent: () => {
        ui.docWide = false;
        docWide.checked = false;
        paintComposer();
      },
      empty: () => (ui.mode === 'all' ? 'Nenhum comentário neste documento ainda.' : `Nenhum comentário na página ${ui.page}.`),
    });
    const modeBtn = (mode) =>
      el(
        'button',
        {
          type: 'button',
          onclick: () => {
            ui.mode = mode;
            paintCounts();
            thread.redraw();
          },
        },
        ''
      );
    modeBtns = { page: modeBtn('page'), all: modeBtn('all') };
    composerNote = el('p', { class: 'pdfv-target hint' });
    side = el(
      'aside',
      { class: 'pdfv-side', 'aria-label': 'Comentários' },
      el('div', { class: 'pdfv-side-head' }, el('h3', null, 'Comentários'), el('div', { class: 'seg small', role: 'group', 'aria-label': 'Quais comentários' }, modeBtns.page, modeBtns.all)),
      thread.list,
      el('div', { class: 'pdfv-composer' }, el('div', { class: 'pdfv-target-row' }, composerNote, el('label', { class: 'check hint' }, docWide, 'sobre o documento todo')), thread.form)
    );
    // Arquivo solto sobre a conversa vira anexo do comentário.
    side.addEventListener('dragover', (e) => hasFiles(e) && e.preventDefault());
    side.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      thread.addFiles(e.dataTransfer.files);
    });
    sideToggle = el('button', { class: 'btn pdfv-side-toggle', type: 'button', 'aria-expanded': String(ui.side), onclick: () => setSide(!ui.side) });
  }
  function paintComposer() {
    if (!composerNote) return;
    composerNote.textContent = ui.docWide ? 'Comentário sobre o documento todo' : `Comentário na página ${ui.page}`;
  }
  function paintCounts() {
    if (!file) return;
    const here = ui.perPage.get(ui.page) || 0;
    const total = [...ui.perPage.values()].reduce((a, b) => a + b, 0) + ui.general;
    modeBtns.page.textContent = `Página ${ui.page}${here ? ` (${here})` : ''}`;
    modeBtns.all.textContent = `Todos${total ? ` (${total})` : ''}`;
    for (const [k, b] of Object.entries(modeBtns)) {
      b.classList.toggle('on', ui.mode === k);
      b.setAttribute('aria-pressed', String(ui.mode === k));
    }
    sideToggle.textContent = `💬 ${ui.side ? 'Ocultar' : 'Comentários'}${total && !ui.side ? ` (${total})` : ''}`;
    pages.forEach((p, i) => {
      const n = ui.perPage.get(i + 1) || 0;
      p.badge.hidden = !n;
      p.badge.textContent = `💬 ${n}`;
      p.badge.setAttribute('aria-label', `${n} comentário${n > 1 ? 's' : ''} na página ${i + 1}`);
    });
  }
  function setSide(open) {
    ui.side = open;
    dlg.classList.toggle('side-open', open);
    if (sideToggle) sideToggle.setAttribute('aria-expanded', String(open));
    paintCounts();
    requestAnimationFrame(() => {
      if (open && thread) thread.list.scrollTop = thread.list.scrollHeight;
      fit(); // a área das páginas mudou de largura
    });
  }

  // ----- páginas -----
  const baseScale = () => {
    if (!pages.length) return 1;
    const room = scroller.clientWidth - 32;
    return Math.max(0.25, Math.min(room / pages[0].w, 1.4)); // largura da tela, sem passar de 140%
  };
  let scale = 1;
  function layout() {
    const s = baseScale() * ui.zoom;
    scale = s;
    for (const p of pages) {
      p.box.style.width = `${Math.floor(p.w * s)}px`;
      p.box.style.height = `${Math.floor(p.h * s)}px`;
      if (p.rendered && p.rendered !== s) {
        if (p.task) p.task.cancel();
        p.rendered = 0;
      }
    }
    zoomLabel.textContent = `${Math.round(s * 100)}%`;
  }
  function fit() {
    if (!pages.length) return;
    const keep = ui.page;
    layout();
    goTo(keep, false);
    queueRender();
  }
  async function renderPage(i) {
    const p = pages[i];
    if (p.rendered === scale || p.busy) return;
    p.busy = true;
    const s = scale;
    try {
      const pg = await pdf.getPage(i + 1);
      const vp = pg.getViewport({ scale: s });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const canvas = el('canvas', { class: 'pdfv-canvas', 'aria-hidden': 'true' });
      canvas.width = Math.floor(vp.width * dpr);
      canvas.height = Math.floor(vp.height * dpr);
      canvas.style.width = `${Math.floor(vp.width)}px`;
      canvas.style.height = `${Math.floor(vp.height)}px`;
      p.task = pg.render({ canvas, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null });
      await p.task.promise;
      if (s !== scale) return; // o zoom mudou no meio: a próxima rodada desenha de novo
      p.canvas.replaceWith(canvas);
      p.canvas = canvas;
      p.rendered = s;
    } catch (e) {
      if (e && e.name !== 'RenderingCancelledException') console.warn(`Página ${i + 1}: ${e.message}`);
    } finally {
      p.busy = false;
      p.task = null;
    }
  }
  // Desenha as páginas à vista e as vizinhas; as distantes são apagadas para poupar memória.
  let renderTimer = null;
  function queueRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(async () => {
      const top = scroller.scrollTop;
      const bottom = top + scroller.clientHeight;
      const near = [];
      pages.forEach((p, i) => {
        const a = p.box.offsetTop;
        const b = a + p.box.offsetHeight;
        if (b > top - 1200 && a < bottom + 1200) near.push(i);
        else if (p.rendered && Math.abs(i + 1 - ui.page) > 8) {
          const blank = el('div', { class: 'pdfv-canvas blank' });
          p.canvas.replaceWith(blank);
          p.canvas = blank;
          p.rendered = 0;
        }
      });
      near.sort((x, y) => Math.abs(x + 1 - ui.page) - Math.abs(y + 1 - ui.page));
      for (const i of near) await renderPage(i);
    }, 60);
  }
  function currentFromScroll() {
    const mid = scroller.scrollTop + scroller.clientHeight * 0.35;
    let n = 1;
    for (let i = 0; i < pages.length; i++) if (pages[i].box.offsetTop <= mid) n = i + 1;
    return n;
  }
  function setPage(n) {
    if (n === ui.page) return;
    ui.page = n;
    if (document.activeElement !== pageInput) pageInput.value = String(n);
    paintComposer();
    paintCounts();
    if (thread && ui.mode === 'page') thread.redraw();
  }
  function goTo(n, smooth = true) {
    if (!pages.length) return;
    n = Math.min(Math.max(1, n), pages.length);
    scroller.scrollTo({ top: pages[n - 1].box.offsetTop - 12, behavior: smooth ? 'smooth' : 'auto' });
    pageInput.value = String(n);
    setPage(n);
  }
  scroller.addEventListener('scroll', () => {
    if (!pages.length) return;
    setPage(currentFromScroll());
    queueRender();
  });

  const zoomBy = (f) => () => {
    ui.zoom = Math.min(Math.max(ui.zoom * f, 0.3), 4);
    fit();
  };
  pageInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const n = parseInt(pageInput.value, 10);
    if (n) goTo(n);
    else pageInput.value = String(ui.page);
  });
  pageInput.addEventListener('blur', () => {
    pageInput.value = String(ui.page);
  });

  const dlg = el(
    'dialog',
    { class: `modal pdfv${file ? ' has-side' : ''}`, 'aria-label': title },
    el(
      'header',
      { class: 'pdfv-bar' },
      el('h2', { class: 'pdfv-title', title }, title),
      el(
        'div',
        { class: 'pdfv-tools' },
        el('button', { class: 'btn', type: 'button', 'aria-label': 'Página anterior', title: 'Página anterior', onclick: () => goTo(ui.page - 1) }, '‹'),
        el('span', { class: 'pdfv-pager' }, pageInput, totalLabel),
        el('button', { class: 'btn', type: 'button', 'aria-label': 'Próxima página', title: 'Próxima página', onclick: () => goTo(ui.page + 1) }, '›'),
        el('span', { class: 'pdfv-sep', 'aria-hidden': 'true' }),
        el('button', { class: 'btn', type: 'button', 'aria-label': 'Diminuir', title: 'Diminuir', onclick: zoomBy(1 / 1.2) }, '−'),
        zoomLabel,
        el('button', { class: 'btn', type: 'button', 'aria-label': 'Aumentar', title: 'Aumentar', onclick: zoomBy(1.2) }, '+'),
        el(
          'button',
          {
            class: 'btn pdfv-fit',
            type: 'button',
            title: 'Ajustar à largura',
            onclick: () => {
              ui.zoom = 1;
              fit();
            },
          },
          'Largura'
        ),
        el('a', { class: 'btn', href: `${src}${src.includes('?') ? '&' : '?'}download`, title: 'Baixar o arquivo' }, 'Baixar'),
        sideToggle,
        el('button', { class: 'icon pdfv-close', type: 'button', 'aria-label': 'Fechar', title: 'Fechar (Esc)', onclick: () => dlg.close() }, '✕')
      )
    ),
    el('div', { class: 'pdfv-body' }, scroller, side)
  );

  // Setas e PgUp/PgDn trocam de página, a não ser que a pessoa esteja escrevendo.
  dlg.addEventListener('keydown', (e) => {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
    const step = { ArrowRight: 1, ArrowLeft: -1, PageDown: 1, PageUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    goTo(ui.page + step);
  });
  const onResize = () => fit();
  window.addEventListener('resize', onResize);
  let loading = null;
  dlg.addEventListener('close', () => {
    window.removeEventListener('resize', onResize);
    clearTimeout(renderTimer);
    if (thread) thread.dispose();
    if (loading) loading.destroy().catch(() => {});
    dlg.remove();
    if (file) refresh(true);
  });
  document.body.append(dlg);
  dlg.showModal();
  setSide(ui.side);
  paintComposer();
  if (thread) {
    thread.load();
    api('POST', '/comments/seen', { kind: 'file', id: file.id }).catch(() => {});
  }

  try {
    const lib = await loadPdfjs();
    loading = lib.getDocument({
      url: src,
      cMapUrl: '/vendor/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
      wasmUrl: '/vendor/pdfjs/wasm/',
      iccUrl: '/vendor/pdfjs/iccs/',
    });
    pdf = await loading.promise;
    if (!dlg.isConnected) return;
    totalLabel.textContent = `de ${pdf.numPages}`;
    // Tamanho de cada página (podem variar, como num anexo em paisagem), para a rolagem não pular.
    const sizes = [];
    for (let i = 1; i <= pdf.numPages; i += 20) {
      const chunk = await Promise.all(
        Array.from({ length: Math.min(20, pdf.numPages - i + 1) }, (_, k) => pdf.getPage(i + k).then((pg) => pg.getViewport({ scale: 1 })))
      );
      sizes.push(...chunk);
      if (!dlg.isConnected) return;
    }
    status.remove();
    sizes.forEach((vp, i) => {
      const canvas = el('div', { class: 'pdfv-canvas blank' });
      const badge = el('button', { class: 'pdfv-badge', type: 'button', hidden: true, onclick: () => openPageComments(i + 1) });
      const box = el('div', { class: 'pdfv-page', 'data-page': String(i + 1) }, canvas, el('span', { class: 'pdfv-pageno', 'aria-hidden': 'true' }, String(i + 1)), file && badge);
      pages.push({ box, canvas, badge, w: vp.width, h: vp.height, rendered: 0 });
      scroller.append(box);
    });
    paintCounts();
    layout();
    goTo(page, false);
    queueRender();
  } catch (e) {
    if (!dlg.isConnected) return;
    const why = e && e.name === 'PasswordException' ? 'Este PDF é protegido por senha e não pode ser aberto aqui.' : 'Não foi possível abrir este PDF aqui.';
    status.replaceChildren(why, ' ', el('a', { href: `${src}${src.includes('?') ? '&' : '?'}download` }, 'Baixar o arquivo'));
  }

  function openPageComments(n) {
    goTo(n);
    ui.mode = 'page';
    setSide(true);
    paintCounts();
    thread.redraw();
    thread.focus();
  }
}

function fileRow(f) {
  const ext = f.ext ? f.ext.slice(0, 4).toUpperCase() : '—'; // a extensão guardada, não a do nome (que pode ter sido tirada)
  const by = userById(f.uploaded_by);
  return el(
    'li',
    { class: 'file' },
    el('span', { class: 'ext', 'aria-hidden': 'true' }, ext),
    el(
      'div',
      { class: 'file-main' },
      el('a', { href: `/api/files/${f.id}`, target: '_blank', rel: 'noopener', 'data-pdf': f.ext === 'pdf' ? f.name : null, 'data-file-id': f.ext === 'pdf' ? String(f.id) : null }, f.name),
      el(
        'p',
        { class: 'hint' },
        [fmtSize(f.size), fmtWhen(f.created_at).slice(0, 5), by && `por ${by.name}`].filter(Boolean).join(' · '),
        f.comments > 0 && el('button', { class: 'linklike file-talk', type: 'button', title: 'Ver os comentários', onclick: () => pdfViewer({ file: f, comments: true }) }, ` · 💬 ${f.comments}`)
      )
    ),
    el('a', { class: 'icon', href: `/api/files/${f.id}?download`, title: 'Baixar', 'aria-label': `Baixar ${f.name}` }, '↓'),
    el('button', { class: 'icon', type: 'button', title: 'Editar arquivo', 'aria-label': `Editar ${f.name}`, onclick: () => fileDialog(f) }, '⋯')
  );
}

function filesView() {
  return el(
    'main',
    { class: 'refs files' },
    el('div', { class: 'toolbar' }, el('button', { class: 'btn', type: 'button', onclick: () => folderDialog(null) }, '+ Nova pasta')),
    state.folders.length === 0 &&
      el('p', { class: 'hint empty' }, 'Nenhuma pasta ainda. Crie pastas para guardar contratos, documentos dos sócios e outros arquivos da livraria.'),
    el(
      'div',
      { class: 'themes' },
      state.folders.map((d) => {
        const files = state.files.filter((f) => f.folder_id === d.id);
        const picker = el('input', { type: 'file', multiple: true, hidden: true, onchange: () => sendFiles(`/folders/${d.id}/files`, picker.files) });
        return el(
          'section',
          {
            class: 'theme',
            ondragover: (e) => {
              if (!hasFiles(e)) return;
              e.preventDefault();
              e.currentTarget.classList.add('drop-here');
            },
            ondragleave: (e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove('drop-here');
            },
            ondrop: (e) => {
              if (!hasFiles(e)) return;
              e.preventDefault();
              e.currentTarget.classList.remove('drop-here');
              sendFiles(`/folders/${d.id}/files`, e.dataTransfer.files);
            },
          },
          el(
            'header',
            null,
            el('h2', null, d.name),
            el('span', { class: 'count' }, String(files.length)),
            el('button', { class: 'icon', type: 'button', title: 'Editar pasta', 'aria-label': `Editar pasta ${d.name}`, onclick: () => folderDialog(d) }, '⋯')
          ),
          el('ul', null, files.map(fileRow)),
          picker,
          el('button', { class: 'btn quiet', type: 'button', onclick: () => picker.click() }, '+ Enviar arquivo')
        );
      })
    ),
    state.folders.length > 0 && el('p', { class: 'hint empty' }, 'No computador, arraste arquivos para cima de uma pasta. Limite de 50 MB por arquivo.')
  );
}

// ---------- tarefas recorrentes ----------

const INTERVALS = [[1, 'Todo mês'], [2, 'A cada 2 meses'], [3, 'A cada trimestre'], [6, 'A cada semestre'], [12, 'Todo ano']];
const REMINDERS = [[7, '7 dias antes'], [3, '3 dias antes'], [1, 'Na véspera'], [0, 'No dia'], [-1, 'Um dia depois, se não foi pago']];

function recurrenceDialog(r) {
  if (!state.categories.length) return toast('Crie uma categoria no quadro de tarefas antes.');
  const people = state.users.filter((u) => u.active || (r && r.assignees.includes(u.id)));
  formDialog({
    title: r ? 'Editar pagamento recorrente' : 'Novo pagamento recorrente',
    fields: [
      { name: 'title', label: 'Nome', value: r && r.title, required: true, placeholder: 'Ex.: Aluguel' },
      { name: 'amount', label: 'Valor previsto (R$)', value: r && r.amount_cents ? (r.amount_cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 }) : '', placeholder: '0,00', inputMode: 'decimal', hint: 'Opcional. É o valor de partida de cada mês; dá para ajustar no mês quando o boleto chegar.' },
      { name: 'first_due', label: 'Primeiro vencimento', type: 'date', value: r ? r.first_due : '', required: true, hint: 'Os próximos caem no mesmo dia. Em mês mais curto, no último dia.' },
      { name: 'interval_months', label: 'Repete', type: 'select', numeric: true, value: r ? r.interval_months : 1, options: INTERVALS },
      { name: 'category_id', label: 'Categoria no quadro', type: 'select', numeric: true, value: r ? r.category_id : state.categories[0].id, options: state.categories.map((c) => [c.id, c.name]) },
      { name: 'assignees', label: 'Responsáveis', type: 'checks', value: r ? r.assignees : [me.id], options: people.map((u) => [u.id, u.name]) },
      { name: 'method', label: 'Forma de pagamento', type: 'select', value: !r || r.has_boleto ? 'boleto' : 'pix', options: [['boleto', 'Boleto (chega todo mês)'], ['pix', 'PIX']] },
      {
        name: 'supplier_id',
        label: 'Fornecedor',
        type: 'select',
        numeric: true,
        value: (r && r.supplier_id) || 0,
        options: [[0, '— Nenhum —'], ...state.suppliers.map((x) => [x.id, x.pix_key ? `${x.name} · PIX ${PIX_KINDS[x.pix_type]}` : `${x.name} · sem PIX`])],
        hint: state.suppliers.length ? 'Quem recebe. Para pagamento por PIX, a chave vem do cadastro do fornecedor.' : 'Nenhum fornecedor cadastrado ainda: cadastre em Financeiro → Fornecedores e volte aqui.',
      },
      { name: 'lead_days', label: 'Abrir o pagamento do mês', type: 'select', numeric: true, value: r ? r.lead_days : 10, options: [[5, '5 dias antes do vencimento'], [10, '10 dias antes do vencimento'], [15, '15 dias antes do vencimento'], [30, '30 dias antes do vencimento']] },
      { name: 'remind', label: 'Lembretes por e-mail aos responsáveis', type: 'checks', value: r ? r.remind : [3, 0], options: REMINDERS },
      { name: 'note', label: 'Observação', type: 'textarea', value: r && r.note },
      r && { name: 'active', label: 'Ativa (desmarque para pausar)', type: 'checkbox', value: r.active },
    ].filter(Boolean),
    onSubmit: ({ amount, method, ...v }) => {
      v.amount_cents = amount.trim() ? parseMoney(amount) : null;
      v.has_boleto = method === 'boleto';
      v.supplier_id = v.supplier_id || null;
      return r ? api('PATCH', `/recurrences/${r.id}`, v) : api('POST', '/recurrences', v);
    },
    onDelete: r ? () => api('DELETE', `/recurrences/${r.id}`) : null,
    deleteLabel: 'Excluir recorrência',
  });
}

// ---------- fornecedores e chaves PIX ----------

const PIX_KINDS = { cnpj: 'CNPJ', cpf: 'CPF', email: 'e-mail', telefone: 'celular', aleatoria: 'chave aleatória' };
const supplierById = (id) => state.suppliers.find((x) => x.id === id);
function fmtPix(x) {
  if (x.pix_type === 'cpf') return x.pix_key.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  if (x.pix_type === 'cnpj') return x.pix_key.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5');
  if (x.pix_type === 'telefone') return x.pix_key.replace(/^\+55(\d{2})(\d{4,5})(\d{4})$/, '+55 ($1) $2-$3');
  return x.pix_key;
}

// Copia a chave como o banco a aceita ao colar (sem pontuação).
async function copyPix(x) {
  try {
    await navigator.clipboard.writeText(x.pix_key);
  } catch {
    const t = el('textarea', { value: x.pix_key, class: 'sr' });
    document.body.append(t);
    t.select();
    const ok = document.execCommand('copy');
    t.remove();
    if (!ok) return toast(`Não deu para copiar. A chave é ${x.pix_key}`);
  }
  toast(`Chave PIX copiada: ${fmtPix(x)}`);
}

// onCreated(id): chamado depois de cadastrar um fornecedor novo (para já ligá-lo a um pagamento, por exemplo).
function supplierDialog(x, onCreated) {
  const used = x ? state.recurrences.filter((r) => r.supplier_id === x.id).length : 0;
  formDialog({
    title: x ? 'Editar fornecedor' : 'Novo fornecedor',
    fields: [
      { name: 'name', label: 'Nome', value: x && x.name, required: true, placeholder: 'Ex.: Imobiliária, contador, faxina' },
      { name: 'pix_type', label: 'Chave PIX', type: 'select', value: (x && x.pix_type) || '', options: [['', 'Sem PIX cadastrado'], ...Object.entries(PIX_KINDS).map(([v, label]) => [v, label[0].toUpperCase() + label.slice(1)])] },
      { name: 'pix_key', label: 'Chave', value: x && x.pix_key ? fmtPix(x) : '', placeholder: 'Cole ou digite a chave', hint: 'CPF, CNPJ e celular podem vir com pontuação. CPF e CNPJ têm os dígitos conferidos.' },
      { name: 'pix_holder', label: 'Titular da conta', value: x && x.pix_holder, placeholder: 'Nome que o banco mostra ao pagar', hint: 'Opcional. Serve para conferir, na hora do PIX, se o dinheiro vai para quem deve.' },
      { name: 'note', label: 'Observação', type: 'textarea', value: x && x.note },
    ],
    onSubmit: async (v) => {
      if (x) return api('PATCH', `/suppliers/${x.id}`, v);
      const { id } = await api('POST', '/suppliers', v);
      if (onCreated) await onCreated(id);
    },
    onDelete: x ? () => api('DELETE', `/suppliers/${x.id}`) : null,
    deleteLabel: used ? `Excluir fornecedor (sai de ${used} pagamento${used > 1 ? 's' : ''})` : 'Excluir fornecedor',
  });
}

function suppliersDialog() {
  const edit = (x) => {
    dlg.close();
    supplierDialog(x);
  };
  const dlg = el(
    'dialog',
    { class: 'modal item' },
    el(
      'header',
      { class: 'item-head' },
      el('h2', null, 'Fornecedores'),
      el('div', { class: 'item-actions' }, el('button', { class: 'btn primary', type: 'button', onclick: () => edit(null) }, '+ Novo')),
      el('button', { class: 'icon', type: 'button', 'aria-label': 'Fechar', title: 'Fechar', onclick: () => dlg.close() }, '✕')
    ),
    el('p', { class: 'hint' }, 'Quem recebe os pagamentos. A chave PIX fica guardada aqui e aparece no pagamento do mês, pronta para copiar. Toda troca de chave vai para as novidades.'),
    state.suppliers.length === 0 && el('p', { class: 'hint' }, 'Nenhum fornecedor ainda.'),
    el(
      'ul',
      { class: 'supplier-list' },
      state.suppliers.map((x) => {
        const used = state.recurrences.filter((r) => r.supplier_id === x.id).map((r) => r.title);
        return el(
          'li',
          null,
          el(
            'div',
            { class: 'supplier-main' },
            el('strong', null, x.name),
            el('span', { class: 'hint' }, x.pix_key ? `PIX (${PIX_KINDS[x.pix_type]}): ${fmtPix(x)}${x.pix_holder ? ` · ${x.pix_holder}` : ''}` : 'Sem PIX cadastrado'),
            el('span', { class: 'hint' }, used.length ? `Usado em: ${used.join(', ')}` : 'Ainda não usado em nenhum pagamento')
          ),
          x.pix_key && el('button', { class: 'btn', type: 'button', onclick: () => copyPix(x) }, 'Copiar chave'),
          el('button', { class: 'btn', type: 'button', onclick: () => edit(x) }, 'Editar')
        );
      })
    )
  );
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

// Pagamento que não se repete (uma parcela de projeto, um serviço pontual), no mesmo esquema dos mensais.
function oneOffDialog(t) {
  if (!state.categories.length) return toast('Crie uma categoria no quadro de tarefas antes.');
  const people = state.users.filter((u) => u.active || (t && t.assignees.includes(u.id)));
  // Categoria no quadro: a dos pagamentos, se houver uma assim chamada; senão a da primeira recorrência.
  const guess = (state.categories.find((c) => /pagament|financ/i.test(c.name)) || state.categories.find((c) => state.recurrences[0] && c.id === state.recurrences[0].category_id) || state.categories[0]).id;
  const paid = t && paidInfo(t);
  formDialog({
    title: t ? 'Editar pagamento avulso' : 'Novo pagamento avulso',
    submit: t ? 'Salvar' : 'Lançar pagamento',
    fields: [
      { name: 'title', label: 'O que é', value: t ? t.title : '', required: true, placeholder: 'Ex.: Projeto de arquitetura — parcela 2/4' },
      {
        name: 'supplier_id',
        label: 'Fornecedor',
        type: 'select',
        numeric: true,
        value: (t && t.supplier_id) || 0,
        options: [[0, '— Nenhum —'], ...state.suppliers.map((x) => [x.id, x.pix_key ? `${x.name} · PIX ${PIX_KINDS[x.pix_type]}` : `${x.name} · sem PIX`])],
        hint: state.suppliers.length ? 'Com PIX cadastrado, a chave aparece no pagamento, pronta para copiar.' : 'Nenhum fornecedor cadastrado ainda: cadastre em Fornecedores.',
      },
      { name: 'amount', label: 'Valor (R$)', value: t && t.amount_cents ? fmtAmount(t.amount_cents) : '', placeholder: '0,00', inputMode: 'decimal', hint: 'Opcional. O valor efetivamente pago é informado ao registrar o pagamento.' },
      { name: 'due_date', label: 'Vencimento', type: 'date', value: t ? t.due_date : today(), required: true },
      { name: 'method', label: 'Forma de pagamento', type: 'select', value: t && t.has_boleto ? 'boleto' : 'pix', options: [['pix', 'PIX ou transferência'], ['boleto', 'Boleto']] },
      { name: 'assignees', label: 'Responsáveis', type: 'checks', value: t ? t.assignees : [me.id], options: people.map((u) => [u.id, u.name]) },
      { name: 'remind', label: 'Lembretes por e-mail aos responsáveis', type: 'checks', value: t ? t.remind || [] : [3, 0, -1], options: REMINDERS },
      { name: 'category_id', label: 'Categoria no quadro', type: 'select', numeric: true, value: t ? t.category_id : guess, options: state.categories.map((c) => [c.id, c.name]) },
      { name: 'description', label: 'Observação', type: 'textarea', value: t ? t.description : '' },
    ],
    onSubmit: async ({ amount, method, supplier_id, category_id, assignees, description, ...v }) => {
      v.amount_cents = amount.trim() ? parseMoney(amount) : null;
      v.has_boleto = method === 'boleto';
      v.supplier_id = supplier_id || null;
      if (t) {
        await api('PATCH', `/payments/${t.id}`, v);
        await api('PATCH', `/tasks/${t.id}`, { category_id, assignees, description });
        return;
      }
      const { id } = await api('POST', '/payments', { ...v, category_id, assignees, description });
      finUi.selected = `t:${id}`;
      requestAnimationFrame(revealPanel);
    },
    onDelete: t ? () => api('DELETE', `/tasks/${t.id}`) : null,
    deleteLabel: paid && paid.expense ? 'Excluir pagamento (o gasto fica na conta corrente)' : 'Excluir pagamento',
  });
}

// A chave PIX de quem recebe, dentro do passo "Pagamento" do mês.
function pixBox(r) {
  const x = r && r.supplier_id ? supplierById(r.supplier_id) : null;
  if (x && x.pix_key) {
    return el(
      'div',
      { class: 'pay-pix' },
      el(
        'div',
        { class: 'pay-pix-main' },
        el('span', { class: 'hint' }, `PIX de ${x.name} · ${PIX_KINDS[x.pix_type]}`),
        el('strong', { class: 'pay-pix-key' }, fmtPix(x)),
        x.pix_holder && el('span', { class: 'hint' }, `Titular: ${x.pix_holder}`)
      ),
      el('button', { class: 'btn', type: 'button', onclick: () => copyPix(x) }, 'Copiar chave')
    );
  }
  if (!r || r.has_boleto) return null; // pagamento por boleto sem PIX guardado: nada a mostrar
  return el(
    'div',
    { class: 'pay-pix missing' },
    el('span', { class: 'hint' }, x ? `${x.name} ainda não tem chave PIX cadastrada.` : 'Este pagamento é por PIX, mas ainda não tem fornecedor com a chave cadastrada.'),
    el(
      'div',
      { class: 'pay-pix-actions' },
      x
        ? el('button', { class: 'btn', type: 'button', onclick: () => supplierDialog(x) }, 'Cadastrar a chave')
        : el('button', { class: 'btn', type: 'button', onclick: () => supplierDialog(null, (id) => api('PATCH', r.oneOff ? `/payments/${r.task.id}` : `/recurrences/${r.id}`, { supplier_id: id })) }, 'Cadastrar fornecedor'),
      !x && state.suppliers.length > 0 && el('button', { class: 'linklike', type: 'button', onclick: () => (r.oneOff ? oneOffDialog(r.task) : recurrenceDialog(r)) }, 'ou escolher um já cadastrado')
    )
  );
}

function recurrencesDialog() {
  const edit = (r) => {
    dlg.close();
    recurrenceDialog(r);
  };
  const dlg = el(
    'dialog',
    { class: 'modal item' },
    el(
      'header',
      { class: 'item-head' },
      el('h2', null, 'Pagamentos recorrentes'),
      el('button', { class: 'btn primary', type: 'button', onclick: () => edit(null) }, '+ Nova'),
      el('button', { class: 'icon', type: 'button', 'aria-label': 'Fechar', title: 'Fechar', onclick: () => dlg.close() }, '✕')
    ),
    el('p', { class: 'hint' }, 'Contas com data certa. Cada vencimento vira um pagamento no Financeiro (e uma tarefa no quadro) alguns dias antes.'),
    state.recurrences.length === 0 && el('p', { class: 'hint' }, 'Nenhuma ainda. Comece pelo aluguel e pelo condomínio.'),
    el(
      'ul',
      { class: 'mention-list' },
      state.recurrences.map((r) => {
        const cat = state.categories.find((c) => c.id === r.category_id);
        return el(
          'li',
          null,
          el(
            'button',
            { type: 'button', onclick: () => edit(r) },
            el('strong', null, r.title, r.amount_cents ? ` · ${money(r.amount_cents)}` : ''),
            el(
              'span',
              { class: 'excerpt' },
              [
                r.active ? (r.next_due ? `Próximo vencimento: ${r.next_due.split('-').reverse().join('/')}` : 'Sem próximo vencimento') : 'Pausada',
                (INTERVALS.find(([n]) => n === r.interval_months) || [])[1].toLowerCase(),
                cat && cat.name,
                r.assignees.map((id) => (userById(id) || {}).name).filter(Boolean).join(', ') || 'sem responsável',
                r.has_boleto ? 'boleto' : 'PIX',
                (supplierById(r.supplier_id) || {}).name,
                r.remind.length ? `${r.remind.length} lembrete(s)` : 'sem lembrete',
              ].filter(Boolean).join(' · ')
            )
          )
        );
      })
    ),
    el(
      'div',
      { class: 'mail-status' },
      el(
        'p',
        { class: 'hint' },
        state.mail_enabled
          ? 'Envio de e-mail configurado: os lembretes saem a partir das 8h, para os responsáveis de cada pagamento. Atraso avisa todos os sócios.'
          : 'O envio de e-mail ainda não está configurado no servidor. Os pagamentos são abertos normalmente, mas nenhum lembrete é enviado.'
      ),
      state.mail_enabled &&
        me.is_admin &&
        el(
          'button',
          {
            class: 'btn',
            type: 'button',
            onclick: async (e) => {
              const button = e.currentTarget;
              button.disabled = true;
              try {
                const { to } = await api('POST', '/mail/test', {});
                button.textContent = `Teste enviado para ${to}`;
              } catch (ex) {
                button.disabled = false;
                button.textContent = 'Enviar e-mail de teste';
                dlg.querySelector('.form-error').textContent = ex.message;
              }
            },
          },
          'Enviar e-mail de teste'
        ),
      el('p', { class: 'form-error', role: 'alert' })
    )
  );
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

// ---------- financeiro: pagamentos mês a mês ----------
// Cada vencimento de uma recorrência é o pagamento de um mês: boleto → pagamento → comprovante.

const finUi = { area: location.hash === '#conta' ? 'ledger' : 'payments', selected: null, draft: null, scrollLeft: null, reveal: null };
const PAY_MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const TONES = { previsto: 'Previsto', aberto: 'Sem registro', boleto: 'Aguardando boleto', pagar: 'A pagar', atrasado: 'Atrasado', semComprovante: 'Pago, falta comprovante', pago: 'Pago', concluido: 'Concluído' };

const ymLabel = (ym) => `${PAY_MONTHS[Number(ym.slice(5, 7)) - 1]}/${ym.slice(0, 4)}`;
const ymIndex = (ym) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1;
const ymAdd = (ym, n) => `${Math.floor((ymIndex(ym) + n) / 12)}-${String(((ymIndex(ym) + n) % 12) + 1).padStart(2, '0')}`;
const dayMonth = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const fmtAmount = (cents) => (cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 });
const docsOf = (t, kind) => t.docs.filter((d) => d.kind === kind);
const recurrenceOf = (t) => state.recurrences.find((r) => r.id === t.recurrence_id);
// Pagamento: um mês de uma recorrência ou um pagamento avulso.
const isPayment = (t) => t.recurrence_id != null || t.is_payment;
// Condições de um pagamento: as da recorrência, ou as do próprio pagamento avulso (mesmo formato).
const payTerms = (t) =>
  t.recurrence_id != null ? recurrenceOf(t) : { oneOff: true, task: t, title: t.title, has_boleto: !!t.has_boleto, remind: t.remind || [], supplier_id: t.supplier_id, amount_cents: t.amount_cents };
const paymentOfExpense = (e) => state.tasks.find((t) => t.expense_id === e.id && isPayment(t));
const paymentMonth = (t) => (t.occurrence_date || t.due_date || '').slice(0, 7);

function shiftDays(iso, n) {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Como o mês foi pago: por um sócio (gasto na conta corrente), pela conta da empresa,
// ou só marcado como concluído no quadro, sem registro de pagamento.
function paidInfo(t) {
  const e = t.expense_id && state.expenses.find((x) => x.id === t.expense_id);
  if (e) return { expense: e, amount: e.amount_cents, date: e.date, by: (userById(e.paid_by) || {}).name || 'alguém' };
  if (t.paid_company) return { company: true, amount: t.paid_amount_cents, date: t.paid_date, by: 'conta da empresa' };
  if (t.status === 'done') return { bare: true };
  return null;
}

function payTone(t) {
  const paid = paidInfo(t);
  if (paid) return paid.bare ? 'concluido' : docsOf(t, 'comprovante').length ? 'pago' : 'semComprovante';
  if (t.due_date && t.due_date < today()) return 'atrasado';
  const r = payTerms(t);
  return r && r.has_boleto && !docsOf(t, 'boleto').length ? 'boleto' : 'pagar';
}

// Vencimento da recorrência que cai no mês dado (mesmo dia do primeiro; em mês curto, o último dia).
function occurrenceIn(r, ym) {
  const diff = ymIndex(ym) - ymIndex(r.first_due.slice(0, 7));
  if (diff < 0 || diff % r.interval_months) return null;
  const last = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
  return `${ym}-${String(Math.min(Number(r.first_due.slice(8, 10)), last)).padStart(2, '0')}`;
}

// O que há num mês de uma recorrência: o pagamento aberto, um vencimento ainda sem pagamento, ou nada.
function payCell(r, ym) {
  const t = state.tasks.find((x) => x.recurrence_id === r.id && paymentMonth(x) === ym);
  if (t) return { key: `t:${t.id}`, task: t, rec: r, tone: payTone(t) };
  const due = r.active ? occurrenceIn(r, ym) : null;
  return due ? { key: `p:${r.id}:${due}`, rec: r, due, tone: due > today() ? 'previsto' : 'aberto' } : null;
}

function selectedPayment() {
  const k = finUi.selected || '';
  if (k.startsWith('t:')) {
    const t = taskById(Number(k.slice(2)));
    return t && isPayment(t) ? { key: k, task: t, rec: payTerms(t), tone: payTone(t) } : null;
  }
  if (k.startsWith('p:')) {
    const [, id, due] = k.split(':');
    const r = state.recurrences.find((x) => x.id === Number(id));
    return r ? payCell(r, due.slice(0, 7)) : null; // depois de aberto, vira o próprio pagamento
  }
  return null;
}

// No celular o painel fica abaixo da grade: leva a tela até ele.
function revealPanel() {
  requestAnimationFrame(() => {
    const p = root.querySelector('.pay-panel');
    if (p && p.getBoundingClientRect().top > innerHeight * 0.65) p.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

function openPayment(t, toComments = false) {
  view = 'ledger';
  finUi.area = 'payments';
  finUi.selected = `t:${t.id}`;
  finUi.reveal = t.recurrence_id != null ? paymentMonth(t) : null; // a linha do tempo rola até o mês do pagamento
  history.replaceState(null, '', '#pagamentos');
  render();
  if (!toComments) return revealPanel();
  requestAnimationFrame(() => {
    const c = root.querySelector('.pay-comments');
    if (c) c.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
}

// Conversa de cada pagamento aberto no painel (a mesma da tarefa do mês). O bloco é criado uma vez e
// reaproveitado a cada redesenho da tela, para não perder o que está sendo escrito.
const payThreads = new Map();
function prunePaymentThreads(keepId = null, all = false) {
  for (const [id, th] of payThreads) {
    if (!all && (id === keepId || th.hasDraft())) continue; // rascunho não enviado sobrevive à troca de mês
    th.dispose();
    payThreads.delete(id);
  }
}

function paymentThread(t) {
  prunePaymentThreads(t.id);
  let th = payThreads.get(t.id);
  if (!th) {
    const thread = commentThread({ kind: 'task', id: t.id });
    const node = el(
      'section',
      {
        class: 'pay-comments',
        'aria-label': 'Comentários',
        // Arquivo solto aqui vai para o comentário, não para boleto ou comprovante.
        ondragover: (ev) => hasFiles(ev) && ev.preventDefault(),
        ondrop: (ev) => {
          if (!hasFiles(ev)) return;
          ev.preventDefault();
          thread.addFiles(ev.dataTransfer.files);
        },
      },
      el('h3', null, 'Comentários'),
      thread.list,
      thread.form
    );
    // Menções contam como vistas quando a conversa aparece de fato na tela.
    let watcher = null;
    const watch = () => {
      if (watcher) watcher.disconnect();
      watcher = new IntersectionObserver((entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        watcher.disconnect();
        api('POST', '/comments/seen', { kind: 'task', id: t.id })
          .then(() => state.mentions.some((m) => m.kind === 'task' && m.target_id === t.id) && refresh(true))
          .catch(() => {});
      });
      watcher.observe(node);
    };
    th = {
      ...thread,
      node,
      count: t.comments,
      watch,
      dispose: () => {
        if (watcher) watcher.disconnect();
        thread.dispose();
      },
    };
    payThreads.set(t.id, th);
    thread.load(true);
    watch();
  } else if (th.count !== t.comments) {
    th.count = t.comments;
    th.load(true);
    th.watch();
  }
  return th.node;
}

// A linha do tempo rola dentro da seção, com a coluna dos nomes parada. A tela é redesenhada a cada
// atualização, então a posição da rolagem é guardada e reposta; na primeira vez, abre no mês atual.
function payScrollTo(ym, smooth = false) {
  const sc = root.querySelector('.pay-scroll');
  const col = sc && sc.querySelector(`.pay-month[data-ym="${ym}"]`);
  if (!col) return;
  const first = sc.querySelector('.pay-corner').offsetWidth;
  sc.scrollTo({ left: col.offsetLeft - first, behavior: smooth ? 'smooth' : 'auto' });
}

function restorePayScroll() {
  const sc = root.querySelector('.pay-scroll');
  if (!sc) return;
  const first = sc.querySelector('.pay-corner').offsetWidth;
  const now = today().slice(0, 7);
  if (finUi.scrollLeft == null) {
    // Havendo espaço para três meses, o anterior fica à vista antes do atual.
    const col = sc.querySelector('.pay-month');
    const roomy = col && sc.clientWidth - first >= col.offsetWidth * 3;
    payScrollTo(roomy && sc.querySelector(`.pay-month[data-ym="${ymAdd(now, -1)}"]`) ? ymAdd(now, -1) : now);
  } else {
    sc.scrollLeft = finUi.scrollLeft;
  }
  if (finUi.reveal) {
    const col = sc.querySelector(`.pay-month[data-ym="${finUi.reveal}"]`);
    if (col && (col.offsetLeft - first < sc.scrollLeft || col.offsetLeft + col.offsetWidth > sc.scrollLeft + sc.clientWidth)) payScrollTo(finUi.reveal);
    finUi.reveal = null;
  }
  finUi.scrollLeft = sc.scrollLeft;
}

function finSwitch() {
  const opt = (area, label, hash) =>
    el(
      'button',
      {
        type: 'button',
        class: finUi.area === area ? 'on' : null,
        'aria-pressed': String(finUi.area === area),
        onclick: () => {
          finUi.area = area;
          history.replaceState(null, '', hash);
          render();
        },
      },
      label
    );
  return el('div', { class: 'seg', role: 'group', 'aria-label': 'Área do financeiro' }, opt('payments', 'Pagamentos', '#pagamentos'), opt('ledger', 'Conta corrente dos sócios', '#conta'));
}

let payPicker = null;
// Um único seletor de arquivos, fora da área redesenhada: a tela pode se atualizar enquanto a pessoa escolhe.
function pickPaymentFiles(taskId, kind) {
  if (!payPicker) {
    payPicker = el('input', { type: 'file', multiple: true, hidden: true });
    document.body.append(payPicker);
  }
  payPicker.value = '';
  payPicker.onchange = () => {
    const files = [...payPicker.files];
    payPicker.value = '';
    sendFiles(`/payments/${taskId}/files?kind=${kind}`, files);
  };
  payPicker.click();
}

function docSlot(t, kind, hint) {
  const docs = docsOf(t, kind);
  return el(
    'div',
    {
      class: 'pay-slot',
      ondragover: (ev) => {
        if (!hasFiles(ev)) return;
        ev.preventDefault();
        ev.currentTarget.classList.add('drop-here');
      },
      ondragleave: (ev) => {
        if (!ev.currentTarget.contains(ev.relatedTarget)) ev.currentTarget.classList.remove('drop-here');
      },
      ondrop: (ev) => {
        if (!hasFiles(ev)) return;
        ev.preventDefault();
        ev.currentTarget.classList.remove('drop-here');
        sendFiles(`/payments/${t.id}/files?kind=${kind}`, ev.dataTransfer.files);
      },
    },
    docs.map((f) =>
      el(
        'div',
        { class: 'pay-doc' },
        lineIcon('M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z', 'M14 3v5h5'),
        el('a', { href: `/api/payment-files/${f.id}`, target: '_blank', rel: 'noopener', 'data-pdf': isPdfName(f.name) ? f.name : null }, f.name),
        el('span', { class: 'hint' }, fmtSize(f.size)),
        (f.uploaded_by === me.id || me.is_admin) &&
          el(
            'button',
            {
              class: 'linklike',
              type: 'button',
              'aria-label': `Remover ${kind} ${f.name}`,
              onclick: () => confirm(`Remover "${f.name}"?`) && act(() => api('DELETE', `/payment-files/${f.id}`)),
            },
            'Remover'
          )
      )
    ),
    !docs.length && hint && el('span', { class: 'hint' }, hint),
    el('button', { class: 'pay-attach', type: 'button', onclick: () => pickPaymentFiles(t.id, kind) }, docs.length ? '+ Anexar outro arquivo' : `Anexar ${kind}`)
  );
}

// Arquivos soltos em cima de um mês (na grade ou no painel, fora dos espaços de boleto e comprovante):
// pergunta de que tipo são e anexa. Se o mês ainda não foi aberto, abre antes.
const guessDocKind = (name, fallback) => (/boleto|fatura|cobran/i.test(name) ? 'boleto' : /comprov|recibo|pix|pagamento|transfer/i.test(name) ? 'comprovante' : fallback);
const DOC_KINDS = [['boleto', 'Boleto'], ['comprovante', 'Comprovante']];

function dropOnPayment(cell, list) {
  const files = [...list];
  if (!files.length) return;
  const { rec: r, task: t } = cell;
  finUi.selected = cell.key;
  render();
  const title = t ? t.title : `${r.title} — ${ymLabel(cell.due.slice(0, 7))}`;
  // Palpite: enquanto falta o boleto de um mês em aberto, é boleto; depois disso, comprovante.
  const fallback = r && r.has_boleto && !(t && (docsOf(t, 'boleto').length || paidInfo(t))) ? 'boleto' : 'comprovante';
  const kinds = files.map((f) => guessDocKind(f.name, fallback));
  const send = async (chosen) => {
    dlg.close();
    try {
      const id = t ? t.id : (await api('POST', `/recurrences/${r.id}/open`, { due: cell.due })).id;
      finUi.selected = `t:${id}`;
      for (const [kind] of DOC_KINDS) {
        const part = files.filter((_, i) => chosen[i] === kind);
        if (part.length) await sendFiles(`/payments/${id}/files?kind=${kind}`, part);
      }
    } catch (e) {
      toast(e.message);
      await refresh(true);
    }
  };
  const one = files.length === 1;
  const dlg = el(
    'dialog',
    { class: 'modal doc-ask' },
    el('h2', null, one ? 'Que documento é este?' : 'Que documentos são estes?'),
    el('p', null, one ? el('strong', null, files[0].name) : `${files.length} arquivos`, ` para ${title}.`, !t && ' Este mês ainda não foi aberto: será aberto ao anexar.'),
    !one &&
      el(
        'ul',
        null,
        files.map((f, i) => {
          const seg = el(
            'div',
            { class: 'seg small', role: 'group', 'aria-label': `Tipo de ${f.name}` },
            DOC_KINDS.map(([kind, label]) =>
              el(
                'button',
                {
                  type: 'button',
                  class: kinds[i] === kind ? 'on' : null,
                  'aria-pressed': String(kinds[i] === kind),
                  onclick: () => {
                    kinds[i] = kind;
                    [...seg.children].forEach((b, k) => {
                      b.classList.toggle('on', DOC_KINDS[k][0] === kind);
                      b.setAttribute('aria-pressed', String(DOC_KINDS[k][0] === kind));
                    });
                  },
                },
                label
              )
            )
          );
          return el('li', null, el('span', null, f.name), seg);
        })
      ),
    el(
      'div',
      { class: 'modal-actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, 'Cancelar'),
      el('span', { class: 'spacer' }),
      one
        ? DOC_KINDS.map(([kind, label]) => el('button', { class: `btn${kind === kinds[0] ? ' primary' : ''}`, type: 'button', autofocus: kind === kinds[0], onclick: () => send([kind]) }, label))
        : el('button', { class: 'btn primary', type: 'button', autofocus: true, onclick: () => send(kinds) }, `Anexar ${files.length} arquivos`)
    )
  );
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

// Torna um elemento (mês da grade, painel) um alvo para soltar arquivos.
const paymentDrop = (cell) => ({
  ondragover: (ev) => {
    if (!hasFiles(ev)) return;
    // Sobre um espaço de boleto ou comprovante, quem recebe é o espaço (sem pergunta).
    if (ev.defaultPrevented) return ev.currentTarget.classList.remove('drop-here');
    ev.preventDefault();
    ev.currentTarget.classList.add('drop-here');
  },
  ondragleave: (ev) => {
    if (!ev.currentTarget.contains(ev.relatedTarget)) ev.currentTarget.classList.remove('drop-here');
  },
  ondrop: (ev) => {
    ev.currentTarget.classList.remove('drop-here');
    if (!hasFiles(ev) || ev.defaultPrevented) return; // já tratado por um espaço de documento
    ev.preventDefault();
    dropOnPayment(cell, ev.dataTransfer.files);
  },
});

// O que a pessoa digitou no painel sobrevive ao redesenho da tela (até mudar de mês ou o mês mudar).
function payDraft(t) {
  const base = `${t.id}|${t.amount_cents}|${t.due_date}`;
  if (!finUi.draft || finUi.draft.base !== base) {
    const amount = t.amount_cents ? fmtAmount(t.amount_cents) : '';
    finUi.draft = { base, amount, date: today(), payer: String(me.id), adjust: false, adjAmount: amount, adjDue: t.due_date || '' };
  }
  return finUi.draft;
}

function reminderLines(t, r, paid) {
  if (!state.mail_enabled) return ['O envio de e-mail não está configurado no servidor: nenhum lembrete sai.'];
  if (!r || !r.remind.length) return [r && r.oneOff ? 'Este pagamento está sem lembretes. Edite-o para ligar.' : 'Esta recorrência está sem lembretes. Edite-a para ligar.'];
  if (paid) {
    return paid.bare || docsOf(t, 'comprovante').length
      ? [`Nenhum lembrete pendente: este ${r.oneOff ? 'pagamento' : 'mês'} está completo.`]
      : ['No dia seguinte ao pagamento: pede o comprovante a quem pagou (uma vez só).'];
  }
  const who = t.assignees.map((id) => (userById(id) || {}).name).filter(Boolean).join(', ') || 'todos os sócios';
  const missing = r.has_boleto && !docsOf(t, 'boleto').length;
  const before = r.remind.filter((o) => o >= 0).sort((a, b) => b - a);
  const lines = [];
  if (before.length) {
    const when = before.map((o) => (o === 0 ? `no dia (${dayMonth(t.due_date)})` : o === 1 ? 'na véspera' : `${o} dias antes`)).join(', ');
    lines.push(`${when[0].toUpperCase()}${when.slice(1)}: lembra ${who} de pagar${missing ? ' e avisa que o boleto ainda não foi anexado' : ''}.`);
  }
  if (r.remind.includes(-1)) lines.push('Um dia depois, se não constar como pago: avisa todos os sócios.');
  return lines;
}

function paymentPanel(sel) {
  if (!sel) return el('aside', { class: 'pay-panel', 'aria-label': 'Pagamento selecionado' }, el('p', { class: 'hint' }, 'Escolha um mês na grade ou um pagamento avulso para ver o boleto, o pagamento e o comprovante.'));
  const r = sel.rec;
  const head = (title, meta) =>
    el(
      'div',
      { class: 'pay-panel-head' },
      el('div', null, el('h2', null, title), el('span', { class: 'hint' }, meta)),
      el('span', { class: `pay-badge t-${sel.tone}` }, TONES[sel.tone])
    );

  // Vencimento ainda sem pagamento aberto (futuro, ou antigo que nunca foi registrado).
  if (!sel.task) {
    const future = sel.tone === 'previsto';
    return el(
      'aside',
      { class: 'pay-panel', 'aria-label': 'Pagamento selecionado', ...paymentDrop(sel) },
      head(`${r.title} — ${ymLabel(sel.due.slice(0, 7))}`, `Vencimento em ${fmtDate(sel.due)}`),
      el(
        'p',
        null,
        future
          ? `O pagamento deste mês é aberto sozinho ${r.lead_days} dias antes do vencimento (em ${fmtDate(shiftDays(sel.due, -r.lead_days))}). ${r.has_boleto ? 'Se o boleto já chegou' : 'Se vai pagar adiantado'}, dá para abrir agora.`
          : `Não há pagamento registrado para este vencimento. Abra o mês para registrar quem pagou e anexar ${r.has_boleto ? 'o boleto e o comprovante' : 'o comprovante'}. Vencido há mais de uma semana, não dispara lembrete.`
      ),
      el(
        'button',
        {
          class: 'btn primary',
          type: 'button',
          onclick: () =>
            act(async () => {
              const { id } = await api('POST', `/recurrences/${r.id}/open`, { due: sel.due });
              finUi.selected = `t:${id}`;
            }),
        },
        future ? 'Abrir este mês agora' : 'Abrir este mês'
      )
    );
  }

  const t = sel.task;
  const paid = paidInfo(t);
  const d = payDraft(t);
  const needsBoleto = (r && r.has_boleto) || docsOf(t, 'boleto').length > 0;
  const people = state.users.filter((u) => u.active);
  let n = 0;
  const step = (done, title, ...body) => {
    n += 1;
    return el('li', { class: `pay-step${done ? ' done' : ''}` }, el('span', { class: 'pay-num', 'aria-hidden': 'true' }, done ? '✓' : String(n)), el('div', { class: 'pay-step-body' }, el('strong', null, title), body));
  };
  const field = (label, input) => el('label', { class: 'pay-field' }, label, input);
  const bind = (key) => (e) => {
    d[key] = e.currentTarget.value;
  };
  const payHint = el('span', { class: 'hint' });
  const setHint = () => {
    const u = userById(Number(d.payer));
    payHint.textContent =
      d.payer === 'empresa' ? 'Pago pela conta da empresa: fica registrado aqui, mas não entra na conta corrente dos sócios.' : `Entra na conta corrente em nome de ${u ? u.name : 'quem pagou'}, para o acerto entre os sócios.`;
  };
  setHint();

  const register = (e) => {
    let cents;
    try {
      cents = parseMoney(d.amount);
    } catch (ex) {
      return toast(ex.message);
    }
    if (!d.date) return toast('Informe a data do pagamento.');
    e.currentTarget.disabled = true;
    return act(async () => {
      if (d.payer === 'empresa') await api('PATCH', `/payments/${t.id}`, { paid_company: true, paid_amount_cents: cents, paid_date: d.date });
      else await api('POST', '/expenses', { date: d.date, description: t.title, amount_cents: cents, paid_by: Number(d.payer), task_id: t.id });
      finUi.draft = null;
    });
  };
  const saveAdjust = (e) => {
    let cents = null;
    try {
      if (d.adjAmount.trim()) cents = parseMoney(d.adjAmount);
    } catch (ex) {
      return toast(ex.message);
    }
    if (!d.adjDue) return toast('Informe o vencimento.');
    e.currentTarget.disabled = true;
    return act(async () => {
      await api('PATCH', `/payments/${t.id}`, { amount_cents: cents, due_date: d.adjDue });
      finUi.draft = null;
      toast('Ajuste salvo. Os lembretes seguem o novo vencimento.');
    });
  };
  const undo = () => {
    if (paid.expense) {
      if (!confirm(`Desfazer o pagamento? O gasto de ${money(paid.amount)} em nome de ${paid.by} sai da conta corrente e o mês volta a ficar em aberto.`)) return;
      return act(() => api('DELETE', `/expenses/${paid.expense.id}`));
    }
    if (!confirm(paid.company ? 'Desfazer o pagamento? O mês volta a ficar em aberto.' : 'Reabrir este mês?')) return;
    return act(() => (paid.company ? api('PATCH', `/payments/${t.id}`, { paid_company: false }) : api('PATCH', `/tasks/${t.id}`, { status: 'todo' })));
  };
  const canUndo = !paid || !paid.expense || canEditExpense(paid.expense);
  const names = t.assignees.map((id) => (userById(id) || {}).name).filter(Boolean).join(', ');

  return el(
    'aside',
    { class: 'pay-panel', 'aria-label': 'Pagamento selecionado', ...paymentDrop(sel) },
    head(t.title, [t.due_date ? `Vence em ${fmtDate(t.due_date)}` : 'Sem vencimento', `responsável: ${names || 'ninguém'}`].join(' · ')),
    el(
      'div',
      { class: 'pay-links' },
      r && r.oneOff && el('button', { class: 'linklike', type: 'button', onclick: () => oneOffDialog(t) }, 'Editar pagamento'),
      el('button', { class: 'linklike', type: 'button', title: 'Descrição, dependências e edição da tarefa', onclick: () => taskView(t) }, r && r.oneOff ? 'Abrir a tarefa' : 'Abrir a tarefa deste mês')
    ),
    !paid &&
      !(r && r.oneOff) &&
      el(
        'details',
        {
          class: 'pay-adjust',
          open: d.adjust,
          ontoggle: (e) => {
            d.adjust = e.currentTarget.open;
          },
        },
        el('summary', null, 'Ajustar valor ou vencimento deste mês'),
        el(
          'div',
          { class: 'pay-fields' },
          field('Valor previsto (R$)', el('input', { type: 'text', inputMode: 'decimal', placeholder: 'sem valor', value: d.adjAmount, oninput: bind('adjAmount') })),
          field('Vencimento', el('input', { type: 'date', value: d.adjDue, oninput: bind('adjDue') }))
        ),
        el('span', { class: 'hint' }, 'Vale só para este mês (o valor conferido no boleto, por exemplo) e reajusta os lembretes.'),
        el('button', { class: 'btn', type: 'button', onclick: saveAdjust }, 'Salvar ajuste')
      ),
    el(
      'ol',
      { class: 'pay-steps' },
      needsBoleto && step(docsOf(t, 'boleto').length > 0, 'Boleto', docSlot(t, 'boleto', paid ? 'Nenhum boleto foi anexado.' : 'Quando o boleto chegar, anexe aqui. Ele confirma o valor e o vencimento deste mês.')),
      step(
        !!paid,
        'Pagamento',
        paid
          ? el(
              'div',
              { class: 'pay-paid' },
              paid.bare ? el('span', null, 'Concluído no quadro, sem registro de pagamento.') : el('span', null, `${money(paid.amount)} · pago ${paid.company ? 'pela conta da empresa' : `por ${paid.by}`} em ${fmtDate(paid.date)}`),
              !paid.bare &&
                el('span', { class: 'hint' }, paid.company ? 'Não entrou na conta corrente dos sócios.' : `Lançado na conta corrente em nome de ${paid.by}${paid.expense.settled_at ? ' (já acertado)' : ''}.`),
              canUndo
                ? el('button', { class: 'linklike', type: 'button', onclick: undo }, paid.bare ? 'Reabrir o mês' : 'Desfazer o registro')
                : el('span', { class: 'hint' }, paid.expense.settled_at ? 'Este gasto já entrou em um acerto: só um admin pode desfazer.' : 'Só quem lançou, quem pagou ou um admin pode desfazer.')
            )
          : el(
              'div',
              { class: 'pay-form' },
              pixBox(r),
              el(
                'div',
                { class: 'pay-fields three' },
                field('Valor pago (R$)', el('input', { type: 'text', inputMode: 'decimal', placeholder: '0,00', value: d.amount, oninput: bind('amount') })),
                field('Data', el('input', { type: 'date', value: d.date, max: today(), oninput: bind('date') })),
                field(
                  'Quem pagou',
                  el(
                    'select',
                    {
                      onchange: (e) => {
                        d.payer = e.currentTarget.value;
                        setHint();
                      },
                    },
                    people.map((u) => el('option', { value: String(u.id), selected: d.payer === String(u.id) }, u.name)),
                    el('option', { value: 'empresa', selected: d.payer === 'empresa' }, 'Conta da empresa')
                  )
                )
              ),
              payHint,
              el('button', { class: 'btn primary', type: 'button', onclick: register }, 'Registrar pagamento')
            )
      ),
      step(docsOf(t, 'comprovante').length > 0, 'Comprovante', docSlot(t, 'comprovante', paid ? (paid.bare ? '' : 'Falta o comprovante deste pagamento.') : 'Pode ser anexado junto com o registro do pagamento ou depois.'))
    ),
    el('div', { class: 'pay-reminders' }, el('h3', null, 'Lembretes por e-mail'), el('ul', null, reminderLines(t, r, paid).map((line) => el('li', null, line)))),
    paymentThread(t)
  );
}

function paymentsView() {
  const now = today().slice(0, 7);
  // Meses à vista: do primeiro vencimento (até dois anos atrás) a seis meses à frente.
  const known = [...state.recurrences.map((r) => r.first_due.slice(0, 7)), ...state.tasks.filter((t) => t.recurrence_id != null).map(paymentMonth).filter(Boolean)];
  const firstYm = [ymAdd(now, -1), ...known].reduce((a, b) => (b < a ? b : a));
  const lastYm = [ymAdd(now, 6), ...known.map((ym) => ymAdd(ym, 1))].reduce((a, b) => (b > a ? b : a));
  const months = [];
  for (let ym = firstYm < ymAdd(now, -24) ? ymAdd(now, -24) : firstYm; ym <= lastYm; ym = ymAdd(ym, 1)) months.push(ym);
  const recs = [...state.recurrences].sort((a, b) => Number(b.active) - Number(a.active));
  const pending = state.tasks
    .filter(isPayment)
    .map((t) => ({ t, tone: payTone(t) }))
    .filter((x) => x.tone !== 'pago' && x.tone !== 'concluido')
    .sort((a, b) => (a.t.due_date || '9').localeCompare(b.t.due_date || '9'));
  let sel = selectedPayment();
  if (!sel && pending.length) {
    finUi.selected = `t:${pending[0].t.id}`; // abre no que mais pede atenção
    sel = selectedPayment();
  }
  const move = (n) => () => {
    const sc = root.querySelector('.pay-scroll');
    if (!sc) return;
    if (n === 0) return payScrollTo(now, true);
    sc.scrollBy({ left: n * sc.querySelector('.pay-month').offsetWidth, behavior: 'smooth' });
  };
  const pill = (on, label) => el('span', { class: `pay-pill${on ? ' on' : ''}` }, on ? `✓ ${label}` : label);

  const cell = (r, ym) => {
    const c = payCell(r, ym);
    if (!c) return el('span', { class: 'pay-cell none' }, '—');
    const t = c.task;
    const paid = t && paidInfo(t);
    const amount = t ? (paid && !paid.bare ? paid.amount : t.amount_cents) : r.amount_cents;
    return el(
      'button',
      {
        class: `pay-cell t-${c.tone}${sel && sel.key === c.key ? ' on' : ''}`,
        type: 'button',
        'aria-pressed': String(!!sel && sel.key === c.key),
        'aria-label': `${r.title}, ${ymLabel(ym)}: ${TONES[c.tone]}`,
        ...paymentDrop(c),
        onclick: () => {
          finUi.selected = c.key;
          render();
          revealPanel();
        },
      },
      el('span', { class: 'pay-status' }, TONES[c.tone]),
      el('span', { class: 'pay-amount' }, amount ? money(amount) : 'sem valor'),
      t && !paid && t.due_date && el('span', { class: 'pay-due' }, `vence ${dayMonth(t.due_date)}`),
      t &&
        el(
          'span',
          { class: 'pay-docs' },
          (r.has_boleto || docsOf(t, 'boleto').length > 0) && pill(docsOf(t, 'boleto').length > 0, 'boleto'),
          pill(docsOf(t, 'comprovante').length > 0, 'comprovante'),
          t.comments > 0 && el('span', { class: 'pay-talk', title: `${t.comments} comentário(s)` }, `💬 ${t.comments}`)
        )
    );
  };

  // Avulsos: os em aberto e os resolvidos há pouco; o resto só ao pedir.
  const oneOffs = state.tasks.filter((t) => t.recurrence_id == null && t.is_payment).sort((a, b) => (b.due_date || '').localeCompare(a.due_date || ''));
  const recent = (t) => !['pago', 'concluido'].includes(payTone(t)) || (t.due_date || '') >= shiftDays(today(), -60) || (sel && sel.task === t);
  const shownOneOffs = finUi.allOneOffs ? oneOffs : oneOffs.filter(recent);
  const oneOffRow = (t) => {
    const tone = payTone(t);
    const paid = paidInfo(t);
    const supplier = supplierById(t.supplier_id);
    const on = !!sel && sel.key === `t:${t.id}`;
    const amount = paid && !paid.bare ? paid.amount : t.amount_cents;
    return el(
      'li',
      null,
      el(
        'button',
        {
          class: `pay-oneoff${on ? ' on' : ''}`,
          type: 'button',
          'aria-pressed': String(on),
          ...paymentDrop({ key: `t:${t.id}`, task: t, rec: payTerms(t) }),
          onclick: () => {
            finUi.selected = `t:${t.id}`;
            render();
            revealPanel();
          },
        },
        el(
          'span',
          { class: 'pay-oneoff-main' },
          el('strong', null, t.title),
          el('span', { class: 'hint' }, [supplier && supplier.name, paid && !paid.bare ? `pago em ${fmtDate(paid.date)}` : t.due_date && `vence ${fmtDate(t.due_date)}`].filter(Boolean).join(' · '))
        ),
        el('span', { class: `pay-badge t-${tone}` }, TONES[tone]),
        el('span', { class: 'pay-amount' }, amount ? money(amount) : 'sem valor')
      )
    );
  };
  const oneOffSection = el(
    'section',
    { class: 'pay-oneoffs', 'aria-label': 'Pagamentos avulsos' },
    el(
      'div',
      { class: 'pay-head' },
      el('h2', null, 'Pagamentos avulsos'),
      el('button', { class: 'btn', type: 'button', onclick: () => oneOffDialog(null) }, '+ Avulso')
    ),
    oneOffs.length === 0
      ? el('p', { class: 'hint pay-oneoff-empty' }, 'O que não se repete: uma parcela de projeto, um serviço pontual. Fica aqui, com boleto ou PIX, comprovante e lançamento na conta corrente, como os mensais.')
      : el('ul', null, shownOneOffs.map(oneOffRow)),
    oneOffs.length > shownOneOffs.length &&
      el(
        'button',
        {
          class: 'linklike pay-oneoff-more',
          type: 'button',
          onclick: () => {
            finUi.allOneOffs = true;
            render();
          },
        },
        `Mostrar também os ${oneOffs.length - shownOneOffs.length} pagos há mais de dois meses`
      )
  );

  const summary = [['atrasado', 'atrasado'], ['boleto', 'aguardando boleto'], ['pagar', 'a pagar'], ['semComprovante', 'sem comprovante']]
    .map(([tone, label]) => [tone, label, pending.filter((x) => x.tone === tone).length])
    .filter(([, , count]) => count > 0);

  return el(
    'main',
    { class: 'payments' },
    el(
      'div',
      { class: 'toolbar' },
      finSwitch(),
      el('span', { class: 'spacer' }),
      el(
        'div',
        { class: 'pay-summary' },
        summary.map(([tone, label, count]) => el('span', { class: `pay-badge t-${tone}` }, el('strong', null, String(count)), ` ${label}`)),
        (state.recurrences.length > 0 || oneOffs.length > 0) && !summary.length && el('span', { class: 'pay-badge t-pago' }, 'Tudo em dia')
      )
    ),
    el(
      'div',
      { class: 'toolbar' },
      el('button', { class: 'btn primary', type: 'button', onclick: () => recurrenceDialog(null) }, '+ Pagamento recorrente'),
      el('button', { class: 'btn', type: 'button', onclick: () => oneOffDialog(null) }, '+ Pagamento avulso'),
      state.recurrences.length > 0 && el('button', { class: 'btn', type: 'button', onclick: recurrencesDialog }, 'Recorrências e e-mail'),
      el('button', { class: 'btn', type: 'button', onclick: suppliersDialog }, `Fornecedores${state.suppliers.length ? ` (${state.suppliers.length})` : ''}`),
    ),
    el(
      'div',
      { class: 'pay-layout' },
      el(
        'div',
        { class: 'pay-main' },
        state.recurrences.length === 0
          ? el('p', { class: 'hint pay-grid pay-grid-empty' }, 'Nenhum pagamento recorrente ainda. Cadastre o aluguel e o condomínio: cada mês vira um pagamento com espaço para o boleto, o registro de quem pagou e o comprovante.')
          : el(
            'section',
            { class: 'pay-grid', 'aria-label': 'Pagamentos por mês' },
            el(
              'div',
              { class: 'pay-head' },
              el('h1', null, 'Pagamentos'),
              el(
                'div',
                { class: 'pay-nav', role: 'group', 'aria-label': 'Rolar os meses' },
                el('button', { class: 'btn', type: 'button', 'aria-label': 'Meses anteriores', title: 'Meses anteriores', onclick: move(-1) }, '‹'),
                el('button', { class: 'btn', type: 'button', title: 'Voltar ao mês atual', onclick: move(0) }, 'Hoje'),
                el('button', { class: 'btn', type: 'button', 'aria-label': 'Meses seguintes', title: 'Meses seguintes', onclick: move(1) }, '›')
              )
            ),
            el(
              'div',
              {
                class: 'pay-scroll',
                tabIndex: 0,
                role: 'group',
                'aria-label': 'Linha do tempo dos pagamentos',
                onscroll: (e) => {
                  finUi.scrollLeft = e.currentTarget.scrollLeft;
                },
              },
              el(
                'div',
                { class: 'pay-table', style: { '--pay-n': String(months.length) } },
                el('div', { class: 'pay-corner' }),
                months.map((ym) => el('div', { class: `pay-month${ym === now ? ' now' : ''}`, 'data-ym': ym }, el('span', null, ymLabel(ym)), el('span', { class: 'hint' }, ym === now ? 'mês atual' : ym > now ? 'previsto' : ' '))),
                recs.flatMap((r) => [
                  el(
                    'div',
                    { class: `pay-rowhead${r.active ? '' : ' paused'}` },
                    el('button', { class: 'pay-name', type: 'button', title: 'Editar recorrência', onclick: () => recurrenceDialog(r) }, r.title),
                    el('span', { class: 'hint' }, r.active ? `${r.interval_months === 1 ? 'Todo dia' : `${(INTERVALS.find(([m]) => m === r.interval_months) || [])[1]}, dia`} ${Number(r.first_due.slice(8, 10))}` : 'Pausada'),
                    el('span', { class: 'hint' }, r.assignees.map((id) => (userById(id) || {}).name).filter(Boolean).join(', ') || 'Sem responsável'),
                    el('span', { class: 'hint' }, [r.has_boleto ? 'Boleto' : 'PIX', (supplierById(r.supplier_id) || {}).name].filter(Boolean).join(' · '))
                  ),
                  ...months.map((ym) => el('div', { class: `pay-slotcell${ym === now ? ' now' : ''}` }, cell(r, ym))),
                ])
              )
            ),
            el('p', { class: 'pay-legend hint' }, 'Em cada mês: a situação, o valor e os documentos. ', pill(true, 'boleto'), ' anexado ', pill(false, 'boleto'), ' falta', el('span', { class: 'pay-drop-tip' }, ' · No computador, arraste o boleto ou o comprovante para cima do mês.'))
          ),
        oneOffSection
      ),
      paymentPanel(sel)
    )
  );
}

// ---------- votação dos sócios ----------
// Consultiva: registra a posição de cada sócio sobre os pontos do contrato social e do acordo de
// sócios. As questões vêm de votacao/*.json; o servidor só envia o resultado de uma questão a quem
// já votou nela (ou a todos, depois do encerramento).

const pollUi = { round: null, mode: 'questoes', drafts: new Map(), saving: null };
const SEAL_TEXT = { unanimidade: 'Unanimidade', maioria: 'Maioria', sem_maioria: 'Sem maioria' };
// Prazos sempre no horário do Rio, onde a votação acontece, qualquer que seja o fuso do aparelho.
const pollWhen = (iso) => new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const optionText = (q, id) => (q.opcoes.find((o) => o.id === id) || { texto: `opção removida (${id})` }).texto;
const voterName = (id) => (userById(id) || {}).name || 'Alguém';

function currentRound() {
  if (!polls || !polls.rodadas.length) return null;
  const r = polls.rodadas.find((x) => x.id === pollUi.round);
  if (r) return r;
  // Sem escolha: a primeira aberta; não havendo, a mais recente.
  return polls.rodadas.find((x) => !x.encerrada) || polls.rodadas[polls.rodadas.length - 1];
}

// Selo de uma questão: rótulo curto (ex.: "Maioria (3 de 5)") e o que foi decidido. text junta os dois,
// para a exportação e o resumo.
function sealLine(q) {
  const r = q.resultado;
  if (!r) return null;
  const partial = r.faltam > 0 ? ` (parcial: falta${r.faltam > 1 ? 'm' : ''} ${r.faltam} voto${r.faltam > 1 ? 's' : ''})` : '';
  let out;
  if (q.tipo === 'multipla') {
    const items = r.itens.filter((x) => x.selo !== 'sem_maioria');
    out = items.length
      ? { seal: 'maioria', label: 'Itens com maioria', detail: items.map((x) => `${optionText(q, x.id)} (${x.selo === 'unanimidade' ? 'unanimidade' : `${x.votos} de ${r.eleitores}`})`).join('; ') }
      : { seal: 'sem_maioria', label: 'Nenhum item com maioria', detail: '' };
  } else if (r.selo === 'sem_maioria') {
    out = { seal: 'sem_maioria', label: 'Sem maioria', detail: r.discutir > r.eleitores / 2 ? `${r.discutir} querem discutir` : '' };
  } else {
    out = { seal: r.selo, label: r.selo === 'unanimidade' ? 'Unanimidade' : `Maioria (${r.votos_lider} de ${r.eleitores})`, detail: optionText(q, r.opcao) };
  }
  out.detail += partial;
  out.text = out.detail ? `${out.label}: ${out.detail.trim()}` : out.label;
  return out;
}

// Quem votou numa opção: os avatares ao lado dela, com a contagem (só quando o resultado é visível).
function optionVoters(q, o) {
  if (!q.resultado) return null;
  const who = q.resultado.votos.filter((v) => v.escolhas.includes(o.id));
  const it = q.resultado.itens && q.resultado.itens.find((x) => x.id === o.id);
  const names = who.map((v) => voterName(v.user_id));
  return el(
    'span',
    { class: 'poll-opt-votes', 'aria-label': who.length ? `${who.length} voto${who.length > 1 ? 's' : ''}: ${names.join(', ')}` : 'nenhum voto' },
    it && it.selo !== 'sem_maioria' && el('span', { class: `poll-tag s-${it.selo}` }, it.selo === 'unanimidade' ? 'unanimidade' : 'maioria'),
    el('span', { class: 'avatars', 'aria-hidden': 'true' }, who.map((v) => avatar(v.user_id))),
    el('strong', { 'aria-hidden': 'true' }, String(who.length))
  );
}

function pollDraft(round, q) {
  const key = `${round.id}/${q.id}`;
  if (!pollUi.drafts.has(key)) {
    pollUi.drafts.set(key, { escolhas: new Set(q.meu_voto ? q.meu_voto.escolhas : []), comentario: q.meu_voto ? q.meu_voto.comentario : '' });
  }
  return { key, d: pollUi.drafts.get(key) };
}

function pollForm(round, q) {
  const { key, d } = pollDraft(round, q);
  const name = `poll-${round.id}-${q.id}`;
  const err = el('p', { class: 'form-error', role: 'alert' });
  const comment = el('textarea', {
    rows: 2,
    maxLength: 2000,
    value: d.comentario,
    placeholder: 'Explique sua posição',
    oninput: () => {
      d.comentario = comment.value;
    },
  });
  const commentLabel = el('span');
  const paintComment = () => {
    commentLabel.textContent = d.escolhas.has('outra') ? 'Comentário (obrigatório ao marcar "Outra / quero discutir")' : 'Comentário (opcional)';
  };
  paintComment();
  const options = q.opcoes.map((o) => {
    const input = el('input', {
      type: q.tipo === 'unica' ? 'radio' : 'checkbox',
      name,
      value: o.id,
      checked: d.escolhas.has(o.id),
      onchange: () => {
        if (q.tipo === 'unica') d.escolhas = new Set([o.id]);
        else if (input.checked) d.escolhas.add(o.id);
        else d.escolhas.delete(o.id);
        paintComment();
        if (o.outra && input.checked) comment.focus();
      },
    });
    return el('label', { class: `poll-opt${o.outra ? ' outra' : ''}` }, input, el('span', { class: 'poll-opt-text' }, o.texto), optionVoters(q, o));
  });
  const busySaving = pollUi.saving === key;
  return el(
    'form',
    {
      class: 'poll-form',
      onsubmit: async (e) => {
        e.preventDefault();
        err.textContent = '';
        if (!d.escolhas.size) return (err.textContent = q.tipo === 'unica' ? 'Escolha uma opção.' : 'Marque ao menos uma opção.');
        if (d.escolhas.has('outra') && !d.comentario.trim()) {
          comment.focus();
          return (err.textContent = 'Ao marcar "Outra / quero discutir", explique no comentário.');
        }
        pollUi.saving = key;
        render();
        try {
          const r = await api('PUT', `/votacao/${round.id}/${q.id}`, { escolhas: [...d.escolhas], comentario: d.comentario });
          pollUi.drafts.delete(key);
          toast(r.alterado ? (q.meu_voto ? 'Voto alterado.' : 'Voto registrado.') : 'Nada mudou no seu voto.');
        } catch (ex) {
          toast(ex.message);
        }
        pollUi.saving = null;
        await refresh(true);
      },
    },
    el('fieldset', { class: 'poll-opts' }, el('legend', { class: 'sr' }, q.titulo), options),
    el('label', { class: 'poll-comment' }, commentLabel, comment),
    err,
    el(
      'div',
      { class: 'poll-actions' },
      el('button', { class: 'btn primary', type: 'submit', disabled: busySaving }, busySaving ? 'Salvando…' : q.meu_voto ? 'Mudar meu voto' : 'Votar'),
      q.meu_voto && el('span', { class: 'hint' }, `Seu voto atual, de ${fmtWhen(q.meu_voto.em)}: ${q.meu_voto.escolhas.map((id) => optionText(q, id)).join('; ')}`)
    )
  );
}

// withOptions: sem formulário (rodada encerrada, ou quem não vota), as opções aparecem aqui, só para leitura.
function pollResults(q, withOptions) {
  const r = q.resultado;
  const s = sealLine(q);
  return el(
    'div',
    { class: 'poll-results' },
    el('p', { class: `poll-seal s-${s.seal}` }, el('strong', null, s.label), s.detail.trim() && el('span', null, s.detail.trim())),
    withOptions &&
      el(
        'ul',
        { class: 'poll-opts readonly' },
        q.opcoes.map((o) => el('li', { class: `poll-opt${o.outra ? ' outra' : ''}` }, el('span', { class: 'poll-opt-text' }, o.texto), optionVoters(q, o)))
      ),
    Object.keys(r.removidas || {}).length > 0 &&
      el('p', { class: 'hint' }, `Votos em opções removidas do arquivo: ${Object.entries(r.removidas).map(([id, n]) => `${id} (${n})`).join(', ')}.`),
    r.votos.some((v) => v.comentario) &&
      el(
        'div',
        { class: 'poll-comments' },
        el('h4', null, 'Comentários'),
        el(
          'ul',
          null,
          r.votos.filter((v) => v.comentario).map((v) => el('li', null, avatar(v.user_id), el('div', null, el('strong', null, voterName(v.user_id)), ' ', el('span', { class: 'rich' }, richText(v.comentario)))))
        )
      ),
    r.votos.some((v) => v.historico.length > 1) &&
      el(
        'details',
        { class: 'poll-history' },
        el('summary', null, `Mudanças de voto (${r.votos.reduce((n, v) => n + Math.max(0, v.historico.length - 1), 0)})`),
        el(
          'ul',
          null,
          r.votos
            .filter((v) => v.historico.length > 1)
            .map((v) =>
              el(
                'li',
                null,
                el('strong', null, voterName(v.user_id)),
                el(
                  'ol',
                  null,
                  v.historico.map((h) => el('li', null, el('span', { class: 'hint' }, fmtWhen(h.em)), ' ', h.escolhas.map((id) => optionText(q, id)).join('; '), h.comentario && el('span', { class: 'hint' }, ` — “${h.comentario}”`)))
                )
              )
            )
        )
      ),
    r.faltam > 0 && el('p', { class: 'hint' }, `Ainda não votaram: ${polls.eleitores.filter((u) => !r.votos.some((v) => v.user_id === u.id)).map((u) => u.name).join(', ')}.`)
  );
}

function pollCard(round, q) {
  const open = !round.encerrada && polls.pode_votar;
  return el(
    'article',
    { class: `poll-q${q.meu_voto ? ' voted' : ''}`, id: `q-${q.id}` },
    el(
      'header',
      { class: 'poll-q-head' },
      el('span', { class: 'poll-num' }, String(q.numero)),
      el('div', null, el('h3', null, q.titulo), el('p', { class: 'hint' }, [q.tipo === 'unica' ? 'Escolha uma opção' : 'Marque quantas quiser', `${q.votaram} de ${q.eleitores} votaram`].join(' · '))),
      q.meu_voto ? el('span', { class: 'poll-mine' }, '✓ votou') : open && el('span', { class: 'poll-mine pending' }, 'falta você')
    ),
    q.contexto && el('p', { class: 'poll-context' }, q.contexto),
    open && pollForm(round, q),
    !open && q.meu_voto && el('p', { class: 'hint' }, `Seu voto: ${q.meu_voto.escolhas.map((id) => optionText(q, id)).join('; ')}${q.meu_voto.comentario ? ` — “${q.meu_voto.comentario}”` : ''}`),
    q.visivel
      ? pollResults(q, !open)
      : el('p', { class: 'poll-hidden' }, polls.pode_votar ? 'O resultado desta questão aparece depois que você votar.' : 'O resultado aparece depois do encerramento.')
  );
}

// ----- exportação para levar ao advogado -----

function pollExportRows(round) {
  return round.questoes.map((q) => {
    const s = q.resultado ? sealLine(q) : null;
    const counts = q.resultado ? q.opcoes.map((o) => `${o.texto}: ${q.resultado.contagem[o.id]}`).join(' | ') : '';
    const per = polls.eleitores.map((u) => {
      const v = q.resultado && q.resultado.votos.find((x) => x.user_id === u.id);
      return v ? v.escolhas.map((id) => optionText(q, id)).join('; ') + (v.comentario ? ` — comentário: ${v.comentario}` : '') : q.resultado ? '(não votou)' : '(oculto)';
    });
    return { q, seal: s ? SEAL_TEXT[s.seal] : 'Oculto (você não votou)', result: s ? s.text : '', counts, per };
  });
}

function download(name, type, content) {
  const a = el('a', { href: URL.createObjectURL(new Blob([content], { type })), download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function exportPollCsv(round) {
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['Bloco', 'Nº', 'Questão', 'Tipo', 'Votaram', 'Selo', 'Resultado', 'Contagem por opção', ...polls.eleitores.map((u) => u.name)]];
  for (const x of pollExportRows(round)) {
    rows.push([x.q.bloco, x.q.numero, x.q.titulo, x.q.tipo === 'unica' ? 'Escolha única' : 'Múltipla seleção', `${x.q.votaram} de ${x.q.eleitores}`, x.seal, x.result, x.counts, ...x.per]);
  }
  download(`votacao-${round.id}-${today()}.csv`, 'text/csv;charset=utf-8', `﻿${rows.map((r) => r.map(cell).join(';')).join('\r\n')}`);
}

function exportPollText(round) {
  const lines = [
    round.titulo,
    round.descricao,
    `${round.encerrada ? 'Encerrada' : 'Aberta até'} ${pollWhen(round.encerramento)}. Exportado em ${pollWhen(new Date().toISOString())}.`,
    `Sócios que votam: ${polls.eleitores.map((u) => u.name).join(', ')}.`,
    round.encerrada ? '' : 'ATENÇÃO: votação ainda aberta; os votos podem mudar até o encerramento.',
  ].filter((l) => l !== undefined);
  let bloco = null;
  for (const x of pollExportRows(round)) {
    if (x.q.bloco !== bloco) {
      bloco = x.q.bloco;
      lines.push('', bloco.toUpperCase(), '');
    }
    lines.push(`${x.q.numero}. ${x.q.titulo} (${x.q.tipo === 'unica' ? 'escolha única' : 'múltipla seleção'})`);
    if (!x.q.resultado) {
      lines.push('   Resultado oculto: você não votou nesta questão.', '');
      continue;
    }
    lines.push(`   ${x.result}`);
    for (const o of x.q.opcoes) {
      const who = x.q.resultado.votos.filter((v) => v.escolhas.includes(o.id)).map((v) => voterName(v.user_id));
      lines.push(`   - ${o.texto}: ${who.length}${who.length ? ` (${who.join(', ')})` : ''}`);
    }
    const comments = x.q.resultado.votos.filter((v) => v.comentario);
    if (comments.length) {
      lines.push('   Comentários:');
      for (const v of comments) lines.push(`   * ${voterName(v.user_id)}: ${v.comentario}`);
    }
    lines.push('');
  }
  download(`votacao-${round.id}-${today()}.txt`, 'text/plain;charset=utf-8', `${lines.join('\r\n')}\r\n`);
}

function pollSummary(round) {
  let bloco = null;
  const rows = [];
  for (const q of round.questoes) {
    if (q.bloco !== bloco) {
      bloco = q.bloco;
      rows.push(el('li', { class: 'poll-sum-bloco' }, bloco));
    }
    const s = q.resultado ? sealLine(q) : null;
    rows.push(
      el(
        'li',
        null,
        el(
          'button',
          {
            class: 'poll-sum-row',
            type: 'button',
            onclick: () => {
              pollUi.mode = 'questoes';
              render();
              requestAnimationFrame(() => {
                const card = document.getElementById(`q-${q.id}`);
                if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
              });
            },
          },
          el('span', { class: 'poll-num' }, String(q.numero)),
          el('span', { class: 'poll-sum-main' }, el('strong', null, q.titulo), el('span', { class: 'hint' }, s ? s.text : `Resultado oculto até você votar · ${q.votaram} de ${q.eleitores} votaram`)),
          el('span', { class: `poll-seal-pill s-${s ? s.seal : 'oculto'}` }, s ? SEAL_TEXT[s.seal] : 'oculto')
        )
      )
    );
  }
  return el(
    'section',
    { class: 'poll-summary', 'aria-label': 'Resumo' },
    el(
      'div',
      { class: 'toolbar' },
      el('button', { class: 'btn', type: 'button', onclick: () => exportPollCsv(round) }, 'Exportar CSV'),
      el('button', { class: 'btn', type: 'button', onclick: () => exportPollText(round) }, 'Exportar texto'),
      el('span', { class: 'hint' }, round.encerrada ? 'Votação encerrada: o resultado é final.' : 'Votação aberta: o resultado ainda pode mudar.')
    ),
    el('ul', { class: 'poll-sum' }, rows)
  );
}

function pollsView() {
  if (!polls) return el('main', { class: 'polls' }, el('p', { class: 'hint empty' }, 'Carregando…'));
  const round = currentRound();
  if (!round) return el('main', { class: 'polls' }, el('p', { class: 'hint empty' }, 'Nenhuma rodada de votação cadastrada.'));
  const mine = round.questoes.filter((q) => q.meu_voto).length;
  const seg = (mode, label) =>
    el(
      'button',
      {
        type: 'button',
        class: pollUi.mode === mode ? 'on' : null,
        'aria-pressed': String(pollUi.mode === mode),
        onclick: () => {
          pollUi.mode = mode;
          render();
        },
      },
      label
    );
  let bloco = null;
  const cards = [];
  for (const q of round.questoes) {
    if (q.bloco !== bloco) {
      bloco = q.bloco;
      cards.push(el('h2', { class: 'poll-bloco' }, bloco));
    }
    cards.push(pollCard(round, q));
  }
  return el(
    'main',
    { class: 'polls' },
    polls.rodadas.length > 1 &&
      el(
        'div',
        { class: 'toolbar' },
        el(
          'div',
          { class: 'seg small', role: 'group', 'aria-label': 'Rodada' },
          polls.rodadas.map((r) =>
            el(
              'button',
              {
                type: 'button',
                class: r.id === round.id ? 'on' : null,
                onclick: () => {
                  pollUi.round = r.id;
                  render();
                },
              },
              r.titulo
            )
          )
        )
      ),
    el(
      'header',
      { class: 'poll-head' },
      el('h1', null, round.titulo),
      round.descricao && el('p', { class: 'hint' }, round.descricao),
      el(
        'p',
        { class: 'poll-status' },
        el('span', { class: `poll-seal-pill ${round.encerrada ? 's-oculto' : 's-maioria'}` }, round.encerrada ? 'Encerrada' : 'Aberta'),
        ` ${round.encerrada ? 'Encerrou em' : 'Encerra em'} ${pollWhen(round.encerramento)}`,
        polls.pode_votar && ` · você votou em ${mine} de ${round.questoes.length}`,
        !polls.pode_votar && ' · seu cadastro não está entre os sócios que votam'
      ),
      el('div', { class: 'seg', role: 'group', 'aria-label': 'Ver' }, seg('questoes', 'Questões'), seg('resumo', 'Resumo e exportação'))
    ),
    pollUi.mode === 'resumo' ? pollSummary(round) : el('div', { class: 'poll-list' }, cards)
  );
}

// ---------- 3D: estudo preliminar da loja ----------

// A moldura é criada uma vez e reaproveitada: redesenhar a tela (atualização ao vivo) não recarrega o
// modelo nem perde o ângulo de câmera escolhido.
let modelFrame = null;
function modelView() {
  modelFrame ||= el('iframe', { class: 'model-frame', src: '/api/estudo-3d', title: 'Estudo preliminar da loja em 3D', sandbox: 'allow-scripts', allow: 'fullscreen' });
  return el('main', { class: 'model' }, modelFrame);
}

// ---------- conta corrente dos sócios ----------

const money = (cents) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

// Aceita "1.234,56", "1234,5", "1234.56", "R$ 80". Devolve centavos ou lança erro.
function parseMoney(input) {
  let v = String(input).trim().replace(/^R\$\s*/i, '').replace(/\s/g, '');
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(v) || /^\d+,\d{1,2}$/.test(v)) v = v.replace(/\./g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(v)) throw new Error('Valor inválido. Use o formato 1.234,56.');
  const cents = Math.round(parseFloat(v) * 100);
  if (cents <= 0) throw new Error('O valor precisa ser maior que zero.');
  return cents;
}

const canEditExpense = (e) => me.is_admin || (!e.settled_at && (e.created_by === me.id || e.paid_by === me.id));

function expenseDialog(e) {
  const people = state.users.filter((u) => u.active || (e && e.paid_by === u.id));
  const payment = e && paymentOfExpense(e); // gasto de um pagamento mensal: o comprovante fica no mês
  formDialog({
    title: e ? 'Editar gasto' : 'Lançar gasto',
    fields: [
      { name: 'description', label: 'O que foi', value: e && e.description, required: true, placeholder: 'Ex.: taxa da junta comercial' },
      { name: 'amount', label: 'Valor (R$)', value: e && e.amount_cents ? fmtAmount(e.amount_cents) : '', required: true, placeholder: '0,00', inputMode: 'decimal' },
      { name: 'date', label: 'Data do gasto', type: 'date', value: e ? e.date : today(), required: true },
      { name: 'paid_by', label: 'Quem pagou', type: 'select', numeric: true, value: e ? e.paid_by : me.id, options: people.map((u) => [u.id, u.name]) },
      { name: 'note', label: 'Observação', type: 'textarea', value: e && e.note },
      { name: 'files', label: 'Comprovantes', type: 'files', any: true, hint: 'Nota, recibo, comprovante de pagamento. Escolha arquivos ou arraste para esta janela.' },
      e && me.is_admin && { name: 'settled', label: 'Já acertado', type: 'checkbox', value: !!e.settled_at },
    ].filter(Boolean),
    onSubmit: async ({ files, amount, ...v }, say) => {
      v.amount_cents = parseMoney(amount);
      const id = e ? e.id : (await api('POST', '/expenses', v)).id;
      if (e) await api('PATCH', `/expenses/${id}`, v);
      e = e || { id }; // se o anexo falhar, salvar de novo não duplica o lançamento
      // Cada arquivo só sai da fila depois que subiu; se um falhar, salvar de novo retoma daqui.
      while (files.length) {
        const f = files[0];
        try {
          if (f.size > MAX_FILE_BYTES) throw new Error(`"${f.name}" passa do limite de 50 MB.`);
          if (!f.size) throw new Error(`"${f.name}" está vazio ou não pôde ser lido do aparelho.`);
          say(`Enviando ${f.name}…`);
          await uploadFile(payment ? `/payments/${payment.id}/files?kind=comprovante` : `/expenses/${id}/files`, f, (frac) => say(`Enviando ${f.name} (${Math.round(frac * 100)}%)`));
        } catch (ex) {
          throw new Error(`O gasto foi salvo, mas o anexo não subiu: ${ex.message} Clique em Salvar para tentar de novo.`);
        }
        files.shift();
      }
    },
    onDelete: e ? () => api('DELETE', `/expenses/${e.id}`) : null,
    deleteLabel: payment ? `Excluir gasto (desfaz o pagamento${payment.recurrence_id != null ? ' do mês' : ''})` : 'Excluir gasto',
  });
}

function exportExpenses(list) {
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['Data', 'Descrição', 'Valor', 'Quem pagou', 'Observação', 'Situação', 'Anexos']];
  for (const e of [...list].reverse()) {
    rows.push([
      e.date.split('-').reverse().join('/'),
      e.description,
      (e.amount_cents / 100).toFixed(2).replace('.', ','),
      (userById(e.paid_by) || {}).name,
      e.note,
      e.settled_at ? 'Acertado' : 'Em aberto',
      e.files.length + (paymentOfExpense(e) ? docsOf(paymentOfExpense(e), 'comprovante').length : 0),
    ]);
  }
  const csv = `\ufeff${rows.map((r) => r.map(cell).join(';')).join('\r\n')}`;
  const a = el('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), download: `conta-corrente-${today()}.csv` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function expenseRow(e) {
  const payer = userById(e.paid_by);
  const editable = canEditExpense(e);
  const payment = paymentOfExpense(e);
  const filesUrl = payment ? `/payments/${payment.id}/files?kind=comprovante` : `/expenses/${e.id}/files`;
  const picker = el('input', { type: 'file', multiple: true, hidden: true, onchange: () => sendFiles(filesUrl, picker.files) });
  return el(
    'li',
    {
      class: `expense${e.settled_at ? ' settled' : ''}`,
      ondragover: (ev) => {
        if (!editable || !hasFiles(ev)) return;
        ev.preventDefault();
        ev.currentTarget.classList.add('drop-here');
      },
      ondragleave: (ev) => {
        if (!ev.currentTarget.contains(ev.relatedTarget)) ev.currentTarget.classList.remove('drop-here');
      },
      ondrop: (ev) => {
        if (!editable || !hasFiles(ev)) return;
        ev.preventDefault();
        ev.currentTarget.classList.remove('drop-here');
        sendFiles(filesUrl, ev.dataTransfer.files);
      },
    },
    el('span', { class: 'exp-date' }, fmtDate(e.date)),
    el(
      'div',
      { class: 'exp-main' },
      el('strong', null, e.description),
      e.note && el('p', { class: 'note' }, e.note),
      el(
        'p',
        { class: 'exp-meta hint' },
        payer && el('span', { class: 'person' }, avatar(e.paid_by), payer.name),
        e.settled_at && el('span', { class: 'tag' }, 'acertado'),
        payment && el('button', { class: 'btn quiet small', type: 'button', title: 'Abrir o pagamento', onclick: () => openPayment(payment) }, payment.recurrence_id != null ? '↻ pagamento do mês' : 'ver pagamento'),
        payment && docsOf(payment, 'comprovante').map((f) => el('span', { class: 'attach' }, el('a', { href: `/api/payment-files/${f.id}`, target: '_blank', rel: 'noopener', 'data-pdf': isPdfName(f.name) ? f.name : null, title: fmtSize(f.size) }, `📎 ${f.name}`))),
        e.files.map((f) =>
          el(
            'span',
            { class: 'attach' },
            el('a', { href: `/api/expense-files/${f.id}`, target: '_blank', rel: 'noopener', 'data-pdf': isPdfName(f.name) ? f.name : null, title: fmtSize(f.size) }, `📎 ${f.name}`),
            editable &&
              el(
                'button',
                {
                  class: 'linklike',
                  type: 'button',
                  'aria-label': `Remover anexo ${f.name}`,
                  title: 'Remover anexo',
                  onclick: () => confirm(`Remover o anexo "${f.name}"?`) && act(() => api('DELETE', `/expense-files/${f.id}`)),
                },
                '✕'
              )
          )
        ),
        editable && picker,
        editable && el('button', { class: 'btn quiet small', type: 'button', onclick: () => picker.click() }, payment ? '+ Comprovante' : '+ Anexo')
      )
    ),
    el('span', { class: 'exp-amount' }, money(e.amount_cents)),
    editable
      ? el('button', { class: 'icon', type: 'button', title: 'Editar gasto', 'aria-label': `Editar gasto ${e.description}`, onclick: () => expenseDialog(e) }, '⋯')
      : el('span', { class: 'icon', 'aria-hidden': 'true' })
  );
}

function ledgerView() {
  const open = state.expenses.filter((e) => !e.settled_at);
  const shown = showSettled ? state.expenses : open;
  const total = open.reduce((n, e) => n + e.amount_cents, 0);
  const byPerson = state.users
    .map((u) => ({ u, sum: open.filter((e) => e.paid_by === u.id).reduce((n, e) => n + e.amount_cents, 0) }))
    .filter((x) => x.u.active || x.sum > 0);
  const settledCount = state.expenses.length - open.length;
  const toggle = el('input', {
    type: 'checkbox',
    checked: showSettled,
    onchange: () => {
      showSettled = toggle.checked;
      render();
    },
  });
  return el(
    'main',
    { class: 'ledger' },
    el('div', { class: 'toolbar' }, finSwitch()),
    el(
      'div',
      { class: 'toolbar' },
      el('button', { class: 'btn primary', type: 'button', onclick: () => expenseDialog(null) }, '+ Lançar gasto'),
      settledCount > 0 && el('label', { class: 'check' }, toggle, `Mostrar acertados (${settledCount})`),
      el('span', { class: 'spacer' }),
      state.expenses.length > 0 && el('button', { class: 'btn', type: 'button', onclick: () => exportExpenses(shown) }, 'Exportar planilha'),
      me.is_admin &&
        open.length > 0 &&
        el(
          'button',
          {
            class: 'btn',
            type: 'button',
            onclick: () => {
              if (!confirm(`Fechar o acerto de ${open.length} gasto(s), total de ${money(total)}?\n\nEles passam a constar como acertados e os saldos voltam a zero. Dá para reabrir um gasto depois, um por um.`)) return;
              act(() => api('POST', '/expenses/settle', {}));
            },
          },
          'Fechar acerto'
        )
    ),
    el(
      'section',
      { class: 'balances', 'aria-label': 'Gastos em aberto por pessoa' },
      byPerson.map(({ u, sum }) =>
        el(
          'div',
          { class: 'balance' },
          el('span', { class: 'person' }, avatar(u.id), u.name),
          el('strong', null, money(sum)),
          el('span', { class: 'hint' }, total ? `${Math.round((sum / total) * 100)}% do total` : 'nada em aberto')
        )
      ),
      el('div', { class: 'balance total' }, el('span', null, 'Total em aberto'), el('strong', null, money(total)), el('span', { class: 'hint' }, `${open.length} gasto(s)`))
    ),
    shown.length === 0
      ? el('p', { class: 'hint empty' }, 'Nenhum gasto em aberto. Lance aqui o que cada sócio pagou do próprio bolso nesta fase, com o comprovante, para o acerto na hora dos aportes.')
      : el('ul', { class: 'expenses' }, shown.map(expenseRow))
  );
}

// ---------- cardápio: nosso rascunho contra os preços da região ----------

const HOUSE_TYPE = { cafe: 'café especial', padaria: 'padaria artesanal', brunch: 'café-restaurante', livraria: 'livraria com café' };
const reais = (c) => (c / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const monthLabel = (ym) => (ym ? `${ym.slice(5)}/${ym.slice(0, 4)}` : 'sem data');

function quantile(sorted, q) {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const marketHouse = (id) => market.houses.find((h) => h.id === id);
const marketVisible = (anchor) =>
  (market.points[anchor] || []).filter((p) => {
    const h = marketHouse(p.house);
    return h && (marketUi.tipo === 'todas' || h.tipo === marketUi.tipo) && (!marketUi.onlyA || p.q === 'A');
  });

// Eixo de preço de uma seção: cobre todos os preços (e os nossos), com marcas em números redondos.
function marketAxis(section) {
  const values = section.items.flatMap((a) => [...(market.points[a] || []).map((p) => p.cents), (market.draft[a] || {}).price_cents].filter(Boolean));
  if (!values.length) return { min: 0, max: 2000, ticks: [0, 500, 1000, 1500, 2000] };
  const step = [200, 400, 500, 800, 1000, 2000, 5000].find((st) => (Math.max(...values) - Math.min(...values)) / st <= 7) || 10000;
  const min = Math.max(0, Math.floor(Math.min(...values) / step) * step - (Math.min(...values) % step === 0 ? step : 0));
  const max = Math.ceil(Math.max(...values) / step) * step + (Math.max(...values) % step === 0 ? step : 0);
  const ticks = [];
  for (let v = min; v <= max; v += step) ticks.push(v);
  return { min, max, ticks };
}

function saveDraft(anchor, change) {
  return act(() => api('PATCH', '/market/draft', { anchor, ...change }));
}

function houseDialog(h) {
  formDialog({
    title: h.name,
    fields: [
      { name: 'tipo', label: 'Tipo de casa', type: 'select', value: h.tipo, options: Object.entries(HOUSE_TYPE).map(([v, label]) => [v, label[0].toUpperCase() + label.slice(1)]) },
      { name: 'instagram', label: 'Instagram', value: h.instagram ? h.instagram.replace(/^https:\/\/www\.instagram\.com\//, '@').replace(/\/$/, '') : '', placeholder: '@perfil' },
      { name: 'is_ref', label: 'É uma referência nossa (já abre em destaque)', type: 'checkbox', value: !!h.is_ref },
    ],
    onSubmit: async (v) => {
      await api('PATCH', `/market/houses/${h.id}`, v);
      if (v.is_ref) marketUi.highlight.add(h.id);
      else if (h.is_ref) marketUi.highlight.delete(h.id);
    },
    onDelete: () => api('DELETE', `/market/houses/${h.id}`),
    deleteLabel: 'Remover casa da pesquisa',
  });
}

// Ficha da casa clicada: dados do Google e os links para ver avaliações, fotos e o Instagram.
function marketHouseCard(h) {
  const facts = [
    HOUSE_TYPE[h.tipo],
    h.distance_km != null && `a ${String(h.distance_km).replace('.', ',')} km`,
    h.rating != null && `nota ${String(h.rating).replace('.', ',')}${h.reviews ? ` em ${h.reviews.toLocaleString('pt-BR')} avaliações` : ''}`,
    h.price_range && `faixa ${h.price_range}`,
    `${h.items} itens de cardápio`,
  ].filter(Boolean);
  return el(
    'div',
    { class: 'mk-card' },
    el('div', null, el('strong', null, h.name), el('p', { class: 'hint' }, facts.join(' · ')), h.address && el('p', { class: 'hint' }, h.address)),
    el(
      'div',
      { class: 'mk-card-links' },
      h.maps_url && el('a', { class: 'btn', href: h.maps_url, target: '_blank', rel: 'noopener noreferrer' }, 'Google: avaliações e fotos'),
      h.instagram
        ? el('a', { class: 'btn', href: h.instagram, target: '_blank', rel: 'noopener noreferrer' }, 'Instagram')
        : el('button', { class: 'btn quiet', type: 'button', onclick: () => houseDialog(h) }, '+ Adicionar Instagram'),
      el('button', { class: 'icon', type: 'button', title: 'Editar casa', 'aria-label': `Editar ${h.name}`, onclick: () => houseDialog(h) }, '⋯')
    )
  );
}

function marketImportButton(primary) {
  const picker = el('input', {
    type: 'file',
    accept: '.csv,text/csv',
    hidden: true,
    onchange: async () => {
      const file = picker.files[0];
      picker.value = '';
      if (!file) return;
      toast('Importando planilha…');
      try {
        const res = await fetch('/api/market/import', { method: 'POST', headers: { 'Content-Type': 'text/csv', 'X-Requested-With': 'obsoleta' }, body: await file.text() });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Não foi possível importar a planilha.');
        toast(`Importado: ${data.houses} casa(s), ${data.items} itens, ${data.anchors} comparáveis.`);
      } catch (e) {
        toast(e.message);
      }
      refresh(true);
    },
  });
  return el('span', null, picker, el('button', { class: `btn${primary ? ' primary' : ''}`, type: 'button', onclick: () => picker.click() }, 'Importar planilha'));
}

function marketRow(anchor, axis, houseCount) {
  const points = marketVisible(anchor);
  const prices = points.map((p) => p.cents);
  const n = prices.length;
  const median = n ? quantile(prices, 0.5) : null;
  const draft = market.draft[anchor] || { included: false, price_cents: null };
  const selected = marketUi.selected === anchor;
  const pct = (c) => `${Math.max(0, Math.min(100, ((c - axis.min) / (axis.max - axis.min)) * 100))}%`;
  const select = () => {
    marketUi.selected = anchor;
    render();
  };

  // Pontos de preço igual ou muito próximo são empilhados para nenhum esconder o outro.
  const near = (axis.max - axis.min) * (12 / 300);
  const levels = [];
  const tip = el('div', { class: 'mk-tip', role: 'status', hidden: true });
  const shows = [];
  const dots = points.map((p) => {
    let level = 0;
    while (levels[level] !== undefined && p.cents - levels[level] < near) level += 1;
    levels[level] = p.cents;
    const h = marketHouse(p.house);
    const show = () => {
      const left = parseFloat(pct(p.cents));
      tip.replaceChildren(
        el('strong', null, `R$ ${reais(p.cents)}`),
        el('span', null, h.distance_km == null ? h.name : `${h.name} · a ${String(h.distance_km).replace('.', ',')} km`),
        el('span', { class: 'mk-tip-item' }, `${p.label} · foto de ${monthLabel(p.month)}`)
      );
      tip.style.setProperty('left', `${left}%`);
      tip.style.setProperty('transform', `translateX(${left > 70 ? '-100%' : left < 30 ? '0' : '-50%'})`);
      tip.hidden = false;
    };
    shows.push(show);
    // O mouse é tratado na faixa inteira (ponto mais próximo); o botão existe para teclado e leitor de tela.
    return el(
      'button',
      {
        class: `mk-dot${marketUi.highlight.has(h.id) ? ' mk-ref' : ''}${p.q === 'A' ? '' : ' weak'}`,
        type: 'button',
        'aria-label': `${h.name}: R$ ${reais(p.cents)}`,
        style: { left: pct(p.cents), bottom: `${3 + Math.min(level, 5) * 11}px` },
        onfocus: show,
        onblur: () => {
          tip.hidden = true;
        },
        onclick: select,
      },
      el('span', { 'aria-hidden': 'true' })
    );
  });
  // Pontos vizinhos ficam a poucos pixels: em vez de exigir mira, vale o mais próximo do cursor.
  let hot = -1;
  const track = (e) => {
    let best = -1;
    let bestDist = 28 * 28;
    dots.forEach((d, i) => {
      const r = d.getBoundingClientRect();
      const dx = e.clientX - (r.left + r.width / 2);
      const dy = e.clientY - (r.top + r.height / 2);
      if (dx * dx + dy * dy < bestDist) {
        bestDist = dx * dx + dy * dy;
        best = i;
      }
    });
    if (best === hot) return;
    if (hot >= 0) dots[hot].classList.remove('hot');
    hot = best;
    if (hot < 0) {
      tip.hidden = true;
      return;
    }
    dots[hot].classList.add('hot');
    shows[hot]();
  };
  const untrack = () => {
    if (hot >= 0) dots[hot].classList.remove('hot');
    hot = -1;
    tip.hidden = true;
  };

  const ours = el('span', { class: 'mk-ours', 'aria-hidden': 'true', hidden: !(draft.included && draft.price_cents), style: { left: pct(draft.price_cents || 0) } });
  const parse = (text) => {
    if (!text.trim()) return null;
    try {
      return parseMoney(text);
    } catch {
      return undefined;
    }
  };
  const input = el('input', {
    type: 'text',
    inputMode: 'decimal',
    value: draft.price_cents ? reais(draft.price_cents) : '',
    placeholder: '—',
    'aria-label': `Nosso preço para ${anchor}, em reais`,
    // A marca na faixa acompanha a digitação; o valor só é gravado ao sair do campo ou com Enter.
    oninput: () => {
      const c = parse(input.value);
      ours.hidden = !c;
      if (c) ours.style.setProperty('left', pct(c));
    },
    onkeydown: (e) => e.key === 'Enter' && input.blur(),
    onchange: () => {
      const c = parse(input.value);
      if (c === undefined) return toast('Valor inválido. Use o formato 12,50.');
      if (c === draft.price_cents) return;
      // Dar preço a um item fora do rascunho também o inclui.
      saveDraft(anchor, c && !draft.included ? { price_cents: c, included: true } : { price_cents: c });
    },
  });

  let pos1 = draft.included ? 'Sem preço definido' : 'Fora do rascunho';
  let pos2 = draft.included ? 'digite um valor para comparar' : 'marque para incluir';
  if (draft.included && draft.price_cents && !n) {
    pos1 = 'Sem comparação';
    pos2 = 'nenhuma casa neste filtro';
  } else if (draft.included && draft.price_cents) {
    const diff = draft.price_cents - median;
    const below = prices.filter((c) => c < draft.price_cents).length;
    const above = prices.filter((c) => c > draft.price_cents).length;
    pos1 = Math.abs(diff) < 1 ? 'Na mediana' : `R$ ${reais(Math.abs(diff))} ${diff > 0 ? 'acima' : 'abaixo'} da mediana`;
    pos2 = !above && below ? `o mais caro entre ${n} casas` : !below && above ? `o mais barato entre ${n} casas` : `mais caro que ${below} de ${n} casas`;
  }
  const check = el('input', {
    type: 'checkbox',
    checked: draft.included,
    'aria-label': `Incluir ${anchor} no nosso cardápio`,
    onchange: () => saveDraft(anchor, { included: check.checked }),
  });

  return el(
    'div',
    { class: `mk-row${selected ? ' on' : ''}${draft.included ? '' : ' out'}` },
    el(
      'div',
      { class: 'mk-name' },
      check,
      el(
        'div',
        null,
        el('button', { class: 'mk-item', type: 'button', 'aria-pressed': String(selected), onclick: select }, anchor),
        el(
          'div',
          { class: 'mk-presence' },
          el('span', { class: 'mk-bar', 'aria-hidden': 'true' }, el('span', { style: { width: `${houseCount ? Math.round((n / houseCount) * 100) : 0}%` } })),
          el('span', { class: 'hint' }, `${n} de ${houseCount} casas${n > 0 && n < 5 ? ' · amostra pequena' : ''}`)
        )
      )
    ),
    el(
      'div',
      {
        class: 'mk-strip',
        role: 'img',
        onmousemove: track,
        onmouseleave: untrack,
        onclick: select,
        'aria-label': n ? `${anchor}: ${n} casas, de R$ ${reais(prices[0])} a R$ ${reais(prices[n - 1])}, mediana R$ ${reais(median)}` : `${anchor}: nenhuma casa neste filtro`,
      },
      axis.ticks.map((t) => el('span', { class: 'mk-grid', 'aria-hidden': 'true', style: { left: pct(t) } })),
      el('span', { class: 'mk-base', 'aria-hidden': 'true' }),
      n >= 4 && el('span', { class: 'mk-band', 'aria-hidden': 'true', style: { left: pct(quantile(prices, 0.25)), width: `${parseFloat(pct(quantile(prices, 0.75))) - parseFloat(pct(quantile(prices, 0.25)))}%` } }),
      n >= 1 && el('span', { class: 'mk-median', 'aria-hidden': 'true', style: { left: pct(median) } }),
      dots,
      ours,
      tip
    ),
    el('span', { class: 'mk-num' }, n ? reais(median) : '—'),
    el('label', { class: 'mk-price' }, el('span', { 'aria-hidden': 'true' }, 'R$'), input),
    el('div', { class: 'mk-pos' }, el('strong', null, pos1), el('span', { class: 'hint' }, pos2))
  );
}

function marketDetail() {
  const anchor = marketUi.selected;
  const points = marketVisible(anchor);
  const prices = points.map((p) => p.cents);
  const draft = market.draft[anchor] || {};
  const rows = points.map((p) => {
    const h = marketHouse(p.house);
    return {
      sort: p.cents,
      node: el(
        'li',
        null,
        el('span', { class: `mk-mark${marketUi.highlight.has(h.id) ? ' mk-ref' : ''}${p.q === 'A' ? '' : ' weak'}`, 'aria-hidden': 'true' }),
        el(
          'div',
          null,
          el('button', { class: `mk-house${marketUi.highlight.has(h.id) ? ' mk-ref' : ''}`, type: 'button', title: 'Ajustar tipo e referência', onclick: () => houseDialog(h) }, h.name),
          el('span', { class: 'hint' }, p.label),
          el(
            'span',
            { class: 'hint' },
            [HOUSE_TYPE[h.tipo], h.distance_km != null && `a ${String(h.distance_km).replace('.', ',')} km`, `foto de ${monthLabel(p.month)}`, p.q === 'B' && 'foto antiga', p.q === 'C' && 'leitura incerta'].filter(Boolean).join(' · '),
            p.url && ' · ',
            p.url && el('a', { href: p.url, target: '_blank', rel: 'noopener noreferrer' }, 'ver foto')
          )
        ),
        el('span', { class: 'mk-num' }, `R$ ${reais(p.cents)}`)
      ),
    };
  });
  if (draft.included && draft.price_cents) {
    rows.push({
      sort: draft.price_cents - 0.5,
      node: el('li', { class: 'ours' }, el('span', { class: 'mk-mark ours', 'aria-hidden': 'true' }), el('div', null, el('strong', null, 'Nosso preço'), el('span', { class: 'hint' }, 'rascunho')), el('strong', { class: 'mk-num' }, `R$ ${reais(draft.price_cents)}`)),
    });
  }
  rows.sort((a, b) => a.sort - b.sort);
  return el(
    'aside',
    { class: 'mk-detail', 'aria-label': 'Detalhe do item' },
    el('span', { class: 'mk-eyebrow' }, 'Casa por casa'),
    el('h2', null, anchor),
    el('p', { class: 'hint' }, prices.length ? `${prices.length} casas · de R$ ${reais(prices[0])} a R$ ${reais(prices[prices.length - 1])} · mediana R$ ${reais(quantile(prices, 0.5))}` : 'Nenhuma casa neste filtro.'),
    el('ul', null, rows.map((r) => r.node)),
    el('p', { class: 'hint' }, 'Preço lido de foto de cardápio, não confirmado no local. Volumes e porções variam: o texto abaixo do nome é o item como está escrito no cardápio. Clique no nome da casa para ajustar o tipo, o Instagram ou marcá-la como referência.')
  );
}

function marketView() {
  if (!market) return el('main', { class: 'market' }, el('p', { class: 'hint empty' }, 'Carregando…'));
  if (!market.houses.length) {
    return el(
      'main',
      { class: 'market' },
      el('div', { class: 'mk-head' }, el('div', null, el('h1', null, 'Cardápio'), el('p', { class: 'hint' }, 'Compare o nosso cardápio com os preços das casas da região.'))),
      el(
        'div',
        { class: 'backup' },
        el('h2', null, 'Ainda não há pesquisa importada'),
        el('p', { class: 'hint' }, 'Importe a planilha da coleta de cardápios (arquivo .csv separado por ponto e vírgula, com as colunas cafe, item, preco, categoria, variacao, data_foto e leitura). O sistema reconhece sozinho os itens comparáveis, como espresso, cappuccino e croissant.'),
        marketImportButton(true)
      )
    );
  }
  // Casas em destaque (azul): começam pelas marcadas como referência; clicar no badge liga e desliga.
  if (!marketUi.highlight) marketUi.highlight = new Set(market.houses.filter((h) => h.is_ref).map((h) => h.id));
  for (const id of [...marketUi.highlight]) if (!marketHouse(id)) marketUi.highlight.delete(id);
  if (marketUi.focus && !marketHouse(marketUi.focus)) marketUi.focus = null;
  const anchors = market.sections.flatMap((sec) => sec.items);
  if (!anchors.includes(marketUi.selected)) marketUi.selected = anchors.find((a) => (market.points[a] || []).length) || anchors[0];
  const houseCount = market.houses.filter((h) => marketUi.tipo === 'todas' || h.tipo === marketUi.tipo).length;

  // Resumo do rascunho: quantos itens, e em média quanto acima ou abaixo da mediana de cada um.
  let included = 0;
  let priced = 0;
  let diffSum = 0;
  let diffCount = 0;
  for (const a of anchors) {
    const d = market.draft[a];
    if (!d || !d.included) continue;
    included += 1;
    if (!d.price_cents) continue;
    priced += 1;
    const prices = marketVisible(a).map((p) => p.cents);
    if (!prices.length) continue;
    const median = quantile(prices, 0.5);
    diffSum += (d.price_cents - median) / median;
    diffCount += 1;
  }
  const avg = diffCount ? diffSum / diffCount : null;
  const tile = (label, value, note) => el('div', { class: 'balance' }, el('span', { class: 'hint' }, label), el('strong', null, value), el('span', { class: 'hint' }, note));
  const onlyA = el('input', {
    type: 'checkbox',
    checked: marketUi.onlyA,
    onchange: () => {
      marketUi.onlyA = onlyA.checked;
      render();
    },
  });
  const usedTypes = ['todas', ...Object.keys(HOUSE_TYPE).filter((t) => market.houses.some((h) => h.tipo === t))];
  const legend = (cls, label) => el('span', null, el('span', { class: cls, 'aria-hidden': 'true' }), label);

  return el(
    'main',
    { class: 'market' },
    el(
      'div',
      { class: 'mk-head' },
      el('div', null, el('h1', null, 'Cardápio'), el('p', { class: 'hint' }, 'Marque o que entra no nosso cardápio e teste um preço. Cada ponto é o preço de uma casa da região para o mesmo item.')),
      el(
        'div',
        { class: 'mk-tiles' },
        tile('No nosso rascunho', `${included} ${included === 1 ? 'item' : 'itens'}`, `${priced} com preço definido`),
        tile('Nosso nível de preço', avg === null ? '—' : Math.abs(avg) < 0.005 ? 'Na mediana' : `${Math.round(Math.abs(avg) * 100)}% ${avg > 0 ? 'acima' : 'abaixo'}`, avg === null ? 'defina preços para calcular' : 'média dos itens, contra a mediana de cada um'),
        tile('Base de comparação', `${houseCount} ${houseCount === 1 ? 'casa' : 'casas'}`, `${market.houses.reduce((n, h) => n + h.items, 0)} itens de cardápio importados`)
      )
    ),
    el(
      'div',
      { class: 'toolbar mk-filters' },
      el(
        'div',
        { class: 'mk-chips', role: 'group', 'aria-label': 'Tipo de casa' },
        usedTypes.map((t) =>
          el(
            'button',
            {
              class: `mk-chip${marketUi.tipo === t ? ' on' : ''}`,
              type: 'button',
              'aria-pressed': String(marketUi.tipo === t),
              onclick: () => {
                marketUi.tipo = t;
                render();
              },
            },
            t === 'todas' ? 'Todas as casas' : HOUSE_TYPE[t][0].toUpperCase() + HOUSE_TYPE[t].slice(1)
          )
        )
      ),
      el('label', { class: 'check', title: 'Esconde preços de fotos com mais de 12 meses e de leitura incerta' }, onlyA, 'Só preços confiáveis'),
      el('span', { class: 'spacer' }),
      marketImportButton(false)
    ),
    el(
      'div',
      { class: 'mk-legend', 'aria-label': 'Legenda' },
      legend('mk-mark', 'casa'),
      legend('mk-mark mk-ref', 'casa em destaque'),
      legend('mk-mark weak', 'foto antiga ou leitura incerta'),
      legend('mk-key-band', 'metade central'),
      legend('mk-key-median', 'mediana'),
      legend('mk-key-ours', 'nosso preço')
    ),
    el(
      'div',
      { class: 'mk-houses', role: 'group', 'aria-label': 'Casas monitoradas' },
      market.houses
        .filter((h) => marketUi.tipo === 'todas' || h.tipo === marketUi.tipo)
        .map((h) => {
          const on = marketUi.highlight.has(h.id);
          return el(
            'button',
            {
              class: `mk-badge${on ? ' on' : ''}${marketUi.focus === h.id ? ' focus' : ''}`,
              type: 'button',
              'aria-pressed': String(on),
              title: on ? 'Tirar do destaque' : 'Destacar no gráfico',
              onclick: () => {
                // Clicar destaca e mostra a ficha; clicar de novo na casa da ficha tira o destaque.
                if (on && marketUi.focus === h.id) {
                  marketUi.highlight.delete(h.id);
                  marketUi.focus = null;
                } else {
                  marketUi.highlight.add(h.id);
                  marketUi.focus = h.id;
                }
                render();
              },
            },
            el('span', { class: 'mk-badge-dot', 'aria-hidden': 'true' }),
            h.name
          );
        })
    ),
    marketUi.focus && marketHouseCard(marketHouse(marketUi.focus)),
    el(
      'div',
      { class: 'mk-body' },
      el(
        'div',
        { class: 'mk-table' },
        el(
          'div',
          { class: 'mk-inner' },
          market.sections.map((sec) => {
            const axis = marketAxis(sec);
            const pct = (c) => `${((c - axis.min) / (axis.max - axis.min)) * 100}%`;
            return el(
              'section',
              { 'aria-label': sec.title },
              el(
                'div',
                { class: 'mk-row mk-sec' },
                el('h2', null, sec.title),
                el('div', { class: 'mk-ticks', 'aria-hidden': 'true' }, axis.ticks.map((t) => el('span', { style: { left: pct(t) } }, `R$ ${t / 100}`))),
                el('span', { class: 'hint mk-num' }, 'Mediana'),
                el('span', { class: 'hint' }, 'Nosso preço'),
                el('span', { class: 'hint' }, 'Onde ficamos')
              ),
              sec.items.map((a) => marketRow(a, axis, houseCount))
            );
          })
        )
      ),
      marketDetail()
    )
  );
}

// ---------- catálogo de livros ----------

let books = null; // última resposta do servidor (totais e opções de filtro)
let bookItems = []; // livros já carregados para os filtros atuais
let bookSeq = 0;
let bookTimer;
let bookGrid = null;
let bookCount = null;
const bookUi = { q: '', selo: '', genero: '', disp: '', picked: '', sort: 'recentes' };

function bookQuery(extra) {
  const [grupo, selo] = bookUi.selo.split('|');
  const params = { q: bookUi.q, grupo, selo, genero: bookUi.genero, disponibilidade: bookUi.disp, picked: bookUi.picked, sort: bookUi.sort, ...extra };
  return Object.entries(params)
    .filter(([, v]) => v !== '' && v != null)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');
}

// reset = filtros mudaram (recomeça do início); senão, busca a página seguinte.
async function loadBooks(reset) {
  const mine = ++bookSeq;
  try {
    const res = await api('GET', `/books?${bookQuery({ offset: reset ? 0 : bookItems.length })}`);
    if (mine !== bookSeq) return; // já há uma busca mais nova a caminho
    const first = !books;
    books = res;
    bookItems = reset ? res.items : [...bookItems, ...res.items];
    if (first || !bookGrid || !document.contains(bookGrid)) render();
    else drawBooks();
  } catch (e) {
    if (me) toast(e.message);
  }
}

function bookCover(b, large) {
  const blank = () => el('span', { class: 'book-blank' }, b.titulo);
  if (!b.capa_url) return blank();
  return el('img', { src: b.capa_url, alt: large ? `Capa de ${b.titulo}` : '', loading: 'lazy', referrerPolicy: 'no-referrer', onerror: (e) => e.currentTarget.replaceWith(blank()) });
}

async function togglePick(b) {
  try {
    const { on } = await api('POST', `/books/${b.id}/pick`, {});
    b.picks = on ? [...b.picks, me.id] : b.picks.filter((id) => id !== me.id);
    const item = bookItems.find((x) => x.id === b.id);
    if (item) item.picks = b.picks;
    if (books) books.picked += on && b.picks.length === 1 ? 1 : !on && b.picks.length === 0 ? -1 : 0;
  } catch (e) {
    toast(e.message);
  }
  drawBooks();
}

function pickButton(b, withLabel) {
  const mine = b.picks.includes(me.id);
  const names = b.picks.map((id) => (userById(id) || {}).name).filter(Boolean).join(', ');
  return el(
    'button',
    {
      class: `book-pick${mine ? ' on' : ''}${b.picks.length ? ' some' : ''}`,
      type: 'button',
      'aria-pressed': String(mine),
      'aria-label': mine ? `Tirar ${b.titulo} da minha seleção` : `Selecionar ${b.titulo}`,
      title: names ? `Selecionado por ${names}` : 'Selecionar para o acervo',
      onclick: () => togglePick(b),
    },
    mine ? '★' : '☆',
    b.picks.length > 0 && el('span', null, String(b.picks.length)),
    withLabel && el('span', null, mine ? 'Na minha seleção' : 'Selecionar')
  );
}

function bookCard(b) {
  const out = b.disponibilidade && b.disponibilidade !== 'Disponível';
  return el(
    'li',
    { class: `book${out ? ' out' : ''}` },
    el(
      'button',
      { class: 'book-open', type: 'button', onclick: () => bookDialog(b.id) },
      el('span', { class: 'book-cover' }, bookCover(b), out && el('span', { class: 'tag' }, b.disponibilidade)),
      el('strong', null, b.titulo),
      el('span', { class: 'hint' }, b.autores || '—'),
      el('span', { class: 'hint' }, [b.selo, b.ano_publicacao].filter(Boolean).join(' · ')),
      b.preco_cents && el('span', { class: 'book-price' }, `R$ ${reais(b.preco_cents)}`)
    ),
    pickButton(b)
  );
}

function drawBooks() {
  if (!bookGrid || !books) return;
  if (bookCount) bookCount.textContent = `${books.total.toLocaleString('pt-BR')} ${books.total === 1 ? 'livro' : 'livros'}${books.total < books.catalog ? ` de ${books.catalog.toLocaleString('pt-BR')}` : ''} · ${books.picked} selecionado(s)`;
  const rest = books.total - bookItems.length;
  bookGrid.replaceChildren(
    bookItems.length ? el('ul', { class: 'books' }, bookItems.map(bookCard)) : el('p', { class: 'hint empty' }, 'Nenhum livro com esses filtros.'),
    rest > 0 && el('div', { class: 'book-more' }, el('button', { class: 'btn', type: 'button', onclick: () => loadBooks(false) }, `Carregar mais (${rest.toLocaleString('pt-BR')} restantes)`))
  );
}

async function bookDialog(id) {
  let b;
  try {
    b = await api('GET', `/books/${id}`);
  } catch (e) {
    return toast(e.message);
  }
  const row = (label, value) => value && el('div', { class: 'book-fact' }, el('dt', null, label), el('dd', null, value));
  const rating = (site, nota, n, extra) =>
    (nota || n) && el('div', { class: 'balance' }, el('span', { class: 'hint' }, site), el('strong', null, nota || '—'), el('span', { class: 'hint' }, [n && `${Number(n).toLocaleString('pt-BR')} avaliações`, extra].filter(Boolean).join(' · ')));
  const ratings = [
    rating('Amazon', b.amazon_nota, b.amazon_avaliacoes, b.amazon_ranking && `ranking ${b.amazon_ranking}`),
    rating('Goodreads', b.goodreads_nota, b.goodreads_avaliacoes, b.goodreads_resenhas && `${b.goodreads_resenhas} resenhas`),
    rating('Skoob', b.skoob_nota, b.skoob_avaliacoes, b.skoob_leram && `${b.skoob_leram} leram`),
  ].filter(Boolean);
  const pickSlot = el('span', null, pickButton(b, true));
  const dlg = el(
    'dialog',
    { class: 'modal item book-modal' },
    el(
      'header',
      { class: 'item-head' },
      el('div', null, el('h2', null, b.titulo), b.subtitulo && el('p', { class: 'hint' }, b.subtitulo), el('p', null, b.autores)),
      el('button', { class: 'icon', type: 'button', 'aria-label': 'Fechar', title: 'Fechar', onclick: () => dlg.close() }, '✕')
    ),
    el(
      'div',
      { class: 'book-detail' },
      el('div', { class: 'book-side' }, el('span', { class: 'book-cover' }, bookCover(b, true)), pickSlot, b.url && el('a', { class: 'btn', href: b.url, target: '_blank', rel: 'noopener noreferrer' }, 'Página na editora'), b.link_amazon && el('a', { class: 'btn', href: b.link_amazon, target: '_blank', rel: 'noopener noreferrer' }, 'Ver na Amazon')),
      el(
        'div',
        { class: 'book-main' },
        el(
          'dl',
          { class: 'book-facts' },
          row('Editora', b.selo === b.grupo ? b.selo : `${b.selo} (${b.grupo})`),
          row('Lançamento', b.data_lancamento ? b.data_lancamento.split('-').reverse().join('/') : b.ano_publicacao),
          row('Edição', [b.edicao_numero && `${b.edicao_numero}ª`, b.edicao_obs].filter(Boolean).join(' · ')),
          row('Preço de capa', b.preco_cents && `R$ ${reais(b.preco_cents)}`),
          row('Situação', b.disponibilidade),
          row('Formato', [b.formato, b.paginas && `${b.paginas} páginas`, b.dimensoes].filter(Boolean).join(' · ')),
          row('Gênero', [b.genero, b.classificacao].filter(Boolean).join(' · ')),
          row('Série', b.serie),
          row('Título original', b.titulo_original),
          row('Tradução', b.tradutor),
          row('Origem do autor', b.origem_autor),
          row('Prêmios', b.premios),
          row('Tiragem', b.tiragem),
          row('ISBN', [b.isbn, b.isbn_ebook && `e-book ${b.isbn_ebook}`, b.isbn_audiolivro && `audiolivro ${b.isbn_audiolivro}`].filter(Boolean).join(' · '))
        ),
        ratings.length > 0 && el('div', { class: 'book-ratings' }, ratings),
        ratings.length > 0 && b.data_consulta && el('p', { class: 'hint' }, `Notas consultadas em ${b.data_consulta.split('-').reverse().join('/')}.`),
        b.sinopse && el('h3', null, 'Sinopse'),
        b.sinopse && el('p', { class: 'rich' }, b.sinopse),
        b.sobre_autor && el('h3', null, 'Sobre o autor'),
        b.sobre_autor && el('p', { class: 'rich' }, b.sobre_autor),
        b.temas && el('p', { class: 'hint' }, `Temas: ${b.temas}`)
      )
    )
  );
  // Selecionar dentro da janela atualiza o botão aqui e o cartão na grade.
  pickSlot.addEventListener('click', () => setTimeout(() => pickSlot.replaceChildren(pickButton(b, true)), 400));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

// Lista dos selecionados no formato que o prompt de notas (Amazon, Goodreads, Skoob) espera.
async function exportPicks() {
  try {
    const res = await api('GET', '/books?picked=todos&limit=2000&sort=autor');
    if (!res.items.length) return toast('Ninguém selecionou livros ainda.');
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [['isbn', 'titulo', 'autores', 'selo', 'link_amazon', 'selecionado_por'], ...res.items.map((b) => [b.isbn, b.titulo, b.autores, b.selo, b.link_amazon, b.picks.map((id) => (userById(id) || {}).name).filter(Boolean).join(', ')])];
    const a = el('a', { href: URL.createObjectURL(new Blob([`\ufeff${rows.map((r) => r.map(cell).join(';')).join('\r\n')}`], { type: 'text/csv;charset=utf-8' })), download: `livros-selecionados-${today()}.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  } catch (e) {
    toast(e.message);
  }
}

function bookImportButton(primary) {
  const picker = el('input', {
    type: 'file',
    accept: '.csv,text/csv',
    hidden: true,
    onchange: async () => {
      const file = picker.files[0];
      picker.value = '';
      if (!file) return;
      toast('Importando catálogo… pode levar alguns segundos.');
      try {
        const res = await fetch('/api/books/import', { method: 'POST', headers: { 'Content-Type': 'text/csv', 'X-Requested-With': 'obsoleta' }, body: file });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Não foi possível importar a planilha.');
        toast(`Importado: ${data.added} novos, ${data.updated} atualizados${data.skipped ? `, ${data.skipped} linhas ignoradas` : ''}.`);
      } catch (e) {
        toast(e.message);
      }
      books = null;
      loadBooks(true);
    },
  });
  return el('span', null, picker, el('button', { class: `btn${primary ? ' primary' : ''}`, type: 'button', onclick: () => picker.click() }, 'Importar planilha'));
}

function booksView() {
  if (!books) {
    if (!bookSeq) loadBooks(true);
    return el('main', { class: 'catalog' }, el('p', { class: 'hint empty' }, 'Carregando…'));
  }
  if (!books.catalog) {
    return el(
      'main',
      { class: 'catalog' },
      el('div', { class: 'mk-head' }, el('div', null, el('h1', null, 'Catálogo'), el('p', { class: 'hint' }, 'Os livros das editoras, para montar a seleção do acervo.'))),
      el(
        'div',
        { class: 'backup' },
        el('h2', null, 'Ainda não há catálogo importado'),
        el('p', { class: 'hint' }, me.is_admin ? 'Importe o arquivo catalogo_editoras.csv. Depois, planilhas parciais (só ISBN e notas, ou o catálogo de outra editora) podem ser importadas por cima: cada livro é casado pelo ISBN.' : 'Peça a um admin para importar a planilha do catálogo.'),
        me.is_admin && bookImportButton(true)
      )
    );
  }
  const reload = () => loadBooks(true);
  const select = (key, label, options) => {
    const node = el(
      'select',
      {
        'aria-label': label,
        onchange: () => {
          bookUi[key] = node.value;
          reload();
        },
      },
      options
    );
    return node;
  };
  const opt = (value, label) => el('option', { value, selected: value === undefined ? false : null }, label);
  const pick = (key, value, label) => el('option', { value, selected: bookUi[key] === value }, label);
  const groups = [...new Set(books.selos.map((x) => x.grupo))];
  const search = el('input', {
    id: 'book-q',
    type: 'search',
    value: bookUi.q,
    placeholder: 'Buscar por título, autor, tema, ISBN…',
    'aria-label': 'Buscar no catálogo',
    autocomplete: 'off',
    oninput: () => {
      bookUi.q = search.value;
      clearTimeout(bookTimer);
      bookTimer = setTimeout(reload, 250);
    },
  });
  bookGrid = el('div', { class: 'book-grid' });
  bookCount = el('span', { id: 'book-count', class: 'hint', 'aria-live': 'polite' });
  const view = el(
    'main',
    { class: 'catalog' },
    el('div', { class: 'mk-head' }, el('div', null, el('h1', null, 'Catálogo'), el('p', { class: 'hint' }, 'Os livros das editoras, para montar a seleção do acervo. A estrela marca um livro como candidato; todos veem quem marcou.'))),
    el(
      'div',
      { class: 'toolbar book-filters' },
      search,
      select('selo', 'Editora ou selo', [
        pick('selo', '', 'Todas as editoras'),
        ...groups.map((g) => {
          const selos = books.selos.filter((x) => x.grupo === g);
          return el('optgroup', { label: g }, selos.length > 1 && pick('selo', `${g}|`, `Todo o grupo (${selos.reduce((n, x) => n + x.n, 0).toLocaleString('pt-BR')})`), selos.map((x) => pick('selo', `${g}|${x.selo}`, `${x.selo} (${x.n.toLocaleString('pt-BR')})`)));
        }),
      ]),
      select('genero', 'Gênero', [pick('genero', '', 'Todos os gêneros'), ...books.generos.map((x) => pick('genero', x.name, `${x.name} (${x.n.toLocaleString('pt-BR')})`))]),
      select('disp', 'Situação', [pick('disp', '', 'Qualquer situação'), ...['Disponível', 'Pré Venda', 'Sob Demanda', 'Esgotado'].map((d) => pick('disp', d, d))]),
      select('picked', 'Seleção', [pick('picked', '', 'Todos os livros'), pick('picked', 'todos', 'Selecionados por alguém'), pick('picked', 'meus', 'Minha seleção')]),
      select('sort', 'Ordem', [
        pick('sort', 'recentes', 'Mais recentes'),
        pick('sort', 'antigos', 'Mais antigos'),
        pick('sort', 'titulo', 'Título'),
        pick('sort', 'autor', 'Autor'),
        pick('sort', 'preco_menor', 'Menor preço'),
        pick('sort', 'preco_maior', 'Maior preço'),
      ])
    ),
    el(
      'div',
      { class: 'toolbar book-bar' },
      bookCount,
      el('span', { class: 'spacer' }),
      el('button', { class: 'btn', type: 'button', onclick: exportPicks }, 'Exportar selecionados'),
      me.is_admin && bookImportButton(false)
    ),
    bookGrid
  );
  drawBooks();
  return view;
}

// ---------- pessoas ----------

function personDialog(u) {
  const self = u && u.id === me.id;
  formDialog({
    title: u ? 'Editar pessoa' : 'Nova pessoa',
    fields: [
      { name: 'name', label: 'Nome', value: u && u.name, required: true },
      { name: 'email', label: 'E-mail', type: 'email', value: u && u.email, required: true },
      {
        name: 'password',
        label: u ? 'Nova senha (deixe vazio para manter)' : 'Senha inicial',
        type: 'password',
        required: !u,
        minLength: 10,
        autocomplete: 'new-password',
        hint: 'Mínimo de 10 caracteres. Passe por um canal seguro e peça para a pessoa trocar no primeiro acesso.',
      },
      !self && { name: 'is_admin', label: 'Pode gerenciar pessoas (admin)', type: 'checkbox', value: u && u.is_admin },
      u && !self && { name: 'active', label: 'Acesso ativo', type: 'checkbox', value: u.active },
      { name: 'vota', label: 'Vota nas rodadas de votação (sócio)', type: 'checkbox', value: u ? !!u.vota : true },
      u && u.passkeys > 0 && { name: 'clear_passkeys', label: `Remover as ${u.passkeys} passkey(s) desta pessoa (aparelho perdido)`, type: 'checkbox', value: false },
    ].filter(Boolean),
    onSubmit: (v) => {
      if (!v.password) delete v.password;
      return u ? api('PATCH', `/users/${u.id}`, v) : api('POST', '/users', v);
    },
  });
}

function peopleView() {
  return el(
    'main',
    { class: 'people' },
    el('div', { class: 'toolbar' }, el('button', { class: 'btn', type: 'button', onclick: () => personDialog(null) }, '+ Nova pessoa')),
    el(
      'ul',
      { class: 'people-list' },
      (people || []).map((u) =>
        el(
          'li',
          { class: u.active ? '' : 'inactive' },
          avatar(u.id),
          el('div', null, el('strong', null, u.name), el('p', { class: 'hint' }, u.email)),
          el('span', { class: 'spacer' }),
          u.is_admin ? el('span', { class: 'tag' }, 'admin') : null,
          u.vota ? null : el('span', { class: 'tag' }, 'não vota'),
          !u.active && el('span', { class: 'tag' }, 'sem acesso'),
          el('button', { class: 'btn quiet', type: 'button', onclick: () => personDialog(u) }, 'Editar')
        )
      )
    ),
    el(
      'div',
      { class: 'backup' },
      el('h2', null, 'Backup'),
      el('p', { class: 'hint' }, 'Baixa um arquivo com tudo: tarefas, referências, comentários, contas, imagens e arquivos. Guarde fora do servidor, em lugar seguro — ele contém os documentos dos sócios.'),
      el('a', { class: 'btn', href: '/api/backup' }, 'Baixar backup agora')
    ),
    el('p', { class: 'hint' }, 'Não há cadastro público: só quem está nesta lista, com acesso ativo, consegue entrar. Desativar alguém encerra as sessões dessa pessoa na hora.')
  );
}

// ---------- passkeys ----------

const b64uToBuf = (str) => Uint8Array.from(atob(str.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const bufToB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const passkeysSupported = () => !!(window.PublicKeyCredential && navigator.credentials);

// Cancelar o aviso do sistema não é erro: devolve null.
async function askAuthenticator(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e.name === 'NotAllowedError' || e.name === 'AbortError') return null;
    if (e.name === 'InvalidStateError') throw new Error('Este aparelho já tem uma passkey cadastrada para a sua conta.');
    throw new Error('O aparelho não conseguiu usar a passkey.');
  }
}

function deviceName() {
  const ua = navigator.userAgent;
  const names = [[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Mac OS X|Macintosh/, 'Mac'], [/Windows/, 'Windows'], [/Linux/, 'Linux']];
  return (names.find(([re]) => re.test(ua)) || [null, 'Passkey'])[1];
}

async function registerPasskey() {
  const { flow, options } = await api('POST', '/passkeys/register/options', {});
  const cred = await askAuthenticator(() =>
    navigator.credentials.create({
      publicKey: {
        ...options,
        challenge: b64uToBuf(options.challenge),
        user: { ...options.user, id: b64uToBuf(options.user.id) },
        excludeCredentials: (options.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })),
      },
    })
  );
  if (!cred) return false;
  await api('POST', '/passkeys/register/verify', {
    flow,
    name: deviceName(),
    response: {
      id: cred.id,
      rawId: bufToB64u(cred.rawId),
      type: cred.type,
      authenticatorAttachment: cred.authenticatorAttachment || undefined,
      clientExtensionResults: cred.getClientExtensionResults(),
      response: {
        clientDataJSON: bufToB64u(cred.response.clientDataJSON),
        attestationObject: bufToB64u(cred.response.attestationObject),
        transports: cred.response.getTransports ? cred.response.getTransports() : undefined,
      },
    },
  });
  return true;
}

async function loginWithPasskey() {
  const { flow, options } = await api('POST', '/passkeys/login/options', {});
  const cred = await askAuthenticator(() =>
    navigator.credentials.get({ publicKey: { ...options, challenge: b64uToBuf(options.challenge), allowCredentials: [] } })
  );
  if (!cred) return null;
  return api('POST', '/passkeys/login/verify', {
    flow,
    response: {
      id: cred.id,
      rawId: bufToB64u(cred.rawId),
      type: cred.type,
      authenticatorAttachment: cred.authenticatorAttachment || undefined,
      clientExtensionResults: cred.getClientExtensionResults(),
      response: {
        clientDataJSON: bufToB64u(cred.response.clientDataJSON),
        authenticatorData: bufToB64u(cred.response.authenticatorData),
        signature: bufToB64u(cred.response.signature),
        userHandle: cred.response.userHandle ? bufToB64u(cred.response.userHandle) : undefined,
      },
    },
  });
}

// Depois de entrar com senha, convida a cadastrar uma passkey — a menos que a pessoa
// já tenha uma para este endereço ou tenha dispensado o convite neste aparelho.
async function offerPasskey() {
  const dismissedKey = `passkey-dispensada-${me.id}`;
  try {
    if (!passkeysSupported() || localStorage.getItem(dismissedKey)) return;
  } catch {
    return;
  }
  const keys = await api('GET', '/passkeys').catch(() => null);
  if (!keys || keys.some((k) => k.rp_id === location.hostname) || document.querySelector('dialog[open]')) return;

  const err = el('p', { class: 'form-error', role: 'alert' });
  const add = el(
    'button',
    {
      class: 'btn primary',
      type: 'button',
      onclick: async () => {
        err.textContent = '';
        add.disabled = true;
        try {
          if (await registerPasskey()) {
            toast('Passkey cadastrada. Da próxima vez, use "Entrar com passkey".');
            dlg.close();
            return;
          }
        } catch (e) {
          err.textContent = e.message;
        }
        add.disabled = false;
      },
    },
    'Cadastrar passkey'
  );
  const dlg = el(
    'dialog',
    { class: 'modal' },
    el('h2', null, 'Entrar sem senha neste aparelho?'),
    el('p', null, 'Cadastre uma passkey para entrar com a digital, o rosto ou o PIN do aparelho. Leva alguns segundos e a senha continua valendo.'),
    err,
    el(
      'div',
      { class: 'modal-actions' },
      el('span', { class: 'spacer' }),
      el(
        'button',
        {
          class: 'btn',
          type: 'button',
          onclick: () => {
            try {
              localStorage.setItem(dismissedKey, '1');
            } catch {}
            dlg.close();
          },
        },
        'Agora não'
      ),
      add
    ),
    el('p', { class: 'hint' }, 'Dá para cadastrar ou remover depois em "Conta".')
  );
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

function accountDialog() {
  const list = el('ul', { class: 'passkey-list' });
  const err = el('p', { class: 'form-error', role: 'alert' });
  const load = async () => {
    const keys = await api('GET', '/passkeys').catch(() => []);
    list.replaceChildren(
      ...(keys.length
        ? keys.map((k) =>
            el(
              'li',
              null,
              el(
                'div',
                null,
                el('strong', null, k.name),
                el(
                  'p',
                  { class: 'hint' },
                  `Criada em ${fmtWhen(k.created_at)} · ${k.last_used_at ? `último uso em ${fmtWhen(k.last_used_at)}` : 'nunca usada'}`,
                  k.rp_id !== location.hostname && ` · vale só em ${k.rp_id}`
                )
              ),
              el('span', { class: 'spacer' }),
              el(
                'button',
                {
                  class: 'btn danger',
                  type: 'button',
                  onclick: async () => {
                    if (!confirm(`Remover a passkey "${k.name}"? Esse aparelho deixa de entrar sem senha.`)) return;
                    await api('DELETE', `/passkeys/${k.id}`).catch((e) => toast(e.message));
                    load();
                  },
                },
                'Remover'
              )
            )
          )
        : [el('li', { class: 'hint' }, 'Nenhuma passkey cadastrada. Você entra com e-mail e senha.')])
    );
  };
  const add = el(
    'button',
    {
      class: 'btn primary',
      type: 'button',
      onclick: async () => {
        err.textContent = '';
        add.disabled = true;
        try {
          if (await registerPasskey()) toast('Passkey cadastrada.');
          await load();
        } catch (e) {
          err.textContent = e.message;
        }
        add.disabled = false;
      },
    },
    'Cadastrar passkey neste aparelho'
  );
  const dlg = el(
    'dialog',
    { class: 'modal item' },
    el(
      'header',
      { class: 'item-head' },
      el('h2', null, 'Minha conta'),
      el('button', { class: 'icon', type: 'button', 'aria-label': 'Fechar', title: 'Fechar', onclick: () => dlg.close() }, '✕')
    ),
    el('p', { class: 'hint' }, `${me.name} · ${me.email}`),
    el('h3', null, 'Passkeys'),
    el('p', { class: 'hint' }, 'Entre com a digital, o rosto ou o PIN do aparelho, sem digitar senha. A senha continua valendo como alternativa.'),
    list,
    err,
    passkeysSupported() ? el('div', null, add) : el('p', { class: 'hint' }, 'Este navegador não oferece passkeys.'),
    el('h3', null, 'Senha'),
    el('div', null, el('button', { class: 'btn', type: 'button', onclick: () => { dlg.close(); passwordDialog(); } }, 'Alterar senha'))
  );
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  load();
}

// ---------- casca ----------

function passwordDialog() {
  formDialog({
    title: 'Alterar senha',
    fields: [
      { name: 'current', label: 'Senha atual', type: 'password', required: true, autocomplete: 'current-password' },
      { name: 'next', label: 'Nova senha', type: 'password', required: true, minLength: 10, autocomplete: 'new-password', hint: 'Mínimo de 10 caracteres.' },
    ],
    onSubmit: async (v) => {
      await api('POST', '/me/password', v);
      toast('Senha alterada.');
    },
  });
}

// A tela de entrada mostra só a passkey; e-mail e senha ficam atrás de um link.
// Navegadores sem passkey vão direto para e-mail e senha.
let loginWithPassword = false;

function loginView() {
  const usePassword = loginWithPassword || !passkeysSupported();
  const err = el('p', { class: 'form-error', role: 'alert' });
  const switchTo = (password) =>
    el(
      'button',
      {
        class: 'linklike login-switch',
        type: 'button',
        onclick: () => {
          loginWithPassword = password;
          render();
          const first = document.getElementById('l-email');
          if (first) first.focus();
        },
      },
      password ? 'Entrar com e-mail e senha' : 'Entrar com passkey'
    );
  const header = [el('h1', { class: 'brand' }, 'Obsoleta'), el('p', { class: 'hint' }, 'Área dos sócios.')];

  if (!usePassword) {
    const btn = el(
      'button',
      {
        class: 'btn primary',
        type: 'button',
        onclick: async () => {
          err.textContent = '';
          btn.disabled = true;
          try {
            const user = await loginWithPasskey();
            if (user) {
              me = user;
              await refresh(true);
              return;
            }
          } catch (ex) {
            err.textContent = `${ex.message} Se for o seu primeiro acesso neste aparelho, entre com e-mail e senha.`;
          }
          btn.disabled = false;
        },
      },
      'Entrar com passkey'
    );
    return el('main', { class: 'login' }, el('form', { onsubmit: (e) => e.preventDefault() }, header, err, btn, switchTo(true)));
  }

  const mail = el('input', { id: 'l-email', type: 'email', required: true, autocomplete: 'username' });
  const pw = el('input', { id: 'l-pw', type: 'password', required: true, autocomplete: 'current-password' });
  const btn = el('button', { class: 'btn primary', type: 'submit' }, 'Entrar');
  return el(
    'main',
    { class: 'login' },
    el(
      'form',
      {
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          btn.disabled = true;
          try {
            me = await api('POST', '/login', { email: mail.value, password: pw.value });
            loginWithPassword = false;
            await refresh(true);
            offerPasskey();
          } catch (ex) {
            err.textContent = ex.message;
            btn.disabled = false;
          }
        },
      },
      header,
      el('div', { class: 'field' }, el('label', { for: 'l-email' }, 'E-mail'), mail),
      el('div', { class: 'field' }, el('label', { for: 'l-pw' }, 'Senha'), pw),
      err,
      btn,
      passkeysSupported() && switchTo(false)
    )
  );
}

function render() {
  if (!me) {
    disconnectLive();
    prunePaymentThreads(null, true); // nada de uma sessão passa para a próxima pessoa que entrar
    modelFrame = null;
    polls = null;
    pollUi.drafts.clear();
    finUi.selected = null;
    finUi.draft = null;
    finUi.scrollLeft = null;
    for (const d of document.querySelectorAll('dialog')) d.remove();
    root.replaceChildren(loginView());
    return;
  }
  if (!state) return;
  if (view === 'people' && !me.is_admin) view = 'tasks';
  const pageY = window.scrollY;
  const sameView = root.dataset.view === view;
  root.dataset.view = view;
  if (view !== 'ledger' || finUi.area !== 'payments') prunePaymentThreads();
  const boardScroll = root.querySelector('.board');
  const scrollLeft = boardScroll ? boardScroll.scrollLeft : 0;
  // Se a pessoa está digitando uma nova tarefa, o texto sobrevive ao redesenho da tela.
  const typed = document.activeElement;
  const searching = typed && typed.id === 'book-q' ? { at: typed.selectionStart } : null;
  const draft =
    typed && typed.classList.contains('quick') && root.contains(typed)
      ? { cat: typed.closest('.column').dataset.cat, value: typed.value, at: typed.selectionStart }
      : null;

  const tab = (id, label, hash) =>
    el(
      'button',
      {
        class: `tab${view === id ? ' on' : ''}`,
        type: 'button',
        'aria-current': view === id ? 'page' : null,
        onclick: () => {
          view = id;
          history.replaceState(null, '', hash);
          render();
          if (id === 'market' || id === 'polls') refresh(true); // estas abas têm dados próprios, buscados ao abrir
        },
      },
      label
    );

  const header = el(
      'header',
      { class: 'top' },
      el('span', { class: 'brand' }, 'Obsoleta'),
      el('nav', null, tab('tasks', 'Tarefas', '#tarefas'), tab('refs', 'Referências', '#referencias'), tab('files', 'Arquivos', '#arquivos'), tab('ledger', 'Financeiro', finUi.area === 'ledger' ? '#conta' : '#pagamentos'), tab('polls', 'Acordo de sócios', '#votacao'), tab('market', 'Cardápio', '#cardapio'), tab('books', 'Catálogo', '#catalogo'), tab('model', '3D', '#3d'), me.is_admin && tab('people', 'Pessoas', '#pessoas')),
      el('span', { class: 'spacer' }),
      el(
        'button',
        { class: `btn quiet${state.mentions.length ? ' alert' : ''}`, type: 'button', onclick: mentionsDialog },
        state.mentions.length ? `@ ${state.mentions.length} ${state.mentions.length === 1 ? 'menção' : 'menções'}` : '@'
      ),
      el(
        'button',
        { class: 'btn quiet bell', type: 'button', 'aria-label': 'Buscar', title: 'Buscar (Ctrl+K)', onclick: spotlight },
        lineIcon('M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14z', 'M20 20l-4-4')
      ),
      el(
        'button',
        {
          class: `btn quiet bell${state.activity_unread ? ' has' : ''}`,
          type: 'button',
          'aria-label': state.activity_unread ? `Novidades: ${state.activity_unread} não vistas` : 'Novidades',
          title: 'Novidades',
          onclick: activityDialog,
        },
        lineIcon('M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9', 'M13.73 21a2 2 0 0 1-3.46 0'),
        state.activity_unread > 0 && el('span', { class: 'badge' }, state.activity_unread > 99 ? '99+' : String(state.activity_unread))
      ),
      el('span', { class: 'who' }, me.name),
      el('button', { class: 'btn quiet', type: 'button', onclick: accountDialog }, 'Conta'),
      el(
        'button',
        {
          class: 'btn quiet',
          type: 'button',
          onclick: async () => {
            await api('POST', '/logout').catch(() => {});
            me = null;
            state = null;
            stateJson = '';
            render();
          },
        },
        'Sair'
      )
    );
  // Na aba 3D, só o topo é redesenhado: tirar a moldura do lugar a recarregaria (e o ângulo escolhido se perderia).
  const modelShown = view === 'model' && modelFrame && modelFrame.isConnected && root.querySelector('header.top');
  if (modelShown) root.querySelector('header.top').replaceWith(header);
  else
    root.replaceChildren(
      header,
      view === 'refs' ? refsView() : view === 'files' ? filesView() : view === 'ledger' ? (finUi.area === 'ledger' ? ledgerView() : paymentsView()) : view === 'market' ? marketView() : view === 'books' ? booksView() : view === 'model' ? modelView() : view === 'polls' ? pollsView() : view === 'people' ? peopleView() : tasksView()
    );

  const board = root.querySelector('.board');
  if (board) board.scrollLeft = scrollLeft;
  restorePayScroll();
  // No celular as abas rolam para o lado: garante que a aba atual esteja à vista, rolando só a barra
  // de abas (scrollIntoView rolaria também a página até o topo, a cada atualização da tela).
  const current = root.querySelector('.tab.on');
  const nav = current && current.parentElement;
  if (nav && nav.scrollWidth > nav.clientWidth) {
    const left = current.offsetLeft - nav.offsetLeft;
    if (left < nav.scrollLeft) nav.scrollLeft = left;
    else if (left + current.offsetWidth > nav.scrollLeft + nav.clientWidth) nav.scrollLeft = left + current.offsetWidth - nav.clientWidth;
  }
  // Redesenhar não muda a rolagem vertical (votar, salvar, atualização ao vivo); trocar de aba volta ao topo.
  if (!sameView) window.scrollTo(0, 0);
  else if (window.scrollY !== pageY) window.scrollTo(0, pageY);
  // A conversa do pagamento é o mesmo bloco de antes do redesenho: quem estava escrevendo continua.
  if (typed && typed.isConnected && typed !== document.activeElement && typed.closest('.pay-comments') && !document.querySelector('dialog[open]')) typed.focus();
  if (focusCat != null) {
    const q = root.querySelector(`.column[data-cat="${focusCat}"] .quick`);
    if (q) q.focus();
    focusCat = null;
  } else if (searching && !document.querySelector('dialog[open]')) {
    const box = document.getElementById('book-q');
    if (box) {
      box.focus();
      box.setSelectionRange(searching.at, searching.at);
    }
  } else if (draft && !document.querySelector('dialog[open]')) {
    const q = root.querySelector(`.column[data-cat="${draft.cat}"] .quick`);
    if (q) {
      q.value = draft.value;
      q.focus();
      q.setSelectionRange(draft.at, draft.at);
    }
  }
}

// Clicar fora de uma janela (no fundo escurecido) fecha a janela. O clique precisa começar e
// terminar fora, para que selecionar um texto e soltar o mouse do lado de fora não feche nada.
// Se houver algo digitado e não salvo, pede confirmação antes de descartar.
{
  const outside = (dlg, e) => {
    const r = dlg.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  const unsaved = (dlg) =>
    dlg.classList.contains('spotlight')
      ? false
      : dlg.classList.contains('item') ? Number(dlg.dataset.pending) > 0 || [...dlg.querySelectorAll('.composer textarea')].some((t) => t.value.trim()) : dlg.dataset.dirty === '1';
  let downOutside = false;
  document.addEventListener('input', (e) => {
    const dlg = e.target.closest && e.target.closest('dialog');
    if (dlg) dlg.dataset.dirty = '1';
  });
  document.addEventListener('pointerdown', (e) => {
    downOutside = e.target instanceof HTMLDialogElement && outside(e.target, e);
  });
  document.addEventListener('click', (e) => {
    const dlg = e.target;
    if (!downOutside || !(dlg instanceof HTMLDialogElement) || !outside(dlg, e)) return;
    downOutside = false;
    if (unsaved(dlg) && !confirm('Fechar e descartar o que você digitou?')) return;
    dlg.close();
  });
}

// Soltar um arquivo fora de uma área de destino não deve fazer o navegador abrir o arquivo.
for (const type of ['dragover', 'drop']) {
  window.addEventListener(type, (e) => {
    if (hasFiles(e) && !e.defaultPrevented) e.preventDefault();
  });
}

(async function start() {
  try {
    me = await api('GET', '/me');
  } catch {
    me = null;
  }
  render();
  await refresh(true);
  // Rede de segurança caso a conexão ao vivo esteja indisponível.
  setInterval(() => {
    refresh();
    maybeReload();
  }, 20000);
  window.addEventListener('focus', () => refresh());
})();
