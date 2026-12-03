/* Banco PostgreSQL (biblioteca "pg") + migrações versionadas (tabela schema_migrations).
   Uso nos outros módulos (tudo é assíncrono, lembre do await):
     db.get(sql, [params])     -> primeira linha ou undefined
     db.all(sql, [params])     -> array de linhas
     db.run(sql, [params])     -> { changes }   (linhas afetadas)
     db.insert(sql, [params])  -> id gerado (acrescenta RETURNING id)
   Escreva os parâmetros como "?" : eles são convertidos para $1, $2... (não use "?" dentro de texto SQL).
   tx(fn): tudo o que fn fizer com db.* usa a MESMA conexão e roda numa transação (COMMIT no fim, ROLLBACK se der erro). */
const { Pool, types } = require("pg"), { AsyncLocalStorage } = require("node:async_hooks"), crypto = require("node:crypto");
const cfg = require("./config");

types.setTypeParser(20, v => Number(v));    // BIGINT / COUNT(*) / BIGSERIAL chegam como número (todos cabem em 2^53)
types.setTypeParser(1700, v => parseFloat(v)); // NUMERIC (ex.: SUM, divisões) também como número

// statement_timeout / idle_in_transaction_session_timeout: uma consulta travada ou uma transação esquecida aberta nunca segura a trava de escrita para sempre.
// URL options must not silently replace our certificate verification policy.
const databaseUrl = new URL(cfg.DATABASE_URL);
const sslRequested = cfg.DATABASE_SSL || ['require','verify-ca','verify-full','no-verify'].includes(databaseUrl.searchParams.get('sslmode')) || databaseUrl.searchParams.get('ssl') === 'true';
for (const key of ['sslmode','ssl','sslcert','sslkey','sslrootcert','uselibpqcompat']) databaseUrl.searchParams.delete(key);
const pool = new Pool({ connectionString: databaseUrl.toString(), max: cfg.PG_POOL_MAX, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000,
  statement_timeout: 20000, idle_in_transaction_session_timeout: 30000, application_name: "goatskins",
  ssl: sslRequested ? { rejectUnauthorized: true, ...(cfg.DATABASE_CA ? { ca: cfg.DATABASE_CA.replace(/\\n/g, "\n") } : {}) } : undefined });
pool.on("error", e => console.error("[pg] erro em conexão ociosa:", e.message)); // sem isso um erro de rede derrubaria o processo

const sha = t => crypto.createHash("sha256").update(t).digest("hex");
const agora = () => new Date().toISOString();

/* ----- consultas ----- */
const als = new AsyncLocalStorage();           // guarda a conexão da transação em andamento
const autorizacao = new AsyncLocalStorage();   // revalidação de privilégios fornecida pelo dispatcher
const filaPosCommit = new AsyncLocalStorage(); // ações que só podem acontecer se a transação for confirmada (ex.: e-mails)
/* Roda fn depois do COMMIT da transação atual; fora de transação, logo em seguida. Se a transação
   for desfeita, fn nunca roda. Erros de fn só vão para o log. */
function depoisDoCommit(fn) {
  const fila = als.getStore() && filaPosCommit.getStore();
  const rodar = () => Promise.resolve().then(fn).catch(e => console.error("[pós-commit]", e && e.message));
  if (fila) fila.push(rodar); else setImmediate(rodar);
}
const comAutorizacao = (verificar, fn, { antesCommit = true } = {}) =>
  autorizacao.run(verificar ? { verificar, antesCommit } : null, fn);
const alvo = () => als.getStore() || pool;
const conv = sql => { let i = 0; return sql.replace(/\?/g, () => "$" + (++i)); };
const all = async (sql, p = []) => (await alvo().query(conv(sql), p)).rows;
const get = async (sql, p = []) => (await all(sql, p))[0];
const run = async (sql, p = []) => ({ changes: (await alvo().query(conv(sql), p)).rowCount });
const insert = async (sql, p = []) => (await alvo().query(conv(sql) + " RETURNING id", p)).rows[0].id;
const db = { all, get, run, insert };

/* Transação com trava de escrita: o pg_advisory_xact_lock faz as transações rodarem uma por vez, como o
   BEGIN IMMEDIATE do SQLite fazia. Isso mantém as regras de "ler, conferir e gravar" (limites por pessoa, reservas
   de números) livres de corrida. As travas finas (UNIQUE/PRIMARY KEY) continuam como garantia final. */
const LOCK_ESCRITA = 727401, LOCK_MIGRACAO = 727402;
/* Conta as transações confirmadas neste processo. Caches de leitura (ex.: a parte pública de /api/estado)
   guardam o número de quando foram montados e se descartam assim que alguma escrita é confirmada. */
let geracaoEscrita = 0;
const geracao = () => geracaoEscrita;
async function tx(fn) {
  if (als.getStore()) return fn();               // já dentro de uma transação: participa dela
  const c = await pool.connect(); let quebrada = false; const fila = [];
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(" + LOCK_ESCRITA + ")");
    const r = await filaPosCommit.run(fila, () => als.run(c, async () => {
      const contexto = autorizacao.getStore();
      // Uma requisição pode perder sessão/MFA enquanto aguarda a trava. Revalidar já sob o mesmo lock
      // das revogações. Administradores também são revalidados antes do commit; operações de conta
      // podem revogar a própria sessão como parte da mudança. Nenhum I/O de provedor entra aqui.
      if (contexto) await contexto.verificar();
      const result = await fn();
      if (contexto && contexto.antesCommit) await contexto.verificar();
      return result;
    }));
    await c.query("COMMIT"); geracaoEscrita++;
    for (const f of fila) setImmediate(f);
    return r;
  } catch (e) {
    try { await c.query("ROLLBACK"); } catch (_) { quebrada = true; }
    throw e;
  } finally { c.release(quebrada); }
}

/* ----- esquema ----- */
const MIGRACOES = [
/* 1: esquema completo (equivale ao estado final das migrações 1-4 do tempo do SQLite) */ `
CREATE TABLE users(id BIGSERIAL PRIMARY KEY, nome TEXT NOT NULL, contato TEXT UNIQUE NOT NULL, hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'USER',
  email TEXT, telefone TEXT, email_verificado INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'ACTIVE', falhas INTEGER NOT NULL DEFAULT 0,
  bloqueado_ate BIGINT NOT NULL DEFAULT 0, consentimento_em TEXT, criado_em TEXT NOT NULL DEFAULT '', atualizado_em TEXT NOT NULL DEFAULT '');
CREATE UNIQUE INDEX ux_users_email ON users(email) WHERE email IS NOT NULL;
CREATE TABLE sessions(token TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expira BIGINT NOT NULL);
CREATE TABLE tokens_email(token_hash TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, tipo TEXT NOT NULL, expira BIGINT NOT NULL, usado INTEGER NOT NULL DEFAULT 0);
CREATE TABLE audit_logs(id BIGSERIAL PRIMARY KEY, quando TEXT NOT NULL, user_id BIGINT, acao TEXT NOT NULL, detalhe TEXT, ip TEXT);
CREATE TABLE notifications(id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, titulo TEXT NOT NULL, texto TEXT NOT NULL, lida INTEGER NOT NULL DEFAULT 0, criado_em TEXT NOT NULL);
CREATE TABLE campaigns(id BIGSERIAL PRIMARY KEY, premio TEXT NOT NULL, desgaste TEXT NOT NULL DEFAULT '', descricao TEXT NOT NULL DEFAULT '', valor DOUBLE PRECISION NOT NULL DEFAULT 0,
  cor TEXT NOT NULL DEFAULT '#b3263a', fim TEXT NOT NULL, max INTEGER NOT NULL, max_por_usuario INTEGER NOT NULL DEFAULT 1, foto TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'OPEN', seed TEXT, commit_hash TEXT, criado_por BIGINT, criado_em TEXT NOT NULL DEFAULT '',
  preco_centavos INTEGER NOT NULL DEFAULT 0 CHECK(preco_centavos >= 0));
CREATE TABLE tickets(id BIGSERIAL PRIMARY KEY, campaign_id BIGINT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  n INTEGER NOT NULL, criado_em TEXT NOT NULL, UNIQUE(campaign_id, n));
CREATE TABLE winners(campaign_id BIGINT PRIMARY KEY REFERENCES campaigns(id) ON DELETE CASCADE, user_id BIGINT NOT NULL, n INTEGER NOT NULL, total INTEGER NOT NULL, data TEXT NOT NULL,
  metodo TEXT, snapshot_hash TEXT, seed_revelada TEXT, sorteado_em TEXT, entregue_em TEXT, entregue_por BIGINT);
CREATE TABLE settings(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE pedidos(id BIGSERIAL PRIMARY KEY, public_id TEXT NOT NULL UNIQUE,
  user_id BIGINT NOT NULL REFERENCES users(id), campaign_id BIGINT NOT NULL REFERENCES campaigns(id) ON DELETE RESTRICT,
  numeros TEXT NOT NULL, total_centavos INTEGER NOT NULL CHECK(total_centavos > 0),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','PAID','EXPIRED','CANCELED','FAILED','REFUND_NEEDED','REFUNDED')),
  mp_order_id TEXT UNIQUE, mp_status TEXT, qr_code TEXT, qr_code_base64 TEXT, ticket_url TEXT,
  expira_em BIGINT NOT NULL, criado_em TEXT NOT NULL, atualizado_em TEXT NOT NULL, pago_em TEXT);
CREATE TABLE reservas(campaign_id BIGINT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE, n INTEGER NOT NULL,
  pedido_id BIGINT NOT NULL REFERENCES pedidos(id) ON DELETE CASCADE, PRIMARY KEY(campaign_id, n));
CREATE INDEX ix_tickets_user ON tickets(user_id);
CREATE INDEX ix_tickets_camp ON tickets(campaign_id, n);
CREATE INDEX ix_sessions_user ON sessions(user_id);
CREATE INDEX ix_tokens_user ON tokens_email(user_id, tipo);
CREATE INDEX ix_notif_user ON notifications(user_id, lida);
CREATE INDEX ix_audit_user ON audit_logs(user_id);
CREATE INDEX ix_camp_status ON campaigns(status);
CREATE INDEX ix_pedidos_user ON pedidos(user_id, id);
CREATE INDEX ix_pedidos_status ON pedidos(status, expira_em);
CREATE INDEX ix_pedidos_camp ON pedidos(campaign_id);
CREATE INDEX ix_reservas_pedido ON reservas(pedido_id);`
,
/* 2: restrições extras (defesa em profundidade) e índices. As CHECK entram como NOT VALID: valem para toda linha nova/alterada sem
      reescrever nem barrar dados antigos. Depois de conferir os dados, dá para rodar ALTER TABLE ... VALIDATE CONSTRAINT <nome>. */ `
ALTER TABLE users ADD CONSTRAINT ck_users_role CHECK (role IN ('USER','ADMIN','SUPER_ADMIN')) NOT VALID;
ALTER TABLE users ADD CONSTRAINT ck_users_status CHECK (status IN ('ACTIVE','SUSPENDED','DELETED')) NOT VALID;
ALTER TABLE campaigns ADD CONSTRAINT ck_camp_status CHECK (status IN ('OPEN','CLOSED','DRAWN')) NOT VALID;
ALTER TABLE campaigns ADD CONSTRAINT ck_camp_max CHECK (max BETWEEN 1 AND 100 AND max_por_usuario BETWEEN 1 AND max) NOT VALID;
ALTER TABLE tickets ADD CONSTRAINT ck_tickets_n CHECK (n BETWEEN 1 AND 100) NOT VALID;
ALTER TABLE reservas ADD CONSTRAINT ck_reservas_n CHECK (n BETWEEN 1 AND 100) NOT VALID;
CREATE INDEX IF NOT EXISTS ix_tickets_camp_user ON tickets(campaign_id, user_id);
CREATE INDEX IF NOT EXISTS ix_sessions_expira ON sessions(expira);
CREATE INDEX IF NOT EXISTS ix_tokens_expira ON tokens_email(expira);
CREATE INDEX IF NOT EXISTS ix_audit_quando ON audit_logs(id DESC);
CREATE INDEX IF NOT EXISTS ix_pedidos_pending ON pedidos(expira_em) WHERE status='PENDING';`,
/* 3: arquivo reversível de campanhas, sem excluir pedidos ou participantes. */ `
ALTER TABLE campaigns ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1));
CREATE INDEX IF NOT EXISTS ix_camp_archived ON campaigns(archived, status);`
,
/* 4: cadastro separado de users; nenhuma conta antiga é apagada ou marcada como verificada. */ `
CREATE TABLE pending_registrations (
 token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, nome TEXT NOT NULL, telefone TEXT, aviso INTEGER NOT NULL DEFAULT 0 CHECK (aviso IN (0,1)),
 password_hash TEXT NOT NULL, consentimento_em TEXT, user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
 codigo_hash TEXT NOT NULL, expira BIGINT NOT NULL, cadastro_expira BIGINT NOT NULL,
 tentativas INTEGER NOT NULL DEFAULT 0 CHECK (tentativas BETWEEN 0 AND 5),
 enviado INTEGER NOT NULL DEFAULT 0 CHECK (enviado IN (0,1)), criado_em TEXT NOT NULL
);
CREATE INDEX ix_pending_expira ON pending_registrations(cadastro_expira);
CREATE INDEX ix_pending_email ON pending_registrations(email);
CREATE TABLE auth_rate_limits(chave TEXT PRIMARY KEY, inicio BIGINT NOT NULL, n INTEGER NOT NULL,
 proximo BIGINT NOT NULL, expira BIGINT NOT NULL);
CREATE INDEX ix_auth_rate_expira ON auth_rate_limits(expira);
DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE email_verificado<>1);
DELETE FROM tokens_email WHERE tipo='VERIFICAR';`
,
/* 5: MFA administrativo; alteração aditiva, preserva contas e pedidos. */ `
ALTER TABLE pedidos ADD COLUMN mp_creation_uncertain INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN mfa_until BIGINT NOT NULL DEFAULT 0;
CREATE TABLE admin_mfa(user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, last_step BIGINT NOT NULL DEFAULT -1,
 pending_session TEXT, pending_expira BIGINT NOT NULL DEFAULT 0, recovery_hashes TEXT NOT NULL DEFAULT '[]');
`
,
/* 6: celular; migração aditiva, sem confirmar números antigos. */ `
ALTER TABLE users ADD COLUMN celular TEXT;
ALTER TABLE users ADD COLUMN celular_verificado INTEGER NOT NULL DEFAULT 0 CHECK(celular_verificado IN (0,1));
ALTER TABLE users ADD CONSTRAINT ck_celular_confirmado CHECK(celular_verificado=0 OR (celular IS NOT NULL AND celular ~ '^[+]55[0-9]{2}9[0-9]{8}$'));
CREATE UNIQUE INDEX ux_users_celular_confirmado ON users(celular) WHERE celular_verificado=1 AND status='ACTIVE';
CREATE TABLE phone_verifications(user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 celular TEXT NOT NULL, provider_sid TEXT NOT NULL, expira BIGINT NOT NULL, reenviar_em BIGINT NOT NULL);
CREATE INDEX ix_phone_expira ON phone_verifications(expira);
`
,
/* 7: celular informado não comprova posse nem reserva exclusividade. Preserva dados. */ `
DROP INDEX IF EXISTS ux_users_celular_confirmado;
`
,
/* 8: remove a autenticacao administrativa em duas etapas. */ `
DROP TABLE IF EXISTS admin_mfa;
ALTER TABLE sessions DROP COLUMN IF EXISTS mfa_until;
`
,
/* 9: solicitações duráveis de recuperação, iguais para endereços existentes ou não.
   Não contém token em claro. PII temporária expira em uma hora; FK revoga entregas preparadas junto do token. */ `
CREATE TABLE password_recovery_jobs(
 id TEXT PRIMARY KEY CHECK(id ~ '^[a-f0-9]{64}$'),
 email TEXT NOT NULL CHECK(length(email) BETWEEN 5 AND 120), ip TEXT,
 criado_em BIGINT NOT NULL, expira BIGINT NOT NULL, proximo BIGINT NOT NULL,
 lease_ate BIGINT NOT NULL DEFAULT 0, dono TEXT,
 tentativas INTEGER NOT NULL DEFAULT 0 CHECK(tentativas BETWEEN 0 AND 5),
 token_hash TEXT REFERENCES tokens_email(token_hash) ON DELETE CASCADE, contexto TEXT
);
CREATE INDEX ix_recovery_due ON password_recovery_jobs(proximo,lease_ate);
CREATE INDEX ix_recovery_email ON password_recovery_jobs(email);
CREATE INDEX ix_recovery_expira ON password_recovery_jobs(expira);
`
,
/* 10: MFA obrigatório para ADMIN/SUPER_ADMIN. Aditiva: mantém contas e todas as sessões;
   sessões anteriores começam sem elevação. Não restaura segredos removidos pela migração8. */ `
ALTER TABLE sessions ADD COLUMN mfa_until BIGINT NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN mfa_role TEXT;
CREATE TABLE admin_mfa(
 user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 secret TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
 last_step BIGINT NOT NULL DEFAULT -1,
 pending_session TEXT, pending_expira BIGINT NOT NULL DEFAULT 0,
 recovery_hashes TEXT NOT NULL DEFAULT '[]'
);
`
,
/* 11: visualização opcional das skins e snapshots reutilizáveis. Não altera dados
   operacionais nem cria vínculo entre predefinições e campanhas já publicadas. */ `
ALTER TABLE campaigns ADD COLUMN inspect_link TEXT NOT NULL DEFAULT '';
ALTER TABLE campaigns ADD COLUMN modelo_3d_manual INTEGER NOT NULL DEFAULT 0 CHECK(modelo_3d_manual IN (0,1));
CREATE TABLE campaign_presets(
 id BIGSERIAL PRIMARY KEY,
 nome TEXT NOT NULL CHECK(length(nome) BETWEEN 1 AND 120),
 dados JSONB NOT NULL CHECK(jsonb_typeof(dados)='object'),
 versao INTEGER NOT NULL DEFAULT 1 CHECK(versao>0),
 criado_por BIGINT REFERENCES users(id) ON DELETE SET NULL,
 atualizado_por BIGINT REFERENCES users(id) ON DELETE SET NULL,
 criado_em TEXT NOT NULL,
 atualizado_em TEXT NOT NULL
);
CREATE INDEX ix_campaign_presets_nome ON campaign_presets(lower(nome));
`
,
/* 12: configuração CS2Inspect. Somente colunas novas; links legados continuam
   preservados e não são convertidos por aproximação nem alteram campanhas. */ `
ALTER TABLE campaigns ADD COLUMN viewer_3d JSONB CHECK(viewer_3d IS NULL OR jsonb_typeof(viewer_3d)='object');
ALTER TABLE campaigns ADD COLUMN viewer_3d_pendente INTEGER CHECK(viewer_3d_pendente IN (0,1));
ALTER TABLE campaign_presets ADD COLUMN viewer_3d_pendente INTEGER CHECK(viewer_3d_pendente IN (0,1));
`
,
/* 13: falhas consecutivas do segundo fator. Aditiva: só colunas novas com padrão 0;
   autenticadores e sessões existentes continuam como estão. */ `
ALTER TABLE admin_mfa ADD COLUMN falhas INTEGER NOT NULL DEFAULT 0 CHECK(falhas>=0);
ALTER TABLE admin_mfa ADD COLUMN bloqueado_ate BIGINT NOT NULL DEFAULT 0;
`
,
/* 14: e-mail único sem diferenciar maiúsculas e índice para a retenção da auditoria. Não apaga nem
   altera dados: se já houver dois e-mails iguais em maiúsculas diferentes, cria só um índice comum
   (o login continua rápido) e o servidor avisa no log ao iniciar, para alguém resolver à mão. */ `
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE email IS NOT NULL GROUP BY lower(email) HAVING COUNT(*) > 1) THEN
    CREATE INDEX ix_users_email_lower ON users(lower(email));
  ELSE
    CREATE UNIQUE INDEX ux_users_email_lower ON users(lower(email)) WHERE email IS NOT NULL;
  END IF;
END $$;
CREATE INDEX ix_audit_quando_acao ON audit_logs(quando, acao);
`
,
/* 15: fotos e banner em binário numa tabela própria. Só COPIA: campaigns.foto e o banner do visual
   continuam como estão (a aplicação lê a cópia e cai no original se faltar). Uma foto malformada
   gera aviso e fica de fora, sem impedir a migração nem o servidor de subir. */ `
CREATE TABLE imagens(
 chave TEXT PRIMARY KEY CHECK(length(chave) BETWEEN 1 AND 60),
 tipo TEXT NOT NULL CHECK(tipo IN ('image/jpeg','image/webp')),
 dados BYTEA NOT NULL,
 versao TEXT NOT NULL,
 atualizado_em TEXT NOT NULL
);
CREATE TEMP TABLE _imagens_antigas(chave TEXT, uri TEXT) ON COMMIT DROP;
INSERT INTO _imagens_antigas SELECT 'campanha:' || id, foto FROM campaigns WHERE foto <> '';
DO $$ BEGIN
  INSERT INTO _imagens_antigas SELECT 'banner', v::jsonb->>'banner' FROM settings WHERE k='visual' AND COALESCE(v::jsonb->>'banner','') <> '';
EXCEPTION WHEN OTHERS THEN RAISE WARNING 'banner não copiado (%): continua sendo lido do lugar antigo', SQLERRM;
END $$;
DO $$ DECLARE r RECORD; bin BYTEA; BEGIN
  FOR r IN SELECT chave, uri FROM _imagens_antigas LOOP
    BEGIN
      IF r.uri NOT LIKE 'data:image/jpeg;base64,%' AND r.uri NOT LIKE 'data:image/webp;base64,%' THEN RAISE EXCEPTION 'prefixo'; END IF;
      bin := decode(substr(r.uri, strpos(r.uri, ',') + 1), 'base64');
      INSERT INTO imagens(chave,tipo,dados,versao,atualizado_em) VALUES(r.chave,
        CASE WHEN r.uri LIKE 'data:image/webp;%' THEN 'image/webp' ELSE 'image/jpeg' END, bin,
        left(encode(sha256(bin),'hex'),16), to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
    EXCEPTION WHEN OTHERS THEN RAISE WARNING 'imagem % não copiada (%): continua sendo lida do lugar antigo', r.chave, SQLERRM;
    END;
  END LOOP;
END $$;
`
,
/* 16: código por e-mail exigido no primeiro cadastro do autenticador. Aditiva: coluna nova, nula. */ `
ALTER TABLE admin_mfa ADD COLUMN email_hash TEXT;
`
,
/* 17: origem das visitas (contagem agregada por dia, sem dados pessoais) e do cadastro (UTM da visita). Aditiva. */ `
CREATE TABLE visitas_origem(
 dia TEXT NOT NULL, origem TEXT NOT NULL, meio TEXT NOT NULL DEFAULT '', campanha TEXT NOT NULL DEFAULT '',
 n INTEGER NOT NULL DEFAULT 0 CHECK (n >= 0),
 PRIMARY KEY(dia, origem, meio, campanha)
);
ALTER TABLE pending_registrations ADD COLUMN origem TEXT, ADD COLUMN origem_meio TEXT, ADD COLUMN origem_campanha TEXT;
ALTER TABLE users ADD COLUMN origem TEXT, ADD COLUMN origem_meio TEXT, ADD COLUMN origem_campanha TEXT;
`
,
/* próximas alterações: acrescente novos itens a este array (nunca edite os já aplicados) */
];

async function migrar() {
  const c = await pool.connect();
  try {
    await c.query("SELECT pg_advisory_lock(" + LOCK_MIGRACAO + ")"); // duas instâncias subindo juntas não migram ao mesmo tempo
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations(versao INTEGER PRIMARY KEY, aplicada_em TEXT NOT NULL)");
    const feitas = new Set((await c.query("SELECT versao FROM schema_migrations")).rows.map(r => r.versao));
    for (let i = 0; i < MIGRACOES.length; i++) {
      if (feitas.has(i + 1)) continue;
      await c.query("BEGIN");
      try { await c.query(MIGRACOES[i]); await c.query("INSERT INTO schema_migrations(versao, aplicada_em) VALUES($1,$2)", [i + 1, agora()]); await c.query("COMMIT"); }
      catch (e) { await c.query("ROLLBACK"); throw e; }
    }
  } finally { try { await c.query("SELECT pg_advisory_unlock(" + LOCK_MIGRACAO + ")"); } catch (_) { /* a conexão é devolvida de qualquer jeito */ } c.release(); }
}

/* Somente campanhas legadas ainda sem semente E compromisso recebem um par novo.
   Um compromisso publicado e provas de campanhas concluídas nunca são reescritos:
   se o segredo comprometido se perder, sortear() deve falhar de forma segura.
   O predicado no UPDATE é também a garantia atômica contra duas instâncias iniciando juntas. */
function novaSemente() { const s = crypto.randomBytes(32).toString("hex"); return { seed: s, commit: sha(s) }; }
async function semear() {
  for (const c of await all("SELECT id FROM campaigns WHERE seed IS NULL AND commit_hash IS NULL AND status<>'DRAWN'")) {
    const s = novaSemente();
    await run("UPDATE campaigns SET seed=?, commit_hash=? WHERE id=? AND seed IS NULL AND commit_hash IS NULL AND status<>'DRAWN'", [s.seed, s.commit, c.id]);
  }
}

/* Chame uma vez ao iniciar (servidor, scripts): cria/atualiza as tabelas. */
let pronto = null;
const iniciar = () => pronto || (pronto = (async () => { await migrar(); await semear(); await conferirEmailUnico(); })());
async function conferirEmailUnico() {
  if (await get("SELECT 1 existe FROM pg_indexes WHERE tablename='users' AND indexname='ux_users_email_lower'")) return;
  const n = (await get("SELECT COUNT(*) n FROM (SELECT 1 FROM users WHERE email IS NOT NULL GROUP BY lower(email) HAVING COUNT(*) > 1) d")).n;
  if (n) console.warn("[banco] " + n + " e-mail(s) cadastrado(s) mais de uma vez com maiúsculas diferentes: o índice único não foi criado. " +
    "Resolva as contas duplicadas e crie: CREATE UNIQUE INDEX ux_users_email_lower ON users(lower(email)) WHERE email IS NOT NULL;");
}

/* Retenção da auditoria: só eventos de rotina saem depois de RETENCAO_AUDITORIA_DIAS.
   Pagamentos, pedidos, sorteios, entregas, ações de administração e contas ficam para sempre
   (servem de prova). Apaga em lotes para não segurar o banco. */
const RETENCAO_AUDITORIA_DIAS = 180;
const AUDITORIA_ROTINA = ["LOGIN", "LOGIN_FALHA", "LOGOUT", "MFA_FALHA", "MFA_PREPARADO", "PERFIL_ATUALIZADO", "EMAIL_VERIFICADO",
  "SENHA_RECUPERACAO_PEDIDA", "WEBHOOK_REJEITADO"];
async function podarAuditoria(dias = RETENCAO_AUDITORIA_DIAS) {
  const limiteData = new Date(Date.now() - dias * 864e5).toISOString(), marcas = AUDITORIA_ROTINA.map(() => "?").join(",");
  let total = 0;
  for (let i = 0; i < 100; i++) {
    const r = await run("DELETE FROM audit_logs WHERE id IN (SELECT id FROM audit_logs WHERE quando<? AND acao IN (" + marcas + ") LIMIT 5000)", [limiteData, ...AUDITORIA_ROTINA]);
    total += r.changes; if (r.changes < 5000) break;
  }
  return total;
}
const fechar = () => pool.end();

async function audit(uid, acao, detalhe, ip) {
  await run("INSERT INTO audit_logs(quando,user_id,acao,detalhe,ip) VALUES(?,?,?,?,?)", [agora(), uid || null, acao, detalhe ? String(detalhe).slice(0, 300) : null, ip || null]);
  if (ACOES_COM_ALERTA.has(acao)) depoisDoCommit(() => require("./alertas").enviar(acao, detalhe)); // e-mail para a administração
}
async function notificar(uid, titulo, texto) {
  await run("INSERT INTO notifications(user_id,titulo,texto,criado_em) VALUES(?,?,?,?)", [uid, titulo, texto, agora()]);
}
/* Versão barata para rotas de leitura: só entra na transação (e na trava de escrita) quando existe mesmo algo vencido.
   Antes, TODA chamada a /api/estado e /api/pedidos disputava a trava global de escrita. */
async function liberarSeVencido() {
  // Mesmas duas condições de liberar(): pedido sem Order vencido OU reserva órfã de pedido já finalizado.
  // A varredura Pix roda a cada 5 s; sem esta checagem ela tomava a trava global de escrita toda vez.
  const r = await get(`SELECT EXISTS(SELECT 1 FROM pedidos WHERE status='PENDING' AND mp_order_id IS NULL AND mp_creation_uncertain=0 AND expira_em<?)
    OR EXISTS(SELECT 1 FROM reservas r JOIN pedidos p ON p.id=r.pedido_id WHERE p.status<>'PENDING') AS pendente`, [Date.now()]);
  if (r && r.pendente) await tx(() => liberar());
}
const ping = () => get("SELECT 1 ok");
/* Libera reservas de pedidos vencidos. Chamar DENTRO de uma transação (ou via tx(() => liberar())). */
async function liberar() {
  await run("UPDATE pedidos SET status='EXPIRED', atualizado_em=? WHERE status='PENDING' AND mp_order_id IS NULL AND mp_creation_uncertain=0 AND expira_em<?", [agora(), Date.now()]);
  await run("DELETE FROM reservas WHERE pedido_id IN (SELECT id FROM pedidos WHERE status<>'PENDING')");
}
const ACOES_COM_ALERTA = new Set(["MFA_BLOQUEADO", "PIX_CRIACAO_INCERTA", "PIX_CRIACAO_RECUSADA", "PAGAMENTO_IGNORADO",
  "PAGAMENTO_TARDIO_REEMBOLSAR", "PAGAMENTO_CONTA_SUSPENSA", "PAGAMENTO_ESTORNADO_NO_MP", "WEBHOOK_PEDIDO_DESCONHECIDO"]);
module.exports = { depoisDoCommit, geracao, podarAuditoria, AUDITORIA_ROTINA, db, tx, comAutorizacao, iniciar, fechar, liberar, liberarSeVencido, ping, sha, agora, audit, notificar, novaSemente };
