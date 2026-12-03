/* Testes de API ponta a ponta contra um PostgreSQL REAL e DESCARTÁVEL:  TEST_DATABASE_URL=postgresql://.../goatskins_test npm run test:api
   ATENÇÃO: o teste APAGA todas as tabelas desse banco. Só aceita PostgreSQL local chamado goatskins_test, sem parâmetros de conexão adicionais
   (assim um .env apontando para produção nunca é tocado). Sem TEST_DATABASE_URL os testes aparecem como "skipped". */
const { test: _test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), crypto = require("node:crypto");

const TEST_URL = require('../scripts/banco-teste').bancoTeste(process.env.TEST_DATABASE_URL), PODE = !!TEST_URL;
const test = (nome, fn) => _test(nome, { timeout: 60000, skip: PODE ? false : "defina TEST_DATABASE_URL (banco PostgreSQL descartável)" }, fn);
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "goat-")), PORT = 3300 + Math.floor(Math.random() * 500), BASE = "http://localhost:" + PORT;
const MP_PORT = 4300 + Math.floor(Math.random() * 400), SEGREDO = "segredo-de-teste", TOKEN = "TOKEN-DE-TESTE-NAO-VAZAR";
const env = { ...process.env, DATABASE_URL: TEST_URL, DATABASE_SSL: "0", DATA_DIR: DIR, PORT: String(PORT), TESTE: "1", EMAIL_DRIVER: "console", APP_URL: BASE, NODE_ENV: "test", RENDER: "", EMAIL_CODE_SECRET: "a".repeat(64), MFA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  MP_ACCESS_TOKEN: TOKEN, MP_WEBHOOK_SECRET: SEGREDO, MP_API_BASE: "http://localhost:" + MP_PORT, RESERVA_SEGUNDOS: "3",
  ORIGIN_VERIFY_SECRET:'', TURNSTILE_SITE_KEY:'', TURNSTILE_SECRET_KEY:'', TURNSTILE_HOSTNAMES:'', };
let srv;
/* Consulta direta ao banco de teste, de forma síncrona (processo filho com o módulo "pg"). Aceita "?" como parâmetro. */
function sqlSync(sql, params = []) {
  const script = 'const {Pool,types}=require("pg");types.setTypeParser(20,Number);const q=JSON.parse(process.env.Q),p=new Pool({connectionString:process.env.TEST_DATABASE_URL});' +
    'p.query(q.sql,q.params).then(r=>{process.stdout.write(JSON.stringify(Array.isArray(r)?[]:r.rows));return p.end()}).catch(e=>{console.error(e.message);process.exit(1)})';
  const r = spawnSync(process.execPath, ["-e", script], { cwd: path.join(__dirname, ".."), encoding: "utf8", env: { ...process.env, TEST_DATABASE_URL: TEST_URL, Q: JSON.stringify({ sql, params }) } });
  if (r.status !== 0) throw new Error("sqlSync falhou: " + r.stderr);
  return JSON.parse(r.stdout || "[]");
}
const dbLer = (sql, ...a) => { let i = 0; return sqlSync(sql.replace(/\?/g, () => "$" + (++i)), a); };
/* Mercado Pago FALSO (só para teste): imita POST /v1/orders e GET /v1/orders/:id da Orders API */
const http = require("node:http"), mpOrders = new Map(), mpChaves = new Map(); let mpSeq = 0, mpAuthErrada = 0;
const mpServer = http.createServer((req, res) => {
  let b = ""; req.on("data", c => b += c); req.on("end", () => {
    const rs = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.headers.authorization !== "Bearer " + TOKEN) { mpAuthErrada++; return rs(401, { message: "unauthorized" }); }
    if (req.method === "POST" && req.url === "/v1/orders") {
      const k = req.headers["x-idempotency-key"]; if (!k) return rs(400, { errors: [{ code: "idempotency_key_required" }] });
      if (mpChaves.has(k)) return rs(201, mpOrders.get(mpChaves.get(k)));
      const d0 = JSON.parse(b); if (d0.total_amount === "77.00") return rs(400, { errors: [{ code: "invalid_total_amount" }] }); // recusa definitiva simulada
      const d = d0, id = "ORD" + String(++mpSeq).padStart(12, "0") + "TEST", pg = d.transactions.payments[0];
      const o = { id, type: "online", total_amount: d.total_amount, external_reference: d.external_reference, status: "action_required", status_detail: "waiting_transfer",
        transactions: { payments: [{ id: "PAY" + mpSeq, status: "action_required", status_detail: "waiting_transfer", amount: pg.amount,
          payment_method: { id: "pix", type: "bank_transfer", ticket_url: "https://www.mercadopago.com.br/sandbox/payments/1/ticket?hash=abc", qr_code: "00020126580014br.gov.bcb.pix0136teste", qr_code_base64: "iVBORw0KGgo=" } }] }, _recebido: d };
      mpOrders.set(id, o); mpChaves.set(k, id); return rs(201, o);
    }
    const cancel = req.url.match(/^\/v1\/orders\/(ORD\w+)\/cancel$/);
    if(req.method==="POST" && cancel && mpOrders.has(cancel[1])) {
      const o=mpOrders.get(cancel[1]);
      if(o.status!=="created" && o.status!=="action_required") return rs(409,{message:"order not cancellable"});
      o.status="canceled";o.transactions.payments[0].status="canceled";
      return rs(200,o);
    }
    const m = req.url.match(/^\/v1\/orders\/(ORD\w+)$/); if (req.method === "GET" && m && mpOrders.has(m[1])) return rs(200, mpOrders.get(m[1]));
    rs(404, { message: "not found" });
  });
});
const mpEstado = (id, status, extra = {}) => { const o = mpOrders.get(id), pg = o.transactions.payments[0];
  if (status === "pago") Object.assign(o, { status: "processed", status_detail: "accredited", total_paid_amount: o.total_amount }, extra), Object.assign(pg, { status: "processed", status_detail: "accredited", paid_amount: o.total_amount });
  else Object.assign(o, { status, ...extra }); };

/* "Navegador" de teste: guarda o cookie de sessão de cada pessoa */
function cliente() {
  let sid = "";
  const chamar = async (metodo, url, body, extra = {}) => {
    // Os cenários de e-mail usam um celular válido; validação tem suíte própria.
    if (url === '/api/registro' && body && typeof body === 'object' && !('telefone' in body))
      body = { ...body, telefone: '119' + String(crypto.randomInt(100000000)).padStart(8,'0') };
    const r = await fetch(BASE + url, { method: metodo, redirect: "manual", signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/json", "X-Requested-With": "goatskins", ...(sid ? { Cookie: "sid=" + sid } : {}), ...extra },
      body: body ? JSON.stringify(body) : undefined });
    const c = r.headers.get("set-cookie"); if (c) { const m = c.match(/sid=([^;]*)/); sid = m[1]; }
    const dados = await r.json().catch(() => ({}));
    return { status: r.status, dados, loc: r.headers.get("location") };
  };
  return { get: u => chamar("GET", u), post: (u, b) => chamar("POST", u, b || {}), put: (u, b) => chamar("PUT", u, b || {}), del: u => chamar("DELETE", u), chamar, sidDeFixture: () => sid };
}
const emailsDe = para => fs.readFileSync(path.join(DIR, "emails.log"), "utf8").split("=== ").filter(b => b.startsWith("para: " + para));
const liberarEnvio = email => dbLer("DELETE FROM auth_rate_limits WHERE chave=?", "email:" + crypto.createHash("sha256").update(email).digest("hex"));
const tokenDe = (para, padrao) => { const m = emailsDe(para).pop().match(padrao); return m[1]; };
// Recuperação agora confirma a persistência da intenção; a entrega acontece pelo worker.
async function tokenDeRecuperacao(para) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const mensagem = emailsDe(para).findLast(texto => /redefinir=([a-f0-9]{64})/.test(texto));
    if (mensagem) return mensagem.match(/redefinir=([a-f0-9]{64})/)[1];
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('O worker não gerou a mensagem de recuperação no prazo do teste.');
}
let seq = 0;
async function novoUsuario(verificar = true) {
  const c = cliente(), email = "u" + (++seq) + "@teste.com";
  const r = await c.post("/api/registro", { nome: "Pessoa Teste " + seq, email, senha: "Fixa9Kp2x", maior18: true, consentimento: true });
  assert.equal(r.status, 200);
  if (verificar) {
    const v = await c.post("/api/confirmar-cadastro", { token: r.dados.token, codigo: tokenDe(email, /é: (\d{6})/) }); assert.equal(v.status, 200);
    assert.equal((await c.post("/api/login", {email, senha:"Fixa9Kp2x"})).status, 200);
  }
  return { c, email, token: r.dados.token };
}
/* Fixtures privilegiadas SOMENTE no banco descartável validado acima: esta suíte testa regras financeiras.
   MFA real, enrollment, senha, replay, limites e rotação têm suíte HTTP própria, sem bypass na aplicação. */
function elevarFixture(c,email) {
  const uid=dbLer('SELECT id FROM users WHERE email=?',email)[0].id;
  const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',Buffer.from(env.MFA_ENCRYPTION_KEY,'hex'),iv);
  cipher.setAAD(Buffer.from('GOATSKINS:admin-mfa:v1:'+uid));
  const body=Buffer.concat([cipher.update('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP','utf8'),cipher.final()]);
  const encrypted=['v1',iv.toString('base64'),cipher.getAuthTag().toString('base64'),body.toString('base64')].join('.');
  dbLer("INSERT INTO admin_mfa(user_id,secret,enabled) VALUES(?,?,1) ON CONFLICT(user_id) DO NOTHING",uid,encrypted);
  dbLer('UPDATE sessions s SET mfa_until=?,mfa_role=u.role FROM users u WHERE s.user_id=u.id AND u.id=? AND s.token=?',Date.now()+900000,uid,crypto.createHash('sha256').update(c.sidDeFixture()).digest('hex'));
}
async function adminLogado() { const c = cliente(); assert.equal((await c.post("/api/login", { email: "admin@teste.com", senha: "Admin1234" })).status, 200); elevarFixture(c,'admin@teste.com'); return c; }
async function novoSorteio(adm, over = {}) {
  const r = await adm.post("/api/admin/campanhas", { premio: "Skin Teste", desgaste: "FT", valor: 100, fim: "2026-12-31", max: 5, max_por_usuario: 1, ...over });
  assert.equal(r.status, 200, JSON.stringify(r.dados)); const e = await adm.get("/api/estado"); assert.equal(e.status,200,JSON.stringify(e.dados)); return e.dados.c[e.dados.c.length - 1];
}

PODE && before(() => new Promise(r => mpServer.listen(MP_PORT, r)));
PODE && before(async () => {
  sqlSync("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;"); // banco de teste limpo a cada execução
  const r = spawnSync(process.execPath, ["--no-warnings", "server.js", "criar-admin", "admin@teste.com", "Admin1234", "Chefe"], { env, encoding: "utf8" });
  assert.match(r.stdout, /SUPER_ADMIN pronto/, r.stderr);
  srv = spawn(process.execPath, ["--no-warnings", "server.js"], { env, stdio: ["ignore", "ignore", "pipe"] });
  srv.stderr.on("data", d => { if (process.env.TEST_DEBUG === "1") process.stderr.write(d); });
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + "/api/estado"); return; } catch (e) { await new Promise(r => setTimeout(r, 100)); } }
  throw new Error("servidor não subiu");
});
PODE && after(() => { if (srv) srv.kill(); mpServer.close(); fs.rmSync(DIR, { recursive: true, force: true }); });

test("cadastro exige celular brasileiro, normaliza E.164 e preserva verificação de e-mail", async () => {
  const c=cliente(),base={nome:'Celular Teste',email:'celular-cadastro@teste.com',senha:'Fixa9Kp2x',maior18:true,consentimento:true};
  for(const telefone of [null,'','1133334444','20999999999','+11999999999'])
    assert.equal((await c.post('/api/registro',{...base,telefone})).status,400);
  const r=await c.post('/api/registro',{...base,telefone:'(11) 99999-9999'});assert.equal(r.status,200);
  assert.equal(dbLer('SELECT telefone FROM pending_registrations WHERE email=?',base.email)[0].telefone,'+5511999999999');
  assert.equal(dbLer('SELECT 1 FROM users WHERE email=?',base.email).length,0);
});

test("cadastro valida senha fraca, falta de consentimento e e-mail repetido", async () => {
  const c = cliente(), base = { nome: "Ana Teste", email: "ana@teste.com", senha: "Fixa9Kp2x", maior18: true, consentimento: true };
  assert.equal((await c.post("/api/registro", { ...base, senha: "abc" })).status, 400);
  for (const senha of ["senha123", "12345678a", "goatskins1", "AnaTeste99"]) {
    const r = await c.post("/api/registro", { ...base, senha });
    assert.equal(r.status, 400, senha); assert.match(r.dados.erro, /comum ou fácil de adivinhar/);
  }
  assert.equal((await c.post("/api/registro", { ...base, consentimento: false })).status, 400);
  assert.equal((await c.post("/api/registro", base)).status, 200);
  assert.equal((await cliente().post("/api/registro", base)).status, 429);
});

test("senha não fica em texto puro e o e-mail de verificação é gerado", async () => {
  const { email } = await novoUsuario(false);
  assert.match(emailsDe(email).pop(), /é: \d{6}/);
  assert.equal(dbLer("SELECT id FROM users WHERE email=?", email).length, 0);
  const h = dbLer("SELECT password_hash FROM pending_registrations WHERE email=?", email)[0].password_hash;
  assert.ok(h.includes(":") && !h.includes("Fixa9Kp2x"));
});

test("sem e-mail verificado não é possível escolher números", async () => {
  const adm = await adminLogado(), s = await novoSorteio(adm), { c } = await novoUsuario(false);
  assert.equal((await c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [1] })).status, 401);
});

test("login: erro genérico igual para conta existente e inexistente; falhas de terceiros não trancam o dono", async () => {
  const { email } = await novoUsuario(), c = cliente();
  // Antes: após 5 falhas a conta respondia 429 "Conta bloqueada" (só contas reais) e o dono ficava trancado.
  // Agora a 6ª+ tentativa exige Turnstile (desligado neste servidor de teste; ver tests/auditoria-correcoes.test.js).
  for (const alvo of [email, "naoexiste@x.com"]) for (let i = 0; i < 7; i++) {
    const r = await c.post("/api/login", { email: alvo, senha: "errada123" });
    assert.equal(r.status, 401); assert.equal(r.dados.erro, "E-mail ou senha incorretos.");
  }
  assert.equal((await c.post("/api/login", { email, senha: "Fixa9Kp2x" })).status, 200);
});

test("logs admin: filtro por ação e paginação por cursor", async () => {
  const adm = await adminLogado();
  const todos = (await adm.get("/api/admin/logs")).dados;
  assert.ok(todos.length > 0 && todos.every(l => Number(l.id) > 0));
  const so = (await adm.get("/api/admin/logs?acao=LOGIN")).dados;
  assert.ok(so.length > 0 && so.every(l => l.acao === "LOGIN"));
  const depois = (await adm.get("/api/admin/logs?acao=LOGIN&antes=" + so[0].id)).dados;
  assert.ok(depois.every(l => l.acao === "LOGIN" && Number(l.id) < Number(so[0].id)));
  const ruim = await adm.get("/api/admin/logs?acao=x%27%3BDROP&antes=1e9"); // filtros inválidos são ignorados
  assert.equal(ruim.status, 200); assert.ok(ruim.dados.length > 0);
});

test("permissões: usuário comum não acessa admin, não vira admin e CSRF é barrado", async () => {
  const { c } = await novoUsuario();
  assert.equal((await c.get("/api/admin/dashboard")).status, 403);
  assert.equal((await cliente().get("/api/admin/dashboard")).status, 401);
  await c.put("/api/conta", { nome: "Hacker Teste", role: "SUPER_ADMIN", email_verificado: 1 });
  assert.equal((await c.get("/api/conta")).dados.role, "USER");
  assert.equal((await c.put("/api/admin/usuarios/1/papel", { role: "ADMIN" })).status, 403);
  assert.equal((await cliente().chamar("POST", "/api/login", { email: "a@a.com", senha: "x" }, { "X-Requested-With": "" })).status, 403);
});

test("concorrência: 12 pessoas disputam o mesmo número e só uma consegue", async () => {
  const adm = await adminLogado(), s = await novoSorteio(adm, { max: 10 });
  const pessoas = await Promise.all(Array.from({ length: 12 }, () => novoUsuario()));
  const rs = await Promise.all(pessoas.map(p => p.c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [7] })));
  assert.equal(rs.filter(r => r.status === 200).length, 1);
  assert.equal(rs.filter(r => r.status === 400).length, 11);
  assert.deepEqual((await adm.get("/api/estado")).dados.c.find(x => x.id === s.id).ocupados, [7]);
});

test("limite de números por pessoa e número fora do sorteio", async () => {
  const adm = await adminLogado(), s = await novoSorteio(adm, { max: 10, max_por_usuario: 2 }), { c } = await novoUsuario();
  assert.equal((await c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [1, 2, 3] })).status, 400);
  assert.equal((await c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [11] })).status, 400);
  assert.equal((await c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [1, 2] })).status, 200);
  assert.equal((await c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [3] })).status, 400);
});

test("sorteio verificável: só com vagas cheias, semente oculta antes e conferível depois", async () => {
  const adm = await adminLogado(), s = await novoSorteio(adm, { max: 3 }), pessoas = await Promise.all([1, 2, 3].map(() => novoUsuario()));
  assert.ok(!JSON.stringify((await adm.get("/api/estado")).dados).includes("\"seed\""));          // semente nunca vaza
  await pessoas[0].c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [2] });
  assert.equal((await adm.post("/api/admin/campanhas/" + s.id + "/sortear")).status, 400);           // ainda há vagas
  await pessoas[1].c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [1] });
  await pessoas[2].c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [3] });
  assert.equal((await pessoas[0].c.post("/api/admin/campanhas/" + s.id + "/sortear")).status, 403); // comum não sorteia
  const r = await adm.post("/api/admin/campanhas/" + s.id + "/sortear"); assert.equal(r.status, 200);
  assert.equal((await adm.post("/api/admin/campanhas/" + s.id + "/sortear")).status, 400);           // não repete
  const v = (await cliente().get("/api/campanhas/" + s.id + "/verificacao")).dados;
  assert.equal(crypto.createHash("sha256").update(v.seed).digest("hex"), v.commit_hash);              // semente bate com o compromisso
  const snap = crypto.createHash("sha256").update(v.numeros.join(",")).digest("hex");
  const h = crypto.createHmac("sha256", v.seed).update(snap).digest("hex");
  assert.equal(v.numeros[Number(BigInt("0x" + h) % BigInt(v.numeros.length))], v.vencedor);           // qualquer um refaz a conta
  assert.equal(v.vencedor, r.dados.n);
});

test("recuperação de senha: link funciona uma vez e derruba sessões antigas", async () => {
  const { c, email } = await novoUsuario();
  liberarEnvio(email);
  assert.equal((await cliente().post("/api/esqueci-senha", { email })).status, 200);
  assert.equal((await cliente().post("/api/esqueci-senha", { email: "ninguem@x.com" })).status, 200);
  const token = await tokenDeRecuperacao(email);
  assert.equal((await cliente().post("/api/redefinir-senha", { token, senha: "fraca" })).status, 400);
  assert.equal((await cliente().post("/api/redefinir-senha", { token, senha: "NovaSenha99" })).status, 200);
  assert.equal((await cliente().post("/api/redefinir-senha", { token, senha: "OutraSenha99" })).status, 400);
  assert.equal((await c.get("/api/conta")).status, 401);
  assert.equal((await cliente().post("/api/login", { email, senha: "NovaSenha99" })).status, 200);
});

test("exclusão de conta anonimiza os dados (LGPD)", async () => {
  const { c, email } = await novoUsuario();
  assert.equal((await c.post("/api/conta/excluir", { senha: "errada123" })).status, 401);
  assert.equal((await c.post("/api/conta/excluir", { senha: "Fixa9Kp2x" })).status, 200);
  const removed=dbLer("SELECT celular,celular_verificado,telefone FROM users WHERE email IS NULL AND status='DELETED' ORDER BY id DESC LIMIT 1")[0];
  assert.deepEqual(removed,{celular:null,celular_verificado:0,telefone:null});
  assert.equal((await cliente().post("/api/login", { email, senha: "Fixa9Kp2x" })).status, 401);
});

test("admin: painel, logs de auditoria e proteção de contas de administração", async () => {
  const adm = await adminLogado(), d = (await adm.get("/api/admin/dashboard")).dados;
  assert.ok(d.usuarios > 0 && Array.isArray(d.porSorteio));
  // Pendências operacionais: números sempre presentes (zero quando não há nada a fazer).
  assert.deepEqual(Object.keys(d.operacao).sort(), ["entregas", "estornos", "pix_pendentes", "pix_revisao", "prontos_para_sorteio", "receita", "receita_desde", "reembolsos"]);
  assert.ok(Object.entries(d.operacao).every(([k, v]) => k === "receita_desde" ? v === null || typeof v === "string" : typeof v === "number" && v >= 0));
  await novoSorteio(adm);
  assert.ok((await adm.get("/api/admin/logs")).dados.some(l => l.acao === "SORTEIO_CRIADO"));
  assert.equal((await adm.put("/api/admin/usuarios/1/status", { status: "SUSPENDED" })).status, 403); // não suspende SUPER_ADMIN
});

test("admin: zerar receita confirmada recomeça só o contador do painel, sem apagar pedidos", async () => {
  const adm = await adminLogado(), antes = (await adm.get("/api/admin/pedidos")).dados.pedidos.length;
  assert.equal((await cliente().post("/api/admin/receita/zerar", {})).status, 401);
  const r = await adm.post("/api/admin/receita/zerar", {}); assert.equal(r.status, 200); assert.ok(r.dados.receita_desde);
  const d = (await adm.get("/api/admin/dashboard")).dados.operacao, p = (await adm.get("/api/admin/pedidos")).dados;
  assert.equal(d.receita, 0); assert.equal(d.receita_desde, r.dados.receita_desde);
  assert.equal(p.receita, 0); assert.equal(p.pedidos.length, antes);
  assert.ok((await adm.get("/api/admin/logs")).dados.some(l => l.acao === "RECEITA_ZERADA"));
});

/* ===== Regressões da auditoria ===== */
const net = require("node:net");
const bruto = linha => new Promise(res => { const s = net.connect(PORT, "localhost", () => s.write(linha + " HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")); let d = ""; s.on("data", x => d += x); s.on("close", () => res(d)); s.on("error", () => res(d)); });

test("origem: visitas contadas sem dados pessoais e cadastro guarda a origem do link", async () => {
  const c = cliente();
  assert.equal((await c.post("/api/origem", { origem: "Instagram", meio: "bio", campanha: "lotus-negra" })).status, 200);
  assert.equal((await c.post("/api/origem", { origem: "instagram", meio: "bio", campanha: "lotus-negra" })).status, 200);
  assert.equal((await c.post("/api/origem", { origem: "site-qualquer", meio: "xyz", campanha: "<script>" })).status, 200);
  assert.equal((await c.post("/api/origem", {})).status, 200); // sem origem: nada é contado
  assert.equal((await c.chamar("POST", "/api/origem", { origem: "instagram" }, { "X-Requested-With": "" })).status, 403);
  assert.deepEqual(dbLer("SELECT origem, meio, campanha, n FROM visitas_origem ORDER BY origem"),
    [{ origem: "instagram", meio: "bio", campanha: "lotus-negra", n: 2 }, { origem: "outro", meio: "outro", campanha: "outra", n: 1 }]);
  assert.deepEqual(dbLer("SELECT column_name FROM information_schema.columns WHERE table_name='visitas_origem' ORDER BY column_name").map(r => r.column_name),
    ["campanha", "dia", "meio", "n", "origem"]); // nenhum IP ou identificador

  const email = "origem-insta@teste.com";
  const r = await c.post("/api/registro", { nome: "Origem Teste", email, senha: "Fixa9Kp2x", maior18: true, consentimento: true,
    origem: { origem: "instagram", meio: "stories", campanha: "dezembro" } });
  assert.equal(r.status, 200);
  assert.equal((await c.post("/api/confirmar-cadastro", { token: r.dados.token, codigo: tokenDe(email, /é: (\d{6})/) })).status, 200);
  assert.deepEqual(dbLer("SELECT origem, origem_meio, origem_campanha FROM users WHERE email=?", email)[0],
    { origem: "instagram", origem_meio: "stories", origem_campanha: "dezembro" });
  const semOrigem = await novoUsuario();
  assert.equal(dbLer("SELECT origem FROM users WHERE email=?", semOrigem.email)[0].origem, null);
  assert.equal((await c.post("/api/registro", { nome: "Origem Ruim", email: "origem-ruim@teste.com", senha: "Fixa9Kp2x", maior18: true, consentimento: true, origem: "instagram" })).status, 200);
  assert.equal(dbLer("SELECT origem FROM pending_registrations WHERE email=?", "origem-ruim@teste.com")[0].origem, null);

  const adm = await adminLogado(), d = await adm.get("/api/admin/dashboard");
  assert.equal(d.status, 200);
  const linha = (o, m) => d.dados.origens.find(x => x.origem === o && x.meio === m);
  assert.deepEqual(linha("instagram", "bio"), { origem: "instagram", meio: "bio", visitas_7: 2, visitas_30: 2, cadastros_7: 0, cadastros_30: 0 });
  assert.deepEqual(linha("instagram", "stories"), { origem: "instagram", meio: "stories", visitas_7: 0, visitas_30: 0, cadastros_7: 1, cadastros_30: 1 });
  assert.ok(linha("sem origem", "").cadastros_30 >= 1);
});

test("URL malformada não derruba o servidor (antes: GET // causava crash)", async () => {
  for (const u of ["GET //", "GET ///x", "GET http://", "GET /%E0%A4%A"]) assert.match(await bruto(u), /^HTTP\/1\.1 (400|404)/);
  assert.equal((await cliente().get("/api/estado")).status, 200); // continua vivo
});

test("não é possível excluir sorteio que já tem participantes", async () => {
  const adm = await adminLogado(), s = await novoSorteio(adm), { c } = await novoUsuario();
  assert.equal((await c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [1] })).status, 200);
  assert.equal((await adm.del("/api/admin/campanhas/" + s.id)).status, 400);
  assert.equal((await c.del("/api/admin/campanhas/" + s.id)).status, 403);
});

test("usuário comum não cria, edita nem sorteia; ID inexistente dá 404", async () => {
  const { c } = await novoUsuario(), adm = await adminLogado();
  assert.equal((await c.post("/api/admin/campanhas", { premio: "x", max: 5 })).status, 403);
  assert.equal((await c.put("/api/admin/campanhas/1", { premio: "x", max: 5 })).status, 403);
  assert.equal((await c.get("/api/admin/campanhas/1/participantes")).status, 403);
  assert.equal((await c.get("/api/admin/usuarios")).status, 403);
  assert.equal((await adm.post("/api/admin/campanhas/999999/sortear")).status, 404);
  assert.equal((await c.post("/api/campanhas/999999/numeros", { numeros: [1] })).status, 404);
});

test("entradas maliciosas são rejeitadas (tipos, limites, números inválidos)", async () => {
  const adm = await adminLogado(), s = await novoSorteio(adm, { max: 10 }), { c } = await novoUsuario();
  for (const numeros of [[0], [-1], [1.5], ["a"], [null], [{}], "7", [], Array(101).fill(1)])
    assert.equal((await c.post("/api/campanhas/" + s.id + "/numeros", { numeros })).status, 400, JSON.stringify(numeros).slice(0, 30));
  assert.equal((await adm.post("/api/admin/campanhas", { premio: "x", max: 101 })).status, 400);
  assert.equal((await adm.post("/api/admin/campanhas", { premio: "x", max: 5, valor: -5 })).status, 400);
  assert.equal((await adm.post("/api/admin/campanhas", { premio: "x", max: 5, foto: "data:image/jpeg;base64,<script>" })).status, 400);
});

test("fotos saem por URL em cache e não dentro do /api/estado", async () => {
  const adm = await adminLogado(), px = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";
  assert.equal((await adm.post("/api/admin/campanhas", { premio: "Com foto", max: 5, foto: "data:image/jpeg;base64," + px })).status, 200);
  const e = (await adm.get("/api/estado")).dados, c = e.c.find(x => x.premio === "Com foto");
  assert.match(c.foto, /^\/api\/campanhas\/\d+\/foto\?v=[0-9a-f]{16}$/); assert.ok(!JSON.stringify(e).includes("base64"));
  // Etapa 3: a foto fica em binário na tabela imagens, não na linha do sorteio.
  assert.equal(dbLer("SELECT foto FROM campaigns WHERE id=?", c.id)[0].foto, "");
  assert.equal(dbLer("SELECT tipo, octet_length(dados) n FROM imagens WHERE chave=?", "campanha:" + c.id)[0].tipo, "image/jpeg");
  const r = await fetch(BASE + c.foto); assert.equal(r.headers.get("content-type"), "image/jpeg"); assert.match(r.headers.get("cache-control"), /max-age/);
  // WebP com transparência: aceito e servido como image/webp, com os bytes enviados.
  const webp = Buffer.from("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=", "base64");
  assert.equal((await adm.post("/api/admin/campanhas", { premio: "Com webp", max: 5, foto: "data:image/webp;base64," + webp.toString("base64") })).status, 200);
  const w = (await adm.get("/api/estado")).dados.c.find(x => x.premio === "Com webp");
  const rw = await fetch(BASE + w.foto); assert.equal(rw.headers.get("content-type"), "image/webp"); assert.deepEqual(Buffer.from(await rw.arrayBuffer()), webp);
  // O formulário de edição continua recebendo o data URI; trocar e remover a foto funciona.
  const edit = (await adm.get("/api/admin/campanhas/" + w.id)).dados;
  assert.equal(edit.foto, "data:image/webp;base64," + webp.toString("base64"));
  const base = { premio: "Com webp", max: 5, max_por_usuario: 1 };
  assert.equal((await adm.put("/api/admin/campanhas/" + w.id, { ...base, foto: "data:image/jpeg;base64," + px })).status, 200);
  const w2 = (await adm.get("/api/estado")).dados.c.find(x => x.id === w.id);
  assert.notEqual(w2.foto, w.foto);                                                                   // versão nova = URL nova (cache)
  assert.equal((await fetch(BASE + w2.foto)).headers.get("content-type"), "image/jpeg");
  assert.equal((await adm.put("/api/admin/campanhas/" + w.id, { ...base, foto: "" })).status, 200);
  assert.equal((await adm.get("/api/estado")).dados.c.find(x => x.id === w.id).foto, "");
  assert.equal((await fetch(BASE + "/api/campanhas/" + w.id + "/foto")).status, 404);
});

test("fotos antigas (antes da migração 15) continuam aparecendo e são migradas ao editar", async () => {
  const adm = await adminLogado(), px = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";
  const s = await novoSorteio(adm, { premio: "Foto legada" });
  dbLer("UPDATE campaigns SET foto=? WHERE id=?", "data:image/jpeg;base64," + px, s.id);       // como uma linha que a migração não copiou
  const c = (await adm.get("/api/estado")).dados.c.find(x => x.id === s.id);
  assert.match(c.foto, /\?v=l\d+$/);
  const r = await fetch(BASE + c.foto); assert.equal(r.status, 200); assert.deepEqual(Buffer.from(await r.arrayBuffer()), Buffer.from(px, "base64"));
  assert.equal((await adm.get("/api/admin/campanhas/" + s.id)).dados.foto, "data:image/jpeg;base64," + px);
  // Banner legado dentro do JSON do visual: aparece, e salvar o visual sem mexer no banner copia para a tabela nova.
  const visualAntes = dbLer("SELECT v FROM settings WHERE k='visual'")[0];
  const cores = { gold: "#f08a2b", copper: "#c4621a", slate: "#102440", navy: "#0e1a33" };
  dbLer("DELETE FROM imagens WHERE chave='banner'");
  dbLer("INSERT INTO settings(k,v) VALUES('visual',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", JSON.stringify({ titulo: "T", sub: "", cores, banner: "data:image/jpeg;base64," + px }));
  assert.match((await cliente().get("/api/estado")).dados.s.banner, /^\/api\/banner\?v=l\d+$/);
  assert.equal((await fetch(BASE + "/api/banner")).status, 200);
  assert.equal((await adm.put("/api/admin/visual", { titulo: "T", sub: "", cores })).status, 200);
  assert.equal(dbLer("SELECT COUNT(*) n FROM imagens WHERE chave='banner'")[0].n, 1);
  assert.ok(!dbLer("SELECT v FROM settings WHERE k='visual'")[0].v.includes("base64"));
  assert.match((await cliente().get("/api/estado")).dados.s.banner, /^\/api\/banner\?v=[0-9a-f]{16}$/);
  if (visualAntes) dbLer("UPDATE settings SET v=? WHERE k='visual'", visualAntes.v); else dbLer("DELETE FROM settings WHERE k='visual'");
  dbLer("DELETE FROM imagens WHERE chave='banner'");
});

test("alerta por e-mail para a administração: Pix recusado avisa os admins depois de gravar", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm, { preco_numero: 77 }), { c } = await novoUsuario();
  const antes = emailsDe("admin@teste.com").filter(m => m.includes("[GOATSKINS]")).length;
  assert.equal((await pedir(c, s, [1])).status, 502);                                                // MP falso recusa 77,00
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && emailsDe("admin@teste.com").filter(m => m.includes("[GOATSKINS]")).length === antes) await new Promise(r => setTimeout(r, 50));
  const alerta = emailsDe("admin@teste.com").filter(m => m.includes("[GOATSKINS]")).pop();
  assert.match(alerta, /recusou gerar um Pix/); assert.match(alerta, /PIX_CRIACAO_RECUSADA/);
  assert.doesNotMatch(alerta, /TOKEN-DE-TESTE|Fixa9Kp2x/);
});

test("cabeçalhos de segurança presentes", async () => {
  const r = await fetch(BASE + "/"), csp = r.headers.get("content-security-policy");
  assert.match(csp, /frame-ancestors 'none'/); assert.match(csp, /object-src 'none'/);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff"); assert.ok(r.headers.get("permissions-policy"));
});

test("path traversal e arquivos sensíveis não são servidos", async () => {
  for (const u of ["/../.env", "/..%2f.env", "/%2e%2e/server.js", "/..%2fsrc%2fdb.js", "/data/goatskins.db", "/.env", "/package.json"]) {
    const r = await fetch(BASE + u); assert.ok([400, 403, 404].includes(r.status), u + " -> " + r.status);
  }
});

test("produção recusa subir com configuração insegura", () => {
  const r = spawnSync(process.execPath, ["--no-warnings", "-e", "require('./src/config')"], { env: { ...process.env, NODE_ENV: "production", APP_URL: "http://x.com", EMAIL_DRIVER: "console", TESTE: "" }, encoding: "utf8" });
  assert.equal(r.status, 1); assert.match(r.stderr, /https/); assert.match(r.stderr, /EMAIL_DRIVER/);
});


/* ===== Pagamentos (Mercado Pago / Pix) ===== */
const assinar = (dataId, reqId = "req-" + Math.random(), segredo = SEGREDO) => {
  const ts = String(Date.now()), m = "id:" + dataId.toLowerCase() + ";request-id:" + reqId + ";ts:" + ts + ";";
  return { "x-signature": "ts=" + ts + ",v1=" + crypto.createHmac("sha256", segredo).update(m).digest("hex"), "x-request-id": reqId, "Content-Type": "application/json" };
};
const webhook = (dataId, headers, qs) => fetch(BASE + "/api/webhooks/mercadopago?" + (qs || "data.id=" + dataId + "&type=order"), { method: "POST", headers: headers || assinar(dataId), body: JSON.stringify({ action: "order.processed", data: { id: dataId } }) });
const pagoSorteio = (adm, over = {}) => novoSorteio(adm, { max: 10, max_por_usuario: 3, preco_numero: 10, ...over });
const pedir = async (c, s, numeros, extra = {}) => c.post("/api/campanhas/" + s.id + "/pedidos", { numeros, ...extra });
const mpIdDe = pedido => { for (const [id, o] of mpOrders) if (o._recebido && o.external_reference) { const p = pedido; if (o.external_reference.length === 32 && p) return id; } };
const ultimoMp = () => [...mpOrders.keys()].pop();
const estadoDe = async (c, s) => (await c.get("/api/estado")).dados.c.find(x => x.id === s.id);

test("pagamento: recusa definitiva (HTTP 400) do Mercado Pago encerra o pedido e libera a reserva", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm, { preco_numero: 77 }), { c, email } = await novoUsuario();
  const r = await pedir(c, s, [4]);
  assert.equal(r.status, 502); assert.match(r.dados.erro, /recusou gerar este Pix/);
  const uid = idDe(email), p = dbLer("SELECT status, mp_creation_uncertain FROM pedidos WHERE user_id=? AND campaign_id=?", uid, s.id)[0];
  assert.equal(p.status, "FAILED"); assert.equal(Number(p.mp_creation_uncertain), 0);
  assert.equal(Number(dbLer("SELECT COUNT(*) n FROM reservas WHERE campaign_id=?", s.id)[0].n), 0);   // antes: reserva presa para sempre, sorteio bloqueado
  assert.deepEqual((await estadoDe(c, s)).reservados, []);
});

test("pagamento: preço vem do banco; campos forjados (total, status, preço) são ignorados", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), { c } = await novoUsuario();
  assert.equal(s.preco, 10);
  const r = await pedir(c, s, [1, 2], { total: 0.01, preco: 0.01, total_centavos: 1, status: "PAID", paid: true, valor: 1, user_id: 1 });
  assert.equal(r.status, 200); assert.equal(r.dados.total, 20); assert.equal(r.dados.status, "PENDING");
  assert.equal(mpOrders.get(ultimoMp())._recebido.total_amount, "20.00");            // o Mercado Pago recebeu o valor do BANCO
  assert.ok(r.dados.pix.qr_code && r.dados.pix.qr_code_base64);
  assert.ok(!JSON.stringify(r.dados).includes("ORD0") && !JSON.stringify(r.dados).includes(TOKEN)); // ids internos e token não vazam
  const e = await estadoDe(c, s); assert.deepEqual(e.reservados, [1, 2]); assert.deepEqual(e.meus, []); assert.equal(e.total, 0); // reservado ≠ vendido
  assert.ok(!JSON.stringify((await c.get("/api/estado")).dados).includes(TOKEN));
  assert.equal((await c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [5] })).status, 402);  // rota gratuita não vende sorteio pago
  assert.equal(mpAuthErrada, 0);
});

test("pagamento: sorteio gratuito não usa Pix e número inválido é recusado", async () => {
  const adm = await adminLogado(), gratis = await novoSorteio(adm, { max: 5 }), s = await pagoSorteio(adm), { c } = await novoUsuario();
  assert.equal((await pedir(c, gratis, [1])).status, 400);
  for (const n of [[0], [11], ["x"], [], [1.5]]) assert.equal((await pedir(c, s, n)).status, 400);
  assert.equal((await adm.post("/api/admin/campanhas", { premio: "x", max: 5, preco_numero: 0.5 })).status, 400);   // abaixo de R$ 1,00
  assert.equal((await adm.post("/api/admin/campanhas", { premio: "x", max: 5, preco_numero: -3 })).status, 400);
  assert.equal((await cliente().post("/api/campanhas/" + s.id + "/pedidos", { numeros: [1] })).status, 401);
});

test("webhook: sem assinatura, assinatura errada ou id adulterado são rejeitados", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), { c } = await novoUsuario();
  await pedir(c, s, [3]); const id = ultimoMp();
  assert.equal((await webhook(id, {})).status, 401);
  assert.equal((await webhook(id, assinar(id, "r1", "segredo-errado"))).status, 401);
  assert.equal((await webhook(id, assinar("ORD999999999999OUTRO"))).status, 401);          // assinou outro id
  assert.equal((await webhook(id, { ...assinar(id), "x-signature": "ts=1,v1=abc" })).status, 401);
  // ID no corpo, com assinatura válida: aceito.
assert.equal((await webhook(id, assinar(id), "type=order")).status, 200);

// ID ausente tanto na URL quanto no corpo: rejeitado.
const semId = await fetch(BASE + "/api/webhooks/mercadopago?type=order", {
  method: "POST",
  headers: {
    ...assinar(id),
    "Content-Type": "application/json"
  },
  body: JSON.stringify({ type: "order", data: {} })
});
assert.equal(semId.status, 401);

// ID adulterado no corpo: rejeitado.
assert.equal(
  (await webhook("ORD999999999999OUTRO", assinar(id), "type=order")).status,
  401
);               // sem data.id
  mpEstado(id, "pago");
  assert.equal((await webhook(id, {})).status, 401);                                       // mesmo com o pagamento real, sem assinatura não conta
  assert.deepEqual((await estadoDe(c, s)).meus, []);
});

test("webhook válido mas pagamento ainda pendente NÃO marca como pago", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), { c } = await novoUsuario();
  const p = (await pedir(c, s, [4])).dados, id = ultimoMp();
  assert.equal((await webhook(id)).status, 200);
  assert.equal((await c.get("/api/pedidos/" + p.id)).dados.status, "PENDING"); assert.deepEqual((await estadoDe(c, s)).meus, []);
});

test("pagamento confirmado: números viram vendidos; webhook repetido é idempotente", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), { c } = await novoUsuario();
  const p = (await pedir(c, s, [6, 7])).dados, id = ultimoMp(); mpEstado(id, "pago");
  // Conta só as notificações do dono deste pedido: a varredura em segundo plano pode confirmar,
  // legitimamente, pedidos de outros testes (reserva de 3 s) e mudar uma contagem global.
  const notifSql = "SELECT COUNT(*) n FROM notifications n JOIN pedidos p ON p.user_id=n.user_id WHERE p.public_id=? AND n.titulo='Pagamento confirmado!'";
  const antes = dbLer(notifSql, p.id)[0].n;
  const rs = await Promise.all(Array.from({ length: 6 }, () => webhook(id)));   // 6 entregas ao mesmo tempo (o MP reenvia)
  assert.ok(rs.every(r => r.status === 200));
  assert.equal((await c.get("/api/pedidos/" + p.id)).dados.status, "PAID");
  const e = await estadoDe(c, s); assert.deepEqual(e.meus, [6, 7]); assert.deepEqual(e.reservados, []); assert.equal(e.total, 2);
  assert.equal(dbLer("SELECT COUNT(*) n FROM tickets WHERE campaign_id=?", s.id)[0].n, 2);
  assert.equal(dbLer(notifSql, p.id)[0].n, antes + 1);
  assert.equal((await webhook(id)).status, 200); assert.equal((await c.get("/api/pedidos/" + p.id)).dados.status, "PAID");
  assert.ok((await pedir(c, s, [6])).status >= 400);                          // já vendido
});

test("pagamento com valor diferente do pedido NÃO é aceito", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), { c } = await novoUsuario();
  const p = (await pedir(c, s, [8])).dados, id = ultimoMp(); mpEstado(id, "pago", { total_paid_amount: "1.00" });
  assert.equal((await webhook(id)).status, 200); assert.equal((await c.get("/api/pedidos/" + p.id)).dados.status, "PENDING");
  mpOrders.get(id).total_paid_amount = "10.00"; mpOrders.get(id).total_amount = "1.00";   // total adulterado
  await webhook(id); assert.equal((await c.get("/api/pedidos/" + p.id)).dados.status, "PENDING");
  mpOrders.get(id).total_amount = "10.00"; mpOrders.get(id).external_reference = "ffffffffffffffffffffffffffffffff"; // referência de outro pedido
  await webhook(id); assert.equal((await c.get("/api/pedidos/" + p.id)).dados.status, "PENDING");
});

test("pagamento cancelado/recusado libera os números e não vira pago", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), a = await novoUsuario(), b = await novoUsuario();
  const p = (await pedir(a.c, s, [9])).dados, id = ultimoMp(); assert.ok((await pedir(b.c, s, [9])).status >= 400);
  mpEstado(id, "canceled"); await webhook(id);
  assert.equal((await a.c.get("/api/pedidos/" + p.id)).dados.status, "CANCELED");
  assert.equal((await pedir(b.c, s, [9])).status, 200);                               // liberado para outra pessoa
  const q = (await pedir(a.c, s, [1])).dados, id2 = ultimoMp(); mpEstado(id2, "failed"); await webhook(id2);
  assert.equal((await a.c.get("/api/pedidos/" + q.id)).dados.status, "FAILED");
});

test("Pix persistente: mesmo pedido, mesmo QR, sem criar nova Order; privado por usuário", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), a = await novoUsuario(), b = await novoUsuario();
  const primeiro = (await pedir(a.c, s, [3])).dados;
  assert.equal(primeiro.status, "PENDING");
  assert.ok(primeiro.pix && primeiro.pix.qr_code);
  const recuperado = (await a.c.get("/api/pedidos/pendente")).dados;
  assert.equal(recuperado.id, primeiro.id);
  assert.equal(recuperado.pix.qr_code, primeiro.pix.qr_code);
  const repetido = (await pedir(a.c, s, [3])).dados;
  assert.equal(repetido.id, primeiro.id);
  assert.equal((await b.c.get("/api/pedidos/" + primeiro.id)).status, 404);
  assert.equal((await b.c.get("/api/pedidos/pendente")).dados, null);
});

test("reserva expirada: libera o número; pagamento tardio só vale se o número continua livre", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), a = await novoUsuario(), b = await novoUsuario(), cc = await novoUsuario();
  const pa = (await pedir(a.c, s, [1])).dados, ida = ultimoMp(), pc = (await pedir(cc.c, s, [2])).dados, idc = ultimoMp();
  await new Promise(r => setTimeout(r, 3300));                                         // reserva (3s) vence
  // A liberação só acontece DEPOIS do MP confirmar cancelamento; a varredura é assíncrona.
  for (let k=0;k<30;k++) {
    if((await estadoDe(b.c,s)).reservados.length===0) break;
    await new Promise(r=>setTimeout(r,150));
  }
  assert.deepEqual((await estadoDe(b.c, s)).reservados, []);
  assert.equal((await a.c.get("/api/pedidos/" + pa.id)).dados.status, "EXPIRED");
  const pb = (await pedir(b.c, s, [1])).dados;                                         // outra pessoa reserva o número 1
  mpEstado(ida, "pago"); assert.equal((await webhook(ida)).status, 200);               // A paga atrasado
  assert.equal((await a.c.get("/api/pedidos/" + pa.id)).dados.status, "REFUND_NEEDED"); // não vende o número 1 duas vezes
  assert.deepEqual((await estadoDe(a.c, s)).meus, []);
  assert.deepEqual((await estadoDe(b.c, s)).reservados, [1]);
  mpEstado(idc, "pago"); await webhook(idc);                                           // C paga atrasado, mas o 2 continua livre
  assert.equal((await cc.c.get("/api/pedidos/" + pc.id)).dados.status, "PAID"); assert.deepEqual((await estadoDe(cc.c, s)).meus, [2]);
  assert.equal(dbLer("SELECT COUNT(*) n FROM tickets WHERE campaign_id=? AND n=1", s.id)[0].n, 0);
  const ped = (await adm.get("/api/admin/pedidos")); assert.equal(ped.status, 200);
  assert.ok(ped.dados.pedidos.some(x => x.id === pa.id && x.status === "REFUND_NEEDED"));
  assert.equal((await adm.post("/api/admin/pedidos/" + pa.id + "/reembolsado")).status, 200);
  assert.equal((await adm.post("/api/admin/pedidos/" + pa.id + "/reembolsado")).status, 400);
  assert.ok(pb);
});

test("concorrência: 10 pessoas pedem o mesmo número e só um pedido é criado", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), pessoas = await Promise.all(Array.from({ length: 10 }, () => novoUsuario()));
  const rs = await Promise.all(pessoas.map(p => pedir(p.c, s, [5])));
  assert.equal(rs.filter(r => r.status === 200).length, 1); assert.equal(rs.filter(r => r.status === 400).length, 9);
  assert.equal(dbLer("SELECT COUNT(*) n FROM reservas WHERE campaign_id=? AND n=5", s.id)[0].n, 1);
  assert.equal(dbLer("SELECT COUNT(*) n FROM pedidos WHERE campaign_id=? AND status='FAILED'", s.id)[0].n, 0); // perdedores nem criam pedido
});

test("pedidos: usuário só enxerga os próprios (IDOR) e o limite de pedidos abertos vale", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm, { max_por_usuario: 10, max: 20 }), a = await novoUsuario(), b = await novoUsuario();
  const p = (await pedir(a.c, s, [1])).dados;
  assert.equal((await b.c.get("/api/pedidos/" + p.id)).status, 404); assert.equal((await b.c.post("/api/pedidos/" + p.id + "/atualizar")).status, 404);
  assert.equal((await b.c.get("/api/pedidos")).dados.length, 0); assert.equal((await cliente().get("/api/pedidos/" + p.id)).status, 401);
  assert.equal((await a.c.get("/api/pedidos/" + "0".repeat(32))).status, 404);
  assert.equal((await pedir(a.c, s, [2])).status, 200); assert.equal((await pedir(a.c, s, [3])).status, 200);
  assert.equal((await pedir(a.c, s, [4])).status, 429);                                // 3 abertos no máximo
  assert.equal((await a.c.post("/api/pedidos/" + p.id + "/atualizar")).status, 200);   // "já paguei": consulta o MP, não confia no navegador
  assert.equal((await b.c.get("/api/admin/pedidos")).status, 403); assert.equal((await b.c.post("/api/admin/pedidos/" + p.id + "/reembolsado")).status, 403);
});

test("'já paguei' só confirma se o Mercado Pago confirmar", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), { c } = await novoUsuario();
  const p = (await pedir(c, s, [2])).dados, id = ultimoMp();
  assert.equal((await c.post("/api/pedidos/" + p.id + "/atualizar", { paid: true, status: "PAID" })).dados.status, "PENDING");
  mpEstado(id, "pago"); assert.equal((await c.post("/api/pedidos/" + p.id + "/atualizar")).dados.status, "PAID");
});

test("sorteio com Pix pendente não pode ser realizado; preço não muda após vendas; entrega do prêmio", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm, { max: 2, max_por_usuario: 1 }), a = await novoUsuario(), b = await novoUsuario();
  await pedir(a.c, s, [1]); const ida = ultimoMp(); mpEstado(ida, "pago"); await webhook(ida);
  await pedir(b.c, s, [2]);                                                            // pendente
  const edit = { premio: "Skin Teste", max: 2, max_por_usuario: 1, preco_numero: 99 };
  assert.equal((await adm.put("/api/admin/campanhas/" + s.id, edit)).status, 400);     // preço travado
  assert.equal((await adm.put("/api/admin/campanhas/" + s.id, { ...edit, preco_numero: 10 })).status, 200);
  assert.equal((await adm.del("/api/admin/campanhas/" + s.id)).status, 400);
  await adm.post("/api/admin/campanhas/" + s.id + "/encerrar");
  const r = await adm.post("/api/admin/campanhas/" + s.id + "/sortear"); assert.equal(r.status, 400); assert.match(r.dados.erro, /pendentes/);
  const idb = ultimoMp(); mpEstado(idb, "pago"); await webhook(idb);
  assert.equal((await adm.post("/api/admin/campanhas/" + s.id + "/sortear")).status, 200);
  assert.equal((await a.c.get("/api/admin/ganhadores")).status, 403);
  const g = (await adm.get("/api/admin/ganhadores")).dados.find(x => x.id === s.id); assert.ok(g.email && !g.entregue_em);
  assert.equal((await a.c.post("/api/admin/campanhas/" + s.id + "/entregar")).status, 403);
  assert.equal((await adm.post("/api/admin/campanhas/" + s.id + "/entregar")).status, 200);
  assert.equal((await adm.post("/api/admin/campanhas/" + s.id + "/entregar")).status, 400);
});

test("falha ambígua do Mercado Pago preserva reserva e não vaza detalhes", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), { c } = await novoUsuario();
  mpServer.close(); await new Promise(r => setTimeout(r, 50));
  const r = await pedir(c, s, [1]); await new Promise(r => mpServer.listen(MP_PORT, r));
  assert.equal(r.status, 502); assert.ok(!JSON.stringify(r.dados).includes("localhost") && !JSON.stringify(r.dados).includes(TOKEN));
  assert.deepEqual((await estadoDe(c, s)).reservados, [1]);
  assert.equal((await pedir(c, s, [1])).status, 409);
  assert.equal(dbLer("SELECT mp_creation_uncertain FROM pedidos WHERE campaign_id=?",s.id)[0].mp_creation_uncertain,1);
});


/* ===== Auditoria pré-lançamento: usuário malicioso ===== */
const idDe = email => dbLer("SELECT id FROM users WHERE email=?", email)[0].id;

test("login: 30 tentativas SIMULTÂNEAS contam no orçamento atômico do e-mail e não trancam o dono", async () => {
  const { email } = await novoUsuario();
  const rs = await Promise.all(Array.from({ length: 30 }, () => cliente().post("/api/login", { email, senha: "errada123" })));
  assert.ok(rs.every(r => r.status === 401 && r.dados.erro === "E-mail ou senha incorretos."));
  // O contador por e-mail não passa de 5: as demais tentativas caíram no caminho que exige Turnstile.
  assert.equal(Number(dbLer("SELECT n FROM auth_rate_limits WHERE chave=?", "login-email:" + crypto.createHash("sha256").update(email).digest("hex"))[0].n), 5);
  assert.equal((await cliente().post("/api/login", { email, senha: "Fixa9Kp2x" })).status, 200);
});

test("cookie de sessão: HttpOnly, SameSite=Lax; o token não fica em texto puro no banco", async () => {
  const { email } = await novoUsuario();
  const r = await fetch(BASE + "/api/login", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "goatskins" }, body: JSON.stringify({ email, senha: "Fixa9Kp2x" }) });
  const ck = r.headers.get("set-cookie"); assert.match(ck, /HttpOnly/); assert.match(ck, /SameSite=Lax/); assert.match(ck, /Path=\//);
  assert.equal(dbLer("SELECT COUNT(*) n FROM sessions WHERE token=?", ck.match(/sid=([^;]+)/)[1])[0].n, 0);   // só o hash do token é guardado
});

test("privacidade: respostas públicas e de conta não expõem e-mails, hashes nem a semente antes do sorteio", async () => {
  const adm = await adminLogado(), s = await novoSorteio(adm, { max: 2 }), a = await novoUsuario(), b = await novoUsuario();
  await a.c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [1] });
  const antes = JSON.stringify((await cliente().get("/api/estado")).dados) + JSON.stringify((await cliente().get("/api/campanhas/" + s.id + "/verificacao")).dados);
  for (const x of ["@teste.com", '"hash"', '"seed"', "scrypt", "senha"]) assert.ok(!antes.includes(x), x);
  await b.c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [2] }); assert.equal((await adm.post("/api/admin/campanhas/" + s.id + "/sortear")).status, 200);
  const depois = JSON.stringify((await cliente().get("/api/estado")).dados) + JSON.stringify((await cliente().get("/api/campanhas/" + s.id + "/verificacao")).dados);
  assert.ok(!depois.includes("@teste.com") && !depois.includes('"hash"'));
  const eu = (await a.c.get("/api/conta")).dados; assert.ok(!("hash" in eu) && !("falhas" in eu)); assert.equal(eu.role, "USER");
  assert.ok(!JSON.stringify((await adm.get("/api/admin/usuarios")).dados).includes('"hash"'));
  const notas = JSON.stringify((await a.c.get("/api/notificacoes")).dados); assert.ok(!notas.includes("@teste.com"));
});

test("erros nunca mostram stack, SQL ou caminhos de arquivo", async () => {
  const adm = await adminLogado(), { c } = await novoUsuario();
  const respostas = [await c.get("/api/pedidos/zzzz"), await c.post("/api/campanhas/abc/pedidos", {}), await adm.put("/api/admin/campanhas/1", { premio: 5 }),
    await cliente().post("/api/registro", { nome: "x", email: "y" }), await c.post("/api/campanhas/1/numeros", { numeros: "'; DROP TABLE users;--" })];
  for (const r of respostas) assert.ok(!/node_modules|\.js:\d+|SELECT |INSERT |syntax error|ECONN|pg_/i.test(JSON.stringify(r.dados)), JSON.stringify(r.dados));
  assert.equal((await adm.get("/api/admin/dashboard")).status, 200);   // continua tudo de pé
});

test("injeção de SQL em campos de texto e IDs não altera dados nem derruba nada", async () => {
  const adm = await adminLogado(), antes = dbLer("SELECT COUNT(*) n FROM users")[0].n;
  const r = await cliente().post("/api/registro", { nome: "Robert'); DROP TABLE users;--", email: "sqli@teste.com", senha: "Fixa9Kp2x", maior18: true, consentimento: true });
  assert.ok([200, 400].includes(r.status)); assert.ok(dbLer("SELECT COUNT(*) n FROM users")[0].n >= antes);
  assert.equal((await cliente().post("/api/login", { email: "' OR '1'='1", senha: "' OR '1'='1" })).status, 401);
  assert.equal((await adm.get("/api/admin/campanhas/1%20OR%201=1/participantes")).status, 404);
});

test("pedido: números repetidos ou como texto não burlam preço nem limite", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm, { max_por_usuario: 3 }), { c } = await novoUsuario();
  const r = await pedir(c, s, [3, 3, "3", 3.0]); assert.equal(r.status, 200); assert.deepEqual(r.dados.numeros, [3]); assert.equal(r.dados.total, 10);
  assert.equal((await pedir(c, s, ["1e1"])).status, 400); assert.equal((await pedir(c, s, [true])).status, 400); assert.equal((await pedir(c, s, [[4]])).status, 400);
  assert.equal((await pedir(c, s, [4, 5, 6])).status, 400);                                   // 1 (reservado) + 3 > limite de 3
});

test("concorrência: o mesmo usuário disparando 8 pedidos ao mesmo tempo só consegue 3 abertos", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm, { max: 20, max_por_usuario: 10 }), { c } = await novoUsuario();
  const rs = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(n => pedir(c, s, [n])));
  assert.equal(rs.filter(r => r.status === 200).length, 3); assert.equal(rs.filter(r => r.status === 429).length, 5);
  assert.equal(dbLer("SELECT COUNT(*) n FROM reservas WHERE campaign_id=?", s.id)[0].n, 3);
});

test("concorrência: pedidos com números sobrepostos nunca reservam o mesmo número duas vezes", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm, { max: 10, max_por_usuario: 3 }), pessoas = await Promise.all(Array.from({ length: 8 }, () => novoUsuario()));
  const alvos = [[1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 7], [7, 8], [8, 1]];
  const rs = await Promise.all(pessoas.map((p, i) => pedir(p.c, s, alvos[i])));
  const reservados = dbLer("SELECT n FROM reservas WHERE campaign_id=?", s.id).map(x => x.n);
  assert.equal(new Set(reservados).size, reservados.length);                                  // nenhum número repetido
  assert.equal(reservados.length, rs.filter(r => r.status === 200).length * 2);               // cada pedido aceito reservou os 2 números inteiros (tudo ou nada)
  assert.equal(dbLer("SELECT COUNT(*) n FROM pedidos WHERE campaign_id=? AND status='PENDING'", s.id)[0].n, rs.filter(r => r.status === 200).length);
});

test("excluir conta é barrado enquanto houver pedido Pix pendente", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), { c } = await novoUsuario();
  assert.equal((await pedir(c, s, [1])).status, 200);
  assert.equal((await c.post("/api/conta/excluir", { senha: "Fixa9Kp2x" })).status, 409); assert.equal((await c.get("/api/conta")).status, 200);
});

test("admin não consegue reduzir as vagas abaixo de números vendidos OU reservados", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm, { max: 10 }), { c } = await novoUsuario();
  await pedir(c, s, [8]);
  const edit = { premio: "Skin Teste", max: 5, max_por_usuario: 1, preco_numero: 10 };
  assert.equal((await adm.put("/api/admin/campanhas/" + s.id, edit)).status, 400);
  assert.equal((await adm.put("/api/admin/campanhas/" + s.id, { ...edit, max: 8 })).status, 200);
});

test("usuário suspenso perde a sessão na hora e não consegue entrar", async () => {
  const adm = await adminLogado(), { c, email } = await novoUsuario();
  assert.equal((await adm.put("/api/admin/usuarios/" + idDe(email) + "/status", { status: "SUSPENDED" })).status, 200);
  assert.equal((await c.get("/api/conta")).status, 401); assert.equal((await cliente().post("/api/login", { email, senha: "Fixa9Kp2x" })).status, 401);
});

test("conta suspensa: participante suspenso trava o sorteio até ser reativado; ganhador nunca é suspenso", async () => {
  const adm = await adminLogado(), s = await novoSorteio(adm, { max: 2 }), a = await novoUsuario(), b = await novoUsuario();
  assert.equal((await a.c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [1] })).status, 200);
  assert.equal((await b.c.post("/api/campanhas/" + s.id + "/numeros", { numeros: [2] })).status, 200);
  assert.equal((await adm.put("/api/admin/usuarios/" + idDe(b.email) + "/status", { status: "SUSPENDED" })).status, 200);
  const r = await adm.post("/api/admin/campanhas/" + s.id + "/sortear");
  assert.equal(r.status, 409); assert.match(r.dados.erro, /conta suspensa/);
  assert.equal(dbLer("SELECT COUNT(*) n FROM winners WHERE campaign_id=?", s.id)[0].n, 0);        // nada foi sorteado nem revelado
  assert.equal(dbLer("SELECT COUNT(*) n FROM tickets WHERE campaign_id=?", s.id)[0].n, 2);         // e a lista comprometida não mudou
  assert.equal((await adm.put("/api/admin/usuarios/" + idDe(b.email) + "/status", { status: "ACTIVE" })).status, 200);
  assert.equal((await adm.post("/api/admin/campanhas/" + s.id + "/sortear")).status, 200);
});

test("conta suspensa: Pix pago depois da suspensão não confirma números e vai para reembolso", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), { c, email } = await novoUsuario();
  const p = (await pedir(c, s, [4])).dados, id = ultimoMp();
  assert.equal((await adm.put("/api/admin/usuarios/" + idDe(email) + "/status", { status: "SUSPENDED" })).status, 200);
  mpEstado(id, "pago");
  assert.equal((await webhook(id)).status, 200);
  assert.equal(dbLer("SELECT status FROM pedidos WHERE public_id=?", p.id)[0].status, "REFUND_NEEDED");
  assert.equal(dbLer("SELECT COUNT(*) n FROM tickets WHERE campaign_id=?", s.id)[0].n, 0);
  assert.deepEqual((await estadoDe(cliente(), s)).reservados, []);                                  // o número voltou a ficar livre
  assert.equal(dbLer("SELECT COUNT(*) n FROM audit_logs WHERE acao='PAGAMENTO_CONTA_SUSPENSA' AND detalhe LIKE ?", "pedido " + dbLer("SELECT id FROM pedidos WHERE public_id=?", p.id)[0].id + " %")[0].n, 1);
  assert.equal((await webhook(id)).status, 200);                                                    // idempotente
  assert.equal(dbLer("SELECT status FROM pedidos WHERE public_id=?", p.id)[0].status, "REFUND_NEEDED");
});

test("e-mail é único sem diferenciar maiúsculas (migração 14)", () => {
  dbLer("INSERT INTO users(nome,contato,email,hash) VALUES('Caixa','caixa-unica@teste.com','caixa-unica@teste.com','x')");
  assert.throws(() => dbLer("INSERT INTO users(nome,contato,email,hash) VALUES('Caixa 2','caixa-2@teste.com','Caixa-Unica@Teste.com','x')"), /ux_users_email_lower|duplicate|duplicad/i);
  dbLer("DELETE FROM users WHERE contato='caixa-unica@teste.com'");
});

test("retenção da auditoria: apaga só rotina antiga; pagamentos e sorteios antigos ficam", () => {
  const velho = new Date(Date.now() - 200 * 864e5).toISOString(), novo = new Date().toISOString();
  dbLer("INSERT INTO audit_logs(quando,acao,detalhe) VALUES(?,'LOGIN_FALHA','ret-teste'),(?,'PAGAMENTO_CONFIRMADO','ret-teste'),(?,'SORTEIO','ret-teste'),(?,'LOGIN_FALHA','ret-teste')", velho, velho, velho, novo);
  const r = spawnSync(process.execPath, ["--no-warnings", "-e", "const d=require('./src/db');d.podarAuditoria().then(n=>{console.log('apagadas='+n);return d.fechar()})"], { cwd: path.join(__dirname, ".."), env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /apagadas=\d+/);
  const ficaram = dbLer("SELECT acao, quando FROM audit_logs WHERE detalhe='ret-teste' ORDER BY id").map(x => x.acao + (x.quando === velho ? ":velho" : ":novo"));
  assert.deepEqual(ficaram, ["PAGAMENTO_CONFIRMADO:velho", "SORTEIO:velho", "LOGIN_FALHA:novo"]);
});

test("notificações: marcar como lidas funciona e repetir sem nada por ler não falha", async () => {
  const { c, email } = await novoUsuario(), uid = idDe(email);
  dbLer("INSERT INTO notifications(user_id,titulo,texto,criado_em) VALUES(?,'t','x',?)", uid, new Date().toISOString());
  assert.ok(dbLer("SELECT COUNT(*) n FROM notifications WHERE user_id=? AND lida=0", uid)[0].n >= 1);
  assert.equal((await c.post("/api/notificacoes/lidas")).status, 200);
  assert.equal(dbLer("SELECT COUNT(*) n FROM notifications WHERE user_id=? AND lida=0", uid)[0].n, 0);
  assert.equal((await c.post("/api/notificacoes/lidas")).status, 200);
});

test("hierarquia: ADMIN comum não promove ninguém, não mexe em outro ADMIN nem no SUPER_ADMIN", async () => {
  const sup = await adminLogado(), a = await novoUsuario(), b = await novoUsuario(), idA = idDe(a.email), idB = idDe(b.email), idSup = idDe("admin@teste.com");
  assert.equal((await sup.put("/api/admin/usuarios/" + idA + "/papel", { role: "ADMIN" })).status, 200);
  assert.equal((await a.c.get("/api/admin/dashboard")).status, 401); // mudança de papel revoga sessões
  assert.equal((await a.c.post("/api/login",{email:a.email,senha:"Fixa9Kp2x"})).status,200);
  assert.equal((await a.c.get("/api/admin/dashboard")).dados.tipo,'MFA_REQUIRED');
  elevarFixture(a.c,a.email);
  assert.equal((await a.c.get("/api/admin/dashboard")).status,200);
  assert.equal((await a.c.put("/api/admin/usuarios/" + idB + "/papel", { role: "ADMIN" })).status, 403);
  assert.equal((await a.c.put("/api/admin/usuarios/" + idSup + "/status", { status: "SUSPENDED" })).status, 403);
  assert.equal((await a.c.put("/api/admin/usuarios/" + idA + "/papel", { role: "SUPER_ADMIN" })).status, 403);
  assert.equal((await sup.put("/api/admin/usuarios/" + idB + "/papel", { role: "SUPER_ADMIN" })).status, 400);   // ninguém vira SUPER_ADMIN pela API
  assert.equal((await sup.put("/api/admin/usuarios/" + idB + "/papel", { role: "ADMIN" })).status, 200);
  assert.equal((await a.c.put("/api/admin/usuarios/" + idB + "/status", { status: "SUSPENDED" })).status, 403);     // ADMIN não suspende outro ADMIN
  assert.equal((await sup.put("/api/admin/usuarios/" + idA + "/papel", { role: "USER" })).status, 200);
  assert.equal((await a.c.get("/api/admin/dashboard")).status, 401); // rebaixado: sessão revogada
  assert.equal((await a.c.post("/api/login",{email:a.email,senha:"Fixa9Kp2x"})).status,200);
  assert.equal((await a.c.get("/api/admin/dashboard")).status,403);
});

test("e-mail de redefinição usa fragmento (#) e e-mails de aviso são gerados (pagamento, troca de senha)", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), { c, email } = await novoUsuario();
  liberarEnvio(email); await cliente().post("/api/esqueci-senha", { email }); await tokenDeRecuperacao(email);
  assert.match(emailsDe(email).pop(), /\/#redefinir=[a-f0-9]{64}/);
  const p = (await pedir(c, s, [2])).dados; mpEstado(ultimoMp(), "pago"); await webhook(ultimoMp());
  assert.equal((await c.get("/api/pedidos/" + p.id)).dados.status, "PAID");
  await new Promise(r => setTimeout(r, 300)); assert.match(emailsDe(email).pop(), /Pagamento confirmado/);
  assert.equal((await c.post("/api/conta/senha", { atual: "Fixa9Kp2x", nova: "OutraSenha77" })).status, 200);
  await new Promise(r => setTimeout(r, 300)); assert.match(emailsDe(email).pop(), /senha foi alterada/);
});

test("webhook: Order que existe no Mercado Pago mas não é de nenhum pedido nosso é registrada e ignorada (200); tipo estranho também", async () => {
  const antes = dbLer("SELECT COUNT(*) n FROM tickets")[0].n, id = "ORD000000099999TEST";
  mpOrders.set(id, { id, external_reference: "d".repeat(32), status: "processed", status_detail: "accredited", total_amount: "10.00", total_paid_amount: "10.00", transactions: { payments: [{ status: "processed" }] } });
  assert.equal((await webhook(id)).status, 200);
  const r = await fetch(BASE + "/api/webhooks/mercadopago?data.id=" + id + "&type=payment", { method: "POST", headers: assinar(id), body: "{}" }); assert.equal(r.status, 200);
  assert.equal(dbLer("SELECT COUNT(*) n FROM tickets")[0].n, antes);
  assert.ok(dbLer("SELECT COUNT(*) n FROM audit_logs WHERE acao='WEBHOOK_PEDIDO_DESCONHECIDO'")[0].n >= 1);
  assert.equal((await webhook("ORD000000088888NAOEXISTE")).status, 502);   // o MP não conhece essa Order: 5xx faz o MP tentar de novo; nada é criado
});

test("migrações: restrições da migração 2 estão ativas no banco", () => {
  assert.equal(dbLer("SELECT COUNT(*) n FROM schema_migrations")[0].n >= 2, true);
  assert.throws(() => sqlSync("UPDATE users SET role='DONO' WHERE id=1"), /ck_users_role/);
  assert.throws(() => sqlSync("INSERT INTO tickets(campaign_id,user_id,n,criado_em) VALUES(1,1,0,'x')"), /ck_tickets_n|violates/);
});

/* Cadastro por código: invariantes de banco, concorrência e legado. */
const codigoDe = email => tokenDe(email, /é: (\d{6})/);
const errarCodigo = codigo => codigo === '000000' ? '000001' : '000000';
const confirmar = (c, token, codigo) => c.post('/api/confirmar-cadastro', {token,codigo});
const esperarReenvioNoBanco = email => dbLer('UPDATE auth_rate_limits SET proximo=0 WHERE chave=?', 'email:' + crypto.createHash('sha256').update(email).digest('hex'));

test('pendente não cria users nem sessão; confirmação cria uma conta verificada, mas exige login', async()=>{
  const p=await novoUsuario(false), codigo=codigoDe(p.email);
  assert.equal(dbLer('SELECT id FROM users WHERE email=?',p.email).length,0);
  assert.equal((await p.c.get('/api/estado')).dados.eu,null);
  assert.equal((await p.c.post('/api/login',{email:p.email,senha:'Fixa9Kp2x'})).status,401);
  const row=dbLer('SELECT * FROM pending_registrations WHERE email=?',p.email)[0];
  assert.notEqual(row.codigo_hash,codigo);assert.notEqual(row.codigo_hash,crypto.createHash('sha256').update(codigo).digest('hex'));
  assert.ok(row.expira-Date.now()<=600000 && row.expira-Date.now()>580000);
  assert.equal((await confirmar(p.c,p.token,codigo)).status,200);
  assert.equal(dbLer('SELECT email_verificado FROM users WHERE email=?',p.email)[0].email_verificado,1);
  assert.equal(dbLer('SELECT * FROM pending_registrations WHERE email=?',p.email).length,0);
  assert.equal((await p.c.get('/api/conta')).status,401);
  assert.equal((await confirmar(p.c,p.token,codigo)).status,400);
  assert.equal((await p.c.post('/api/login',{email:p.email,senha:'Fixa9Kp2x'})).status,200);
});

test('cinco erros são persistidos; reenvio não zera tentativas; paralelismo não burla limite',async()=>{
  const p=await novoUsuario(false), codigo=codigoDe(p.email);
  const rs=await Promise.all(Array.from({length:12},()=>confirmar(p.c,p.token,errarCodigo(codigo))));
  assert.ok(rs.every(r=>r.status===400));
  assert.equal(dbLer('SELECT tentativas FROM pending_registrations WHERE email=?',p.email)[0].tentativas,5);
  assert.equal((await confirmar(p.c,p.token,codigo)).status,400);
  esperarReenvioNoBanco(p.email);
  assert.equal((await p.c.post('/api/reenviar-verificacao',{token:p.token})).status,400);
  assert.equal(dbLer('SELECT id FROM users WHERE email=?',p.email).length,0);
});

test('código expirado é recusado; reenvio invalida anterior e mantém tentativas',async()=>{
  const p=await novoUsuario(false), antigo=codigoDe(p.email);
  assert.equal((await confirmar(p.c,p.token,errarCodigo(antigo))).status,400);
  assert.equal((await p.c.post('/api/reenviar-verificacao',{token:p.token})).status,429);
  dbLer('UPDATE pending_registrations SET expira=0 WHERE email=?',p.email);
  assert.equal((await confirmar(p.c,p.token,antigo)).status,400);
  esperarReenvioNoBanco(p.email);
  assert.equal((await p.c.post('/api/reenviar-verificacao',{token:p.token})).status,200);
  const novo=codigoDe(p.email);assert.notEqual(novo,antigo);
  assert.equal((await confirmar(p.c,p.token,antigo)).status,400);
  assert.equal(dbLer('SELECT tentativas FROM pending_registrations WHERE email=?',p.email)[0].tentativas,2);
  assert.equal((await confirmar(p.c,p.token,novo)).status,200);
});

test('cinco mensagens por hora persistem mesmo em novas solicitações; reenvios concorrentes enviam uma',async()=>{
  const p=await novoUsuario(false);
  esperarReenvioNoBanco(p.email);
  const rs=await Promise.all(Array.from({length:6},()=>p.c.post('/api/reenviar-verificacao',{token:p.token})));
  assert.equal(rs.filter(r=>r.status===200).length,1);assert.equal(rs.filter(r=>r.status===429).length,5);
  for(let i=0;i<3;i++){esperarReenvioNoBanco(p.email);assert.equal((await p.c.post('/api/reenviar-verificacao',{token:p.token})).status,200);}
  esperarReenvioNoBanco(p.email);
  assert.equal((await p.c.post('/api/reenviar-verificacao',{token:p.token})).status,429);
  assert.equal((await p.c.post('/api/registro',{nome:'Outro Nome',email:p.email,senha:'Wd3kPz81nQ',maior18:true,consentimento:true})).status,429);
});

test('duas solicitações não trocam senhas; confirmação concorrente cria só um usuário',async()=>{
  const p=await novoUsuario(false), codigo1=codigoDe(p.email);esperarReenvioNoBanco(p.email);
  const c2=cliente(), r=await c2.post('/api/registro',{nome:'Outra Pessoa',email:p.email,senha:'Wd3kPz81nQ',maior18:true,consentimento:true}), codigo2=codigoDe(p.email);
  assert.equal(r.status,200);
  // Código da primeira solicitação nunca deve validar a segunda (mesmo se RNG repetir, token continua vinculado).
  assert.equal((await confirmar(p.c,p.token,codigo1)).status,200);
  assert.equal((await confirmar(c2,r.dados.token,codigo2)).status,400);
  assert.equal((await p.c.post('/api/login',{email:p.email,senha:'Fixa9Kp2x'})).status,200);
  assert.equal((await c2.post('/api/login',{email:p.email,senha:'Wd3kPz81nQ'})).status,401);
  const q=await novoUsuario(false), cod=codigoDe(q.email);
  const rs=await Promise.all(Array.from({length:8},()=>confirmar(q.c,q.token,cod)));
  assert.equal(rs.filter(x=>x.status===200).length,1);
  assert.equal(dbLer('SELECT id FROM users WHERE email=?',q.email).length,1);
});

test('endereço ativo recebe resposta genérica; reenvio não revela existência e não troca conta',async()=>{
  const p=await novoUsuario(), anterior=dbLer('SELECT id,hash,nome FROM users WHERE email=?',p.email)[0];esperarReenvioNoBanco(p.email);
  const r=await cliente().post('/api/registro',{nome:'Tentativa Troca',email:p.email.toUpperCase(),senha:'Invadindo123',maior18:true,consentimento:true});
  assert.equal(r.status,200);assert.equal(r.dados.pendente,true);assert.ok(r.dados.token);
  assert.equal((await confirmar(cliente(),r.dados.token,'123456')).status,400);
  esperarReenvioNoBanco(p.email);assert.equal((await cliente().post('/api/reenviar-verificacao',{token:r.dados.token})).status,200);
  assert.deepEqual(dbLer('SELECT id,hash,nome FROM users WHERE email=?',p.email)[0],anterior);
});

test('conta antiga não verificada perde acesso; confirma com senha + código preservando ID e papel',async()=>{
  const p=await novoUsuario(), u=dbLer('SELECT id,hash FROM users WHERE email=?',p.email)[0];
  dbLer("UPDATE users SET email_verificado=0,role='ADMIN' WHERE id=?",u.id);
  assert.equal((await p.c.get('/api/conta')).status,401);assert.equal((await p.c.get('/api/admin/dashboard')).status,401);
  assert.equal((await cliente().post('/api/login',{email:p.email,senha:'errada123'})).status,401);
  esperarReenvioNoBanco(p.email);
  const c=cliente(), r=await c.post('/api/login',{email:p.email,senha:'Fixa9Kp2x'});
  assert.equal(r.dados.pendente,true);assert.equal((await c.get('/api/conta')).status,401);
  assert.equal((await confirmar(c,r.dados.token,codigoDe(p.email))).status,200);
  const depois=dbLer('SELECT id,hash,role,email_verificado FROM users WHERE email=?',p.email)[0];
  assert.equal(depois.id,u.id);assert.equal(depois.hash,u.hash);assert.equal(depois.role,'ADMIN');assert.equal(depois.email_verificado,1);
  assert.equal((await c.post('/api/login',{email:p.email,senha:'Fixa9Kp2x'})).status,200);
  const acessoAdmin=await c.get('/api/admin/dashboard');assert.equal(acessoAdmin.status,403);assert.equal(acessoAdmin.dados.tipo,'MFA_REQUIRED');
});

test('falha no envio retorna 503, persiste código desativado e não cria usuário',async()=>{
  const arquivo=path.join(DIR,'emails.log'), backup=arquivo+'.guardado';
  fs.renameSync(arquivo,backup);fs.mkdirSync(arquivo);
  const email='falha-envio@teste.com';
  try {
    const c=cliente(), r=await c.post('/api/registro',{nome:'Falha Envio',email,senha:'Fixa9Kp2x',maior18:true,consentimento:true});
    assert.equal(r.status,503);assert.equal((await c.get('/api/conta')).status,401);
    assert.equal(dbLer('SELECT id FROM users WHERE email=?',email).length,0);
    assert.equal(dbLer('SELECT enviado FROM pending_registrations WHERE email=?',email)[0].enviado,0);
  } finally {fs.rmdirSync(arquivo);fs.renameSync(backup,arquivo);}
});

test('código de envio desativado não confirma, mesmo correto; corrigir e-mail invalida solicitação',async()=>{
  const p=await novoUsuario(false), codigo=codigoDe(p.email);
  dbLer('UPDATE pending_registrations SET enviado=0 WHERE email=?',p.email);
  assert.equal((await confirmar(p.c,p.token,codigo)).status,400);
  assert.equal((await p.c.post('/api/cancelar-cadastro',{token:p.token})).status,200);
  assert.equal(dbLer('SELECT * FROM pending_registrations WHERE email=?',p.email).length,0);
  assert.equal((await confirmar(p.c,p.token,codigo)).status,400);
});

test('solicitação vencida não confirma e limpeza remove dados temporários',async()=>{
  const p=await novoUsuario(false), codigo=codigoDe(p.email);
  dbLer('UPDATE pending_registrations SET cadastro_expira=0 WHERE email=?',p.email);
  assert.equal((await confirmar(p.c,p.token,codigo)).status,400);
  const r=spawnSync(process.execPath,['-e',"require('./src/registration').limpar().then(()=>require('./src/db').fechar()).catch(e=>{console.error(e.message);process.exit(1)})"],{cwd:path.join(__dirname,'..'),env,encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);assert.equal(dbLer('SELECT * FROM pending_registrations WHERE email=?',p.email).length,0);
});

test('redefinir senha antiga não confirma e-mail nem abre sessão',async()=>{
  const p=await novoUsuario();dbLer('UPDATE users SET email_verificado=0 WHERE email=?',p.email);esperarReenvioNoBanco(p.email);
  await cliente().post('/api/esqueci-senha',{email:p.email});const token=await tokenDeRecuperacao(p.email);
  const c=cliente();assert.equal((await c.post('/api/redefinir-senha',{token,senha:'NovaSenha123'})).status,200);
  assert.equal((await c.get('/api/conta')).status,401);assert.equal(dbLer('SELECT email_verificado FROM users WHERE email=?',p.email)[0].email_verificado,0);
});


test('recuperação de senha também libera o limitador persistente de login',async()=>{
  const p=await novoUsuario();
  for(let i=0;i<5;i++)await cliente().post('/api/login',{email:p.email,senha:'Errada123'});
  const chave='login-email:'+crypto.createHash('sha256').update(p.email).digest('hex');
  assert.equal(Number(dbLer('SELECT n FROM auth_rate_limits WHERE chave=?',chave)[0].n),5);
  await cliente().post('/api/esqueci-senha',{email:p.email});
  const token=await tokenDeRecuperacao(p.email);
  assert.equal((await cliente().post('/api/redefinir-senha',{token,senha:'NovaSenha123'})).status,200);
  assert.equal(dbLer('SELECT n FROM auth_rate_limits WHERE chave=?',chave).length,0);
  assert.equal((await cliente().post('/api/login',{email:p.email,senha:'NovaSenha123'})).status,200);
});

test("IDOR: pedido de outra pessoa não é lido, atualizado nem listado, mesmo com o ID público certo", async () => {
  const adm = await adminLogado(), s = await pagoSorteio(adm), a = await novoUsuario(), b = await novoUsuario();
  const p = (await pedir(a.c, s, [9])).dados; assert.match(p.id, /^[a-f0-9]{32}$/);
  assert.equal((await a.c.get("/api/pedidos/" + p.id)).status, 200);                       // controle: o dono vê
  assert.equal((await b.c.get("/api/pedidos/" + p.id)).status, 404);
  assert.equal((await b.c.post("/api/pedidos/" + p.id + "/atualizar")).status, 404);
  assert.ok(!(await b.c.get("/api/pedidos")).dados.some(x => x.id === p.id));
  assert.equal((await b.c.get("/api/pedidos/pendente")).dados, null);
  assert.equal((await cliente().get("/api/pedidos/" + p.id)).status, 401);                // sem sessão
  assert.equal(dbLer("SELECT status FROM pedidos WHERE public_id=?", p.id)[0].status, "PENDING");
});

test("papel e flags enviados no corpo do cadastro e da conta são ignorados (sem elevação a admin)", async () => {
  const c = cliente(), email = "mass-assign-" + (++seq) + "@teste.com", extras = { role: "SUPER_ADMIN", status: "ACTIVE", email_verificado: 1, id: 1 };
  const r = await c.post("/api/registro", { nome: "Pessoa Comum", email, senha: "Fixa9Kp2x", maior18: true, consentimento: true, ...extras });
  assert.equal(r.status, 200);
  assert.equal((await c.post("/api/confirmar-cadastro", { token: r.dados.token, codigo: tokenDe(email, /é: (\d{6})/) })).status, 200);
  assert.equal(dbLer("SELECT role FROM users WHERE email=?", email)[0].role, "USER");
  const login = await c.post("/api/login", { email, senha: "Fixa9Kp2x", role: "SUPER_ADMIN" });
  assert.equal(login.status, 200); assert.equal(login.dados.mfaRequired, undefined);
  assert.equal((await c.put("/api/conta", { nome: "Pessoa Comum", role: "ADMIN" })).status, 200);
  assert.equal(dbLer("SELECT role FROM users WHERE email=?", email)[0].role, "USER");
  assert.equal((await c.get("/api/conta")).dados.role, "USER");
  for (const rota of ["/api/admin/dashboard", "/api/admin/usuarios", "/api/admin/pedidos", "/api/admin/logs"])
    assert.equal((await c.get(rota)).status, 403, rota);
  assert.equal((await c.put("/api/admin/usuarios/1/papel", { role: "USER" })).status, 403);
});

test("não existe página /admin; a API administrativa exige sessão e papel", async () => {
  for (const rota of ["/admin", "/admin/", "/admin.html", "/painel", "/.env", "/server.js", "/src/config.js"])
    assert.equal((await fetch(BASE + rota, { redirect: "manual" })).status, rota === "/.env" ? 403 : 404, rota);
  for (const rota of ["/api/admin/dashboard", "/api/admin/usuarios", "/api/admin/logs"])
    assert.equal((await cliente().get(rota)).status, 401, rota);
  const { c } = await novoUsuario();
  assert.equal((await c.get("/api/admin/dashboard")).status, 403);
  assert.equal((await c.chamar("GET", "/api/admin/dashboard", undefined, { "X-Forwarded-For": "127.0.0.1", "X-Role": "SUPER_ADMIN" })).status, 403);
});
