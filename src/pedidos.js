/* Pedidos e pagamentos (Pix via Mercado Pago Orders API).
   Regras de ouro:
   1. O servidor calcula o preço a partir do banco. O navegador só diz QUAIS números quer.
   2. Reservar números e criar o pedido acontece numa transação só (BEGIN IMMEDIATE + chaves únicas).
   3. Um pedido só vira PAID depois que o servidor CONSULTA o Mercado Pago e confere status, valor e referência.
      O webhook apenas "avisa que algo mudou": o que vale é a resposta da API do Mercado Pago.
   4. Tudo é idempotente: a mesma notificação 10 vezes produz o mesmo resultado de 1 vez. */
const crypto = require("node:crypto");
const cfg = require("./config"), mp = require("./mercadopago"), mail = require("./mail");
const { db, sha, agora, tx, audit, notificar, liberar, liberarSeVencido } = require("./db");
const { Erro, inteiro, limite, chaveIp } = require("./http");

const MAX_PENDENTES = 3;                                   // pedidos Pix abertos por pessoa (evita "segurar" números sem pagar)
// Alert only: never release a possibly payable order merely because time passed.
function precisaRevisao(p, now = Date.now()) {
  if (p.status !== 'PENDING') return false;
  return (Number(p.mp_creation_uncertain) === 1 && now - Date.parse(p.criado_em) >= 5 * 60000) ||
    (Number(p.expira_em) > 0 && now - Number(p.expira_em) >= 15 * 60000);
}
const centavos = v => {
  const s = String(v); if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(s)) return NaN;
  const [a,b = ''] = s.split('.'); return Number(a) * 100 + Number(b.padEnd(2,'0'));
};
const RE_PUBLIC = /^[a-f0-9]{32}$/, RE_MP_ID = /^ORD[A-Za-z0-9]{10,60}$/;
const HOST_OK = /^https:\/\/([a-z0-9-]+\.)*(mercadopago\.com(\.br)?|mercadolibre\.com)\//i;
const B64 = /^[A-Za-z0-9+/]+=*$/;
// JSON keeps attacker-controlled webhook fields inside one record, without logging headers or bodies.
const logWebhook = (nivel, evento, campos = {}) => console[nivel](JSON.stringify({area:'webhook', evento, ...campos}));
/* BR Code do Pix termina em "6304" + CRC16-CCITT (poli 0x1021, inicial 0xFFFF) calculado sobre todo o texto anterior, inclusive o "6304". */
function crc16(txt) { let c = 0xFFFF; for (const b of Buffer.from(txt, "utf8")) { c ^= b << 8; for (let i = 0; i < 8; i++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF; } return c.toString(16).toUpperCase().padStart(4, "0"); }
const brcodeOk = q => typeof q === "string" && q.length > 20 && q.startsWith("000201") && q.slice(-8, -4) === "6304" && crc16(q.slice(0, -4)) === q.slice(-4).toUpperCase();

const publico = p => ({
  id: p.public_id, campanha: p.campaign_id, premio: p.premio, numeros: JSON.parse(p.numeros), total: p.total_centavos / 100,
  status: p.status, expira_em: p.expira_em, criado_em: p.criado_em, pago_em: p.pago_em,
  pix: p.status === "PENDING" && p.expira_em > Date.now() && p.qr_code ? { qr_code: p.qr_code, qr_code_base64: p.qr_code_base64, ticket_url: p.ticket_url } : null });
const SEL = "SELECT p.*, c.premio FROM pedidos p JOIN campaigns c ON c.id=p.campaign_id";

/* Interpreta a Order devolvida pelo Mercado Pago. Retorna { estado: PAGO|FALHOU|PENDENTE, novo?, motivo? } */
function interpretar(o, p) {
  const pg = o && o.transactions && Array.isArray(o.transactions.payments) ? o.transactions.payments[0] : null;
  if (!o || o.id !== p.mp_order_id || o.external_reference !== p.public_id) return { estado: "PENDENTE", motivo: "referência diferente" };
  if ((o.currency_id && o.currency_id !== "BRL") || (pg && pg.payment_method && pg.payment_method.id !== "pix") || (o.transactions && Array.isArray(o.transactions.payments) && o.transactions.payments.length !== 1)) return { estado: "PENDENTE", motivo: "moeda ou método divergente" };
  if (o.status === "processed" && o.status_detail === "accredited" && pg && pg.status === "processed") {
    const pago = o.total_paid_amount !== undefined ? o.total_paid_amount : pg.paid_amount;
    if (pago === undefined || centavos(o.total_amount) !== p.total_centavos || centavos(pago) !== p.total_centavos)
      return { estado: "PENDENTE", motivo: "valor divergente ou ausente" };      // nunca marca como pago com valor diferente
    return { estado: "PAGO" };
  }
  const st = String(o.status || ""), ps = pg ? String(pg.status || "") : "";
  const ruim = ["canceled", "expired", "failed"];
  if (ruim.includes(st) || ruim.includes(ps)) return { estado: "FALHOU", novo: { canceled: "CANCELED", expired: "EXPIRED", failed: "FAILED" }[ruim.includes(st) ? st : ps] };
  return { estado: "PENDENTE" };                                                 // action_required, created, processing... NÃO é pago
}

/* Aplica o resultado no banco. Idempotente. Retorna o status final do pedido. */
async function aplicar(pedidoId, o) {
  const r = await aplicarNoBanco(pedidoId, o);
  if (r.confirmouAgora) await avisarPagamento(r.confirmouAgora); // e-mail só DEPOIS do commit e nunca derruba o webhook
  return r.status;
}
async function avisarPagamento(p) {
  try {
    const u = await db.get("SELECT nome, email FROM users WHERE id=?", [p.user_id]);
    if (u && u.email) mail.enviar(u.email, "Pagamento confirmado - GOATSKINS", "Olá, " + u.nome + "!\n\nRecebemos o seu Pix. Seus números estão garantidos: " + JSON.parse(p.numeros).join(", ") + ".\nAcompanhe em \"Meus bilhetes\": " + cfg.APP_URL + "\n\nPedido: " + p.public_id.slice(0, 8).toUpperCase());
  } catch (e) { console.error("e-mail de pagamento:", e.message); }
}
function aplicarNoBanco(pedidoId, o) {
  return tx(async () => {
    await liberar();
    const p = await db.get("SELECT * FROM pedidos WHERE id=?", [pedidoId]), r = interpretar(o, p), agoraIso = agora();
    if (p.status === "PAID" || p.status === "REFUND_NEEDED" || p.status === "REFUNDED") {
      // Estorno/chargeback depois da confirmação: os números continuam no sorteio (não se altera um
      // resultado por decisão automática), mas o pedido fica marcado para a revisão administrativa.
      // Registrado uma vez por mudança de estado, e só para a Order deste pedido.
      if (p.status === "PAID" && o && o.id === p.mp_order_id && ["refunded", "charged_back"].includes(o.status) && p.mp_status !== o.status) {
        await db.run("UPDATE pedidos SET mp_status=?, atualizado_em=? WHERE id=? AND status='PAID'", [o.status, agoraIso, p.id]);
        await audit(p.user_id, "PAGAMENTO_ESTORNADO_NO_MP", "pedido " + p.id + " (" + o.status + ")");
      }
      return { status: p.status };
    }
    if (r.motivo) await audit(p.user_id, "PAGAMENTO_IGNORADO", "pedido " + p.id + ": " + r.motivo);
    if (r.estado === "PENDENTE") { await db.run("UPDATE pedidos SET mp_status=?, atualizado_em=? WHERE id=?", [String(o && o.status || "").slice(0, 40), agoraIso, p.id]); return { status: p.status }; }
    if (r.estado === "FALHOU") {
      if (p.status === "PENDING") {
        // O cancelamento feito ao fim da janela vira EXPIRED (um cancelamento antecipado continua CANCELED).
        const novoStatus = r.novo === "CANCELED" && Number(p.expira_em) <= Date.now() ? "EXPIRED" : r.novo;
        await db.run("UPDATE pedidos SET status=?, mp_status=?, atualizado_em=? WHERE id=?", [novoStatus, String(o.status || "").slice(0, 40), agoraIso, p.id]);
        await db.run("DELETE FROM reservas WHERE pedido_id=?", [p.id]);
        await notificar(p.user_id, "Pagamento não concluído", "O Pix do seu pedido não foi concluído e os números foram liberados.");
      }
      return { status: (await db.get("SELECT status FROM pedidos WHERE id=?", [p.id])).status };
    }
    /* PAGO: confirmar os números */
    const nums = JSON.parse(p.numeros), c = await db.get("SELECT status FROM campaigns WHERE id=?", [p.campaign_id]);
    // Conta suspensa depois de gerar o Pix: o dinheiro entrou, mas a pessoa não pode passar a concorrer.
    // Os números voltam a ficar livres e o pedido vai para reembolso, como no pagamento tardio.
    const dono = await db.get("SELECT status FROM users WHERE id=?", [p.user_id]);
    if (!dono || dono.status !== "ACTIVE") {
      await db.run("DELETE FROM reservas WHERE pedido_id=?", [p.id]);
      await db.run("UPDATE pedidos SET status='REFUND_NEEDED', mp_status='processed', atualizado_em=?, pago_em=? WHERE id=?", [agoraIso, agoraIso, p.id]);
      await audit(p.user_id, "PAGAMENTO_CONTA_SUSPENSA", "pedido " + p.id + " pago com a conta " + (dono ? dono.status : "inexistente") + "; reembolsar");
      if (dono) await notificar(p.user_id, "Pagamento recebido", "Sua conta está suspensa, então os números não foram confirmados. O valor será devolvido; fale com o suporte.");
      return { status: "REFUND_NEEDED" };
    }
    const aindaReservado = (await db.get("SELECT COUNT(*) n FROM reservas WHERE pedido_id=?", [p.id])).n === nums.length;
    if (!aindaReservado) { // a reserva venceu antes do pagamento chegar: só vende se os números continuam livres
      let ocupado = !c || c.status !== "OPEN";
      // pagamento tardio também não pode furar o limite de números por pessoa (a pessoa pode ter feito outros pedidos depois que este venceu)
      if (!ocupado) {
        const ja = (await db.get("SELECT COUNT(*) n FROM tickets WHERE campaign_id=? AND user_id=?", [p.campaign_id, p.user_id])).n;
        const res = (await db.get("SELECT COUNT(*) n FROM reservas r JOIN pedidos q ON q.id=r.pedido_id WHERE r.campaign_id=? AND q.user_id=?", [p.campaign_id, p.user_id])).n;
        const lim = await db.get("SELECT max_por_usuario m, max FROM campaigns WHERE id=?", [p.campaign_id]);
        if (ja + res + nums.length > lim.m || nums.some(n => n > lim.max)) ocupado = true;
      }
      for (const n of nums) {
        if (ocupado) break;
        if (await db.get("SELECT 1 FROM tickets WHERE campaign_id=? AND n=?", [p.campaign_id, n]) || await db.get("SELECT 1 FROM reservas WHERE campaign_id=? AND n=?", [p.campaign_id, n])) ocupado = true;
      }
      if (ocupado) {
        await db.run("UPDATE pedidos SET status='REFUND_NEEDED', mp_status='processed', atualizado_em=?, pago_em=? WHERE id=?", [agoraIso, agoraIso, p.id]);
        await audit(p.user_id, "PAGAMENTO_TARDIO_REEMBOLSAR", "pedido " + p.id + " pago após a reserva vencer e os números não estão mais livres");
        await notificar(p.user_id, "Pagamento recebido após o prazo", "Os números do seu pedido já não estavam disponíveis. O valor será devolvido; fale com o suporte se precisar.");
        return { status: "REFUND_NEEDED" };
      }
    }
    try { for (const n of nums) await db.run("INSERT INTO tickets(campaign_id,user_id,n,criado_em) VALUES(?,?,?,?)", [p.campaign_id, p.user_id, n, agoraIso]); }
    catch (e) { if (e.code !== "23505") throw e; throw new Erro("Conflito ao confirmar números.", 409); } // 23505 = UNIQUE violada; desfaz a transação inteira
    await db.run("DELETE FROM reservas WHERE pedido_id=?", [p.id]);
    await db.run("UPDATE pedidos SET status='PAID', mp_status='processed', pago_em=?, atualizado_em=? WHERE id=?", [agoraIso, agoraIso, p.id]);
    await audit(p.user_id, "PAGAMENTO_CONFIRMADO", "pedido " + p.id + " números " + nums.join(","));
    await notificar(p.user_id, "Pagamento confirmado!", "Seus números estão garantidos: " + nums.join(", ") + ".");
    return { status: "PAID", confirmouAgora: p };
  });
}

async function registrarOrder(pedidoId, o) {
  const pm = o && o.transactions && o.transactions.payments && o.transactions.payments[0] && o.transactions.payments[0].payment_method || {};
  if (!RE_MP_ID.test(String(o.id || ""))) throw new Error("resposta sem id de order");
  // Diagnóstico do Pix (sem segredos e sem o código completo): mostra o que o Mercado Pago devolveu e se o "copia e cola" é um BR Code íntegro.
  console.log("[pix] order criada status=" + String(o.status || "").slice(0, 30) + " detalhe=" + String(o.status_detail || "").slice(0, 40) + " metodo=" + String(pm.id || "?").slice(0, 20) +
    " qr_tamanho=" + (typeof pm.qr_code === "string" ? pm.qr_code.length : "AUSENTE") + " qr_crc_ok=" + brcodeOk(pm.qr_code) + " qr_inicio=" + (typeof pm.qr_code === "string" ? pm.qr_code.slice(0, 14) : "-"));
  await db.run("UPDATE pedidos SET mp_creation_uncertain=0, mp_order_id=?, mp_status=?, qr_code=?, qr_code_base64=?, ticket_url=?, atualizado_em=? WHERE id=?", [
    o.id, String(o.status || "").slice(0, 40), typeof pm.qr_code === "string" && pm.qr_code.length < 1500 ? pm.qr_code : null,
    typeof pm.qr_code_base64 === "string" && pm.qr_code_base64.length < 40000 && B64.test(pm.qr_code_base64) ? pm.qr_code_base64 : null,
    typeof pm.ticket_url === "string" && HOST_OK.test(pm.ticket_url) ? pm.ticket_url : null, agora(), pedidoId]);
}

/* O prazo de RESERVA_MS pode ser 5 minutos, mas o Pix do MP fica pagável por pelo menos 30.
   Por isso NUNCA liberamos números de uma Order real antes de confirmar cancelamento
   na API, ou pagamento. Se o MP estiver offline, a reserva segue bloqueada e tentamos de novo.
   Isso evita vender o mesmo número para duas pessoas. */
/* Recusa definitiva do Mercado Pago (4xx que não seja timeout/conflito/limite): a Order não foi criada.
   Manter o pedido "incerto" prenderia a reserva para sempre e impediria o sorteio. */
const recusaDefinitiva = e => Number.isInteger(e && e.status) && e.status >= 400 && e.status < 500 && ![408, 409, 429].includes(e.status);
async function falharCriacao(pedidoId, uid, ip, status) {
  return tx(async () => {
    const r = await db.run("UPDATE pedidos SET status='FAILED', mp_creation_uncertain=0, atualizado_em=? WHERE id=? AND status='PENDING' AND mp_order_id IS NULL AND mp_creation_uncertain=1", [agora(), pedidoId]);
    if (!r.changes) return false;
    await db.run("DELETE FROM reservas WHERE pedido_id=?", [pedidoId]);
    await audit(uid, "PIX_CRIACAO_RECUSADA", "pedido " + pedidoId + " HTTP " + status, ip);
    if (uid) await notificar(uid, "Pix não gerado", "O Mercado Pago recusou gerar o Pix do seu pedido. Nenhuma cobrança foi feita e os números foram liberados.");
    return true;
  });
}
let varreduraAtiva = null;
async function finalizarVencidos() {
  if (!mp.configurado()) return;
  if (varreduraAtiva) return varreduraAtiva;
  varreduraAtiva = (async () => {
    // Retry identical creation with the original idempotency key; ambiguous outcomes never release numbers.
    // ORDER BY atualizado_em: uma falha empurra o pedido para o fim da fila, então 10 pedidos que
    // falham sempre não impedem que os mais novos sejam tentados.
    const incertos = await db.all("SELECT p.id,p.public_id,p.total_centavos,p.user_id,u.email FROM pedidos p JOIN users u ON u.id=p.user_id WHERE p.status='PENDING' AND p.mp_creation_uncertain=1 AND p.mp_order_id IS NULL AND p.criado_em<? ORDER BY p.atualizado_em, p.id LIMIT 10", [new Date(Date.now()-20000).toISOString()]);
    for (const p of incertos) {
      try { await registrarOrder(p.id, await mp.criarOrder({ref:p.public_id,totalCentavos:p.total_centavos,email:p.email})); }
      catch (e) {
        if (recusaDefinitiva(e)) { await falharCriacao(p.id, p.user_id, null, e.status).catch(x => console.error('[pix] falha ao encerrar pedido recusado '+p.id+': '+x.message)); continue; }
        console.error('[pix] criação ainda incerta: pedido '+p.id);
        await db.run("UPDATE pedidos SET atualizado_em=? WHERE id=? AND status='PENDING'", [agora(), p.id]).catch(() => {});
      }
    }
    const lista = await db.all("SELECT id, public_id, mp_order_id FROM pedidos WHERE status='PENDING' AND expira_em<? AND mp_order_id IS NOT NULL ORDER BY expira_em LIMIT 10", [Date.now()]);
    for (const p of lista) {
      try {
        // Reconciliar primeiro: se o pagamento aconteceu no limite, não cancelar um pagamento confirmado.
        let order = await mp.buscarOrder(p.mp_order_id);
        const status = await aplicar(p.id, order);
        if (status !== "PENDING") continue;
        order = await mp.cancelarOrder(p.mp_order_id, p.public_id);
        await aplicar(p.id, order);
        // Se a API não confirmou a transição, não liberamos a reserva.
      } catch (e) {
        console.error("[pix] cancelamento/consulta pendente: pedido " + p.id + " | " + e.message);
      }
    }
    await liberarSeVencido(); // pedidos que nem chegaram a gerar Order (só toma a trava quando há o que liberar)
  })().finally(() => { varreduraAtiva = null; });
  return varreduraAtiva;
}
/* Ligada só pelo servidor (server.js main). Antes ela armava ao carregar o módulo, então o comando
   "criar-admin", rodado contra o banco de produção a partir de outra máquina, também cancelava e
   confirmava pedidos reais com a configuração de pagamento local. */
let timerVarredura = null;
function iniciarVarredura() {
  if (!timerVarredura) timerVarredura = setInterval(() => { finalizarVencidos().catch(e => console.error("varredura Pix:", e.message)); }, 5000).unref();
}

const rotas = [
  /* 1-8: o usuário escolhe os números; preço e disponibilidade vêm SEMPRE do banco */
  ["POST", /^\/api\/campanhas\/(\d+)\/pedidos$/, async ctx => {
    const u = ctx.user, campId = Number(ctx.params[0]); limite("pedido:" + u.id, 10, 6e5);
    if (!mp.configurado()) throw new Erro("Pagamentos indisponíveis no momento.", 503);
    require("./phone").exigir(u);
    finalizarVencidos().catch(e => console.error("[pix] varredura:", e.message)); // cancelamento fora da resposta do cliente
    const nums = ctx.body.numeros;
    if (!Array.isArray(nums) || !nums.length || nums.length > 100) throw new Erro("Escolha pelo menos um número.");
    const lista = [...new Set(nums.map(n => inteiro(n, 1, 100)))].sort((a,b)=>a-b); // preço, total, status e valor de qualquer outro campo do corpo são ignorados
    const publicId = crypto.randomBytes(16).toString("hex");
    const pedido = await tx(async () => {
      await liberar();
      const c = await db.get("SELECT id, premio, status, max, max_por_usuario, preco_centavos FROM campaigns WHERE id=?", [campId]); if (!c) throw new Erro("Sorteio não encontrado.", 404);
      if (c.status !== "OPEN") throw new Erro("Este sorteio não está aberto.");
      if (c.preco_centavos <= 0) throw new Erro("Este sorteio é gratuito: escolha os números direto no sorteio.");
      if (lista.some(n => n > c.max)) throw new Erro("Número fora do sorteio.");
      // Idempotência de negócio: ao repetir os mesmos números ainda pendentes, retorna a cobrança antiga.
      const anterior = await db.get("SELECT id, mp_order_id, qr_code FROM pedidos WHERE user_id=? AND campaign_id=? AND numeros=? AND status='PENDING' AND expira_em>? ORDER BY id DESC LIMIT 1", [u.id, campId, JSON.stringify(lista), Date.now()]);
      if (anterior) {
        if (!anterior.mp_order_id || !anterior.qr_code) throw new Erro("Seu Pix está sendo gerado. Aguarde alguns segundos e tente voltar ao pagamento.", 409);
        return { id: anterior.id, reutilizado: true };
      }
      if ((await db.get("SELECT COUNT(*) n FROM pedidos WHERE user_id=? AND status='PENDING'", [u.id])).n >= MAX_PENDENTES)
        throw new Erro("Você já tem pedidos Pix aguardando pagamento. Pague ou aguarde expirarem.", 429);
      const comprados = (await db.get("SELECT COUNT(*) n FROM tickets WHERE campaign_id=? AND user_id=?", [campId, u.id])).n;
      const reservados = (await db.get("SELECT COUNT(*) n FROM reservas r JOIN pedidos p ON p.id=r.pedido_id WHERE r.campaign_id=? AND p.user_id=?", [campId, u.id])).n;
      if (comprados + reservados + lista.length > c.max_por_usuario) throw new Erro("Limite de " + c.max_por_usuario + " número(s) por pessoa neste sorteio.");
      const total = c.preco_centavos * lista.length, agoraIso = agora();
      const id = await db.insert("INSERT INTO pedidos(public_id,user_id,campaign_id,numeros,total_centavos,expira_em,criado_em,atualizado_em,mp_creation_uncertain) VALUES(?,?,?,?,?,?,?,?,1)",
        [publicId, u.id, campId, JSON.stringify(lista), total, Date.now() + cfg.RESERVA_MS, agoraIso, agoraIso]);
      for (const n of lista) {
        if (await db.get("SELECT 1 FROM tickets WHERE campaign_id=? AND n=?", [campId, n])) throw new Erro("O número " + n + " já foi vendido.");
        try { await db.run("INSERT INTO reservas(campaign_id,n,pedido_id) VALUES(?,?,?)", [campId, n, id]); }   // PRIMARY KEY (campanha, número): garantia final
        catch (e) { if (e.code === "23505") throw new Erro("O número " + n + " já foi escolhido ou está reservado por outra pessoa."); throw e; } // 23505 = chave duplicada
      }
      await audit(u.id, "PEDIDO_CRIADO", "pedido " + id + " campanha " + campId + " números " + lista.join(",") + " total " + total, ctx.ip);
      return { id, total };
    });
    if (pedido.reutilizado) return publico(await db.get(SEL + " WHERE p.id=?", [pedido.id]));
    try {
      const o = await mp.criarOrder({ ref: publicId, totalCentavos: pedido.total, email: u.email });
      await registrarOrder(pedido.id, o);
    } catch (e) {
      console.error("Falha ao criar order no Mercado Pago:", e.message);
      if (recusaDefinitiva(e) && await falharCriacao(pedido.id, u.id, ctx.ip, e.status))
        throw new Erro("O Mercado Pago recusou gerar este Pix. Nenhuma cobrança foi feita e os números foram liberados. Tente novamente ou fale com o suporte.", 502);
      // Timeout is ambiguous: MP may have created the order. Keep reservations for reconciliation.
      await audit(u.id, "PIX_CRIACAO_INCERTA", "pedido " + pedido.id, ctx.ip);
      throw new Erro("Não foi possível confirmar a geração do Pix. Aguarde antes de tentar novamente; consulte Meus pedidos.", 502);
    }
    return publico(await db.get(SEL + " WHERE p.id=?", [pedido.id]));
  }, "user"],

  /* Recuperação autenticada: nunca depende de localStorage nem devolve Pix de outra pessoa. */
  ["GET", /^\/api\/pedidos\/pendente$/, async ctx => {
    finalizarVencidos().catch(e => console.error("[pix] varredura:", e.message)); await liberarSeVencido();
    const p = await db.get(SEL + " WHERE p.user_id=? AND p.status='PENDING' AND p.expira_em>? AND p.qr_code IS NOT NULL ORDER BY p.id DESC LIMIT 1", [ctx.user.id, Date.now()]);
    return p ? publico(p) : null;
  }, "user"],
  /* Pedidos do próprio usuário (nunca de outro: filtro por user_id no SQL) */
  ["GET", /^\/api\/pedidos$/, async ctx => { finalizarVencidos().catch(e => console.error("[pix] varredura:", e.message)); await liberarSeVencido(); return (await db.all(SEL + " WHERE p.user_id=? ORDER BY p.id DESC LIMIT 30", [ctx.user.id])).map(publico); }, "user"],
  ["GET", /^\/api\/pedidos\/([a-f0-9]{32})$/, async ctx => {
    finalizarVencidos().catch(e => console.error("[pix] varredura:", e.message)); await liberarSeVencido(); const p = await db.get(SEL + " WHERE p.public_id=? AND p.user_id=?", [ctx.params[0], ctx.user.id]);
    if (!p) throw new Erro("Pedido não encontrado.", 404); return publico(p);
  }, "user"],
  /* "Já paguei": o servidor consulta o Mercado Pago (não confia em nada vindo do navegador) */
  ["POST", /^\/api\/pedidos\/([a-f0-9]{32})\/atualizar$/, async ctx => {
    limite("atual:" + ctx.user.id, 20, 6e4);
    const p = await db.get("SELECT id, mp_order_id, status FROM pedidos WHERE public_id=? AND user_id=?", [ctx.params[0], ctx.user.id]);
    if (!p) throw new Erro("Pedido não encontrado.", 404);
    if (p.mp_order_id && p.status === "PENDING") {
      let o; try { o = await mp.buscarOrder(p.mp_order_id); } catch (e) { console.error("consulta MP:", e.message); throw new Erro("Não consegui consultar o pagamento agora. Tente em instantes.", 502); }
      await aplicar(p.id, o);
    }
    return publico(await db.get(SEL + " WHERE p.id=?", [p.id]));
  }, "user"],

  /* Webhook do Mercado Pago: sem sessão e sem CSRF; a autenticidade vem da ASSINATURA */
  ["POST", /^\/api\/webhooks\/mercadopago$/, async ctx => {
    logWebhook('log', 'requisicao_recebida');
    if (!mp.configurado()) { logWebhook('error', 'configuracao_indisponivel'); throw new Erro("Indisponível.", 503); }
    limite("wh:" + chaveIp(ctx.ip), 600, 6e4);
    const h = ctx.req.headers, corpo = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    // Documentação: o id vem em ?data.id=ORD...&type=order. O corpo JSON ({type, data:{id}}) serve de reserva.
    const dataId = String(ctx.query["data.id"] || (corpo.data && corpo.data.id) || "");
    const tipo = String(ctx.query.type || corpo.type || "");
    if (!mp.assinaturaValida(h["x-signature"], h["x-request-id"], dataId)) {
      logWebhook('warn', 'assinatura_rejeitada', {assinatura_presente:!!h['x-signature'], request_id_presente:!!h['x-request-id'], id_presente:!!dataId, tipo:tipo.slice(0,20), ip:String(ctx.ip).slice(0,45)});
      // Requisições anônimas não podem encher a auditoria: no máximo uma linha por IP por hora;
      // as demais ficam só no log do servidor (acima, com o IP).
      try { await require("./registration").consumirLimite("wh-audit:" + sha(chaveIp(ctx.ip)), 1, 36e5); await audit(null, "WEBHOOK_REJEITADO", "assinatura inválida (repetições do mesmo IP na hora ficam só no log do servidor)", ctx.ip); }
      catch (e) { if (e.code !== 429) throw e; }
      throw new Erro("Assinatura inválida.", 401);
    }
    logWebhook('log', 'notificacao_recebida', {tipo:tipo.slice(0,20), acao:String(corpo.action || '').slice(0,40), id:dataId.slice(0,40)});
    if (tipo !== "order" || !RE_MP_ID.test(dataId)) return { ok: true };   // outros tópicos (e a "simulação" do painel): ignorados com 200
    let o; try { o = await mp.buscarOrder(dataId); } catch (e) { logWebhook('error', 'consulta_falhou', {status:Number.isInteger(e.status)?e.status:null}); throw new Erro("Falha ao consultar.", 502); } // 5xx = o MP tenta de novo
    let p = await db.get("SELECT id, mp_order_id FROM pedidos WHERE mp_order_id=?", [dataId]);
    if (!p && o && RE_PUBLIC.test(String(o.external_reference || ""))) {
      // O webhook pode chegar antes de gravarmos o mp_order_id (ou se essa gravação falhou). A referência é o nosso public_id aleatório.
      await db.run("UPDATE pedidos SET mp_order_id=? WHERE public_id=? AND mp_order_id IS NULL", [dataId, o.external_reference]);
      p = await db.get("SELECT id, mp_order_id FROM pedidos WHERE mp_order_id=?", [dataId]);
    }
    if (!p) { await audit(null, "WEBHOOK_PEDIDO_DESCONHECIDO", dataId.slice(0, 40), ctx.ip); return { ok: true }; }
    const status = await aplicar(p.id, o);
    logWebhook('log', 'pedido_reconciliado', {pedido_id:p.id, status});
    return { ok: true };
  }, "webhook"],

  /* Administração: pedidos e reembolsos pendentes */
  ["GET", /^\/api\/admin\/pedidos$/, async () => {
    await liberarSeVencido();
    return { receita: (await db.get("SELECT COALESCE(SUM(total_centavos),0) n FROM pedidos WHERE status='PAID' AND COALESCE(pago_em, criado_em) >= COALESCE((SELECT v FROM settings WHERE k='receita_desde'), '')")).n / 100,
      receita_desde: ((await db.get("SELECT v FROM settings WHERE k='receita_desde'")) || {}).v || null,
      pedidos: (await db.all("SELECT p.public_id id, p.status, (p.total_centavos/100.0)::float8 total, p.numeros, p.criado_em, p.pago_em, p.mp_order_id, p.mp_creation_uncertain, p.mp_status, p.expira_em, c.premio, u.nome, u.email FROM pedidos p JOIN campaigns c ON c.id=p.campaign_id JOIN users u ON u.id=p.user_id ORDER BY CASE WHEN p.status='PENDING' THEN 0 ELSE 1 END, CASE WHEN p.status='PENDING' THEN p.id END ASC, p.id DESC LIMIT 200"))
        .map(({ mp_status, ...p }) => ({ ...p, revisao_pagamento: precisaRevisao(p), estorno_mp: p.status === "PAID" && ["refunded", "charged_back"].includes(mp_status) ? mp_status : null })) };
  }, "admin"],
  /* Zera só o contador "Receita confirmada" do painel (ex.: depois de pagamentos de teste). Os pedidos continuam no banco. */
  ["POST", /^\/api\/admin\/receita\/zerar$/, async ctx => {
    const desde = agora();
    await db.run("INSERT INTO settings(k,v) VALUES('receita_desde',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", [desde]);
    await audit(ctx.user.id, "RECEITA_ZERADA", "contador a partir de " + desde, ctx.ip);
    return { ok: true, receita_desde: desde };
  }, "super"],
  ["POST", /^\/api\/admin\/pedidos\/([a-f0-9]{32})\/reembolsado$/, async ctx => { // o admin devolve o dinheiro no painel do Mercado Pago e marca aqui
    await tx(async () => {
      const r = await db.run("UPDATE pedidos SET status='REFUNDED', atualizado_em=? WHERE public_id=? AND status='REFUND_NEEDED'", [agora(), ctx.params[0]]);
      if (!r.changes) throw new Erro("Pedido não está aguardando reembolso.");
      await audit(ctx.user.id, "PEDIDO_REEMBOLSADO", ctx.params[0], ctx.ip);
    });
    return { ok: true };
  }, "admin"]
];
module.exports = { iniciarVarredura, rotas, aplicar, interpretar, crc16, brcodeOk, finalizarVencidos, precisaRevisao };
