/* Origem das visitas e dos cadastros (links com UTM, como o da bio do Instagram).
   Só contagem agregada por dia: nenhum IP, cookie ou identificador da pessoa é gravado.
   O cadastro carrega a origem da visita em que foi feito; ela fica na conta após a confirmação do e-mail. */
const { db, agora } = require('./db');
const { limite, chaveIp } = require('./http');

// Valores fora da lista viram "outro": um link qualquer não cria linhas novas sem limite.
const ORIGENS = new Set(['instagram', 'tiktok', 'youtube', 'whatsapp', 'facebook', 'twitter', 'x', 'discord', 'twitch', 'kwai', 'google', 'telegram', 'email', 'site']);
const MEIOS = new Set(['bio', 'stories', 'reels', 'post', 'ads', 'dm', 'link', 'grupo', 'video', 'live', 'parceria']);
const SLUG = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const MAX_CAMPANHAS_DIA = 200; // teto de combinações novas por dia; acima disso a campanha vira "outra"

const limpo = v => typeof v === 'string' ? v.trim().toLowerCase() : '';
/* Retorna { origem, meio, campanha } normalizado ou null quando não há origem. */
function normalizar(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const origem = limpo(o.origem), meio = limpo(o.meio), campanha = limpo(o.campanha);
  if (!origem) return null;
  return {
    origem: ORIGENS.has(origem) ? origem : 'outro',
    meio: !meio ? '' : MEIOS.has(meio) ? meio : 'outro',
    campanha: !campanha ? '' : SLUG.test(campanha) ? campanha : 'outra'
  };
}

async function registrarVisita(ctx) {
  // Um visitante conta uma vez por sessão do navegador; o limite só impede inflar o contador.
  limite('origem:' + chaveIp(ctx.ip), 20, 36e5);
  const o = normalizar(ctx.body);
  if (!o) return { ok: true };
  const dia = agora().slice(0, 10);
  const existe = await db.get('SELECT 1 FROM visitas_origem WHERE dia=? AND origem=? AND meio=? AND campanha=?', [dia, o.origem, o.meio, o.campanha]);
  if (!existe && o.campanha && (await db.get('SELECT COUNT(*) n FROM visitas_origem WHERE dia=?', [dia])).n >= MAX_CAMPANHAS_DIA) o.campanha = 'outra';
  await db.run(`INSERT INTO visitas_origem(dia,origem,meio,campanha,n) VALUES(?,?,?,?,1)
    ON CONFLICT(dia,origem,meio,campanha) DO UPDATE SET n=visitas_origem.n+1`, [dia, o.origem, o.meio, o.campanha]);
  return { ok: true };
}

/* Para o painel: visitas e cadastros confirmados por origem e meio, nos últimos 7 e 30 dias. */
async function resumo() {
  const d = n => new Date(Date.now() - n * 864e5).toISOString();
  const [visitas, cadastros] = await Promise.all([
    db.all(`SELECT origem, meio, SUM(CASE WHEN dia>=? THEN n ELSE 0 END) v7, SUM(n) v30
      FROM visitas_origem WHERE dia>=? GROUP BY origem, meio`, [d(7).slice(0, 10), d(30).slice(0, 10)]),
    db.all(`SELECT COALESCE(origem,'sem origem') origem, COALESCE(origem_meio,'') meio,
      SUM(CASE WHEN criado_em>=? THEN 1 ELSE 0 END) c7, COUNT(*) c30
      FROM users WHERE email_verificado=1 AND status<>'DELETED' AND role='USER' AND criado_em>=? GROUP BY 1, 2`, [d(7), d(30)])
  ]);
  const linhas = new Map(), chave = r => r.origem + '|' + r.meio;
  const linha = r => linhas.get(chave(r)) || linhas.set(chave(r), { origem: r.origem, meio: r.meio, visitas_7: 0, visitas_30: 0, cadastros_7: 0, cadastros_30: 0 }).get(chave(r));
  for (const r of visitas) Object.assign(linha(r), { visitas_7: Number(r.v7), visitas_30: Number(r.v30) });
  for (const r of cadastros) Object.assign(linha(r), { cadastros_7: Number(r.c7), cadastros_30: Number(r.c30) });
  return [...linhas.values()].sort((a, b) => (b.cadastros_30 - a.cadastros_30) || (b.visitas_30 - a.visitas_30));
}

const rotas = [['POST', /^\/api\/origem$/, registrarVisita]];
module.exports = { rotas, normalizar, resumo, ORIGENS, MEIOS };
