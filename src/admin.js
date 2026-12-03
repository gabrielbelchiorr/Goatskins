/* Painel administrativo: tudo aqui exige papel ADMIN ou SUPER_ADMIN, conferido no servidor. */
const { db, tx, liberar, agora, audit, novaSemente } = require("./db");
const { Erro, RE, txt, foto } = require("./http");
const { corpoCampanha, configuracao3d, sortear } = require("./rifas");
const imagens = require("./imagens");

const rotas = [
  ["GET", /^\/api\/admin\/dashboard$/, async () => {
    const um = async sql => (await db.get(sql)).n, hoje = agora().slice(0, 10), semana = new Date(Date.now() - 7 * 864e5).toISOString();
    // Pendências operacionais primeiro: o painel abre mostrando o que exige ação.
    const agoraMs = Date.now();
    const [operacao, usuarios, verificados, sorteios, participacoes, participacoesHoje, participacoesSemana, porSorteio, ultimas] = await Promise.all([
      db.get(`SELECT
        (SELECT COALESCE(SUM(total_centavos),0) FROM pedidos WHERE status='PAID' AND COALESCE(pago_em, criado_em) >= COALESCE((SELECT v FROM settings WHERE k='receita_desde'), '')) receita_centavos,
        (SELECT v FROM settings WHERE k='receita_desde') receita_desde,
        (SELECT COUNT(*) FROM pedidos WHERE status='PENDING') pix_pendentes,
        (SELECT COUNT(*) FROM pedidos WHERE status='PENDING' AND ((mp_creation_uncertain=1 AND criado_em<=?) OR (expira_em>0 AND expira_em<=?))) pix_revisao,
        (SELECT COUNT(*) FROM pedidos WHERE status='REFUND_NEEDED') reembolsos,
        (SELECT COUNT(*) FROM pedidos WHERE status='PAID' AND mp_status IN ('refunded','charged_back')) estornos,
        (SELECT COUNT(*) FROM winners WHERE entregue_em IS NULL) entregas,
        (SELECT COUNT(*) FROM campaigns c WHERE c.archived=0 AND c.status<>'DRAWN'
          AND EXISTS(SELECT 1 FROM tickets t WHERE t.campaign_id=c.id)
          AND (c.status='CLOSED' OR (SELECT COUNT(*) FROM tickets t WHERE t.campaign_id=c.id) >= c.max)) prontos_para_sorteio`,
        [new Date(agoraMs - 5 * 60000).toISOString(), agoraMs - 15 * 60000]),
      um("SELECT COUNT(*) n FROM users WHERE status!='DELETED'"),
      um("SELECT COUNT(*) n FROM users WHERE email_verificado=1 AND status='ACTIVE'"),
      db.all("SELECT status, COUNT(*) n FROM campaigns GROUP BY status"),
      um("SELECT COUNT(*) n FROM tickets"),
      db.get("SELECT COUNT(*) n FROM tickets WHERE criado_em>=?", [hoje]),
      db.get("SELECT COUNT(*) n FROM tickets WHERE criado_em>=?", [semana]),
      db.all("SELECT c.id, c.premio, c.max, c.status, COUNT(t.id) escolhidos FROM campaigns c LEFT JOIN tickets t ON t.campaign_id=c.id GROUP BY c.id ORDER BY c.id DESC"),
      db.all("SELECT t.n, t.criado_em, c.premio, u.nome, u.email FROM tickets t JOIN campaigns c ON c.id=t.campaign_id JOIN users u ON u.id=t.user_id ORDER BY t.id DESC LIMIT 10")
    ]);
    const o = operacao || {};
    return {
      operacao: { receita: (o.receita_centavos || 0) / 100, receita_desde: o.receita_desde || null, pix_pendentes: o.pix_pendentes || 0, pix_revisao: o.pix_revisao || 0,
        reembolsos: o.reembolsos || 0, estornos: o.estornos || 0, entregas: o.entregas || 0, prontos_para_sorteio: o.prontos_para_sorteio || 0 },
      usuarios, verificados, sorteios, participacoes,
      hoje: participacoesHoje.n, semana: participacoesSemana.n, porSorteio, ultimas,
      origens: await require("./origem").resumo()
    };
  }, "admin"],
  ["GET", /^\/api\/admin\/usuarios$/, () => db.all("SELECT id, nome, email, role, status, email_verificado, criado_em FROM users ORDER BY id DESC LIMIT 200"), "admin"],
  ["PUT", /^\/api\/admin\/usuarios\/(\d+)\/status$/, async ctx => {
    await tx(async () => {
      const id = Number(ctx.params[0]), st = ctx.body.status, alvo = await db.get("SELECT role FROM users WHERE id=?", [id]);
      if (!alvo) throw new Erro("Usuário não encontrado.", 404);
      if (!["ACTIVE", "SUSPENDED"].includes(st)) throw new Erro("Status inválido.");
      if (id === ctx.user.id || alvo.role === "SUPER_ADMIN") throw new Erro("Você não pode alterar esta conta.", 403);
      if (alvo.role === "ADMIN" && ctx.user.role !== "SUPER_ADMIN") throw new Erro("Apenas o SUPER_ADMIN altera administradores.", 403);
      await db.run("UPDATE users SET status=?, atualizado_em=? WHERE id=? AND status!='DELETED'", [st, agora(), id]);
      if (st === "SUSPENDED") await db.run("DELETE FROM sessions WHERE user_id=?", [id]);
      await audit(ctx.user.id, "USUARIO_STATUS", "usuário " + id + " -> " + st, ctx.ip);
    });
    return { ok: true };
  }, "admin"],
  ["PUT", /^\/api\/admin\/usuarios\/(\d+)\/papel$/, async ctx => { // somente SUPER_ADMIN promove/rebaixa
    await tx(async () => {
      const id = Number(ctx.params[0]), papel = ctx.body.role, alvo = await db.get("SELECT role FROM users WHERE id=?", [id]);
      if (!alvo) throw new Erro("Usuário não encontrado.", 404);
      if (!["USER", "ADMIN"].includes(papel)) throw new Erro("Papel inválido.");
      if (id === ctx.user.id || alvo.role === "SUPER_ADMIN") throw new Erro("Você não pode alterar esta conta.", 403);
      await db.run("UPDATE users SET role=?, atualizado_em=? WHERE id=?", [papel, agora(), id]);
      await db.run("DELETE FROM sessions WHERE user_id=?", [id]);
      await audit(ctx.user.id, "USUARIO_PAPEL", "usuário " + id + " -> " + papel, ctx.ip);
    });
    return { ok: true };
  }, "super"],
  /* Filtro por ação (?acao=LOGIN_FALHA) e paginação por cursor (?antes=<id>): eventos antigos
     continuam alcançáveis mesmo que algo gere muitas linhas recentes. */
  ["GET", /^\/api\/admin\/logs$/, ctx => {
    const acao = typeof ctx.query.acao === "string" && /^[A-Z_]{1,40}$/.test(ctx.query.acao) ? ctx.query.acao : null;
    const antes = typeof ctx.query.antes === "string" && /^\d{1,15}$/.test(ctx.query.antes) ? Number(ctx.query.antes) : null;
    const filtros = [], args = [];
    if (acao) { filtros.push("l.acao=?"); args.push(acao); }
    if (antes) { filtros.push("l.id<?"); args.push(antes); }
    return db.all("SELECT l.id, l.quando, l.acao, l.detalhe, l.ip, u.email FROM audit_logs l LEFT JOIN users u ON u.id=l.user_id" +
      (filtros.length ? " WHERE " + filtros.join(" AND ") : "") + " ORDER BY l.id DESC LIMIT 150", args);
  }, "admin"],
  ["GET", /^\/api\/admin\/campanhas\/(\d+)\/participantes$/, ctx =>
    db.all("SELECT t.n, t.criado_em, u.nome, u.email FROM tickets t JOIN users u ON u.id=t.user_id WHERE t.campaign_id=? ORDER BY t.n", [Number(ctx.params[0])]), "admin"],
  ["GET", /^\/api\/admin\/campanhas\/(\d+)$/, async ctx => {
    const id = Number(ctx.params[0]);
    const c = await db.get("SELECT id,premio,desgaste,descricao,valor,cor,max,max_por_usuario,preco_centavos,status,viewer_3d,viewer_3d_pendente,inspect_link FROM campaigns WHERE id=?", [id]);
    if (!c) throw new Erro("Sorteio não encontrado.", 404);
    const { preco_centavos, inspect_link, viewer_3d_pendente, ...dados } = c;
    const foto = await imagens.comoDataUri(imagens.chaveCampanha(id), imagens.legadoCampanha(id)); // o formulário de edição continua recebendo o data URI
    return { ...dados, foto, ...configuracao3d(c), preco_numero: preco_centavos / 100 };
  }, "admin"],
  ["POST", /^\/api\/admin\/campanhas$/, async ctx => {
    const d = corpoCampanha(ctx.body, false), s = novaSemente(); // o compromisso (hash da semente) já nasce público
    await tx(async () => {
      const id = await db.insert("INSERT INTO campaigns(premio,desgaste,descricao,valor,cor,fim,max,max_por_usuario,foto,seed,commit_hash,criado_por,criado_em,preco_centavos,viewer_3d,viewer_3d_pendente) VALUES(?,?,?,?,?,?,?,?,'',?,?,?,?,?,?::jsonb,?)",
        [d.premio, d.desgaste, d.descricao, d.valor, d.cor, d.fim, d.max, d.max_por_usuario, s.seed, s.commit, ctx.user.id, agora(), d.preco_centavos, d.viewer_3d ? JSON.stringify(d.viewer_3d) : null, d.viewer_3d_pendente]);
      if (d.foto) await imagens.gravar(imagens.chaveCampanha(id), d.foto);   // a foto fica na tabela imagens, não na linha do sorteio
      await audit(ctx.user.id, "SORTEIO_CRIADO", d.premio, ctx.ip);
    });
    return { ok: true };
  }, "admin"],
  ["PUT", /^\/api\/admin\/campanhas\/(\d+)$/, async ctx => {
    const id = Number(ctx.params[0]), d = corpoCampanha(ctx.body, true);
    // dentro de tx: a mesma trava de escrita dos pedidos. Antes, o admin podia mudar preço/vagas no meio de uma compra (ler, conferir e gravar sem trava).
    await tx(async () => {
      await liberar();
      const ant = await db.get("SELECT status, preco_centavos, viewer_3d, viewer_3d_pendente FROM campaigns WHERE id=?", [id]);
      if (!ant) throw new Erro("Sorteio não encontrado.", 404);
      if (ant.status === "DRAWN") throw new Erro("Sorteio já realizado não pode ser editado.");
      const total = await db.get("SELECT COUNT(*) n, COALESCE(MAX(n),0) m FROM tickets WHERE campaign_id=?", [id]);
      const reservado = await db.get("SELECT COUNT(*) n, COALESCE(MAX(n),0) m FROM reservas WHERE campaign_id=?", [id]);
      if (d.preco_centavos !== ant.preco_centavos && (total.n || (await db.get("SELECT COUNT(*) n FROM pedidos WHERE campaign_id=? AND status IN ('PENDING','PAID')", [id])).n))
        throw new Erro("Não é possível mudar o preço depois que há números vendidos ou pedidos em andamento.");
      if (d.max < Math.max(total.m, reservado.m)) throw new Erro("Já existem números escolhidos ou reservados até o " + Math.max(total.m, reservado.m) + "; as vagas não podem ser menores.");
      const viewer = d.viewer_3d === undefined ? ant.viewer_3d : d.viewer_3d;
      await db.run("UPDATE campaigns SET premio=?,desgaste=?,descricao=?,valor=?,cor=?,fim=?,max=?,max_por_usuario=?,preco_centavos=?,viewer_3d=?::jsonb,viewer_3d_pendente=? WHERE id=?",
        [d.premio, d.desgaste, d.descricao, d.valor, d.cor, d.fim, d.max, d.max_por_usuario, d.preco_centavos,
          viewer ? JSON.stringify(viewer) : null, d.viewer_3d_pendente === undefined ? ant.viewer_3d_pendente : d.viewer_3d_pendente, id]);
      if (d.foto !== undefined) { // foto nova ou removida: vale a tabela imagens; a cópia antiga da linha é zerada para não voltar
        await imagens.gravar(imagens.chaveCampanha(id), d.foto);
        await db.run("UPDATE campaigns SET foto='' WHERE id=? AND foto<>''", [id]);
      }
      await audit(ctx.user.id, "SORTEIO_EDITADO", "campanha " + id, ctx.ip);
    });
    return { ok: true };
  }, "admin"],
  ["DELETE", /^\/api\/admin\/campanhas\/(\d+)$/, async ctx => {
    const id = Number(ctx.params[0]);
    await tx(async () => { // verificar e apagar na mesma transação: ninguém compra entre uma coisa e outra
      const c = await db.get("SELECT status FROM campaigns WHERE id=?", [id]);
      if (!c) throw new Erro("Sorteio não encontrado.", 404);
      if (c.status === "DRAWN") throw new Erro("Sorteio realizado fica guardado no histórico e não pode ser excluído.");
      if ((await db.get("SELECT (SELECT COUNT(*) FROM tickets WHERE campaign_id=?) + (SELECT COUNT(*) FROM pedidos WHERE campaign_id=?) n", [id, id])).n) throw new Erro("Este sorteio já tem participantes ou pedidos. Encerre-o em vez de excluir.");
      await db.run("DELETE FROM campaigns WHERE id=?", [id]); await imagens.gravar(imagens.chaveCampanha(id), ""); await audit(ctx.user.id, "SORTEIO_EXCLUIDO", "campanha " + id, ctx.ip);
    });
    return { ok: true };
  }, "admin"],
  /* Arquivar mantém campaigns, pedidos, logs e histórico; só esconde a campanha da vitrine.
     A restrição a CLOSED/zero participantes evita esconder sorteios em andamento e sorteios de verdade. */
  ["GET", /^\/api\/admin\/campanhas\/arquivadas$/, () =>
    db.all(`SELECT c.id, c.premio, c.status, c.max,
      (SELECT COUNT(*) FROM tickets t WHERE t.campaign_id=c.id) total,
      (SELECT COUNT(*) FROM pedidos p WHERE p.campaign_id=c.id) pedidos
      FROM campaigns c WHERE c.archived=1 ORDER BY c.id DESC`), "admin"],
  ["POST", /^\/api\/admin\/campanhas\/(\d+)\/arquivar$/, async ctx => {
    const id = Number(ctx.params[0]);
    await tx(async () => {
      await liberar(); // encerra reservas vencidas antes da checagem
      const c = await db.get("SELECT status, archived FROM campaigns WHERE id=?", [id]);
      if (!c) throw new Erro("Sorteio não encontrado.", 404);
      if (c.archived) return; // operação idempotente
      if (c.status !== "CLOSED") throw new Erro("Encerre as inscrições antes de arquivar o sorteio.", 409);
      if ((await db.get("SELECT COUNT(*) n FROM tickets WHERE campaign_id=?", [id])).n)
        throw new Erro("Este sorteio tem participantes. Ele não pode ser arquivado por esta opção.", 409);
      if ((await db.get("SELECT COUNT(*) n FROM reservas WHERE campaign_id=?", [id])).n)
        throw new Erro("Há números reservados. Aguarde a conclusão ou o vencimento dos pedidos.", 409);
      if ((await db.get("SELECT COUNT(*) n FROM pedidos WHERE campaign_id=? AND status IN ('PENDING','PAID','REFUND_NEEDED')", [id])).n)
        throw new Erro("Existem pagamentos pendentes, confirmados ou reembolsos a resolver. Não é seguro arquivar ainda.", 409);
      await db.run("UPDATE campaigns SET archived=1 WHERE id=? AND archived=0", [id]);
      await audit(ctx.user.id, "SORTEIO_ARQUIVADO", "campanha " + id, ctx.ip);
    });
    return { ok: true };
  }, "admin"],
  ["POST", /^\/api\/admin\/campanhas\/(\d+)\/desarquivar$/, async ctx => {
    const id = Number(ctx.params[0]);
    await tx(async () => {
      const c = await db.get("SELECT status, archived FROM campaigns WHERE id=?", [id]);
      if (!c) throw new Erro("Sorteio não encontrado.", 404);
      if (!c.archived) return;
      if (c.status !== "CLOSED") throw new Erro("Só é possível restaurar campanhas encerradas.", 409);
      await db.run("UPDATE campaigns SET archived=0 WHERE id=? AND archived=1", [id]);
      await audit(ctx.user.id, "SORTEIO_DESARQUIVADO", "campanha " + id, ctx.ip);
    });
    return { ok: true };
  }, "admin"],
  ["POST", /^\/api\/admin\/campanhas\/(\d+)\/encerrar$/, async ctx => {
    const id = Number(ctx.params[0]);
    // Mesma trava de inscrições e reservas: o fechamento não ultrapassa uma compra em andamento.
    await tx(async () => {
      const r = await db.run("UPDATE campaigns SET status='CLOSED' WHERE id=? AND status='OPEN'", [id]);
      if (!r.changes) throw new Erro("Só é possível encerrar sorteios abertos.");
      await audit(ctx.user.id, "SORTEIO_ENCERRADO", "campanha " + id, ctx.ip);
    });
    return { ok: true };
  }, "admin"],
  ["POST", /^\/api\/admin\/campanhas\/(\d+)\/sortear$/, ctx => sortear(Number(ctx.params[0]), ctx.user.id, ctx.ip), "admin"],
  ["GET", /^\/api\/admin\/ganhadores$/, () => db.all("SELECT w.campaign_id id, c.premio, w.n, w.sorteado_em, w.entregue_em, u.nome, u.email, u.telefone FROM winners w JOIN campaigns c ON c.id=w.campaign_id JOIN users u ON u.id=w.user_id ORDER BY w.sorteado_em DESC NULLS LAST, w.campaign_id DESC LIMIT 100"), "admin"],
  ["POST", /^\/api\/admin\/campanhas\/(\d+)\/entregar$/, async ctx => {
    const id = Number(ctx.params[0]);
    await tx(async () => {
      const r = await db.run("UPDATE winners SET entregue_em=?, entregue_por=? WHERE campaign_id=? AND entregue_em IS NULL", [agora(), ctx.user.id, id]);
      if (!r.changes) throw new Erro("Sorteio sem ganhador ou já entregue.");
      await audit(ctx.user.id, "PREMIO_ENTREGUE", "campanha " + id, ctx.ip);
    });
    return { ok: true };
  }, "admin"],
  ["PUT", /^\/api\/admin\/visual$/, async ctx => {
    const b = ctx.body, cores = {};
    ["gold", "copper", "slate", "navy"].forEach(k => { if (!RE.hex.test(b.cores && b.cores[k])) throw new Erro("Cor inválida."); cores[k] = b.cores[k]; });
    const v = { titulo: txt(b.titulo, 80, 1), sub: txt(b.sub || "", 200), cores }; // o banner fica na tabela imagens
    const banner = b.banner === undefined ? undefined : foto(b.banner, 3e6);
    await tx(async () => {
      if (banner !== undefined) await imagens.gravar(imagens.CHAVE_BANNER, banner);
      else if (!(await db.get("SELECT 1 existe FROM imagens WHERE chave=?", [imagens.CHAVE_BANNER]))) {
        // banner antigo que a migração não copiou: copia agora, antes de o JSON novo (sem banner) substituir o antigo
        const antigo = await imagens.legadoBanner();
        let valido = ""; try { valido = foto(antigo, 3e6); } catch (_) { /* banner antigo inválido: fica de fora */ }
        if (valido) await imagens.gravar(imagens.CHAVE_BANNER, valido);
      }
      await db.run("INSERT INTO settings(k,v) VALUES('visual',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", [JSON.stringify(v)]);
      await audit(ctx.user.id, "VISUAL_ATUALIZADO", null, ctx.ip);
    });
    return { ok: true };
  }, "admin"]
];
module.exports = { rotas };
