/* Interface GOATSKINS */
// Paleta padrão da marca: grafite quase preto, blocos cinza-grafite e laranja como destaque.
const CORES_PADRAO = { gold: "#f08a2b", copper: "#c4621a", slate: "#102440", navy: "#0e1a33" };
let S = { eu: null, naoLidas: 0, s: { titulo: "", sub: "", banner: "", cores: { ...CORES_PADRAO } }, c: [] };
let view = "sorteios";
let sorteioAtual = null, pedidoPendente = null, buscandoPendente = false, encerrarPedidoModal = null;
const sorteioURL = Number(new URLSearchParams(location.search).get("sorteio"));
if (Number.isInteger(sorteioURL) && sorteioURL > 0) { view = "detalhe"; sorteioAtual = sorteioURL; }

// Prévia local: null usa o sorteio real; um número simula a animação.
// Só funciona em localhost e em sorteios gratuitos; nunca grava vencedor no servidor.
const NUMERO_ESCOLHIDO_TESTE = null;
// Nome exibido somente na prévia local.
const NOME_GANHADOR_TESTE = "Fulano";

const IMG_MAX = 900; // largura máxima das fotos enviadas (px)

function $(id) { const e = document.getElementById(id); if (!e) throw new Error("id ausente: " + id); return e; }
function h(tag, cls, txt) { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; }
const fmt = iso => iso.split("-").reverse().join("/");
const dataHora = iso => new Date(iso).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });
const brl = v => "R$ " + Number(v).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plural = (n, um, varios) => n === 1 ? um : varios;
const precoNumero = c => c.preco > 0 ? brl(c.preco) : "Grátis";
const admin = () => !!S.eu && (S.eu.role === "ADMIN" || S.eu.role === "SUPER_ADMIN");

/* Requisições à API com o cabeçalho exigido pela proteção CSRF. */
/* Sem rede ou com o servidor demorando, o navegador lança mensagens técnicas ("Failed to fetch",
   "signal timed out"). Aqui elas viram um texto que a pessoa entende. */
/* Indicador de carregamento: barra fina no topo enquanto houver requisição em andamento por mais de
   250 ms (respostas rápidas não piscam) e um aviso discreto quando a conexão está lenta (> 6 s). */
const carregando = (() => {
  let ativos = 0, mostrar = null, lento = null, barra = null, aviso = null;
  const garantir = () => {
    if (barra) return;
    barra = h('div', 'top-progress'); barra.setAttribute('aria-hidden', 'true'); barra.append(h('span'));
    aviso = h('div', 'slow-net', 'Conexão lenta. Ainda carregando…'); aviso.setAttribute('role', 'status'); aviso.setAttribute('aria-live', 'polite');
    document.body.append(barra, aviso);
  };
  return {
    inicio() {
      if (ativos++ > 0) return;
      garantir(); barra.classList.remove('is-done');
      mostrar = setTimeout(() => barra.classList.add('is-active'), 250);
      lento = setTimeout(() => aviso.classList.add('is-visible'), 6000);
    },
    fim() {
      if (--ativos > 0) return;
      ativos = 0; clearTimeout(mostrar); clearTimeout(lento);
      if (barra.classList.contains('is-active')) { barra.classList.add('is-done'); setTimeout(() => { if (!ativos) barra.classList.remove('is-active', 'is-done'); }, 320); }
      aviso.classList.remove('is-visible');
    }
  };
})();
async function buscar(url, opcoes) {
  carregando.inicio();
  try { return await fetch(url, opcoes); }
  catch (e) {
    if (e && (e.name === "TimeoutError" || e.name === "AbortError")) throw new Error("O servidor demorou para responder. Confira sua conexão e tente de novo.");
    throw new Error(navigator.onLine === false ? "Você está sem internet. Conecte-se e tente de novo." : "Não foi possível falar com o servidor. Tente de novo em instantes.");
  }
  finally { carregando.fim(); }
}
/* Sem internet: faixa fixa avisando; quando a conexão volta, atualiza os dados sozinho. */
(() => {
  let faixa = null;
  const atualizar = () => {
    const off = navigator.onLine === false;
    if (off && !faixa) { faixa = h('div', 'offline-bar', 'Você está sem internet. Assim que a conexão voltar, atualizamos tudo sozinhos.'); faixa.setAttribute('role', 'alert'); document.body.append(faixa); }
    if (faixa) faixa.hidden = !off;
    document.body.classList.toggle('is-offline', off);
  };
  window.addEventListener('offline', atualizar);
  window.addEventListener('online', () => { atualizar(); if (typeof carregar === 'function') carregar().catch(() => {}); });
  atualizar();
})();
async function api(url, method, body, mfaRetry = false) {
  const r = await buscar(url, { method: method || "GET", credentials: "same-origin", signal: AbortSignal.timeout(20000),
    headers: { "Content-Type": "application/json", "X-Requested-With": "goatskins" }, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok && d.tipo === "TURNSTILE_REQUIRED") {
    const action = url === "/api/login" ? "login" : url === "/api/registro" ? "registro" : url === "/api/reenviar-verificacao" ? "reenvio" : "recuperacao";
    const token = await desafioSeguranca(action);
    const retry = await buscar(url, {method: method || "GET", credentials:"same-origin", signal:AbortSignal.timeout(20000), headers:{"Content-Type":"application/json","X-Requested-With":"goatskins"}, body:JSON.stringify({...body,turnstileToken:token})});
    const result = await retry.json(); if(!retry.ok) throw new Error(result.erro || "Falha na verificação."); return result;
  }
  if (!r.ok && d.tipo === 'MFA_REQUIRED') mfaConfirmadoAte = 0; // o servidor manda: a elevação acabou
  if (!r.ok && d.tipo === 'MFA_REQUIRED' && url.startsWith('/api/admin/') && !mfaRetry && admin()) {
    const retomar = retomarPainelAdmin;
    const verified = await exigirMfaAdmin();
    if (verified && (!method || method === 'GET')) {
      if (retomar) retomar();
      return api(url, method, body, true);
    }
    if (verified) {
      painel(destinoAdmin.aba, destinoAdmin.editar, 'Verificação concluída. Revise e confirme a ação novamente.');
      throw new Error('Verificação concluída. A ação anterior não foi executada; confirme novamente.');
    }
    throw new Error('Confirme a autenticação em duas etapas para acessar a administração.');
  }
  if (!r.ok) throw new Error(d.erro || (r.status === 429 ? "Muitas tentativas. Aguarde um pouco." : r.status >= 500 ? "Erro no servidor. Tente novamente em instantes." : "Erro " + r.status));
  return d;
}
/* Origem da visita (links com UTM, como o da bio do Instagram): conta uma vez por sessão do navegador,
   de forma agregada no servidor, e acompanha o cadastro feito nesta mesma visita. Nada identifica a pessoa. */
const ORIGEM_CHAVE = "goatskins-origem";
function origemDaVisita() { try { return JSON.parse(sessionStorage.getItem(ORIGEM_CHAVE) || "null"); } catch (_) { return null; } }
(() => {
  if (origemDaVisita()) return;
  const p = new URLSearchParams(location.search);
  let origem = p.get("utm_source") || "", meio = p.get("utm_medium") || "";
  const campanha = p.get("utm_campaign") || "";
  if (!origem) { // o navegador do app do Instagram costuma informar l.instagram.com como referência
    try { if (document.referrer && /(^|\.)instagram\.com$/i.test(new URL(document.referrer).hostname)) { origem = "instagram"; meio = "link"; } } catch (_) { /* referência inválida */ }
  }
  if (!origem) return;
  const dados = { origem: origem.slice(0, 40), meio: meio.slice(0, 40), campanha: campanha.slice(0, 40) };
  try { sessionStorage.setItem(ORIGEM_CHAVE, JSON.stringify(dados)); } catch (_) { /* funciona sem storage: só não acompanha o cadastro */ }
  api("/api/origem", "POST", dados).catch(() => { /* a contagem é opcional */ });
})();
async function carregar() {
  S = await api("/api/estado");
  window.GoatSkinViewer?.configure?.({key:S.viewer3d?.key || ''});
  render();
  window.GoatskinsLoading?.finish();
  if (S.eu && !S.eu.celular_preenchido && !admin()) return celularModal();
  await atualizarPendente();
}

/* Fotos de skin: o fundo preto liso que encosta nas bordas vira transparente (preenchimento a partir das bordas,
   então partes escuras da própria skin, cercadas pelo desenho, ficam intactas). Exporta WebP com transparência;
   se o navegador não gerar WebP (Safari antigo), cai para JPEG como antes. */
function recortarFundoEscuro(canvas) {
  const ctx = canvas.getContext("2d"), W = canvas.width, H = canvas.height, dados = ctx.getImageData(0, 0, W, H), p = dados.data;
  const escuro = i => p[i * 4 + 3] > 0 && Math.max(p[i * 4], p[i * 4 + 1], p[i * 4 + 2]) <= 26;
  const bordaEscura = [0, W - 1, (H - 1) * W, H * W - 1].filter(escuro).length >= 3;
  if (!bordaEscura) return false; // só age quando a foto claramente tem fundo preto
  const visto = new Uint8Array(W * H), pilha = [];
  for (let x = 0; x < W; x++) pilha.push(x, (H - 1) * W + x);
  for (let y = 0; y < H; y++) pilha.push(y * W, y * W + W - 1);
  while (pilha.length) {
    const i = pilha.pop(); if (visto[i] || !escuro(i)) continue;
    visto[i] = 1; p[i * 4 + 3] = 0; const x = i % W;
    if (x > 0) pilha.push(i - 1); if (x < W - 1) pilha.push(i + 1); if (i >= W) pilha.push(i - W); if (i < W * (H - 1)) pilha.push(i + W);
  }
  for (let i = 0; i < W * H; i++) { // borda suave: pixels escuros vizinhos do fundo ficam semitransparentes
    if (visto[i]) continue; const x = i % W;
    const vizinho = (x > 0 && visto[i - 1]) || (x < W - 1 && visto[i + 1]) || (i >= W && visto[i - W]) || (i < W * (H - 1) && visto[i + W]);
    if (vizinho) { const m = Math.max(p[i * 4], p[i * 4 + 1], p[i * 4 + 2]); if (m < 60) p[i * 4 + 3] = Math.round(255 * Math.max(0, (m - 20) / 40)); }
  }
  ctx.putImageData(dados, 0, 0); return true;
}
function exportarFotoSkin(canvas) {
  recortarFundoEscuro(canvas);
  const webp = canvas.toDataURL("image/webp", 0.86);
  if (webp.startsWith("data:image/webp;base64,")) return webp;
  const fundo = document.createElement("canvas"); fundo.width = canvas.width; fundo.height = canvas.height;
  const fx = fundo.getContext("2d"); fx.fillStyle = "#000"; fx.fillRect(0, 0, fundo.width, fundo.height); fx.drawImage(canvas, 0, 0);
  return fundo.toDataURL("image/jpeg", 0.82);
}
/* Fotos antigas em JPEG com fundo preto: mescla o preto com a iluminação do card (mix-blend-mode) em vez de mostrar um retângulo. */
function marcarFundoEscuro(img, alvo) {
  try {
    const c = document.createElement("canvas"), w = c.width = 24, hh = c.height = 24, x = c.getContext("2d", { willReadFrequently: true });
    x.drawImage(img, 0, 0, w, hh); const d = x.getImageData(0, 0, w, hh).data;
    const canto = (cx, cy) => { const i = (cy * w + cx) * 4; return d[i + 3] > 250 && Math.max(d[i], d[i + 1], d[i + 2]) <= 30; };
    alvo.classList.toggle("fundo-escuro", [canto(0, 0), canto(w - 1, 0), canto(0, hh - 1), canto(w - 1, hh - 1)].filter(Boolean).length >= 3);
  } catch (_) { /* imagem de outra origem: sem análise, sem efeito */ }
}
function lerFoto(file, cb) {
  const r = new FileReader();
  r.onload = () => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, IMG_MAX / img.width), cv = document.createElement("canvas");
      cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
      cb(cv.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = () => alert("Não consegui ler essa imagem.");
    img.src = r.result;
  };
  r.readAsDataURL(file);
}

/* ---------- Janela (modal) e campos ---------- */
let modalOpener = null;
let mfaPendente = null;
let destinoAdmin = {aba:'painel', editar:undefined};
let retomarPainelAdmin = null;
const modalBackground = new Map();
function openModal(wide, ...nodes) {
  encerrarPedidoModal?.();
  if ($("modal").hidden) {
    modalOpener = document.activeElement;
    document.querySelectorAll('.site-header, #menuLateral, .shell, #menuBtn, #scrim, #tabbar, #pendingPixBar, .cookie-banner, .skip-link').forEach(el => {
      modalBackground.set(el, el.inert); el.inert = true;
    });
  }
  const b = $("modalBody"); b.innerHTML = ""; b.append(...nodes);
  b.parentElement.classList.toggle("wide", !!wide); b.parentElement.classList.remove("pix-dialog", "auth-dialog", "account-dialog", "mfa-dialog"); $("modal").hidden = false;
  const title = b.querySelector('h3');
  if (title) { title.id = 'modalTitle'; title.tabIndex = -1; b.parentElement.setAttribute('aria-labelledby', title.id); title.focus({preventScroll:true}); }
  else { b.parentElement.removeAttribute('aria-labelledby'); $("closeBtn").focus({preventScroll:true}); }
  b.parentElement.scrollTop = 0;
}
function closeModal() {
  if (mfaPendente?.busy) return;
  encerrarPedidoModal?.();
  if (mfaPendente) {
    const pending = mfaPendente; mfaPendente = null;
    $('modalBody').replaceChildren(); pending.resolve(false);
  }
  $("modal").hidden = true;
  modalBackground.forEach((inert, el) => { el.inert = inert; }); modalBackground.clear();
  document.querySelector('.shell').inert = mobileMQ.matches && !document.body.classList.contains('menu-closed');
  $('menuLateral').inert = document.body.classList.contains('menu-closed');
  if (modalOpener?.isConnected && !modalOpener.closest('[hidden], [inert]')) modalOpener.focus({preventScroll:true});
}
document.addEventListener('keydown', e => {
  if ($('modal').hidden || document.querySelector('dialog[open]')) return;
  if (e.key === 'Escape') { e.preventDefault(); closeModal(); return; }
  if (e.key !== 'Tab') return;
  const focusable = [...$('modal').querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex="0"]')]
    .filter(el => el.getClientRects().length && !el.closest('[hidden], [inert]'));
  const first = focusable[0], last = focusable[focusable.length - 1];
  if (!first) return;
  if (e.shiftKey && (document.activeElement === first || !focusable.includes(document.activeElement))) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && (document.activeElement === last || !focusable.includes(document.activeElement))) { e.preventDefault(); first.focus(); }
});
function campo(rotulo, tipo, valor) {
  const i = h("input"); i.type = tipo; if (tipo !== "file" && valor != null) i.value = valor;
  i.id = 'campo-' + crypto.randomUUID();
  const label = h('label', null, rotulo); label.htmlFor = i.id;
  const w = h("div", "form-field"); w.append(label);
  if (tipo === "password") {
    const controle = h("div", "password-field");
    const mostrar = botao("Mostrar", "password-toggle", () => {
      const visivel = i.type === "password";
      i.type = visivel ? "text" : "password";
      mostrar.textContent = visivel ? "Ocultar" : "Mostrar";
      mostrar.setAttribute("aria-label", (visivel ? "Ocultar senha: " : "Mostrar senha: ") + rotulo);
      mostrar.setAttribute("aria-pressed", String(visivel));
    });
    mostrar.setAttribute("aria-controls", i.id);
    mostrar.setAttribute("aria-label", "Mostrar senha: " + rotulo);
    mostrar.setAttribute("aria-pressed", "false");
    controle.append(i, mostrar); w.append(controle);
  } else w.append(i);
  return { w, i };
}
async function sairDaConta() {
  if (!confirm("Tem certeza de que deseja sair da sua conta?")) return;
  await api("/api/logout", "POST");
  retomarPainelAdmin = null; destinoAdmin = {aba:'painel', editar:undefined}; mfaConfirmadoAte = 0;
  closeModal();
  await carregar();
}
function botao(texto, cls, fn) { const b = h("button", "btn" + (cls ? " " + cls : ""), texto); b.type = "button"; if (fn) b.addEventListener("click", fn); return b; }
function aviso(titulo, msg) { openModal(false, h("h3", null, titulo), h("p", null, msg)); }
function tabela(cab, linhas) {
  const t = h("table", "tabela"), tr = h("tr"); cab.forEach(c => tr.append(h("th", null, c))); t.append(tr);
  // data-label: no celular cada linha vira um cartão e a célula mostra o nome da coluna (CSS).
  linhas.forEach(l => { const r = h("tr"); l.forEach((c, i) => { const td = h("td", /^R\$\s/.test(String(c)) ? 'money' : null, c == null ? "" : String(c)); td.dataset.label = cab[i]; r.append(td); }); t.append(r); });
  const scroll = h("div", "table-scroll"); scroll.tabIndex = 0; scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", "Tabela: " + cab.join(", ")); scroll.append(t); return scroll;
}
async function rodar(err, fn) { try { await fn(); } catch (e) { mostrarFeedback(err, e.message); } }
/* Aviso curto no canto da tela. Sobrevive ao redesenho do painel (que apaga as mensagens dentro dele),
   então serve para confirmar que uma ação administrativa deu certo. */
function avisoRapido(texto, sucesso = true) {
  let area = document.getElementById("avisoRapido");
  if (!area) { area = h("div", "toast-area"); area.id = "avisoRapido"; area.setAttribute("aria-live", "polite"); document.body.append(area); }
  const item = h("p", "toast" + (sucesso ? " is-success" : " is-error"), texto);
  item.setAttribute("role", sucesso ? "status" : "alert");
  area.append(item);
  while (area.children.length > 3) area.firstChild.remove();
  setTimeout(() => item.remove(), sucesso ? 4000 : 7000);
}

/* Esqueletos de carregamento: formas cinzas com o mesmo brilho da foto do card, enquanto os dados chegam. */
function esqueleto(tipo, n = 3, tag = tipo === 'card' ? 'div' : 'li') {
  return Array.from({length: n}, () => {
    const el = h(tag, 'sk sk-' + tipo + ' skeleton'); el.setAttribute('aria-hidden', 'true');
    if (tipo === 'card') el.append(h('span', 'sk-block sk-photo'), h('span', 'sk-block sk-line w70'), h('span', 'sk-block sk-line w40'), h('span', 'sk-block sk-btn'));
    else el.append(h('span', 'sk-block sk-line w60'), h('span', 'sk-block sk-line w80'), h('span', 'sk-block sk-line w30'));
    return el;
  });
}
function esqueletoConta() {
  const w = h('div', 'account-shell'), g = h('div', 'account-grid'), id = h('div', 'sk sk-identity skeleton');
  w.setAttribute('aria-busy', 'true'); id.setAttribute('aria-hidden', 'true');
  id.append(h('span', 'sk-block sk-avatar'), h('span', 'sk-block sk-line w40'));
  for (let i = 0; i < 2; i++) { const c = h('div', 'sk sk-panel skeleton'); c.setAttribute('aria-hidden', 'true'); c.append(h('span', 'sk-block sk-line w40'), h('span', 'sk-block sk-line w80'), h('span', 'sk-block sk-input'), h('span', 'sk-block sk-input'), h('span', 'sk-block sk-btn')); g.append(c); }
  w.append(h('p', 'sr-only', 'Carregando sua conta…'), id, g); return w;
}

/* Componentes de apresentação. As rotas, os corpos e as regras do servidor são preservados. */
function mostrarFeedback(el, texto, sucesso = false) {
  el.classList.toggle('is-success', sucesso); el.setAttribute('role', sucesso ? 'status' : 'alert');
  el.textContent = texto;
}
function prepararCampo(c, op = {}, mensagemPadrao = 'Use de 8 a 100 caracteres, com letras e números.') {
  Object.assign(c.i, {required:true, ...op});
  const erro = h('span', 'field-error'); erro.id = c.i.id + '-erro'; erro.setAttribute('aria-live', 'polite');
  c.i.setAttribute('aria-describedby', erro.id); c.w.append(erro);
  const validar = () => {
    const v = c.i.validity;
    const mensagem = v.valid ? '' : v.valueMissing ? 'Preencha este campo.' : v.typeMismatch ? 'Informe um e-mail válido.' :
      v.tooShort ? 'Use pelo menos ' + c.i.minLength + ' caracteres.' : v.patternMismatch ? mensagemPadrao : 'Confira o valor informado.';
    erro.textContent = mensagem; c.i.setAttribute('aria-invalid', String(!v.valid));
    return v.valid;
  };
  c.i.addEventListener('blur', () => { if (c.i.value) validar(); });
  c.i.addEventListener('input', () => { if (c.i.getAttribute('aria-invalid') === 'true') validar(); });
  c.i.addEventListener('invalid', e => { e.preventDefault(); validar(); });
  return c;
}
function formularioConta(err, ok, enviar, carregando = 'Aguarde...') {
  const form = h('form', 'account-form'); form.noValidate = true;
  err.setAttribute('role', 'alert'); err.tabIndex = -1; ok.type = 'submit';
  form.addEventListener('input', () => { if (err.classList.contains('is-success')) mostrarFeedback(err, ''); });
  form.addEventListener('submit', async e => {
    e.preventDefault(); if (ok.disabled) return;
    if (!form.checkValidity()) {
      form.querySelector(':invalid')?.focus(); return;
    }
    const texto = ok.textContent; ok.disabled = true; ok.textContent = carregando; ok.classList.add('is-loading');
    form.setAttribute('aria-busy', 'true'); mostrarFeedback(err, '');
    try { await enviar(); }
    catch (error) { mostrarFeedback(err, error.message); if (err.isConnected) err.focus({preventScroll:true}); }
    finally { ok.disabled = false; ok.textContent = texto; ok.classList.remove('is-loading'); form.removeAttribute('aria-busy'); }
  });
  return form;
}
function dicaSenha(c) {
  const box = h('div', 'password-rules'); box.id = c.i.id + '-regras';
  const regras = [['8 a 100 caracteres', s => s.length >= 8 && s.length <= 100], ['Uma letra', s => /[a-zA-Z]/.test(s)], ['Um número', s => /\d/.test(s)]];
  regras.forEach(([texto, verificar]) => {
    const regra = h('span', null, texto); box.append(regra);
    c.i.addEventListener('input', () => regra.classList.toggle('is-met', verificar(c.i.value)));
  });
  c.i.setAttribute('aria-describedby', c.i.getAttribute('aria-describedby') + ' ' + box.id);
  return box;
}
function tituloConta(titulo, descricao, categoria = 'SUA CONTA GOATSKINS') {
  const head = h('header', 'account-heading');
  head.append(h('p', 'auth-eyebrow', categoria), h('h3', null, titulo), h('p', 'auth-description', descricao)); return head;
}
function abrirAuth(titulo, descricao, nodes, modo = '') {
  const shell = h('div', 'auth-shell'), visual = h('aside', 'auth-visual'), brand = h('div', 'auth-brand');
  visual.setAttribute('aria-label', 'GOATSKINS');
  const logo = h('img'); logo.src = 'logo-nav.webp'; logo.alt = ''; logo.width = 44; logo.height = 47;
  const wordmark = h('span', null, 'GOAT'); wordmark.append(h('b', null, 'SKINS')); brand.append(logo, wordmark);
  const copy = h('div', 'auth-visual-copy'), headline = h('h2', null, 'Seu próximo'); headline.append(h('span', null, 'capítulo no CS.'));
  copy.append(h('p', 'auth-eyebrow', 'BEM-VINDO À GOATSKINS'), headline, h('p', null, 'Escolha seus números. Acompanhe os sorteios. Viva cada resultado.'));
  const art = h('div', 'auth-art'), mascot = h('img'); mascot.src = 'mascote-hero.webp'; mascot.alt = ''; mascot.width = 600; mascot.height = 820;
  art.setAttribute('aria-hidden', 'true'); art.append(mascot);
  visual.append(brand, copy, art, h('p', 'auth-visual-footer', 'SKINS DE CS. PERSONALIDADE GOAT.'));
  const panel = h('section', 'auth-panel');
  const mobileBrand = brand.cloneNode(true); mobileBrand.classList.add('auth-mobile-brand'); panel.append(mobileBrand);
  if (modo === 'entrar' || modo === 'criar') {
    const nav = h('nav', 'auth-nav'); nav.setAttribute('aria-label', 'Acesso à conta');
    [['entrar', 'Login'], ['criar', 'Cadastro']].forEach(([key, label]) => {
      const bt = botao(label, '', () => authModal(key)); bt.className = 'auth-tab';
      if (key === modo) bt.setAttribute('aria-current', 'page'); nav.append(bt);
    }); panel.append(nav);
  }
  panel.append(tituloConta(titulo, descricao, modo === 'criar' ? 'FAÇA PARTE' : modo === 'entrar' ? 'BOM TER VOCÊ DE VOLTA' : 'ACESSO E SEGURANÇA'), ...nodes);
  const foot = h('p', 'auth-legal');
  const termos = h('a', null, 'Termos de uso'), privacidade = h('a', null, 'Privacidade');
  termos.href = '/termos.html'; privacidade.href = '/privacidade.html';
  [termos, privacidade].forEach(a => { a.target = '_blank'; a.rel = 'noopener'; });
  foot.append(termos, h('span', null, '·'), privacidade); panel.append(foot);
  shell.append(visual, panel); openModal(false, shell); $('modalBody').parentElement.classList.add('auth-dialog');
}
function mensagemAuth(titulo, mensagem, textoAcao, acao, sucesso = true) {
  const icon = h('div', 'auth-result' + (sucesso ? ' is-success' : ''), sucesso ? '✓' : '!'); icon.setAttribute('aria-hidden', 'true');
  const bt = botao(textoAcao, 'auth-primary', acao);
  abrirAuth(titulo, mensagem, [icon, bt], 'resultado');
}

/* A autorização administrativa é sempre confirmada pelo servidor. Segredos e
   códigos de recuperação permanecem apenas neste modal, sem armazenamento web. */
/* Evita uma ida ao servidor (/api/mfa/status) a cada clique no painel. É só um atalho de interface:
   toda rota /api/admin/ continua exigindo a elevação no servidor; se ela expirar, a resposta
   MFA_REQUIRED invalida este cache e reabre a confirmação (ver api()). */
let mfaConfirmadoAte = 0;
const MFA_CACHE_MS = 5 * 60000;
function exigirMfaAdmin() {
  if (!admin()) return Promise.resolve(false);
  if (mfaConfirmadoAte > Date.now() && !mfaPendente) return Promise.resolve(true);
  if (mfaPendente) return mfaPendente.promise;
  let resolver;
  const pending = {promise:new Promise(resolve => { resolver = resolve; }), resolve:ok => { if (ok) mfaConfirmadoAte = Date.now() + MFA_CACHE_MS; resolver(ok); }};
  mfaPendente = pending;
  const ativo = () => mfaPendente === pending;
  const terminar = () => {
    if (!ativo()) return;
    mfaPendente = null; $('modalBody').replaceChildren(); closeModal(); pending.resolve(true);
  };
  const abrir = (titulo, descricao, nodes) => {
    if (!ativo()) return;
    abrirAuth(titulo, descricao, nodes, 'mfa');
    $('modalBody').parentElement.classList.add('mfa-dialog');
  };
  const sair = () => {
    const row = h('div', 'auth-switch'), err = h('p', 'err');
    row.append(botao('Cancelar', 'link', closeModal), botao('Sair da conta', 'link', () => { if (!pending.busy) rodar(err, sairDaConta); }), err);
    return row;
  };
  const copiar = async (texto, status, input) => {
    try { await navigator.clipboard.writeText(texto); mostrarFeedback(status, 'Copiado. Guarde em um local seguro.', true); }
    catch (_) {
      input?.focus(); input?.select();
      mostrarFeedback(status, input ? 'Selecione e copie a chave manualmente.' : 'Use Baixar códigos ou copie os códigos exibidos.');
    }
  };
  const recuperacao = codes => {
    if (!ativo()) return;
    const box = h('section', 'mfa-recovery'), list = h('ul', 'mfa-recovery-list');
    const status = h('p', 'err'); status.setAttribute('role', 'status');
    codes.forEach(code => list.append(h('li', null, code)));
    const texto = 'GOATSKINS — códigos de recuperação do administrador\n\n' + codes.join('\n') + '\n\nCada código pode ser usado uma única vez. Guarde este arquivo em um local seguro.\n';
    const actions = h('div', 'mfa-actions');
    actions.append(botao('Copiar códigos', 'alt', () => copiar(texto, status)), botao('Baixar códigos', 'alt', () => {
      const url = URL.createObjectURL(new Blob([texto], {type:'text/plain;charset=utf-8'}));
      const a = h('a'); a.href = url; a.download = 'goatskins-recuperacao-mfa.txt';
      a.hidden = true; document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      mostrarFeedback(status, 'Arquivo solicitado. Confira o download e guarde em um local seguro.', true);
    }));
    const confirm = h('input'); confirm.type = 'checkbox';
    const label = h('label', 'check'); label.append(confirm, h('span', null, 'Guardei meus códigos de recuperação em um local seguro.'));
    const next = botao('Continuar para a administração', 'auth-primary', terminar); next.disabled = true;
    confirm.addEventListener('change', () => { next.disabled = !confirm.checked; });
    box.append(h('p', 'mfa-important', 'Estes códigos são exibidos uma única vez. Cada um substitui o código do aplicativo em uma emergência.'), list, actions, status, label, next);
    abrir('Guarde seus códigos', 'Autenticação em duas etapas ativada. Salve seus códigos antes de continuar.', [box]);
  };
  const desafio = (status, configuracao) => {
    if (!ativo()) return;
    const pw = prepararCampo(campo('Senha da conta', 'password'), {autocomplete:'current-password', maxLength:100});
    const code = prepararCampo(campo('Código do aplicativo', 'text'), {autocomplete:'one-time-code', inputMode:'numeric', minLength:6, maxLength:6, pattern:'[0-9]{6}', placeholder:'000000'}, 'Informe o código completo, conforme exibido.');
    code.w.classList.add('code-field'); code.i.spellcheck = false; code.i.autocapitalize = 'none';
    const emailCode = configuracao ? prepararCampo(campo('Código enviado ao seu e-mail', 'text'), {autocomplete:'off', inputMode:'numeric', minLength:6, maxLength:6, pattern:'[0-9]{6}', placeholder:'000000'}, 'Informe os 6 dígitos recebidos por e-mail.') : null;
    if (emailCode) { emailCode.w.classList.add('code-field'); emailCode.i.addEventListener('input', () => { emailCode.i.value = emailCode.i.value.replace(/\D/g, '').slice(0,6); }); }
    const err = h('p', 'err'), ok = botao(configuracao ?'Ativar autenticação em duas etapas' : 'Confirmar acesso', 'auth-primary');
    let usarRecuperacao = false;
    const form = formularioConta(err, ok, async () => {
      let resposta;
      pending.busy = true; $('closeBtn').disabled = true;
      try { resposta = await api('/api/mfa/verificar', 'POST', {senha:pw.i.value, codigo:code.i.value, ...(emailCode ? {codigoEmail:emailCode.i.value} : {})}); }
      finally { pending.busy = false; $('closeBtn').disabled = false; pw.i.value = ''; code.i.value = ''; }
      if (!ativo()) return;
      if (configuracao) {
        if (!Array.isArray(resposta.recoveryCodes) || resposta.recoveryCodes.length !== 8) throw new Error('A ativação não retornou os códigos de recuperação. Contate o responsável pela plataforma antes de continuar.');
        recuperacao(resposta.recoveryCodes);
      } else terminar();
    }, 'Verificando...');
    code.i.addEventListener('input', () => {
      code.i.value = usarRecuperacao ? code.i.value.replace(/[^a-fA-F0-9-]/g, '').slice(0,35) : code.i.value.replace(/\D/g, '').slice(0,6);
    });
    if (configuracao) {
      const setup = h('div', 'mfa-setup'), img = h('img', 'mfa-qr');
      if (typeof configuracao.qrCode !== 'string' || !/^data:image\/(?:png|gif|svg\+xml);(?:base64|charset=utf-8),/i.test(configuracao.qrCode)) throw new Error('Não foi possível carregar o QR Code. Tente novamente.');
      img.src = configuracao.qrCode; img.width = img.height = 208; img.alt = 'QR Code para adicionar a conta GOATSKINS ao aplicativo autenticador';
      const key = campo('Chave para configuração manual', 'text', configuracao.secret);
      key.i.readOnly = true; key.i.autocomplete = 'off'; key.i.spellcheck = false; key.i.classList.add('mfa-secret');
      const copyStatus = h('p', 'err'), manual = h('div', 'mfa-manual');
      manual.append(key.w, h('p', 'field-hint', 'TOTP · 6 dígitos · 30 segundos · SHA-1'), botao('Copiar chave', 'alt', () => copiar(key.i.value, copyStatus, key.i)), copyStatus);
      setup.append(img, manual);
      form.append(h('p', 'field-hint', 'Adicione uma conta no Google Authenticator ou Microsoft Authenticator usando o QR Code ou a chave manual.'), setup,
        h('p', 'field-hint', 'Depois, confirme sua senha, o código atual do aplicativo e o código que enviamos ao seu e-mail. Esta configuração expira em 10 minutos.'));
    } else {
      const switcher = botao('Usar código de recuperação', 'link', () => {
        usarRecuperacao = !usarRecuperacao; code.i.value = ''; code.i.removeAttribute('aria-invalid');
        code.w.querySelector('.field-error').textContent = '';
        code.w.querySelector('label').textContent = usarRecuperacao ? 'Código de recuperação' : 'Código do aplicativo';
        code.i.removeAttribute('minlength'); code.i.removeAttribute('maxlength');
        Object.assign(code.i, {inputMode:usarRecuperacao ? 'text' : 'numeric', minLength:usarRecuperacao ? 32 : 6, maxLength:usarRecuperacao ? 35 : 6, pattern:usarRecuperacao ? '(?:[a-fA-F0-9]{32}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{8}){3})' : '[0-9]{6}', placeholder:usarRecuperacao ? 'XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX' : '000000'});
        code.w.classList.toggle('mfa-recovery-field', usarRecuperacao);
        switcher.textContent = usarRecuperacao ? 'Usar aplicativo autenticador' : 'Usar código de recuperação';
        mostrarFeedback(err, ''); code.i.focus();
      });
      form.append(h('p', 'field-hint', 'Use o código atual do seu aplicativo. Códigos já utilizados não podem ser reutilizados.'), switcher);
      if (status.remainingRecoveryCodes <= 2) form.append(h('p', 'mfa-important', 'Códigos de recuperação restantes: ' + status.remainingRecoveryCodes + '. Mantenha o acesso ao seu aplicativo autenticador.'));
    }
    form.append(pw.w, code.w, ...(emailCode ? [emailCode.w] : []), err, ok);
    abrir(configuracao ? 'Conecte seu autenticador' : 'Confirme seu acesso', configuracao ? 'Proteja a administração com uma segunda etapa de verificação.' : 'A administração exige sua senha e um código do autenticador ou de recuperação.', [form, sair()]);
  };
  const preparar = status => {
    const pw = prepararCampo(campo('Senha da conta', 'password'), {autocomplete:'current-password', maxLength:100});
    const err = h('p', 'err'), ok = botao('Configurar autenticador', 'auth-primary');
    const form = formularioConta(err, ok, async () => {
      let dados;
      try { dados = await api('/api/mfa/preparar', 'POST', {senha:pw.i.value}); }
      finally { pw.i.value = ''; }
      desafio(status, dados);
    }, 'Preparando configuração...');
    form.append(h('p', 'mfa-important', 'Esta configuração é obrigatória para todos os administradores. Tenha seu celular e um aplicativo autenticador por perto.'), pw.w, err, ok);
    abrir('Proteja sua administração', 'Confirme sua senha para configurar a autenticação em duas etapas. Compatível com Google Authenticator e Microsoft Authenticator.', [form, sair()]);
  };
  const consultar = async () => {
    try {
      const status = await api('/api/mfa/status');
      if (!ativo()) return;
      if (status.verified) { mfaPendente = null; pending.resolve(true); return; }
      if (status.enabled) desafio(status); else preparar(status);
    } catch (error) {
      if (!ativo()) return;
      const err = h('p', 'err', error.message);
      abrir('Verificação indisponível', 'O acesso administrativo permanece protegido. Tente novamente ou peça ao responsável pela plataforma para verificar a configuração de MFA.', [err, botao('Tentar novamente', 'auth-primary', consultar), sair()]);
    }
  };
  consultar(); return pending.promise;
}

/* ---------- Aparência vinda do servidor ---------- */
function aplicarAparencia() {
  const s = S.s, root = document.documentElement.style;
  // A paleta padrão antiga (azul-marinho + dourado) é exibida com o laranja atual da marca, mantendo o azul.
  // Só a exibição muda: nada é gravado até o administrador salvar a aparência, e cores
  // personalizadas por ele continuam valendo normalmente.
  const k = c => String(c || "").toLowerCase();
  if (k(s.cores.gold) === "#d4aa55" && k(s.cores.copper) === "#b8651f" && k(s.cores.navy) === "#0e1a33" &&
      ["#102440", "#3d4556", "#1f47e6"].includes(k(s.cores.slate))) s.cores = { ...CORES_PADRAO };
  root.setProperty("--gold", s.cores.gold); root.setProperty("--copper", s.cores.copper);
  root.setProperty("--slate", s.cores.slate); root.setProperty("--site-bg", s.cores.slate);
  root.setProperty("--navy", s.cores.navy);
  root.setProperty("--navy2", "color-mix(in srgb, " + s.cores.navy + " 82%, white)");
  $("heroTitle").textContent = s.titulo; $("heroSub").textContent = s.sub;
  const hero = $("inicio");
  hero.classList.toggle("has-banner", !!s.banner);
  hero.style.backgroundImage = s.banner ? 'linear-gradient(rgba(10,9,8,.55),rgba(10,9,8,.8)), url("' + s.banner + '")' : ""; // sem banner: volta ao fundo padrão do CSS
}

/* ---------- Telas ---------- */
const cheio = c => c.total >= c.max;
function navegar(novaView) {
  sorteioAtual = null; view = novaView;
  const u = new URL(location.href); u.searchParams.delete("sorteio");
  history.pushState({}, "", u.pathname + u.search);
  render(); window.scrollTo(0, 0);
}
function abrirSorteio(id, ancora) {
  const c = S.c.find(x => x.id === id); if (!c) return;
  sorteioAtual = id; view = "detalhe";
  history.pushState({}, "", "?sorteio=" + encodeURIComponent(id));
  render();
  const alvo = ancora && document.getElementById("sale-" + ancora);
  if (alvo) alvo.scrollIntoView({ block: "start" }); else window.scrollTo(0, 0);
}
function botaoVisualizarSkin(c) {
  if (!c.viewer_3d || !S.viewer3d?.key || !window.GoatCS2Inspect || !window.GoatSkinViewer) return null;
  try { window.GoatCS2Inspect.normalize(c.viewer_3d); } catch (_) { return null; }
  let error;
  const button = botao("Visualizar em 3D", "alt skin-3d-button", () => {
    try {
      window.GoatSkinViewer.open({config:c.viewer_3d, title:c.premio});
      error?.remove(); error = null;
    } catch (e) {
      if (!error) { error = h('p','err skin-3d-error'); button.insertAdjacentElement('afterend',error); }
      mostrarFeedback(error,'Visualização 3D indisponível. ' + e.message);
    }
  });
  return button;
}
function cardSorteio(c) {
  const pct = Math.round(Math.min(100, c.total / c.max * 100)), restante = c.max_por_usuario - c.meus.length, fechado = c.status !== "OPEN" || cheio(c);
  const card = h("article", "card"), prize = h("button", "prize");
  // Ações e preços usam a cor da marca; a cor do sorteio só ilumina a área da skin (decorativa, definida no painel).
  if (/^#[0-9a-f]{6}$/i.test(c.cor || "")) card.style.setProperty("--glow", c.cor);
  card.classList.toggle('is-closed', fechado); card.classList.toggle('is-complete', !!c.ganhador);
  const head = h('div', 'card-head');
  head.append(h('span', 'card-state', c.ganhador ? 'Sorteio realizado' : fechado ? (cheio(c) ? 'Esgotado · aguardando sorteio' : 'Inscrições encerradas') : 'Inscrições abertas'));
  prize.type = "button"; prize.setAttribute("aria-label", (c.ganhador ? "Ver resultado de " : "Ver sorteio ") + c.premio);
  prize.addEventListener("click", () => c.ganhador ? roleta(c) : abrirSorteio(c.id));
  if (c.foto) {
    prize.classList.add("photo", "skeleton"); prize.setAttribute('aria-busy','true');
    const im = h("img"); im.alt = c.premio;
    im.loading = "lazy"; im.decoding = 'async'; im.width = 480; im.height = 300;
    const imageReady = () => {prize.classList.remove('skeleton'); prize.removeAttribute('aria-busy');};
    im.addEventListener('load', () => { marcarFundoEscuro(im, prize); imageReady(); }, {once:true});
    im.addEventListener('error', () => { imageReady(); im.remove(); prize.classList.remove('photo'); prize.append(h('span', 'prize-missing', 'Imagem indisponível')); }, {once:true});
    im.src = c.foto;
    prize.append(im);
  } else { prize.append(h('span', 'prize-missing', 'GOATSKINS')); }
  const info = h("div", "info");
  const title = h("h3", null, c.premio); title.title = c.premio; info.append(title);
  if (c.desgaste) info.append(h("p", "muted card-wear", c.desgaste));
  if (c.descricao) { const description = h("p", "muted card-description", c.descricao); description.title = c.descricao; info.append(description); }
  if (c.valor) { const value = h('p', 'card-value'); value.append(h('span', null, 'Valor do prêmio'), h('strong', 'money', brl(c.valor))); info.append(value); }
  const visualizar = botaoVisualizarSkin(c);
  if (c.ganhador) {
    const w = c.ganhador;
    info.append(h("p", null, "Ganhador(a): " + w.nome + " · Nº " + w.n + (w.eu ? " (você!)" : "")),
      h("p", "muted", "Realizado em " + fmt(w.data)),
      botao("Ver resultado", "alt buy-btn", () => roleta(c)));
    if (visualizar) info.append(visualizar);
    card.append(head, prize, info); return card;
  }
  const price = h('div', 'price');
  price.append(h('span', 'price-label', 'Por número'), h('strong', 'money', precoNumero(c)));
  info.append(price);
  const bar = h("div", "bar"), fill = h("span"); fill.style.width = pct + "%"; bar.append(fill);
  bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-label', 'Números preenchidos');
  bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', String(c.max)); bar.setAttribute('aria-valuenow', String(c.total));
  const progress = h('div', 'card-progress-label'); progress.append(h('span', null, c.total + ' / ' + c.max + ' números ' + (c.preco > 0 ? 'vendidos' : 'escolhidos')), h('b', null, pct + '%'));
  const available = Math.max(0, c.max - c.total - c.reservados.length);
  info.append(progress, bar, h('p', 'card-availability', available + (available === 1 ? ' disponível' : ' disponíveis') + (c.reservados.length ? ' · ' + c.reservados.length + (c.reservados.length === 1 ? ' reservado' : ' reservados') : '')));
  const btn = botao(fechado ? "Ver sorteio encerrado" : restante <= 0 ? "Ver meus números" : "Participar do sorteio", "", () => abrirSorteio(c.id));
  btn.classList.add("buy-btn"); info.append(btn);
  if (visualizar) info.append(visualizar);
  card.append(head, prize, info);
  if (admin()) {
    const controls = h('details', 'card-admin'), summary = h('summary', null, 'Gerenciar sorteio');
    summary.setAttribute('aria-label', 'Ações administrativas de ' + c.premio);
    const actions = h('div', 'card-admin-actions');
    if (fechado && c.total > 0) actions.append(botao("Girar roleta", "alt", () => roleta(c)));
    if (!fechado) actions.append(botao("Encerrar inscrições", "alt sale-close-btn", async () => { if (confirm("Encerrar as inscrições de " + c.premio + "?")) { try { await api("/api/admin/campanhas/" + c.id + "/encerrar", "POST"); await carregar(); avisoRapido("Inscrições encerradas."); } catch (e) { avisoRapido(e.message, false); } } }));
    actions.append(botao("Editar", "alt sale-edit-btn", () => painel("sorteios", c)));
    controls.append(summary, actions); card.append(controls);
  }
  return card;
}
function preencher(gid, nid, lista) {
  const g = $(gid); g.innerHTML = ""; lista.forEach(c => g.append(cardSorteio(c))); $(nid).hidden = lista.length > 0;
}

/* Ordering uses only the public campaign data; the home has no search input. */
function renderCampanhas() {
  const active = S.c.filter(c => !c.ganhador && c.status === 'OPEN' && !cheio(c));
  const list = [...active];
  const orders = {
    recent: (a,b) => b.id - a.id,
    'price-asc': (a,b) => a.preco - b.preco || b.id - a.id,
    'prize-desc': (a,b) => (b.valor || 0) - (a.valor || 0) || b.id - a.id,
    'progress-desc': (a,b) => b.total / b.max - a.total / a.max || b.id - a.id
  };
  list.sort(orders[$('campaignSort').value] || orders.recent);
  $('gridAtivos').replaceChildren(...list.map(cardSorteio));
  $('activeCount').textContent = String(active.length);
  $('noAtivos').hidden = active.length > 0;
  $('campaignResults').textContent = active.length + (active.length === 1 ? ' sorteio disponível para participar' : ' sorteios disponíveis para participar');
}

function renderDestaque(ativos) {
  const featured = $('heroFeatured');
  const c = [...ativos].filter(c => c.foto).sort((a,b) => (b.valor || 0) - (a.valor || 0) || b.id - a.id)[0];
  featured.replaceChildren(); featured.hidden = !c;
  $('inicio').classList.toggle('has-featured', !!c);
  if (!c) return;
  featured.href = '?sorteio=' + encodeURIComponent(c.id);
  featured.setAttribute('aria-label', 'Ver sorteio de ' + c.premio);
  featured.onclick = event => { if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) { event.preventDefault(); abrirSorteio(c.id); } };
  const image = h('img'); image.src = c.foto; image.alt = ''; image.width = 520; image.height = 240; image.decoding = 'async'; image.fetchPriority = 'high';
  image.addEventListener('error', () => { featured.hidden = true; $('inicio').classList.remove('has-featured'); }, {once:true});
  const copy = h('span', 'featured-copy'); copy.append(h('small', null, 'Em destaque'), h('b', null, c.premio), h('span', 'money', c.preco > 0 ? brl(c.preco) + ' por número' : 'Participação gratuita'));
  featured.append(image, copy);
}

function render() {
  aplicarAparencia();
  const pend = S.c.filter(c => !c.ganhador);
  const realizados = S.c.filter(c => c.ganhador).sort((a, b) => b.ganhador.data.localeCompare(a.ganhador.data) || b.id - a.id);
  const ativos = pend.filter(c => c.status === "OPEN" && !cheio(c));
  renderCampanhas(); renderDestaque(ativos);
  const hs = $("heroStats"); hs.innerHTML = "";
  [[ativos.length, plural(ativos.length, "sorteio ativo", "sorteios ativos")], [realizados.length, plural(realizados.length, "sorteio realizado", "sorteios realizados")]]
    .forEach(([n, t]) => { const d = h("div", "hchip"); d.append(h("b", null, String(n)), h("span", null, t)); hs.append(d); });
  preencher("gridEsgotados", "noEsgotados", pend.filter(c => c.status !== "OPEN" || cheio(c)));
  preencher("gridRealizados", "noRealizados", realizados);

  const hl = $("histList"); hl.innerHTML = "";
  realizados.forEach(c => {
    const w = c.ganhador, li = h("li", "hrow");
    if (c.foto) { const im = h("img"); im.src = c.foto; im.alt = ""; li.append(im); }
    const t = h("div");
    const meta = h('p', 'muted'); if (c.valor) meta.append(h('span', 'money', brl(c.valor)), ' · '); meta.append(fmt(w.data) + ' · ' + w.total + ' participantes');
    const acoes = h("div", "row-actions");
    acoes.append(botao("Ver resultado", "alt", () => roleta(c)), botao("Ver sorteio", "alt", () => abrirSorteio(c.id)));
    t.append(h("b", null, c.premio), meta,
      h("p", null, "Ganhador(a): " + w.nome + " · Nº " + w.n + (w.eu ? " (você!)" : "")), acoes);
    li.append(t); hl.append(li);
  });
  $("noHist").hidden = S.c.some(c => c.ganhador);

  const tl = $("ticketsList"); tl.innerHTML = ""; let tot = 0;
  S.c.forEach(c => {
    if (!c.meus.length) return; tot++;
    const st = c.ganhador ? (c.ganhador.eu ? "Você ganhou! Número sorteado: " + c.ganhador.n : "Sorteio realizado · número sorteado: " + c.ganhador.n) : c.status !== "OPEN" || cheio(c) ? "Números esgotados · aguardando o sorteio" : "Participando · " + c.total + "/" + c.max + " números preenchidos";
    const li = h("li", "hrow" + (c.ganhador?.eu ? " is-winner" : "")), t = h("div");
    if (c.foto) { const im = h("img"); im.src = c.foto; im.alt = ""; im.loading = "lazy"; li.append(im); }
    const acoes = h("div", "row-actions"); acoes.append(botao("Ver sorteio", "alt", () => abrirSorteio(c.id)));
    t.append(h("b", null, c.premio), h("p", null, plural(c.meus.length, "Seu número: ", "Seus números: ") + c.meus.map(n => String(n).padStart(2, "0")).join(", ")), h("p", "muted", st), acoes); li.append(t); tl.append(li);
  });
  $("noTickets").textContent = S.eu ? "Você ainda não participa de nenhum sorteio." : "Entre na sua conta para ver seus bilhetes.";
  $("noTickets").hidden = tot > 0;

  // Conectado: identidade no topo e "Sair" como ação secundária no fim do menu (não como botão principal).
  const loginLabel = S.eu ? "Sair da conta" : "Entrar / Cadastrar";
  $("loginBtn").replaceChildren(h('span', 'login-label', loginLabel)); $('loginBtn').title = loginLabel;
  $("loginBtn").classList.toggle("is-logout", !!S.eu);
  const resumo = $("contaResumo"); resumo.hidden = !S.eu;
  if (S.eu) {
    resumo.querySelector(".sidebar-avatar").textContent = S.eu.nome.trim().slice(0, 1).toUpperCase();
    resumo.querySelector("strong").textContent = S.eu.nome.trim().split(/\s+/)[0];
    resumo.querySelector("strong").title = S.eu.nome;
  }
  $("contaBtn").hidden = !S.eu; $("contaBtn").textContent = "Minha conta" + (S.naoLidas ? " (" + S.naoLidas + ")" : "");
  const tabConta = $("tabConta"), rotuloConta = S.eu ? "Conta" : "Entrar";
  tabConta.replaceChildren(h("span", null, rotuloConta));
  if (S.eu && S.naoLidas) tabConta.append(h("i", "tab-badge", String(Math.min(S.naoLidas, 99))));
  tabConta.setAttribute("aria-label", S.eu ? "Minha conta" + (S.naoLidas ? ", " + S.naoLidas + plural(S.naoLidas, " notificação não lida", " notificações não lidas") : "") : "Entrar ou cadastrar");
  $("adminBtn").hidden = !admin(); $("tabAdmin").hidden = !admin();
  $("tabbar").classList.toggle("has-admin", admin());
  const f = $("faixa"); f.innerHTML = "";
  f.hidden = !(S.eu && !S.eu.email_verificado);
  if (!f.hidden) f.append(botao("Confirmar e-mail", "", verificarEmailModal));
  if (view === "detalhe") {
    const c = S.c.find(x => x.id === sorteioAtual);
    if (c) renderDetalhe(c);
    else { sorteioAtual = null; view = "sorteios"; }
  }
  document.querySelectorAll(".view").forEach(v => { v.hidden = v.dataset.view !== view; });
  $("inicio").hidden = false; document.body.classList.remove("sem-hero");
  document.querySelectorAll(":is(.nv,.tab)[data-view]").forEach(b => {
    const active = b.dataset.view === view || (view === 'detalhe' && b.dataset.view === 'sorteios');
    b.classList.toggle("on", active); if (active) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
}

/* ---------- Página exclusiva da skin ---------- */
function renderDetalhe(c) {
  const root = $("saleDetail"); root.innerHTML = "";
  const aberto = c.status === "OPEN" && !cheio(c), restante = Math.max(0, c.max_por_usuario - c.meus.length);
  const voltar = botao("← Voltar aos sorteios", "alt", () => navegar("sorteios")); voltar.classList.add("sale-back");
  const top = h("div", "sale-hero"), visual = h("div", "sale-art"), infos = h("div", "sale-overview");
  if (c.foto) { const im = h("img"); im.addEventListener("load", () => marcarFundoEscuro(im, visual), { once: true }); im.src = c.foto; im.alt = c.premio; visual.append(im); }
  else { visual.append(h("span", "sale-fallback", "✦")); visual.style.background = c.cor; }
  if (/^#[0-9a-f]{6}$/i.test(c.cor || "")) visual.style.setProperty("--glow", c.cor); // mesma iluminação do card
  infos.append(h("span", "sale-eyebrow", "GOATSKINS / SORTEIO #" + c.id), h("h1", null, c.premio));
  if (c.desgaste) infos.append(h("p", "sale-wear", c.desgaste));
  if (c.descricao) infos.append(h("p", "muted", c.descricao));
  if (c.valor) infos.append(h('p', 'sale-prize-value', 'Valor do prêmio: ' + brl(c.valor)));
  const visualizar = botaoVisualizarSkin(c); if (visualizar) infos.append(visualizar);
  const disponiveisTotal = Math.max(0, c.max - c.total - c.reservados.length), pct = Math.round(100 * c.total / c.max);
  const specs = h("div", "sale-specs");
  [["POR NÚMERO", precoNumero(c)], ["DISPONÍVEIS", String(disponiveisTotal)], ["PREENCHIDOS", c.total + " / " + c.max]].forEach(([k,v]) => {
    const s = h("div", "sale-spec"); s.append(h("small", null, k), h("strong", null, v)); specs.append(s);
  });
  const barra = h("div", "sale-progress"), dentro = h("span"); dentro.style.width = pct + "%";
  barra.setAttribute('role','progressbar'); barra.setAttribute('aria-label','Números preenchidos');
  barra.setAttribute('aria-valuemin','0'); barra.setAttribute('aria-valuemax',String(c.max)); barra.setAttribute('aria-valuenow',String(c.total));
  const situacao = pct + "% preenchido" + (c.reservados.length ? " · " + c.reservados.length + plural(c.reservados.length, " número reservado", " números reservados") + " aguardando Pix" : "");
  barra.append(dentro); infos.append(specs, barra, h("p", "muted sale-status", situacao));
  if (c.ganhador) {
    const res = h("div", "sale-result");
    res.append(h("small", null, "RESULTADO"), h("strong", null, "Número " + String(c.ganhador.n).padStart(2, "0")),
      h("p", null, "Ganhador(a): " + c.ganhador.nome + (c.ganhador.eu ? " (você!)" : "") + " · " + fmt(c.ganhador.data)));
    infos.append(res);
  }
  top.append(visual,infos); root.append(voltar,top);
  if (c.ganhador) root.append(botao("Ver resultado do sorteio", "alt", () => roleta(c)));
  else if (admin() && !aberto && c.total > 0) root.append(botao("Abrir roleta", "", () => roleta(c)));
  const area = h("section","sale-numbers");
  const areaHead = h("div","sale-numbers-head");
  const legenda = h("ul", "sale-legend"); legenda.setAttribute("aria-label", "Legenda dos números");
  [["free", "Livre"], ["on", "Selecionado"], ["mine", "Seus números"], ["res", "Reservado (Pix pendente)"], ["sold", c.preco > 0 ? "Vendido" : "Escolhido"]]
    .forEach(([k, t]) => { const li = h("li"); li.append(h("i", "sw sw-" + k), t); legenda.append(li); });
  areaHead.append(h("div",null), legenda);
  areaHead.firstChild.append(h("span","sale-eyebrow","PARTICIPAÇÃO"),h("h2",null,"Selecione seus números"));
  area.append(areaHead);
  if (!aberto || !restante) {
    const texto = c.ganhador ? "Este sorteio já foi realizado." : !aberto ? "Este sorteio não está aceitando novos números." : "Você já atingiu seu limite de números neste sorteio.";
    area.append(h("p","muted",texto));
  } else area.append(h("p", "muted sale-limit", "Você pode escolher " + plural(restante, "mais 1 número", "até " + restante + " números") + " neste sorteio" + (c.meus.length ? " (já tem " + c.meus.length + ")." : ".")));
  const sel = new Set(), grade = h("div","sale-grid"), err = h("p","err");
  const checkout = h("div","sale-checkout"), resumo = h("div","sale-checkout-total"), finalizar = botao(c.preco > 0 ? "GARANTIR NÚMEROS · PIX" : "CONFIRMAR NÚMEROS");
  resumo.setAttribute('role','status'); resumo.setAttribute('aria-live','polite'); err.setAttribute('role','alert');
  finalizar.classList.add("sale-pay-btn");
  const botoes = [];
  function atualizar() {
    for (const [n,b] of botoes) { b.classList.toggle("on",sel.has(n)); b.setAttribute("aria-pressed",String(sel.has(n))); }
    const escolhidos = [...sel].sort((a,b)=>a-b).map(n=>String(n).padStart(2,"0")).join(", ");
    resumo.replaceChildren(h("small",null,sel.size+plural(sel.size," número selecionado"," números selecionados")+(escolhidos ? ": " + escolhidos : "")),
      h("strong",null,c.preco > 0 ? brl(c.preco*sel.size) : "Grátis"));
    finalizar.disabled = !sel.size || !aberto || !restante;
    checkout.classList.toggle("has-selection", sel.size > 0); // com seleção, o resumo fica fixo ao rolar a grade
  }
  const disponiveis = [];
  for(let n=1;n<=c.max;n++) {
    const b=h("button","num",String(n).padStart(2,"0")); b.type="button";
    if (c.meus.includes(n)) {b.classList.add("mine"); b.title="Seu número"; b.disabled=true;}
    else if(c.ocupados.includes(n)) {b.classList.add("sold");b.title="Vendido";b.disabled=true;}
    else if(c.reservados.includes(n)) {b.classList.add("res");b.title="Reservado";b.disabled=true;}
    else { disponiveis.push(n); if(!aberto || !restante) b.disabled=true; else b.addEventListener("click",()=>{
      if(sel.has(n))sel.delete(n);else if(sel.size<restante)sel.add(n);atualizar();
    }); }
    b.setAttribute('aria-label','Número '+String(n).padStart(2,'0')+' · '+(b.title || (aberto && restante ? 'Disponível' : 'Indisponível')));
    botoes.push([n,b]);grade.append(b);
  }
  if (aberto && restante) {
    const random = h("div","sale-random"); random.append(h("span",null,"SELEÇÃO RÁPIDA"));
    [1,3,5,10].forEach(n=>random.append(botao("+"+n,"alt",()=>{
      // Amostragem sem repetição; nunca escolhe um número reservado/vendido.
      const possiveis = disponiveis.filter(x=>!sel.has(x));
      for(let i=possiveis.length-1;i>0;i--){const k=Math.floor(Math.random()*(i+1));[possiveis[i],possiveis[k]]=[possiveis[k],possiveis[i]];}
      possiveis.slice(0,Math.max(0,Math.min(n,restante-sel.size))).forEach(x=>sel.add(x));atualizar();
    })));
    random.append(botao("Limpar","alt",()=>{sel.clear();atualizar();}));area.append(random);
  }
  area.append(grade,err);
  if (aberto && restante) {
    checkout.append(resumo,finalizar);area.append(checkout);
    finalizar.addEventListener("click",()=>rodar(err,async()=>{
      if (!S.eu) return authModal("entrar");
      if (!S.eu.email_verificado) return verificarEmailModal();
      if (!sel.size) return;
      const nums=[...sel].sort((a,b)=>a-b); finalizar.disabled=true; finalizar.textContent="PROCESSANDO...";
      try {
        if (c.preco>0) {
          const pedido=await api("/api/campanhas/"+c.id+"/pedidos","POST",{numeros:nums});
          await carregar(); pedidoModal(pedido);
        } else {
          const r=await api("/api/campanhas/"+c.id+"/numeros","POST",{numeros:nums});
          await carregar(); aviso("Participação confirmada!","Seus números: "+r.numeros.join(", "));
        }
      } catch(e) {err.textContent=e.message; finalizar.disabled=false;finalizar.textContent=c.preco>0?"GARANTIR NÚMEROS · PIX":"CONFIRMAR NÚMEROS";}
    }));
  }
  atualizar();root.append(area, regrasSorteio(c));
}

/* Regras exibidas a partir dos dados reais do sorteio e do comportamento do servidor. */
function regrasSorteio(c) {
  const box = h("section", "sale-info"); box.id = "sale-regras";
  const lista = h("dl", "sale-rules");
  const item = (t, d) => { const w = h("div"); w.append(h("dt", null, t), h("dd", null, d)); lista.append(w); };
  item("Preço", c.preco > 0 ? brl(c.preco) + " por número. O total é calculado pelo servidor." : "Participação gratuita.");
  item("Números", c.max + plural(c.max, " número no total (01).", " números no total (01 a " + String(c.max).padStart(2, "0") + ").") + " Até " + c.max_por_usuario + plural(c.max_por_usuario, " número", " números") + " por pessoa.");
  item("Requisitos", "Conta com e-mail confirmado, celular com DDD e idade mínima de 18 anos.");
  if (c.preco > 0) item("Pagamento", "Pix pelo Mercado Pago. Os números escolhidos ficam reservados por 5 minutos enquanto o Pix é pago, e a confirmação é automática. Pix não pago dentro do prazo libera os números.");
  item("Quando acontece", "Quando todos os números forem preenchidos. Se a organização encerrar as inscrições antes, participam apenas os números já confirmados.");
  item("Resultado", "Definido pelo servidor no momento do sorteio. O número sorteado e o nome abreviado do ganhador aparecem nesta página e no Histórico.");
  const termos = h("a", null, "Leia os Termos de uso"); termos.href = "/termos.html";
  box.append(h("span", "sale-eyebrow", "TRANSPARÊNCIA"), h("h2", null, "Como funciona este sorteio"), lista, termos);
  return box;
}


/* ---------- Conta: entrar, cadastrar, recuperar senha ---------- */
function authModal(modo, emailInicial = "") {
  const criar = modo === "criar", esq = modo === "esqueci", reset = modo && modo.startsWith("reset:");
  const nome = campo("Nome completo", "text"), email = campo("E-mail", "email", emailInicial), tel = campo("Celular com DDD", "tel");
  const pw = campo(reset ? "Nova senha" : "Senha", "password"), err = h("p", "err");
  mascaraCelular(tel.i);
  prepararCampo(nome, {autocomplete:'name', minLength:2, maxLength:80, placeholder:'Como podemos chamar você?'});
  prepararCampo(email, {autocomplete:'email', maxLength:120, placeholder:'voce@exemplo.com'}); email.i.autocapitalize = 'none'; email.i.spellcheck = false;
  prepararCampo(tel, {placeholder:'(11) 99999-9999'});
  prepararCampo(pw, {autocomplete:criar || reset ? 'new-password' : 'current-password', maxLength:100, placeholder:criar || reset ? 'Crie uma senha segura' : 'Sua senha'});
  if (criar || reset) { pw.i.minLength = 8; pw.i.pattern = '(?=.*[a-zA-Z])(?=.*[0-9]).{8,100}'; }
  const ck1 = h("input"), ck2 = h("input"); ck1.type = ck2.type = "checkbox";
  ck1.required = ck2.required = true;
  [ck1, ck2].forEach(ck => {
    ck.addEventListener('invalid', () => { ck.setAttribute('aria-invalid', 'true'); mostrarFeedback(err, 'Confirme a idade e aceite os termos e a política de privacidade.'); });
    ck.addEventListener('change', () => ck.removeAttribute('aria-invalid'));
  });
  const l1 = h("label", "check"), l2 = h("label", "check"), termos = h("span"), a1 = h("a", null, "Termos de uso"), a2 = h("a", null, "Política de privacidade");
  a1.href = "/termos.html"; a2.href = "/privacidade.html"; a1.target = a2.target = "_blank"; a1.rel = a2.rel = "noopener";
  termos.append("Li e aceito os ", a1, " e a ", a2, "."); l1.append(ck1, h("span", null, "Tenho 18 anos ou mais.")); l2.append(ck2, termos);
  const dica = dicaSenha(pw);
  const ok = botao(criar ? "Criar conta" : esq ? "Enviar link" : reset ? "Salvar nova senha" : "Entrar", 'auth-primary');
  const enviar = async () => {
    if (esq) { await api("/api/esqueci-senha", "POST", { email: email.i.value }); return mensagemAuth("Confira seu e-mail", "Solicitação recebida. Se existir uma conta com esse e-mail, confira a caixa de entrada e o spam. Se não chegar, tente novamente mais tarde.", 'Voltar para entrar', () => authModal('entrar', email.i.value)); }
    if (reset) { await api("/api/redefinir-senha", "POST", { token: modo.slice(6), senha: pw.i.value }); pw.i.value = ''; return mensagemAuth("Senha alterada", "Agora é só entrar com a nova senha.", 'Entrar', () => authModal('entrar')); }
    if (criar && (!ck1.checked || !ck2.checked)) throw new Error("Confirme a idade e aceite os termos e a política de privacidade.");
    const resposta = await api(criar ? "/api/registro" : "/api/login", "POST", criar ? { nome: nome.i.value, email: email.i.value, telefone: tel.i.value, senha: pw.i.value, maior18: ck1.checked, consentimento: ck2.checked, origem: origemDaVisita() } : { email: email.i.value, senha: pw.i.value });
    pw.i.value = "";
    if (resposta.pendente) {
      guardarConfirmacao({ ...resposta, email: email.i.value.trim().toLowerCase(), modo: criar ? "criar" : "entrar" });
      return confirmarCadastroModal();
    }
    closeModal(); await carregar();
    if (admin() && await exigirMfaAdmin()) painel('painel');
  };
  const form = formularioConta(err, ok, enviar, criar ? 'Criando sua conta...' : esq ? 'Enviando link...' : reset ? 'Salvando senha...' : 'Entrando...');
  const troca = h("div", 'auth-switch');
  if (!criar && !esq && !reset) {
    const recovery = h('div', 'auth-recovery'); recovery.append(botao('Esqueci minha senha', 'link', () => authModal('esqueci', email.i.value))); pw.w.append(recovery);
    troca.append(h('span', null, 'Ainda não tem uma conta?'), botao('Criar conta', 'link', () => authModal('criar')));
  } else if (criar) troca.append(h('span', null, 'Já faz parte da GOATSKINS?'), botao('Voltar para entrar', 'link', () => authModal('entrar')));
  else troca.append(botao('Voltar para entrar', 'link', () => authModal('entrar', email.i.value)));
  const campos = criar ? [nome.w, email.w, tel.w, pw.w, dica, l1, l2] : esq ? [email.w] : reset ? [pw.w, dica] : [email.w, pw.w];
  form.append(...campos, err, ok);
  const descriptions = criar ? 'Seu acesso aos sorteios começa aqui. Preencha seus dados para criar sua conta.' : esq ? 'Informe o e-mail da sua conta para receber o link de redefinição.' : reset ? 'Escolha uma nova senha para proteger o acesso à sua conta.' : 'Entre para escolher seus números e acompanhar suas participações.';
  abrirAuth(criar ? 'Criar conta' : esq ? 'Recuperar senha' : reset ? 'Nova senha' : 'Entrar', descriptions, [form, troca], modo);
}

let confirmacaoPendente = null;
try { confirmacaoPendente = JSON.parse(sessionStorage.getItem("goatskins-confirmacao") || "null"); } catch (_) { /* storage opcional */ }
function guardarConfirmacao(dados) {
  confirmacaoPendente = dados;
  try { dados ? sessionStorage.setItem("goatskins-confirmacao", JSON.stringify(dados)) : sessionStorage.removeItem("goatskins-confirmacao"); } catch (_) { /* funciona sem storage */ }
}
function confirmarCadastroModal() {
  const p = confirmacaoPendente;
  if (!p || p.cadastro_expira_em <= Date.now()) { guardarConfirmacao(null); return authModal("criar"); }
  const codigo = campo("Código de 6 dígitos", "text"), err = h("p", "err"), status = h("p", "code-status");
  codigo.i.id = "codigoCadastro"; codigo.w.querySelector("label").htmlFor = codigo.i.id;
  codigo.i.inputMode = "numeric"; codigo.i.autocomplete = "one-time-code";
  codigo.i.maxLength = 6; codigo.i.pattern = "[0-9]{6}";
  prepararCampo(codigo, {placeholder:'000000'}, 'Digite os seis dígitos do código.'); codigo.w.classList.add('code-field');
  codigo.i.addEventListener("input", () => { codigo.i.value = codigo.i.value.replace(/\D/g, "").slice(0, 6); });
  err.setAttribute("role", "alert");
  const box = h("form", "confirmacao-cadastro"); box.noValidate = true; let ocupado = false, acao = '';
  const confirmar = botao('Confirmar e-mail', 'auth-primary');
  const confirmarCodigo = async () => {
    if (ocupado || confirmar.disabled) return;
    if (!/^\d{6}$/.test(codigo.i.value)) { codigo.i.setAttribute('aria-invalid', 'true'); mostrarFeedback(err, "Digite os seis dígitos do código."); codigo.i.focus(); return; }
    ocupado = true; acao = 'confirmar'; atualizar(); mostrarFeedback(err, '');
    try {
      await api("/api/confirmar-cadastro", "POST", { token: p.token, codigo: codigo.i.value });
      guardarConfirmacao(null); await carregar();
      mensagemAuth("E-mail confirmado!", "Entre com seu e-mail e senha para participar.", 'Entrar', () => authModal('entrar', p.email));
    } catch (e) { mostrarFeedback(err, e.message); }
    finally { ocupado = false; atualizar(); }
  };
  const reenviar = botao("Reenviar código", "alt", async () => {
    if (ocupado) return;
    ocupado = true; acao = 'reenviar'; atualizar(); mostrarFeedback(err, '');
    try {
      const r = await api("/api/reenviar-verificacao", "POST", { token: p.token });
      Object.assign(p, r); guardarConfirmacao(p); codigo.i.value = "";
      mostrarFeedback(err, r.simulado ? "Modo de teste: o código está no arquivo local emails.log. Nenhum e-mail foi enviado." : "Solicitação processada. Confira seu e-mail e use apenas o código mais recente.", true);
    } catch (e) { mostrarFeedback(err, e.message); p.reenviar_em = Date.now() + 60000; guardarConfirmacao(p); }
    finally { ocupado = false; atualizar(); }
  });
  const corrigir = botao("Corrigir e-mail / reiniciar", "link", async () => {
    if (ocupado) return;
    ocupado = true; acao = 'corrigir'; atualizar();
    try { await api("/api/cancelar-cadastro", "POST", { token: p.token }); guardarConfirmacao(null); authModal(p.modo, p.email); }
    catch (e) { mostrarFeedback(err, e.message); ocupado = false; atualizar(); }
  });
  function atualizar() {
    const restante = Math.max(0, Math.ceil((p.expira_em - Date.now()) / 1000)), espera = Math.max(0, Math.ceil((p.reenviar_em - Date.now()) / 1000));
    const acabou = p.cadastro_expira_em <= Date.now();
    status.textContent = acabou ? "Solicitação expirada. Reinicie o cadastro." : restante ? "Código válido por " + Math.floor(restante / 60) + ":" + String(restante % 60).padStart(2, "0") + "." : "Código expirado. Solicite um novo código.";
    confirmar.disabled = ocupado || !restante || acabou; reenviar.disabled = ocupado || espera > 0 || acabou; corrigir.disabled = ocupado;
    confirmar.textContent = ocupado && acao === 'confirmar' ? 'Confirmando...' : 'Confirmar e-mail';
    confirmar.classList.toggle('is-loading', ocupado && acao === 'confirmar');
    box.setAttribute('aria-busy', String(ocupado));
    reenviar.textContent = ocupado && acao === 'reenviar' ? 'Enviando...' : espera ? "Reenviar em " + espera + "s" : "Reenviar código";
  }
  confirmar.type = 'submit';
  // O envio por clique e por Enter usa o mesmo handler e mantém a proteção contra duplicidade.
  box.addEventListener('submit', e => { e.preventDefault(); confirmarCodigo(); });
  const destino = h('div', 'verification-destination'); destino.append(h('span', null, 'ENDEREÇO INFORMADO'), h('strong', null, p.email));
  status.id = codigo.i.id + '-prazo'; codigo.i.setAttribute('aria-describedby', codigo.i.getAttribute('aria-describedby') + ' ' + status.id);
  box.append(destino, h("p", "muted", p.mensagem), codigo.w, status, err, confirmar, reenviar, corrigir);
  if (p.simulado) box.append(h("p", "muted", "TESTE LOCAL: código em data/emails.log; não há envio real."));
  abrirAuth('Confirme seu e-mail', 'Enviamos um código para confirmar que este e-mail é seu. Confira também a pasta de spam.', [box], 'verificar'); atualizar();
  const timer = setInterval(() => { if (!box.isConnected || $("modal").hidden) clearInterval(timer); else atualizar(); }, 1000);
}
function verificarEmailModal() { return confirmacaoPendente ? confirmarCadastroModal() : authModal("entrar"); }

/* ---------- Pix: sessão persistente no banco, com contagem baseada no servidor ---------- */
const STATUS_PEDIDO = { PENDING: "Aguardando pagamento", PAID: "Pago", EXPIRED: "Expirado", CANCELED: "Cancelado", FAILED: "Não concluído", REFUND_NEEDED: "Reembolso em andamento", REFUNDED: "Reembolsado" };
const MSG_PEDIDO = { EXPIRED: "O prazo para pagar terminou e a cobrança foi cancelada no Mercado Pago. Os números voltaram a ficar livres; você pode fazer um novo pedido.",
  CANCELED: "A cobrança foi cancelada e os números foram liberados.", FAILED: "O Pix não foi concluído e os números foram liberados. Nenhum valor foi cobrado; você pode tentar de novo.",
  REFUND_NEEDED: "Recebemos o pagamento, mas os números não puderam ser confirmados (por exemplo, o Pix chegou depois do prazo). O valor será devolvido; fale com o suporte se precisar.", REFUNDED: "O valor deste pedido foi devolvido." };
const relogio = expira => {
  const segundos=Math.max(0,Math.ceil((Number(expira)-Date.now())/1000));
  return String(Math.floor(segundos/60)).padStart(2,"0")+":"+String(segundos%60).padStart(2,"0");
};
function desenharBarra() {
  const b=$("pendingPixBar"), p=pedidoPendente;
  // Roda a cada segundo: só escreve no DOM quando algo muda (evita recálculo de estilo à toa).
  const mostrar = !!(S.eu && p && p.status==="PENDING" && Number(p.expira_em)>Date.now() && p.pix);
  if (b.hidden === mostrar) b.hidden = !mostrar;
  if (!mostrar) return;
  const titulo = "Pagamento pendente · "+p.premio, contador = "PIX RESERVADO POR "+relogio(p.expira_em);
  if ($("pendingPixTitle").textContent !== titulo) $("pendingPixTitle").textContent = titulo;
  if ($("pendingPixCountdown").textContent !== contador) $("pendingPixCountdown").textContent = contador;
}
async function atualizarPendente() {
  if (!S.eu) {pedidoPendente=null;desenharBarra();return;}
  if (document.hidden || buscandoPendente) return;
  buscandoPendente=true;
  try {pedidoPendente=await api("/api/pedidos/pendente");desenharBarra();}
  catch(e) { /* mantém a barra anterior até termos resposta do servidor */ }
  finally {buscandoPendente=false;}
}
$("resumePixBtn").addEventListener("click",async()=>{
  const atual=pedidoPendente;if(!atual)return;
  try {const p=await api("/api/pedidos/"+atual.id);pedidoModal(p);}catch(e){aviso("Pagamento",e.message);}
});
setInterval(desenharBarra,1000);
setInterval(()=>{if(S.eu)atualizarPendente();},15000);
document.addEventListener("visibilitychange",()=>{if(!document.hidden&&S.eu)atualizarPendente();});

function pedidoModal(p0) {
  let p=p0, encerrado=false, contador=null, consulta=null, consultando=false;
  const box=h("div","pix-checkout"), card=h("div","pix-panel"), err=h("p","err");
  // Os dois timers pertencem a esta instância da janela. Uma resposta que chega
  // depois de fechar ou trocar a janela não pode redesenhar nem parar a seguinte.
  const limpar=()=>{
    encerrado=true;clearInterval(contador);clearInterval(consulta);
    if(encerrarPedidoModal===limpar)encerrarPedidoModal=null;
  };
  const atual=()=>!encerrado&&encerrarPedidoModal===limpar&&box.isConnected&&!$("modal").hidden;
  const desenhar = () => {
    card.innerHTML="";
    if (p.status==="PAID") {
      card.append(h("span","pix-success","✓ PAGAMENTO APROVADO"),h("h2",null,"Números garantidos!"),
        h("p","muted center",p.premio),h("div","big",p.numeros.join(", ")));
      limpar();
      atualizarPendente();carregar().catch(()=>{});return;
    }
    if(p.status!=="PENDING") {
      card.append(h("h2",null,"Pedido "+(STATUS_PEDIDO[p.status]||p.status).toLowerCase()),
        h("p","muted center",MSG_PEDIDO[p.status]||"Verifique seus pedidos."));
      limpar();
      atualizarPendente();carregar().catch(()=>{});return;
    }
    const aindaValido=Number(p.expira_em)>Date.now();
    if(aindaValido && !p.pix) {
      // O pedido existe, mas o Mercado Pago ainda não devolveu o QR Code (resposta lenta ou em dúvida).
      // Antes esta tela dizia "prazo encerrado" mesmo com o prazo correndo.
      card.append(h("span","pix-countdown","◷ GERANDO O PIX"),
        h("h2",null,"Preparando seu Pix"),
        h("p","muted center","O Mercado Pago está demorando para responder. Seus números estão reservados e o QR Code aparece aqui assim que chegar. Não é preciso fazer outro pedido."));
      return;
    }
    if(!aindaValido) {
      card.append(h("span","pix-countdown pix-expired","◷ PRAZO PARA PAGAR ENCERRADO"),
        h("h2",null,"Encerrando cobrança"),
        h("p","muted center","O pagamento está sendo conciliado com o Mercado Pago. Os números ficam protegidos até a confirmação do cancelamento ou do pagamento."));
      return;
    }
    const countdown=h("span","pix-countdown", "◷ EXPIRA EM "+relogio(p.expira_em));
    card.append(countdown,h("h2",null,"Pague agora"),h("p","pix-sub","Escaneie o QR Code para garantir seus números."));
    if(p.pix.qr_code_base64){const img=h("img","pix-qr");img.src="data:image/png;base64,"+p.pix.qr_code_base64;img.alt="QR Code Pix";card.append(img);}
    const detalhe=h("div","pix-detail");detalhe.append(h("small",null,"VOCÊ ESTÁ COMPRANDO"),h("strong",null,p.premio),
      h("p",null,"Números "+p.numeros.map(x=>"#"+String(x).padStart(2,"0")).join(" · ")),
      h("div","pix-total",brl(p.total)));card.append(detalhe);
    if(p.pix.qr_code){
      const codigo=h("input","pixcode");codigo.type="text";codigo.readOnly=true;codigo.value=p.pix.qr_code;
      const cp=botao("▣   COPIAR CÓDIGO PIX", "", async()=>{
        try {if(navigator.clipboard&&window.isSecureContext) await navigator.clipboard.writeText(codigo.value);
          else {codigo.select();if(!document.execCommand("copy"))throw new Error("Falha ao copiar");}
          cp.textContent="✓  CÓDIGO COPIADO!";
        } catch(e) {err.textContent="Não consegui copiar. Selecione o código abaixo.";codigo.focus();codigo.select();}
      });cp.classList.add("pix-copy");card.append(cp);
      const details=h("details","pix-details"),summary=h("summary",null,"Ver código Pix copia e cola");details.append(summary,codigo);card.append(details);
    }
    card.append(h("p","pix-note","O pagamento é confirmado automaticamente. Não é necessário enviar comprovante."));
    const tick=()=>{
      if(!card.isConnected)return;
      countdown.textContent="◷ EXPIRA EM "+relogio(p.expira_em);
      if(Number(p.expira_em)<=Date.now()) desenhar();
    };
    countdown.tick=tick;
  };
  box.append(card,err);openModal(false,box);encerrarPedidoModal=limpar;desenhar();$("modalBody").parentElement.classList.add("pix-dialog");
  if(p.status!=="PENDING")return;
  // Redesenha somente quando o estado muda; o contador não reinicia ao recarregar a página.
  contador=setInterval(()=>{
    if(!atual()){limpar();return;}
    const rel=card.querySelector(".pix-countdown");if(rel&&rel.tick)rel.tick();
  },1000);
  let chamadas=0, falhas=0;
  consulta=setInterval(async()=>{
    if(!atual()){limpar();return;}
    if(document.hidden||consultando||p.status!=="PENDING")return;
    consultando=true;
    try{
      const antes=p.status, antesPix=!!p.pix;
      const resposta=++chamadas%2===0 ? await api("/api/pedidos/"+p.id+"/atualizar","POST") : await api("/api/pedidos/"+p.id);
      if(!atual())return;
      p=resposta; falhas=0; if(err.dataset.conexao){err.textContent="";delete err.dataset.conexao;}
      if(p.status!==antes||!!p.pix!==antesPix)desenhar();
    } catch(e) {
      // Falha de rede: mantém o pedido e tenta de novo; depois de duas seguidas, avisa sem assustar.
      if(++falhas>=2&&atual()){err.textContent="Sem conexão com o servidor no momento. Se você já pagou, o pagamento não se perde: a confirmação aparece assim que a conexão voltar.";err.dataset.conexao="1";}
    }
    finally {consultando=false;}
  },10000);
  atualizarPendente();
}
async function carregarPedidos() {
  const ul=$("pedList"), vazio=$("noPed");ul.innerHTML="";
  if(!S.eu){vazio.hidden=true;return;}
  ul.replaceChildren(...esqueleto("row",3)); ul.setAttribute("aria-busy","true");
  try {
    const ps=await api("/api/pedidos");ul.replaceChildren();vazio.hidden=ps.length>0;
    ps.forEach(p=>{const li=h("li","hrow"), t=h("div"), numbers=h('p',null,'Números: '+p.numeros.join(', ')+' · '); numbers.append(h('span','money',brl(p.total))); t.append(h("b",null,p.premio),
      numbers,
      h("p","muted",STATUS_PEDIDO[p.status]||p.status));
      if(p.status==="PENDING")t.append(botao(p.pix?"Voltar ao Pix":"Acompanhar pedido","alt",()=>pedidoModal(p)));
      li.append(t);ul.append(li);
    });
  } catch(e){ul.replaceChildren();vazio.hidden=true;}
  finally{ul.removeAttribute("aria-busy");}
}

/* ---------- Tela da roleta ----------
   A animação apresenta o vencedor do servidor. Reabrir o resultado não faz outro sorteio. */
function roleta(c) {
  const demoLocal = ["localhost", "127.0.0.1"].includes(location.hostname) && Number(c.preco) === 0 && NUMERO_ESCOLHIDO_TESTE !== null;
  try {
    if (!window.GoatskinsRoulette) throw new Error("Não foi possível carregar a roleta. Atualize a página para tentar novamente.");
    closeModal();
    window.GoatskinsRoulette.open({ campaign: c, winner: c.ganhador, preview: demoLocal,
      draw: () => demoLocal ? Promise.resolve({ n: NUMERO_ESCOLHIDO_TESTE, nome: NOME_GANHADOR_TESTE }) : api("/api/admin/campanhas/" + c.id + "/sortear", "POST"),
      recover: async () => { S = await api("/api/estado"); render(); return S.c.find(x => x.id === c.id)?.ganhador || null; },
      onComplete: () => { if (!demoLocal) return carregar(); },
      onHistory: () => navegar("historico")
    });
  } catch (e) { aviso("Não foi possível abrir a roleta", e.message); }
}

/* ---------- Minha conta ---------- */
async function conta() {
  if (!S.eu.celular_preenchido) return celularModal();
  openModal(true, esqueletoConta());
  const p = await api("/api/conta"), nome = campo("Nome", "text", p.nome), tel = campo("Celular com DDD", "tel", p.telefone || ""), err = h("p", "err");
  tel.i.value = (p.celular || p.telefone || "").replace(/^\+55/, "");
  mascaraCelular(tel.i); tel.i.dispatchEvent(new Event("input"));
  const atual = campo("Senha atual", "password"), nova = campo("Nova senha", "password"), err2 = h("p", "err"), del = campo("Senha para confirmar a exclusão", "password"), err3 = h("p", "err");
  prepararCampo(nome, {autocomplete:'name', minLength:2, maxLength:80}); prepararCampo(tel, {placeholder:'(11) 99999-9999'});
  prepararCampo(atual, {autocomplete:'current-password', maxLength:100});
  prepararCampo(nova, {autocomplete:'new-password', minLength:8, maxLength:100, pattern:'(?=.*[a-zA-Z])(?=.*[0-9]).{8,100}'});
  prepararCampo(del, {autocomplete:'current-password', maxLength:100});
  const notas = h("div", 'account-notifications'); const ns = await api("/api/notificacoes");
  if (!ns.length) notas.append(h("p", "muted", "Nenhuma notificação."));
  ns.forEach(n => { const d = h("article", 'account-notification'); d.append(h("b", null, (n.lida ? "" : "● ") + n.titulo), h('p', 'muted', n.texto), h("small", "muted", dataHora(n.criado_em))); notas.append(d); });
  if (S.naoLidas) { api("/api/notificacoes/lidas", "POST").then(() => { S.naoLidas = 0; render(); }); }
  const salvar = botao('Salvar dados'), senha = botao('Alterar senha'), excluir = botao('Excluir minha conta', 'danger-button');
  const dadosForm = formularioConta(err, salvar, async () => {
    const atualizado = await api('/api/conta', 'PUT', {nome:nome.i.value, telefone:tel.i.value}); await carregar();
    info.querySelector('strong').textContent = atualizado.nome; avatar.textContent = atualizado.nome.trim().slice(0,1).toUpperCase();
    mostrarFeedback(err, 'Dados atualizados com sucesso.', true);
  }, 'Salvando...');
  dadosForm.append(nome.w, tel.w, err, salvar);
  const senhaForm = formularioConta(err2, senha, async () => { await api('/api/conta/senha', 'POST', {atual:atual.i.value, nova:nova.i.value}); atual.i.value = nova.i.value = ''; nova.i.dispatchEvent(new Event('input')); mostrarFeedback(err2, 'Senha alterada! Outros dispositivos foram desconectados.', true); }, 'Alterando senha...');
  senhaForm.append(atual.w, nova.w, dicaSenha(nova), err2, senha);
  const excluirForm = formularioConta(err3, excluir, async () => { if (!confirm('Tem certeza? Isso não pode ser desfeito.')) return; await api('/api/conta/excluir', 'POST', {senha:del.i.value}); await carregar(); mensagemAuth('Conta excluída', 'Seus dados pessoais foram removidos.', 'Voltar aos sorteios', closeModal); }, 'Excluindo conta...');
  excluirForm.append(h('p', 'muted', 'Remove seu nome, e-mail e telefone. Esta ação não pode ser desfeita.'), del.w, err3, excluir);
  const wrapper = h('div', 'account-shell'), head = tituloConta('Minha conta', 'Gerencie seus dados, sua segurança e suas notificações.');
  const identity = h('div', 'account-identity'), avatar = h('span', 'account-avatar', p.nome.trim().slice(0,1).toUpperCase()), info = h('div');
  avatar.setAttribute('aria-hidden', 'true'); info.append(h('strong', null, p.nome), h('p', 'muted', p.email));
  const badge = h('span', 'account-status' + (p.email_verificado ? ' is-verified' : ''), p.email_verificado ? 'E-mail confirmado' : 'E-mail pendente');
  identity.append(avatar, info, badge);
  const grid = h('div', 'account-grid');
  function card(titulo, descricao, conteudo) {
    const section = h('section', 'account-card'); section.append(h('h4', null, titulo), h('p', 'muted', descricao), conteudo); return section;
  }
  grid.append(card('Dados pessoais', 'Mantenha suas informações de contato atualizadas.', dadosForm), card('Segurança', 'Uma senha forte ajuda a proteger sua conta.', senhaForm));
  const danger = h('details', 'account-danger'); danger.append(h('summary', null, 'Excluir minha conta (LGPD)'), excluirForm);
  // Sair fica aqui também: no celular não há menu lateral, e a aba "Conta" abre esta tela.
  const sairErr = h('p', 'err'); sairErr.setAttribute('role', 'alert');
  const sair = h('div', 'account-logout'); sair.append(botao('Sair da conta', 'alt', () => rodar(sairErr, sairDaConta)), sairErr);
  wrapper.append(head, identity, grid, card('Notificações', 'Atualizações sobre sua conta e suas participações.', notas), danger, sair);
  openModal(true, wrapper); $('modalBody').parentElement.classList.add('account-dialog');
}

/* ---------- Painel admin ---------- */
/* O modal do painel é montado uma vez; trocar de aba só troca o corpo. A aba fica ativa na hora,
   o corpo anterior segura a altura (sem "pulo") e o foco continua no botão clicado. */
let painelAtual = null;
async function painel(aba, editar, mensagem = '') {
  destinoAdmin = {aba, editar};
  if (!await exigirMfaAdmin()) return;
  const corpo = h("div", "admin-body"); corpo.setAttribute("aria-busy", "true");
  const aberto = painelAtual && painelAtual.tabs.isConnected && !$("modal").hidden;
  if (aberto) {
    corpo.style.minHeight = painelAtual.corpo.offsetHeight + "px";
    painelAtual.corpo.replaceWith(corpo); painelAtual.corpo = corpo;
  } else {
    const tabs = h("div", "tabs");
    [["painel", "Painel"], ["sorteios", "Sorteios"], ["predefinicoes", "Predefinições de Sorteios"], ["pedidos", "Pedidos"], ["entregas", "Entregas"], ["usuarios", "Usuários"], ["logs", "Logs"], ["visual", "Aparência"]].forEach(([k, nome]) => {
      const b = botao(nome, "", () => painel(k)); b.dataset.aba = k; tabs.append(b);
    });
    painelAtual = { titulo: h("h3", null, "Painel GOATSKINS"), tabs, corpo };
    openModal(true, painelAtual.titulo, tabs, corpo);
  }
  painelAtual.tabs.querySelectorAll("[data-aba]").forEach(b => {
    b.classList.toggle("on", b.dataset.aba === aba);
    if (b.dataset.aba === aba) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });
  // No celular as abas formam uma linha rolável: mantém a aba ativa à vista.
  const abaAtiva = painelAtual.tabs.querySelector("[aria-current=page]"), linha = painelAtual.tabs;
  if (abaAtiva && linha.scrollWidth > linha.clientWidth) linha.scrollLeft = Math.max(0, abaAtiva.offsetLeft - linha.offsetLeft - 20);
  const atual = painelAtual;
  retomarPainelAdmin = () => openModal(true, atual.titulo, atual.tabs, atual.corpo);
  const carregando = h("div", "admin-loading"); carregando.append(h("p", "sr-only", "Carregando…"), ...esqueleto("row", 4, "div")); corpo.append(carregando);
  if (mensagem) { const note = h('p', 'err'); mostrarFeedback(note, mensagem, true); corpo.append(note); }
  const f = { painel: abaPainel, sorteios: abaSorteios, predefinicoes: abaPredefinicoes, pedidos: abaPedidos, entregas: abaEntregas, usuarios: abaUsuarios, logs: abaLogs, visual: abaVisual }[aba];
  Promise.resolve(f(corpo, editar)).catch(e => corpo.append(h("p", "err", e.message)))
    .finally(() => { carregando.remove(); corpo.style.minHeight = ""; corpo.removeAttribute("aria-busy"); });
}

async function abaPainel(box) {
  const d = await api("/api/admin/dashboard"), o = d.operacao || {};
  // O que exige ação aparece primeiro, com atalho para a aba onde ela é resolvida.
  const pend = h("section", "admin-ops"); pend.setAttribute("aria-label", "Pendências operacionais");
  const receita = h("div", "admin-op is-neutral"); receita.append(h("small", null, "Receita confirmada" + (o.receita_desde ? " desde " + dataHora(o.receita_desde) : "")), h("strong", "money", brl(o.receita || 0)));
  pend.append(receita);
  [["Pix aguardando pagamento", o.pix_pendentes, "pedidos", false], ["Pix para revisar", o.pix_revisao, "pedidos", true], ["Reembolsos a fazer", o.reembolsos, "pedidos", true],
    ["Estornos/chargebacks", o.estornos, "pedidos", true], ["Prêmios a entregar", o.entregas, "entregas", true], ["Prontos para sortear", o.prontos_para_sorteio, "sorteios", true]]
    .forEach(([t, v, aba, alerta]) => {
      const n = Number(v) || 0, b = botao("", "admin-op" + (alerta && n ? " is-alert" : ""), () => painel(aba));
      b.append(h("small", null, t), h("strong", null, String(n))); pend.append(b);
    });
  box.append(pend);
  [["Usuários", d.usuarios], ["E-mail confirmado", d.verificados], ["Números escolhidos", d.participacoes], ["Hoje", d.hoje], ["Últimos 7 dias", d.semana]]
    .forEach(([t, v]) => { const s = h("div", "stat", t); s.prepend(h("b", null, String(v))); box.append(s); });
  box.append(h("h4", null, "Sorteios"), tabela(["Sorteio", "Status", "Escolhidos"], d.porSorteio.map(s => [s.premio, s.status, s.escolhidos + "/" + s.max])),
    h("h4", null, "Últimas escolhas"), tabela(["Quando", "Sorteio", "Nº", "Pessoa"], d.ultimas.map(u => [dataHora(u.criado_em), u.premio, u.n, u.nome + " (" + u.email + ")"])));
  const origens = d.origens || [];
  box.append(h("h4", null, "Origem das visitas e cadastros"), origens.length
    ? tabela(["Origem", "Meio", "Visitas 7 dias", "Cadastros 7 dias", "Visitas 30 dias", "Cadastros 30 dias"],
      origens.map(o => [o.origem, o.meio || "-", o.visitas_7, o.cadastros_7, o.visitas_30, o.cadastros_30]))
    : h("p", "muted", "Nenhuma visita com origem registrada ainda. Use links com utm_source, como ?utm_source=instagram&utm_medium=bio."));
}

/* Um modelo contém somente os campos configuráveis. Aplicar preenche este formulário;
   a publicação continua sendo uma ação independente, validada pelo servidor. */
const CONFIGURACAO_VAZIA = {premio:'', desgaste:'', descricao:'', valor:0, preco_numero:0, cor:'#b3263a', max:100, max_por_usuario:1, foto:'', viewer_3d:null, reconfigurar_3d:false};
async function imagemConfiguracao(file) {
  if (!file || !file.type.startsWith('image/') || file.size > 15e6) throw new Error('Selecione uma imagem de até 15 MB.');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Não foi possível ler a imagem. Escolha o arquivo novamente.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Este arquivo não é uma imagem compatível.'));
      img.onload = () => {
        try {
          const k = Math.min(1, IMG_MAX / img.width), canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * k)); canvas.height = Math.max(1, Math.round(img.height * k));
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(exportarFotoSkin(canvas));
        } catch (_) { reject(new Error('Não foi possível preparar a imagem. Tente outro arquivo.')); }
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}
function resumoConfiguracao(d, foto = d.foto) {
  const card = h('article', 'preset-preview');
  if (foto) { const img = h('img'); img.src = foto; img.alt = d.premio || 'Skin'; img.loading = 'lazy'; card.append(img); }
  const info = h('div', 'preset-preview-info');
  info.append(h('strong', null, d.premio || 'Skin sem nome'));
  if (d.desgaste) info.append(h('p', 'muted', d.desgaste));
  if (d.descricao) info.append(h('p', 'muted', d.descricao));
  const cost = h('p', 'muted', d.max + ' números · ' + d.max_por_usuario + ' por pessoa · ');
  cost.append(h('span', 'money', Number(d.preco_numero) ? brl(d.preco_numero) + ' por número' : 'Grátis')); info.append(cost);
  if (Number(d.valor)) {const value=h('p','muted','Valor da skin: ');value.append(h('span','money',brl(d.valor)));info.append(value);}
  if (d.reconfigurar_3d) info.append(h('p', 'preset-3d-warning', 'Visualização 3D precisa ser configurada novamente.'));
  const visualizar = botaoVisualizarSkin(d); if (visualizar) info.append(visualizar);
  card.append(info); return card;
}
/* Campos estruturados: nenhum link ou iframe arbitrário pode entrar no modelo. */
function camposVisualizador3d(titulo) {
  const section = h('section','skin-config'), status = h('p','muted'), enabled = campo('Ativar visualização 3D','checkbox');
  enabled.w.classList.add('preset-check'); status.setAttribute('role','status');
  const fields = h('fieldset','skin-config-fields');
  const select = (rotulo, options) => {
    const w=h('div','form-field'), i=h('select'), label=h('label',null,rotulo); i.id='campo-'+crypto.randomUUID(); label.htmlFor=i.id;
    options.forEach(([value,text])=>{const option=h('option',null,text);option.value=value;i.append(option);}); w.append(label,i);return {w,i};
  };
  const par=(a,b)=>{const row=h('div','two');row.append(a.w,b.w);return row;};
  const modo=select('Identificação no CS2Inspect',[['name','Nome no Mercado Steam'],['item','Identificador do catálogo'],['weapon','Modelo e paint index']]);
  const nome=campo('Nome Steam da skin','text'), item=campo('Identificador oficial (ex.: ak-47/redline)','text'), weapon=campo('Identificador do modelo (ex.: ak47)','text'), paint=campo('Paint index (opcional)','number');
  nome.i.maxLength=200; item.i.maxLength=160; weapon.i.maxLength=80;
  nome.i.placeholder='AK-47 | Redline (Field-Tested)'; item.i.placeholder='ak-47/redline'; weapon.i.placeholder='ak47';
  Object.assign(paint.i,{min:0,max:2147483647,step:1});
  const wear=campo('Float (wear)','number'), seed=campo('Pattern seed','number'), st=campo('StatTrak','checkbox'), nametag=campo('Name tag (opcional)','text');
  Object.assign(wear.i,{min:0,max:1,step:'any',required:true}); Object.assign(seed.i,{min:0,max:1000,step:1,required:true}); nametag.i.maxLength=20; st.w.classList.add('preset-check');
  const view=select('Visualização inicial',[['item','Rotação do item'],['hands','Primeira pessoa, quando compatível']]);
  const manual=campo('Representação ilustrativa (atributos podem diferir do prêmio)','checkbox'); manual.w.classList.add('preset-check');
  const compatibility=h('p','muted'); compatibility.textContent='Confira os atributos do prêmio. O provedor pode ajustar o float ao intervalo permitido da skin.';
  const stickerFieldset=h('fieldset','skin-stickers'), stickerList=h('div','skin-sticker-list'), rows=[];
  stickerFieldset.append(h('legend',null,'Stickers (quando compatíveis)'),h('p','muted','Use o índice oficial do sticker. Posições são contadas de 0 a 4.'),stickerList);
  const adicionar=botao('Adicionar sticker','alt',()=>addSticker());
  const addSticker=(data={})=>{
    if(rows.length>=5)return;
    const box=h('section','skin-sticker'), slot=campo('Slot do sticker','number'), index=campo('Índice do sticker','number');
    const livre=[0,1,2,3,4].find(n=>!rows.some(row=>Number(row.slot.i.value)===n));
    Object.assign(slot.i,{min:0,max:4,step:1,required:true,value:data.slot??livre});Object.assign(index.i,{min:1,max:2147483647,step:1,required:true,value:data.index??''});
    const advanced=h('details','skin-sticker-advanced'), x=campo('Deslocamento X','number'),y=campo('Deslocamento Y','number'),rotation=campo('Rotação (graus)','number'),scrape=campo('Desgaste do sticker','number');
    [x,y,rotation].forEach(f=>f.i.step='any');Object.assign(scrape.i,{min:0,max:1,step:'any'});
    for(const [field,key]of [[x,'x'],[y,'y'],[rotation,'rotation'],[scrape,'wear']])if(data[key]!==undefined)field.i.value=data[key];
    advanced.append(h('summary',null,'Posição e desgaste opcionais'),par(x,y),par(rotation,scrape));
    const row={box,slot,index,x,y,rotation,scrape}; rows.push(row);
    box.append(par(slot,index),advanced,botao('Remover sticker','alt',()=>{rows.splice(rows.indexOf(row),1);box.remove();adicionar.disabled=rows.length>=5;}));stickerList.append(box);adicionar.disabled=rows.length>=5;
  };
  stickerFieldset.append(adicionar);
  const charmFieldset=h('fieldset','skin-charm'), charm=campo('Índice do charm (opcional)','number'), charmSeed=campo('Pattern seed do charm (opcional)','number');
  Object.assign(charm.i,{min:1,max:2147483647,step:1});Object.assign(charmSeed.i,{min:0,max:2147483647,step:1});
  charmFieldset.append(h('legend',null,'Charm (quando compatível)'),par(charm,charmSeed));
  let pendente=false;
  const atualizar=()=>{
    fields.hidden=!enabled.i.checked;fields.disabled=!enabled.i.checked;
    nome.w.hidden=modo.i.value!=='name';nome.i.disabled=modo.i.value!=='name';nome.i.required=modo.i.value==='name';
    item.w.hidden=modo.i.value!=='item';item.i.disabled=modo.i.value!=='item';item.i.required=modo.i.value==='item';
    weapon.w.hidden=paint.w.hidden=modo.i.value!=='weapon';weapon.i.disabled=paint.i.disabled=modo.i.value!=='weapon';weapon.i.required=modo.i.value==='weapon';
    const selector=modo.i.value==='name'?nome.i.value:modo.i.value==='item'?item.i.value:weapon.i.value;
    const luvas=/gloves|hand[- ]?wraps|luvas|bandagens/i.test(selector), faca=/karambit|bayonet|knife|butterfly|falchion|shadow daggers|bowie|navaja|stiletto|talon|kukri/i.test(selector);
    st.i.disabled=luvas;stickerFieldset.disabled=charmFieldset.disabled=luvas||faca;
    compatibility.textContent=luvas?'Luvas não usam StatTrak, stickers ou charms. Confira o float e o padrão do prêmio.':faca?'Stickers e charms não se aplicam a facas. A primeira pessoa depende da compatibilidade do modelo.':'Confira os atributos do prêmio. O provedor pode ajustar o float ao intervalo permitido da skin.';
    status.classList.toggle('preset-3d-warning',pendente);
    status.textContent=pendente?'Visualização 3D precisa ser configurada novamente. Os demais dados foram preservados.':!S.viewer3d?.key?'A chave pública do CS2Inspect ainda não foi configurada no servidor. Você pode salvar os dados; a prévia estará disponível após a configuração.':enabled.i.checked?'Configure os atributos e abra a prévia antes de salvar.':'Opcional. O botão 3D aparece quando há configuração válida.';
  };
  enabled.i.addEventListener('change',()=>{if(!enabled.i.checked)pendente=false;atualizar();});modo.i.addEventListener('change',atualizar);[nome,item,weapon].forEach(f=>f.i.addEventListener('input',atualizar));
  const aplicar=(config,reconfigurar)=>{
    const d=config||{};pendente=!!reconfigurar&&!config;enabled.i.checked=!!config;
    modo.i.value=d.item?'item':d.weapon?'weapon':'name';nome.i.value=d.name||'';item.i.value=d.item||'';weapon.i.value=d.weapon||'';paint.i.value=d.paint??'';
    wear.i.value=d.wear??.06;seed.i.value=d.seed??1;st.i.checked=!!d.stattrak;nametag.i.value=d.nametag||'';view.i.value=d.view||'item';manual.i.checked=d.manual!==false;
    rows.splice(0);stickerList.replaceChildren();adicionar.disabled=false;(d.stickers||[]).forEach(addSticker);charm.i.value=d.charm?.index??'';charmSeed.i.value=d.charm?.seed??'';atualizar();
  };
  const ler=()=>{
    if(!enabled.i.checked)return {viewer_3d:null,reconfigurar_3d:pendente};
    if(!window.GoatCS2Inspect)throw new Error('O validador 3D não carregou. Atualize a página.');
    if([...fields.querySelectorAll('input,select')].some(field=>!field.reportValidity()))throw new Error('Confira os campos da visualização 3D.');
    const d={wear:Number(wear.i.value),seed:Number(seed.i.value),stattrak:!st.i.disabled&&st.i.checked,nametag:nametag.i.value.trim(),view:view.i.value,manual:manual.i.checked,stickers:[],charm:null};
    if(modo.i.value==='name')d.name=nome.i.value.trim();else if(modo.i.value==='item')d.item=item.i.value.trim();else{d.weapon=weapon.i.value.trim();if(paint.i.value!=='')d.paint=Number(paint.i.value);}
    if(!stickerFieldset.disabled)d.stickers=rows.map(row=>{const s={slot:Number(row.slot.i.value),index:Number(row.index.i.value)};for(const [field,key]of [[row.x,'x'],[row.y,'y'],[row.rotation,'rotation'],[row.scrape,'wear']])if(field.i.value!=='')s[key]=Number(field.i.value);return s;});
    if(!charmFieldset.disabled&&charm.i.value!==''){d.charm={index:Number(charm.i.value)};if(charmSeed.i.value!=='')d.charm.seed=Number(charmSeed.i.value);}else if(!charmFieldset.disabled&&charmSeed.i.value!=='')throw new Error('Informe o índice do charm antes do seu pattern seed.');
    return {viewer_3d:window.GoatCS2Inspect.normalize(d),reconfigurar_3d:false};
  };
  const preview=botao('Prévia 3D','alt',()=>{try{const d=ler();if(!d.viewer_3d)throw new Error('Ative e configure a visualização 3D antes de abrir a prévia.');window.GoatSkinViewer.open({config:d.viewer_3d,title:titulo()||'Prévia da skin'});}catch(error){status.textContent=error.message;status.classList.add('preset-3d-warning');}});
  const help=h('a','preset-help','Consultar catálogo e parâmetros do CS2Inspect');help.href='https://cs2inspect.skin/docs/api';help.target='_blank';help.rel='noopener noreferrer';
  fields.append(modo.w,nome.w,item.w,par(weapon,paint),par(wear,seed),st.w,nametag.w,view.w,compatibility,stickerFieldset,charmFieldset,manual.w);
  const actions=h('div','preset-actions');actions.append(preview,botao('Remover visualização 3D','alt',()=>aplicar(null,false)));
  section.append(h('h4',null,'Visualização 3D da skin'),enabled.w,fields,actions,status,help);
  return {w:section,aplicar,ler};
}
function editorConfiguracao(box, {dados = {}, campanha = null, predefinicao = null, gerenciar = false, aoSalvar}) {
  let origem = predefinicao || null, fotoAtual = '';
  const shell = h('section', 'raffle-config'), source = h('div', 'preset-source');
  const f = {
    premio:campo('Skin (ex.: AK-47 | Redline)', 'text'), desgaste:campo('Desgaste (ex.: Field-Tested)', 'text'),
    descricao:campo('Descrição', 'text'), valor:campo('Valor da skin (R$, só exibição)', 'number'),
    preco_numero:campo('Preço por número (R$; 0 = grátis)', 'number'), max:campo('Números (máx. 100)', 'number'),
    max_por_usuario:campo('Números por pessoa', 'number'), cor:campo('Cor da iluminação do card', 'color'),
    foto:campo('Foto da skin', 'file')
  };
  Object.assign(f.premio.i, {required:true, maxLength:80}); f.desgaste.i.maxLength = 40; f.descricao.i.maxLength = 500;
  Object.assign(f.valor.i, {min:0, max:10000000, step:'.01'});
  Object.assign(f.preco_numero.i, {min:0, max:10000, step:'.01', required:true});
  Object.assign(f.max.i, {min:1, max:100, step:1, required:true});
  Object.assign(f.max_por_usuario.i, {min:1, max:100, step:1, required:true});
  f.foto.i.accept = 'image/*';
  const nome = campo('Nome da predefinição', 'text', origem?.nome || ''); nome.i.maxLength = 100;
  const viewer = camposVisualizador3d(()=>f.premio.i.value);
  const err = h('p', 'err'), preview = h('div', 'raffle-preview'), image = h('div', 'preset-current-image');
  err.setAttribute('aria-live', 'polite');
  const atualizaFoto = () => {
    image.replaceChildren();
    if (fotoAtual) { const img = h('img'); img.src = fotoAtual; img.alt = 'Imagem configurada'; image.append(img); }
  };
  const aplicar = (d, modelo) => {
    const values = {...CONFIGURACAO_VAZIA, ...d};
    Object.entries(f).forEach(([k, field]) => { if (k !== 'foto') field.i.value = values[k] ?? ''; });
    viewer.aplicar(values.viewer_3d,values.reconfigurar_3d || modelo?.reconfigurar_3d); fotoAtual = values.foto || ''; f.foto.i.value = '';
    origem = modelo || null; nome.i.value = origem?.nome || '';
    preview.replaceChildren();
    atualizaFoto(); atualizaOrigem();
  };
  const ler = async () => {
    if (!form.reportValidity()) throw new Error('Confira os campos destacados antes de continuar.');
    const max = Number(f.max.i.value), mpu = Number(f.max_por_usuario.i.value), preco = Number(f.preco_numero.i.value);
    if (mpu > max) throw new Error('O limite por pessoa não pode ser maior que a quantidade de números.');
    if (preco > 0 && preco < 1) throw new Error('Preço por número: grátis ou a partir de R$ 1,00.');
    const configuracao3d=viewer.ler();
    if (f.foto.i.files[0]) { fotoAtual = await imagemConfiguracao(f.foto.i.files[0]); f.foto.i.value = ''; atualizaFoto(); }
    return {premio:f.premio.i.value.trim(), desgaste:f.desgaste.i.value.trim(), descricao:f.descricao.i.value.trim(),
      valor:Number(f.valor.i.value), preco_numero:preco, max, max_por_usuario:mpu, cor:f.cor.i.value,
      foto:fotoAtual, ...configuracao3d};
  };
  let ocupado = false;
  const executar = async (button, fn) => {
    if (ocupado) return; ocupado = true;
    const text = button.textContent; button.disabled = true; button.textContent = 'Aguarde…'; shell.setAttribute('aria-busy', 'true'); mostrarFeedback(err, '');
    try { await fn(); }
    catch (error) { mostrarFeedback(err, error.message); }
    finally { ocupado = false; button.disabled = false; button.textContent = text; shell.removeAttribute('aria-busy'); }
  };
  const acao = (text, cls, fn) => { const bt = botao(text, cls); bt.addEventListener('click', () => executar(bt, fn)); return bt; };
  const salvarModelo = async (original) => {
    const d = await ler(), titulo = nome.i.value.trim() || d.premio + ' — Modelo padrão';
    if (original && !origem) throw new Error('Selecione uma predefinição para atualizar.');
    if (original && !confirm('Salvar alterações em “' + origem.nome + '”? Sorteios já criados continuam independentes.')) return;
    const saved = await api('/api/admin/predefinicoes' + (original ? '/' + origem.id : ''), original ? 'PUT' : 'POST',
      {nome:titulo, dados:d, ...(original ? {versao:origem.versao} : {})});
    origem = saved; nome.i.value = saved.nome; atualizaOrigem(); mostrarFeedback(err, 'Predefinição salva na biblioteca.', true);
    if (gerenciar && aoSalvar) aoSalvar(saved);
  };
  const salvarOriginal = acao('Salvar alterações na predefinição original', 'alt', () => salvarModelo(true));
  const salvarNova = acao('Salvar como predefinição', 'alt', () => salvarModelo(false));
  const atualizaOrigem = () => {
    source.replaceChildren(); source.hidden = !origem;
    if (origem) source.append(h('strong', null, 'Predefinição: ' + origem.nome), h('p', 'muted', 'Os campos são uma cópia editável. Criar o sorteio não modifica a predefinição.'));
    salvarOriginal.hidden = !origem; salvarNova.textContent = origem ? 'Salvar como nova predefinição' : 'Salvar como predefinição';
  };
  const submit = botao(gerenciar ? (origem ? 'Salvar alterações na predefinição original' : 'Salvar predefinição') : campanha ? 'Salvar alterações' : 'Adicionar sorteio'); submit.type = 'submit';
  const form = h('form', 'raffle-editor');
  form.addEventListener('submit', event => {
    event.preventDefault();
    executar(submit, async () => {
      if (gerenciar) return salvarModelo(!!origem);
      const d = await ler();
      await api('/api/admin/campanhas' + (campanha ? '/' + campanha.id : ''), campanha ? 'PUT' : 'POST', d);
      await carregar(); await painel('sorteios', undefined, campanha ? 'Sorteio atualizado.' : 'Novo sorteio criado com participantes e números independentes.');
    });
  });
  const par = (a,b) => { const row = h('div','two'); row.append(a.w,b.w); return row; };
  shell.append(h('h4', null, gerenciar ? 'Configuração reutilizável' : campanha ? 'Editar sorteio' : 'Novo sorteio'), source);
  if (!gerenciar && !campanha) {
    const picker = h('section', 'preset-picker'); picker.hidden = true;
    shell.append(botao('Utilizar predefinição', 'alt', () => {
      picker.hidden = !picker.hidden;
      if (!picker.hidden && !picker.childNodes.length) bibliotecaPredefinicoes(picker, async saved => {
        if (!confirm('Preencher o formulário com “' + saved.nome + '”? Os valores atuais serão substituídos.')) return;
        aplicar(saved.dados, saved); picker.hidden = true; mostrarFeedback(err, 'Predefinição aplicada. Revise a prévia e confirme para criar o sorteio.', true);
      });
    }), picker);
  }
  form.append(par(f.premio, f.desgaste), f.descricao.w, par(f.valor,f.preco_numero), par(f.max,f.max_por_usuario), f.cor.w, f.foto.w, image,
    botao('Remover imagem', 'alt', () => { fotoAtual = ''; f.foto.i.value = ''; atualizaFoto(); }));
  form.append(viewer.w);
  const modelo = h('section','preset-save'); modelo.append(h('h4',null,gerenciar ? 'Nome na biblioteca' : 'Guardar esta configuração'), nome.w);
  if (!gerenciar) { const actions = h('div','preset-actions'); actions.append(salvarOriginal,salvarNova); modelo.append(actions); }
  form.append(modelo, acao('Prévia do sorteio', 'alt', async () => {
    const d = await ler(); preview.replaceChildren(h('p','muted','Prévia. Nenhum sorteio foi publicado.'),resumoConfiguracao(d));
  }), preview, err, submit);
  if (!gerenciar) form.append(h('p','muted','Revise os dados antes de confirmar. Cada novo sorteio recebe números, participantes, pagamentos e resultado próprios.'));
  shell.append(form); box.append(shell); aplicar(predefinicao?.dados || dados, predefinicao);
}
function bibliotecaPredefinicoes(box, selecionar, gerenciar = false, areaGerenciador = box) {
  const search = campo('Pesquisar por predefinição ou skin', 'search'); search.i.placeholder = 'Ex.: AK-47 ou Redline'; search.i.maxLength = 100;
  const status = h('p','muted'), lista = h('div','preset-list'); status.setAttribute('role','status');
  box.append(search.w,status,lista);
  let generation = 0, timer;
  const recarregar = async mensagem => {
    const atual = ++generation; status.textContent = mensagem || 'Carregando predefinições…'; lista.setAttribute('aria-busy','true');
    try {
      const rows = await api('/api/admin/predefinicoes?q=' + encodeURIComponent(search.i.value.trim()));
      if (atual !== generation || !box.isConnected) return;
      lista.replaceChildren(); status.textContent = rows.length ? rows.length + ' predefinição(ões) encontrada(s).' : search.i.value ? 'Nenhuma predefinição corresponde à pesquisa.' : 'Sua biblioteca está vazia. Cadastre uma predefinição para reutilizar a configuração da skin.';
      rows.forEach(p => {
        const card = h('article','preset-card'), title = h('h4',null,p.nome), error = h('p','err');
        card.append(title,resumoConfiguracao(p.dados,p.foto));
        const actions = h('div','preset-actions');
        const agir = (text, fn, cls = 'alt') => {
          const bt = botao(text,cls,async () => {
            bt.disabled = true; mostrarFeedback(error,'');
            try { await fn(); } catch (e) { mostrarFeedback(error,e.message); } finally { bt.disabled = false; }
          }); actions.append(bt); return bt;
        };
        const full = () => api('/api/admin/predefinicoes/' + p.id);
        agir(gerenciar ? 'Criar sorteio' : 'Selecionar', async () => selecionar(await full()), '');
        const details = h('details','preset-details'), summary = h('summary',null,'Visualizar detalhes'), content = h('div');
        details.append(summary,content);
        details.addEventListener('toggle', async () => {
          if (!details.open || content.childNodes.length) return;
          content.textContent = 'Carregando detalhes…';
          try { const saved = await full(); content.replaceChildren(resumoConfiguracao(saved.dados),h('p','muted','Atualizada em ' + dataHora(saved.atualizado_em))); }
          catch (e) { content.replaceChildren(h('p','err',e.message)); }
        });
        if (gerenciar) {
          agir('Editar', async () => abrirEditorPredefinicao(areaGerenciador,await full()));
          agir('Duplicar', async () => { await api('/api/admin/predefinicoes/' + p.id + '/duplicar','POST',{}); await recarregar(); status.textContent = 'Predefinição duplicada. Você pode editar a cópia.'; });
          agir('Excluir', async () => {
            if (!confirm('Excluir a predefinição “' + p.nome + '”? Os sorteios criados com ela serão preservados.')) return;
            await api('/api/admin/predefinicoes/' + p.id,'DELETE',{versao:p.versao}); await recarregar(); status.textContent = 'Predefinição excluída. Os sorteios foram preservados.';
          });
        }
        card.append(actions,details,error); lista.append(card);
      });
    } catch (e) {
      if (atual !== generation || !box.isConnected) return;
      lista.replaceChildren(botao('Tentar novamente','alt',() => recarregar())); status.textContent = e.message;
    } finally { if (atual === generation) lista.removeAttribute('aria-busy'); }
  };
  search.i.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { if (box.isConnected) recarregar(); },250); });
  recarregar();
}
function abrirEditorPredefinicao(box, p) {
  box.replaceChildren(botao('← Voltar à biblioteca','alt',() => abaPredefinicoes(box)));
  editorConfiguracao(box,{predefinicao:p,gerenciar:true,aoSalvar:() => {
    abaPredefinicoes(box); const msg = h('p','err'); mostrarFeedback(msg,'Predefinição salva com sucesso.',true); box.prepend(msg);
  }});
}
function abaPredefinicoes(box) {
  box.replaceChildren(h('h4',null,'Predefinições de Sorteios'),h('p','muted','Sua biblioteca de configurações reutilizáveis. Escolher um modelo abre um novo sorteio para revisão antes da publicação.'),
    botao('Criar predefinição','',() => abrirEditorPredefinicao(box,null)));
  const library = h('div'); box.append(library);
  bibliotecaPredefinicoes(library, async p => painel('sorteios',{predefinicao:p}),true,box);
}

async function abaSorteios(box, entrada) {
  const loading = h('p', 'muted', 'Carregando configuração do sorteio…'); box.append(loading);
  const edit = entrada?.id ? {...entrada, ...await api('/api/admin/campanhas/' + entrada.id)} : null;
  if (!box.isConnected) return;
  loading.remove();
  const c = edit || {}, err = h('p','err');
  editorConfiguracao(box, {dados:c, campanha:edit, predefinicao:entrada?.predefinicao});
  box.append(err);
  if (edit) box.append(" ", botao("Excluir este sorteio", "alt", () => rodar(err, async () => {
    if (!confirm("Excluir " + c.premio + " e todos os números escolhidos?")) return; await api("/api/admin/campanhas/" + c.id, "DELETE"); await carregar(); painel("sorteios"); avisoRapido("Sorteio excluído."); })));
  if (edit && c.status === "CLOSED" && c.total === 0) {
    box.append(" ", botao("Arquivar este sorteio", "alt", () => rodar(err, async () => {
      if (!confirm("Arquivar " + c.premio + "? Ele sumirá da página pública, mas os pedidos serão preservados.")) return;
      await api("/api/admin/campanhas/" + c.id + "/arquivar", "POST");
      await carregar(); painel("sorteios"); avisoRapido("Sorteio arquivado.");
    })));
  }
  box.append(h("h4", null, "Sorteios não arquivados"));
  S.c.filter(x => x.id !== c.id || !edit).forEach(x => {
    const row = h("div", "arow"), info = h("span", null, x.premio + " (" + x.total + "/" + x.max + ", " + x.status + ")");
    row.append(info, botao("Editar", "alt", () => painel("sorteios", x)));
    if (!x.ganhador && (x.status !== "OPEN" || cheio(x)) && x.total > 0)
      row.append(botao("Abrir roleta", "alt", () => roleta(x)));
    if (x.status === "CLOSED" && x.total === 0)
      row.append(botao("Arquivar", "alt", () => {
        const errRow = h("span", "err"); row.append(errRow);
        rodar(errRow, async () => {
          if (!confirm("Arquivar " + x.premio + "? Os pedidos não serão apagados.")) return;
          await api("/api/admin/campanhas/" + x.id + "/arquivar", "POST");
          await carregar(); painel("sorteios"); avisoRapido("Sorteio arquivado.");
        });
      }));
    box.append(row);
  });
  const archivadas = h("div"); box.append(archivadas);
  api("/api/admin/campanhas/arquivadas").then(lista => {
    if (!archivadas.isConnected) return;
    archivadas.append(h("h4", null, "Arquivados (visíveis apenas no Admin)"));
    if (!lista.length) archivadas.append(h("p", "muted", "Nenhum sorteio arquivado."));
    lista.forEach(x => {
      const row = h("div", "arow"), errRow = h("span", "err");
      row.append(h("span", null, x.premio + " · " + x.pedidos + " pedido(s) preservado(s)"),
        botao("Restaurar", "alt", () => rodar(errRow, async () => {
          if (!confirm("Restaurar " + x.premio + " para a página pública? Ele continuará encerrado.")) return;
          await api("/api/admin/campanhas/" + x.id + "/desarquivar", "POST");
          await carregar(); painel("sorteios"); avisoRapido("Sorteio restaurado.");
        })), errRow);
      archivadas.append(row);
    });
  }).catch(e => archivadas.append(h("p", "err", "Não foi possível carregar os arquivados: " + e.message)));

}

async function abaPedidos(box) {
  const d = await api("/api/admin/pedidos"), err = h("p", "err"), st = h("div", "stat", "Receita confirmada" + (d.receita_desde ? " desde " + dataHora(d.receita_desde) : "")); st.prepend(h("b", 'money', brl(d.receita))); box.append(st, err);
  if (S.eu.role === "SUPER_ADMIN") box.append(botao("Zerar receita confirmada", "alt", () => rodar(err, async () => {
    if (!confirm("Zerar o contador de receita confirmada? Os pedidos continuam salvos; só a soma do painel recomeça de agora.")) return;
    await api("/api/admin/receita/zerar", "POST", {}); painel("pedidos"); avisoRapido("Receita confirmada zerada.");
  })));
  const revisao = d.pedidos.filter(p => p.revisao_pagamento);
  if (revisao.length) {
    box.append(h("h4", null, "Pagamentos que precisam de revisão"),
      h("p", "muted", "As reservas continuam protegidas. Confira estes pedidos no provedor antes de qualquer intervenção; a reconciliação automática continua ativa."));
    revisao.forEach(p => {
      const row = h("div", "arow");
      const value = h('span',null,p.nome+' · '+p.premio+' · ');value.append(h('span','money',brl(p.total)));
      row.append(value,
        h("p", "mono", "Referência: " + p.id + " · Order: " + (p.mp_order_id || "criação ainda não confirmada")));
      box.append(row);
    });
  }
  const estornos = d.pedidos.filter(p => p.estorno_mp);
  if (estornos.length) {
    box.append(h("h4", null, "Estornos e chargebacks detectados no Mercado Pago"),
      h("p", "muted", "Estes pedidos foram pagos e depois estornados no provedor. Os números continuam no sorteio: decida manualmente, conforme os Termos, antes de realizar o sorteio."));
    estornos.forEach(p => { const row = h("div", "arow"), value = h("span", null, p.nome + " · " + p.email + " · " + p.premio + " · Nº " + JSON.parse(p.numeros).join(",") + " · ");
      value.append(h("span", "money", brl(p.total)), " · " + (p.estorno_mp === "charged_back" ? "chargeback" : "estorno") + " · ref. " + (p.mp_order_id || "-")); row.append(value); box.append(row); });
  }
  const rb = d.pedidos.filter(p => p.status === "REFUND_NEEDED");
  if (rb.length) { box.append(h("h4", null, "Reembolsos pendentes (devolva no painel do Mercado Pago e marque aqui)")); rb.forEach(p => { const row = h("div", "arow"), value=h('span',null,p.nome + ' · ' + p.email + ' · ' + p.premio + ' · Nº ' + JSON.parse(p.numeros).join(',') + ' · ');value.append(h('span','money',brl(p.total)), ' · ref. ' + (p.mp_order_id || '-')); row.append(value,
    botao("Marcar reembolsado", "alt", () => rodar(err, async () => { if (!confirm("Confirma que o reembolso já foi realizado no Mercado Pago?")) return; await api("/api/admin/pedidos/" + p.id + "/reembolsado", "POST"); painel("pedidos"); avisoRapido("Pedido marcado como reembolsado."); }))); box.append(row); }); }
  box.append(h("h4", null, "Pedidos"), tabela(["Quando", "Sorteio", "Pessoa", "Números", "Total", "Status"], d.pedidos.map(p => [dataHora(p.criado_em), p.premio, p.nome, JSON.parse(p.numeros).join(","), brl(p.total), (STATUS_PEDIDO[p.status] || p.status) + (p.estorno_mp ? " · estornado no MP" : "")])));
}

async function abaEntregas(box) {
  const gs = await api("/api/admin/ganhadores"), err = h("p", "err"); box.append(err);
  if (!gs.length) box.append(h("p", "muted", "Nenhum sorteio realizado ainda."));
  gs.forEach(g => { const row = h("div", "arow"); row.append(h("span", null, g.premio + " · Nº " + g.n + " · " + g.nome + " · " + (g.email || "sem e-mail") + (g.telefone ? " · " + g.telefone : "") + (g.entregue_em ? " · ENTREGUE em " + dataHora(g.entregue_em) : " · a entregar")));
    if (!g.entregue_em) row.append(botao("Marcar entregue", "alt", () => rodar(err, async () => { if (!confirm("Confirma que o prêmio de " + g.nome + " já foi entregue?")) return; await api("/api/admin/campanhas/" + g.id + "/entregar", "POST"); painel("entregas"); avisoRapido("Prêmio marcado como entregue."); }))); box.append(row); });
}

async function abaUsuarios(box) {
  const us = await api("/api/admin/usuarios"), err = h("p", "err");
  const busca = campo("Filtrar por nome, e-mail, papel ou status", "search"); busca.i.maxLength = 120; busca.i.placeholder = "Ex.: maria@ ou SUSPENDED";
  const contagem = h("p", "muted"); contagem.setAttribute("role", "status");
  const sem = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const linhas = [];
  const filtrar = () => {
    const q = sem(busca.i.value.trim()); let n = 0;
    linhas.forEach(([row, texto]) => { row.hidden = !!q && !texto.includes(q); if (!row.hidden) n++; });
    contagem.textContent = n + plural(n, " usuário exibido", " usuários exibidos") + " (de " + us.length + "; até 200 mais recentes).";
  };
  busca.i.addEventListener("input", filtrar);
  box.append(busca.w, contagem, err);
  us.forEach(u => {
    const row = h("div", "arow"), bt = h("span");
    linhas.push([row, sem([u.nome, u.email, u.role, u.status].join(" "))]);
    row.append(h("span", null, u.nome + " · " + (u.email || "sem e-mail") + " · " + u.role + " · " + u.status + (u.email_verificado ? "" : " · e-mail pendente")));
    if (u.role !== "SUPER_ADMIN" && u.id !== S.eu.id && u.status !== "DELETED") {
      const alvo = u.status === "ACTIVE" ? "SUSPENDED" : "ACTIVE";
      bt.append(botao(alvo === "SUSPENDED" ? "Suspender" : "Reativar", "alt", () => rodar(err, async () => { if (!confirm("Tem certeza de que deseja " + (alvo === "SUSPENDED" ? "suspender" : "reativar") + " a conta de " + u.nome + "?")) return; await api("/api/admin/usuarios/" + u.id + "/status", "PUT", { status: alvo }); painel("usuarios"); avisoRapido(alvo === "SUSPENDED" ? "Conta suspensa." : "Conta reativada."); })));
      if (S.eu.role === "SUPER_ADMIN") bt.append(" ", botao(u.role === "ADMIN" ? "Tornar usuário" : "Tornar admin", "alt", () => rodar(err, async () => { if (!confirm("Tem certeza de que deseja " + (u.role === "ADMIN" ? "remover as permissões de administrador de " : "conceder permissões de administrador a ") + u.nome + "?")) return; await api("/api/admin/usuarios/" + u.id + "/papel", "PUT", { role: u.role === "ADMIN" ? "USER" : "ADMIN" }); painel("usuarios"); avisoRapido("Permissões atualizadas."); })));
    }
    row.append(bt); box.append(row);
  });
  filtrar();
}

const ACOES_LOG = ["LOGIN", "LOGIN_FALHA", "LOGOUT", "MFA_FALHA", "MFA_BLOQUEADO", "MFA_VERIFICADO", "MFA_ATIVADO", "MFA_RECUPERACAO_USADA",
  "USUARIO_PAPEL", "USUARIO_STATUS", "SENHA_ALTERADA", "SENHA_REDEFINIDA", "CONTA_CRIADA", "CONTA_EXCLUIDA", "PEDIDO_CRIADO",
  "PIX_CRIACAO_INCERTA", "PIX_CRIACAO_RECUSADA", "PAGAMENTO_IGNORADO", "PAGAMENTO_TARDIO_REEMBOLSAR", "PEDIDO_REEMBOLSADO", "SORTEIO", "WEBHOOK_REJEITADO"];
async function abaLogs(box) {
  const filtro = document.createElement("select"); filtro.setAttribute("aria-label", "Filtrar por ação");
  [["", "Todas as ações"], ...ACOES_LOG.map(a => [a, a])].forEach(([v, t]) => { const o = document.createElement("option"); o.value = v; o.textContent = t; filtro.append(o); });
  const lista = h("div"), barra = h("div", "row-actions");
  let linhas = [], ultimo = null;
  const mais = botao("Carregar mais", "alt", () => carregarLogs(false).catch(e => avisoRapido(e.message, false)));
  async function carregarLogs(reiniciar) {
    if (reiniciar) { linhas = []; ultimo = null; }
    const q = new URLSearchParams(); if (filtro.value) q.set("acao", filtro.value); if (ultimo) q.set("antes", String(ultimo));
    const ls = await api("/api/admin/logs" + (q.toString() ? "?" + q.toString() : ""));
    linhas = linhas.concat(ls); if (ls.length) ultimo = ls[ls.length - 1].id;
    lista.replaceChildren(tabela(["Quando", "Ação", "Quem", "Detalhe", "IP"], linhas.map(l => [dataHora(l.quando), l.acao, l.email || "-", l.detalhe || "", l.ip || ""])));
    mais.hidden = ls.length < 150;
  }
  filtro.addEventListener("change", () => carregarLogs(true).catch(e => avisoRapido(e.message, false)));
  barra.append(filtro); box.append(barra, lista, mais);
  await carregarLogs(true);
}

function abaVisual(box) {
  const s = S.s, t = campo("Título do topo", "text", s.titulo), sub = campo("Texto abaixo do título", "text", s.sub);
  const ban = campo("Banner (imagem larga, de preferência 1600x600)", "file"); ban.i.accept = "image/*";
  const cor = { gold: campo("Cor de destaque", "color", s.cores.gold), copper: campo("Cor dos botões secundários", "color", s.cores.copper),
    slate: campo("Cor do fundo", "color", s.cores.slate), navy: campo("Cor dos blocos", "color", s.cores.navy) };
  const par = (a, b) => { const r = h("div", "two"); r.append(a.w, b.w); return r; }, err = h("p", "err");
  const salvar = banner => rodar(err, async () => {
    const d = { titulo: t.i.value, sub: sub.i.value, cores: { gold: cor.gold.i.value, copper: cor.copper.i.value, slate: cor.slate.i.value, navy: cor.navy.i.value } };
    if (banner !== undefined) d.banner = banner; await api("/api/admin/visual", "PUT", d); await carregar(); painel("visual"); avisoRapido("Visual do site salvo.");
  });
  box.append(t.w, sub.w, ban.w, par(cor.gold, cor.copper), par(cor.slate, cor.navy), err,
    botao("Salvar aparência", "", () => { const file = ban.i.files[0]; file ? lerFoto(file, salvar) : salvar(undefined); }), " ", botao("Remover banner", "alt", () => { if (confirm("Tem certeza de que deseja remover o banner?")) salvar(""); }));
}

/* ---------- Menu lateral (botão de 3 barras) ---------- */
const mobileMQ = window.matchMedia("(max-width: 820px)");
function menuAberto(aberto, guardar) {
  if (mobileMQ.matches) aberto = false; // no celular a navegação é só a barra inferior (a gaveta lateral não existe)
  const restoreFocus = !aberto && $('menuLateral').contains(document.activeElement);
  document.body.classList.toggle("menu-closed", !aberto);
  $("menuBtn").setAttribute("aria-expanded", String(aberto));
  $('menuBtn').setAttribute('aria-label', aberto ? 'Fechar menu' : 'Abrir menu');
  $('menuLateral').inert = !$('modal').hidden || !aberto;
  if ($('modal').hidden) document.querySelector('.shell').inert = aberto && mobileMQ.matches;
  $("scrim").hidden = !(aberto && mobileMQ.matches);
  if (restoreFocus) $('menuBtn').focus({preventScroll:true});
  if (guardar && !mobileMQ.matches && window.GoatskinsCookies?.allowsPreferences()) { try { localStorage.setItem("menu", aberto ? "1" : "0"); } catch (e) { /* sem storage: tudo bem */ } }
}
$("menuBtn").addEventListener("click", () => menuAberto(document.body.classList.contains("menu-closed"), true));
$("scrim").addEventListener("click", () => menuAberto(false));
document.addEventListener("keydown", e => { if (!e.defaultPrevented && !document.querySelector('dialog[open]') && e.key === "Escape" && mobileMQ.matches && !document.body.classList.contains("menu-closed")) menuAberto(false); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Tab' || !mobileMQ.matches || document.body.classList.contains('menu-closed') || !$('modal').hidden) return;
  const nodes = [$('menuBtn'), ...$('menuLateral').querySelectorAll('button:not([hidden]),a[href]')].filter(el => el.getClientRects().length);
  const index = nodes.indexOf(document.activeElement);
  e.preventDefault();
  nodes[index < 0 ? (e.shiftKey ? nodes.length - 1 : 0) : (index + (e.shiftKey ? -1 : 1) + nodes.length) % nodes.length].focus();
});
mobileMQ.addEventListener("change", () => menuAberto(!mobileMQ.matches));
(() => { let pref = null; try { if (window.GoatskinsCookies?.allowsPreferences()) pref = localStorage.getItem("menu"); } catch (e) { /* ignora */ } menuAberto(mobileMQ.matches ? false : pref !== "0"); })();

/* ---------- Início ---------- */
$('campaignSort').addEventListener('change', renderCampanhas);
$("closeBtn").addEventListener("click", closeModal);
document.querySelectorAll(":is(.nv,.tab)[data-view]").forEach(b => b.addEventListener("click", () => {
  if (mobileMQ.matches) menuAberto(false);
  navegar(b.dataset.view); if (view === "bilhetes" && !S.eu) authModal("entrar"); if (view === "bilhetes") carregarPedidos();
}));
$("loginBtn").addEventListener("click", async () => { if (S.eu) { try { await sairDaConta(); } catch (e) { aviso("Não foi possível sair", e.message); } } else if (confirmacaoPendente) confirmarCadastroModal(); else authModal("entrar"); });
$("contaBtn").addEventListener("click", () => conta().catch(e => aviso("Ops", e.message)));
// Aba "Conta"/"Entrar" da barra inferior: abre "Minha conta" (onde também fica "Sair da conta").
$("tabConta").addEventListener("click", () => {
  if (mobileMQ.matches) menuAberto(false);
  if (S.eu) conta().catch(e => aviso("Ops", e.message));
  else if (confirmacaoPendente) confirmarCadastroModal(); else authModal("entrar");
});
$("adminBtn").addEventListener("click", () => painel("painel"));
$("tabAdmin").addEventListener("click", () => painel("painel"));
carregar().then(async () => {
  const q = new URLSearchParams(location.search);
  if (q.get("msg") === "email-verificado") mensagemAuth("E-mail confirmado!", "Pronto, agora você já pode participar dos sorteios.", 'Continuar', closeModal);
  else if (q.get("msg") === "link-invalido") mensagemAuth("Link inválido", "Este link antigo não é mais válido. Entre com seu e-mail e senha para solicitar um código de confirmação.", 'Entrar', () => authModal('entrar'), false);
  else {
    const tk = q.get("redefinir") || new URLSearchParams(location.hash.slice(1)).get("redefinir");
    if (tk && /^[a-f0-9]{64}$/.test(tk)) authModal("reset:" + tk);
    else if (confirmacaoPendente && !S.eu) confirmarCadastroModal();
    else if (admin()) await exigirMfaAdmin();
  }
  // Remove somente tokens e mensagens temporárias, não a URL compartilhável ?sorteio=ID.
  const limpo = new URL(location.href);
  limpo.searchParams.delete("msg"); limpo.searchParams.delete("redefinir");
  if(limpo.hash.includes("redefinir")) limpo.hash="";
  if(limpo.href!==location.href)history.replaceState(null,"",limpo.pathname+limpo.search+limpo.hash);
}).catch(() => {
  document.querySelectorAll(".sk").forEach(el => el.remove()); // sem dados: não deixa esqueleto piscando para sempre
  if (window.GoatskinsLoading) window.GoatskinsLoading.fail();
  else aviso("Não foi possível carregar", "A conexão demorou ou o serviço está temporariamente indisponível. Atualize a página para tentar novamente.");
});

window.addEventListener("popstate",()=>{
  const id=Number(new URLSearchParams(location.search).get("sorteio"));
  if(Number.isInteger(id)&&id>0){view="detalhe";sorteioAtual=id;}
  else{view="sorteios";sorteioAtual=null;}
  render();
});

/* Verificação Turnstile */
let turnstileScript;
async function desafioSeguranca(action) {
  const config = await api('/api/seguranca');
  if (!config.turnstileSiteKey) throw new Error('Verificação indisponível.');
  const overlay = document.createElement('dialog'), title=h('h3',null,'Verificação de segurança'), box=h('div'), err=h('p','err');
  overlay.className = 'turnstile-dialog';
  title.id = 'turnstileTitle'; overlay.setAttribute('aria-labelledby', title.id); err.setAttribute('role', 'alert');
  overlay.append(title,box,err);document.body.append(overlay);overlay.showModal();
  try {
    if (!window.turnstile) {
      if(!turnstileScript) turnstileScript=new Promise((resolve,reject)=>{
        const script=document.createElement('script');script.src='https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.onload=resolve;script.onerror=()=>reject(new Error('Não foi possível carregar a verificação.'));document.head.append(script);
      }).catch(e=>{turnstileScript=null;throw e;});
      await turnstileScript;
    }
    return await new Promise((resolve,reject)=>{
      let widget;
      const finish=(e,t)=>{if(widget!==undefined)window.turnstile.remove(widget);e?reject(e):resolve(t);};
      overlay.addEventListener('cancel',e=>e.preventDefault());
      const fechar = botao('X','alt',()=>finish(new Error('Verificação cancelada.')));
      fechar.setAttribute('aria-label','Fechar verificação de segurança');
      overlay.append(fechar);
      widget=window.turnstile.render(box,{sitekey:config.turnstileSiteKey,action,theme:'dark',size:box.getBoundingClientRect().width < 300 ? 'compact' : 'normal',callback:t=>finish(null,t),
        'error-callback':()=>{err.textContent='Falha na verificação. Feche e tente novamente.';},'expired-callback':()=>window.turnstile.reset(widget)});
    });
  } finally {overlay.close();overlay.remove();}
}
function mascaraCelular(input) {
  input.required = true; input.autocomplete = 'tel-national'; input.maxLength = 16;
  input.addEventListener('input', () => {
    const n = input.value.replace(/\D/g, '').slice(0,11);
    input.value = n.length > 2 ? '('+n.slice(0,2)+') '+n.slice(2,7)+(n.length>7?'-'+n.slice(7):'') : n;
  });
}
// Anchor offsets follow only the sticky navigation, independently from the campaign banner.
new ResizeObserver(entries => {
  document.documentElement.style.setProperty('--header-height', entries[0].target.getBoundingClientRect().height + 'px');
}).observe(document.querySelector('.site-header'));

async function celularModal() {
  const p=await api('/api/celular'),tel=campo('Celular com DDD','tel',(p.celular||'').replace(/^\+55/,''));
  mascaraCelular(tel.i);tel.i.dispatchEvent(new Event('input'));
  const err=h('p','err');err.setAttribute('role','alert');
  prepararCampo(tel, {placeholder:'(11) 99999-9999'});
  const save=botao('Salvar celular','auth-primary');
  const form=formularioConta(err,save,async()=>{await api('/api/celular','POST',{telefone:tel.i.value});closeModal();await carregar();},'Salvando celular...');
  form.append(tel.w,h('p','field-hint','Inclua o DDD e os nove dígitos do celular.'),err,save);
  const exit=h('div','auth-switch'); exit.append(botao('Sair','link',()=>rodar(err,sairDaConta)));
  abrirAuth('Concluir cadastro','Informe um celular brasileiro com DDD para participar.',[form,exit],'celular');
}
